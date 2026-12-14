#!/usr/bin/env node
/*
 * check-secrets.js — scan *currently tracked* files (git ls-files, working tree)
 * for high-risk secret shapes and for secret-bearing filenames.
 *
 * Scope / non-goals:
 *  - Does NOT scan git history. Secrets committed and later deleted (see the
 *    secrets audit, finding F-01/F-05) are invisible here by design. History
 *    must be checked as a separate manual step, e.g.:
 *        gitleaks detect --log-opts="--all"    (or trufflehog)
 *    followed by rotating any exposed keys and purging history
 *    (git filter-repo) if the remote was ever shared.
 *  - Does NOT scan untracked files; keep .gitignore/.dockerignore tight so
 *    credential files never become tracked in the first place.
 *  - Never prints matched secret values — only rule name + file:line
 *    (content rules) or the tracked filename (filename rules).
 *
 * Failure mode: FAIL-CLOSED. If `git ls-files` errors, exits 2 with a
 * message instead of reporting the tree clean. Violations exit 1.
 */
const fs = require('fs');
const { execSync } = require('child_process');

// Patterns that identify high-risk leaked secrets
const SECRET_PATTERNS = [
  { name: 'OpenRouter API Key', regex: /sk-or-v1-[a-f0-9]{40,}/i },
  { name: 'Google/Gemini API Key', regex: /AIza[0-9A-Za-z_-]{35}/, allowPublicFirebaseWebKey: true },
  {
    name: 'Gemini API Key (generativelanguage URL)',
    regex: /generativelanguage\.googleapis\.com[^\s"'`]*?(?:key=|api[_-]?key["']?\s*[:=]\s*["']?)([A-Za-z0-9_-]{20,})/i,
  },
  {
    name: 'Gemini/Google API Key assignment',
    regex: /\b(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY)\s*[:=]\s*["']?([A-Za-z0-9_-]{20,})/i,
  },
  { name: 'OpenAI Secret Key', regex: /sk-(?:live|proj|test)-[a-zA-Z0-9_-]{20,}/i },
  { name: 'Postgres Connection String with Password', regex: /postgres(?:ql)?:\/\/[a-zA-Z0-9_-]+:(?!your-|test|change-)[^@\s"'\`]+@[a-zA-Z0-9_\-\.]+\.[a-z]{2,}/i },
  { name: 'Neon Password Token', regex: /npg_[a-zA-Z0-9_-]{12,}/i },
  { name: 'Stack Auth Secret Key', regex: /ssk_[a-zA-Z0-9]{20,}/i },
  { name: 'Private Key Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, allowEllipsisTemplate: true },
  { name: 'AWS Access Key ID', regex: /(?:A3T[A-Z0-9]|AKIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA|ASIA)[A-Z0-9]{16}/ },
];

// Filename rules: flag a tracked file by path alone, regardless of content.
// Catches generated env dumps / keyfiles whose values match no content
// pattern (e.g. a fresh JWT_SECRET written to vercel-env-variables.txt).
const FILENAME_RULES = [
  { name: 'Tracked generated env dump (vercel-env-variables.txt)', test: (base) => /^vercel-env-variables\.txt$/i.test(base) },
  { name: 'Tracked credentials file (*credentials*.json/txt/md)', test: (base) => /credential/i.test(base) && /\.(?:json|txt|md)$/i.test(base) },
  { name: 'Tracked serviceAccountKey.json', test: (base) => /^serviceaccountkey.*\.json$/i.test(base) },
  { name: 'Tracked firebase-adminsdk*.json', test: (base) => /^firebase-adminsdk.*\.json$/i.test(base) },
  { name: 'Tracked key/keystore file (*.p12/*.jks/*.key)', test: (base) => /\.(?:p12|jks|key)$/i.test(base) },
  {
    name: 'Tracked env file (.env / .env.*, except .env.example)',
    test: (base) => base.toLowerCase() !== '.env.example' && /^\.env(?:\..+)?$/i.test(base),
  },
];

// Files or directories to ignore (content scan; filename rules run first)
const IGNORED_PATHS = [
  'node_modules',
  '.git',
  'coverage',
  'dist',
  'build',
  '.nyc_output',
  'scripts/security/check-secrets.js' // Ignore self (contains pattern literals)
];

// Placeholder policy: a match is excused ONLY when the placeholder marker is
// the matched value itself (after stripping a known vendor prefix, e.g. the
// value behind `GEMINI_API_KEY=` / `AIza-...`), never merely because words
// like "example"/"placeholder"/"your-" appear elsewhere on the line. This
// keeps canonical templates (`your-key-here`, `changeme`, `example`) passing
// while a real-looking secret sharing a line with those words still flags.
const PLACEHOLDER_EXACT_VALUES = new Set([
  'your-key', 'your_key', 'your-api-key', 'your_api_key', 'yourkey',
  'changeme', 'change-me', 'change-this', 'change_this',
  'example', 'placeholder', 'replace-with-your-key', 'replace_with_your_key',
  'xxxx', 'xxxxxxxx',
]);

function isPlaceholderValue(rawValue) {
  if (!rawValue) return false;
  const value = String(rawValue)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .toLowerCase()
    .replace(/^(?:sk-or-v1-|sk-live-|sk-proj-|sk-test-|AIza)/i, '')
    .replace(/^[-_]+/, '');
  if (PLACEHOLDER_EXACT_VALUES.has(value)) return true;
  return /^(?:your[-_]|changeme(?:[-_]|$)|change[-_](?:this|me)(?:[-_]|$)|example(?:[-_]|$)|placeholder(?:[-_]|$)|replace[-_]with[-_]|x{3,}(?:[-_]|$)|<[^>\s]+>$)/.test(value);
}

function isPlaceholderMatch(match) {
  if (match[1] && isPlaceholderValue(match[1])) return true;
  if (isPlaceholderValue(match[0])) return true;
  const pgPassword = String(match[0]).match(/:\/\/[^:\s/@]+:([^@\s]+)@/);
  if (pgPassword && isPlaceholderValue(pgPassword[1])) return true;
  return false;
}

// The one public-by-design Google key in this repo: the referrer-restricted
// Firebase *web* config apiKey in client/login.html (secrets audit F-12) — a
// client identifier, not a server secret. Exemption is deliberately narrow:
// only that file, only its `apiKey: "AIza..."` assignment. Every other
// AIza-shaped key (including elsewhere in that file) still flags, and the
// server GEMINI_API_KEY must never be placed in that field.
function isPublicFirebaseWebApiKey(file, line) {
  return file === 'client/login.html' && /\bapiKey\s*:\s*["']AIza[0-9A-Za-z_-]{35}["']/.test(line);
}

function filenameViolation(file) {
  const base = file.split('/').pop() || file;
  const rule = FILENAME_RULES.find((candidate) => candidate.test(base));
  return rule ? rule.name : null;
}

function getTrackedFiles() {
  try {
    const output = execSync('git ls-files -z', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return output.split('\0').filter(Boolean);
  } catch (err) {
    // Fail closed: a git error must never green-light the scan.
    console.error('❌ Failed to list tracked files (`git ls-files`); refusing to report clean (fail-closed).');
    const detail = (err.stderr && String(err.stderr).trim()) || (err.message && String(err.message).trim());
    if (detail) console.error(detail);
    process.exit(2);
  }
}

function scan() {
  console.log('🔍 Scanning tracked repository files for exposed secrets...');
  const files = getTrackedFiles();
  let foundViolations = 0;

  for (const file of files) {
    // Filename rules apply regardless of content (before content-scan ignores).
    const fnameViolation = filenameViolation(file);
    if (fnameViolation) {
      console.error(`❌ [${fnameViolation}] tracked file: ${file}`);
      foundViolations++;
      continue;
    }

    if (IGNORED_PATHS.some(ignored => file.startsWith(ignored))) {
      continue;
    }

    if (!fs.existsSync(file)) {
      continue;
    }

    let content;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue; // Binary file or unreadable
    }

    const lines = content.split('\n');
    lines.forEach((line, index) => {
      const seenOnLine = new Set(); // one secret value on a line counts once

      for (const pattern of SECRET_PATTERNS) {
        const match = line.match(pattern.regex);
        if (!match) {
          continue;
        }

        if (pattern.allowPublicFirebaseWebKey && isPublicFirebaseWebApiKey(file, line)) {
          continue;
        }

        // Documented template only, e.g. .env.example:
        //   "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
        // The ellipsis must immediately follow the header on the same
        // line/template string; a bare header line still flags.
        if (pattern.allowEllipsisTemplate && /PRIVATE KEY-----(?:\\n|\s)\.\.\./.test(line)) {
          continue;
        }

        if (isPlaceholderMatch(match)) {
          continue;
        }

        const candidate = match[1] || match[0];
        if (seenOnLine.has(candidate)) {
          continue;
        }
        seenOnLine.add(candidate);

        console.error(`❌ [${pattern.name}] detected in ${file}:${index + 1}`);
        foundViolations++;
      }
    });
  }

  if (foundViolations > 0) {
    console.error(`\n🚨 Scan failed: ${foundViolations} potential secret(s) found!`);
    process.exit(1);
  } else {
    console.log('✅ Clean: No exposed secrets detected in tracked files.');
  }
}

scan();
