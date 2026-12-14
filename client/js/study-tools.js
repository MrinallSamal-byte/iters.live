/**
 * Offline-first study helpers — no AI key, no network.
 *
 * Pure functions that return plain text only (never HTML), so callers can
 * safely assign results with textContent. Following the repo's existing
 * client-util pattern (client/js/linkEncoding.js attaches `window.X`;
 * client/js/chatbot.js / toast.js add a guarded `module.exports`), this
 * exposes `window.StudyTools` in the browser and the same object via
 * `module.exports` under Node/Jest (jsdom).
 */
(function () {
    'use strict';

    const MAX_NOTE_LENGTH = 20000;
    const DEFAULT_SUMMARY_SENTENCES = 3;
    const MAX_SUMMARY_SENTENCES = 20;
    const DEFAULT_ATTENDANCE_TARGET = 75;
    // Same epsilon as server/routes/attendance.routes.js (bunk-plan) and
    // client/js/pages/student-attendance.js (computeBunkRowsFromSummary):
    // at 80%/85% targets float error alone would otherwise inflate the
    // recovery count by one (e.g. 0/1 at 80% needs 4 more, not 5).
    const ATTENDANCE_EPSILON = 1e-9;

    const STOPWORDS = new Set([
        'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when',
        'while', 'at', 'by', 'for', 'with', 'about', 'against', 'between',
        'into', 'through', 'during', 'before', 'after', 'above', 'below',
        'to', 'from', 'up', 'down', 'in', 'out', 'on', 'off', 'over', 'under',
        'again', 'further', 'once', 'here', 'there', 'all', 'any', 'both',
        'each', 'few', 'more', 'most', 'other', 'some', 'such', 'no', 'nor',
        'not', 'only', 'own', 'same', 'so', 'than', 'too', 'very', 'can',
        'will', 'just', 'should', 'now', 'is', 'are', 'was', 'were', 'be',
        'been', 'being', 'have', 'has', 'had', 'having', 'do', 'does', 'did',
        'doing', 'would', 'shall', 'could', 'may', 'might', 'must', 'i', 'you',
        'he', 'she', 'it', 'we', 'they', 'them', 'his', 'her', 'its', 'our',
        'their', 'this', 'that', 'these', 'those', 'am', 'as', 'of', 'also',
        // Common function words in French/German/Spanish notes, so frequent
        // non-English glue words do not outrank content words as keywords.
        'les', 'des', 'aux', 'est', 'une', 'sont', 'par', 'pour', 'avec',
        'dans', 'sur', 'qui', 'que', 'der', 'die', 'das', 'und', 'ist',
        'ein', 'eine', 'mit', 'von', 'den', 'dem', 'sind', 'durch', 'für',
        'vers', 'unes', 'chez', 'grâce', 'los', 'las',
        'una', 'unos', 'unas', 'del', 'por', 'para', 'con', 'son',
        'one', 'two', 'per', 'via', 'e', 'g', 'etc', 'vs', "don't", "can't",
        "won't", "isn't", "aren't", "doesn't", "didn't", 'let', 'get', 'gets'
    ]);

    function resolvePositiveCap(options, fallback) {
        let raw;
        if (typeof options === 'number') {
            raw = options;
        } else if (options && typeof options === 'object') {
            raw = options.maxLength;
        }
        const value = Number(raw);
        if (typeof raw === 'boolean' || raw === undefined || raw === null || raw === '' || !Number.isFinite(value) || value <= 0) {
            return fallback;
        }
        return Math.floor(value);
    }

    // Linear-time HTML comment removal. The regex equivalent
    // /<!--[\s\S]*?-->/g is quadratic on pastes full of unclosed "<!--"
    // (each attempt rescans to end of input); scanning with indexOf from a
    // monotonic cursor keeps total work proportional to input length.
    function stripHtmlComments(value) {
        let result = '';
        let cursor = 0;
        for (;;) {
            const start = value.indexOf('<!--', cursor);
            if (start === -1) {
                result += value.slice(cursor);
                return result;
            }
            result += value.slice(cursor, start) + ' ';
            const end = value.indexOf('-->', start + 4);
            if (end === -1) {
                result += value.slice(start);
                return result;
            }
            cursor = end + 3;
        }
    }

    // Linear-time tag scan replacing the script/style-block and generic-tag
    // regexes (both quadratic on unclosed "<script " runs with no ">").
    // When removeBlocks is set, a script/style opening tag also consumes
    // through its matching close tag (precomputed positions, monotonic
    // pointer); other tags pass through verbatim for later passes. When it
    // is not set, every tag-like span (<letter...>) is dropped, matching
    // the previous /<\/?[a-zA-Z][^>]*>/ pass. An unterminated "<x" with no
    // ">" is kept as text, exactly as the regexes left it.
    function stripTagSpans(value, removeBlocks) {
        const lower = value.toLowerCase();
        const closings = { script: [], style: [] };
        ['script', 'style'].forEach((tag) => {
            const needle = '</' + tag;
            let from = 0;
            for (;;) {
                const at = lower.indexOf(needle, from);
                if (at === -1) break;
                closings[tag].push(at);
                from = at + needle.length;
            }
        });
        const pointers = { script: 0, style: 0 };
        let result = '';
        let cursor = 0;
        while (cursor < value.length) {
            const lt = value.indexOf('<', cursor);
            if (lt === -1) {
                result += value.slice(cursor);
                break;
            }
            let nameStart = lt + 1;
            let isClose = false;
            if (value.charAt(nameStart) === '/') {
                isClose = true;
                nameStart += 1;
            }
            const first = value.charAt(nameStart);
            if (!first || !/[a-zA-Z]/.test(first)) {
                result += value.slice(cursor, lt + 1);
                cursor = lt + 1;
                continue;
            }
            const gt = value.indexOf('>', lt + 1);
            if (gt === -1) {
                result += value.slice(cursor);
                break;
            }
            let nameEnd = nameStart;
            while (nameEnd < gt && /[a-zA-Z]/.test(value.charAt(nameEnd))) nameEnd += 1;
            const name = lower.slice(nameStart, nameEnd);
            const afterName = value.charAt(nameEnd);
            const boundary = !/[a-zA-Z0-9_]/.test(afterName);
            const isBlockTag = (name === 'script' || name === 'style') && boundary;
            if (isBlockTag && isClose) {
                while (pointers[name] < closings[name].length && closings[name][pointers[name]] <= lt) {
                    pointers[name] += 1;
                }
                result += value.slice(cursor, lt) + ' ';
                cursor = gt + 1;
                continue;
            }
            if (removeBlocks) {
                if (isBlockTag && !isClose) {
                    while (pointers[name] < closings[name].length && closings[name][pointers[name]] < lt) {
                        pointers[name] += 1;
                    }
                    result += value.slice(cursor, lt) + ' ';
                    if (pointers[name] < closings[name].length) {
                        const closeGt = value.indexOf('>', closings[name][pointers[name]]);
                        pointers[name] += 1;
                        cursor = closeGt === -1 ? value.length : closeGt + 1;
                    } else {
                        cursor = gt + 1;
                    }
                    continue;
                }
                result += value.slice(cursor, gt + 1);
                cursor = gt + 1;
                continue;
            }
            result += value.slice(cursor, lt) + ' ';
            cursor = gt + 1;
        }
        return result;
    }

    /**
     * Normalize pasted note text: strip markdown/HTML noise, collapse
     * whitespace, and cap the result at maxLength characters
     * (default MAX_NOTE_LENGTH). Non-string input returns ''.
     * Plain text only — tags are removed, never emitted.
     */
    function cleanNoteText(text, options) {
        if (typeof text !== 'string') return '';

        const maxLength = resolvePositiveCap(options, MAX_NOTE_LENGTH);
        // Bound work on huge pastes before running the regex passes; the
        // final cap below still applies to whatever survives cleaning.
        let value = text.length > maxLength * 5 ? text.slice(0, maxLength * 5) : text;

        value = value.replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, ' ');
        value = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
        value = value.replace(/\r\n?/g, '\n');

        value = stripHtmlComments(value);
        value = stripTagSpans(value, true);
        value = value.replace(/\\([\\`*_{}\[\]()#+\-.!|>])/g, '$1');
        value = value.replace(/<((?:https?|ftp):\/\/[^>\s]+)>/gi, '$1');
        // Link text may not contain '[' (a nested '[' ends the candidate,
        // as in markdown) and the URL is length-bounded: the unbounded
        // forms rescanned to end-of-input per '[' on bracket-heavy pastes.
        value = value.replace(/!\[([^\[\]]*)\]\([^)]{0,1000}\)/g, '$1');
        value = value.replace(/\[([^\[\]]+)\]\([^)]{0,1000}\)/g, '$1');
        value = value.replace(/\[([^\[\]]+)\]\[[^\[\]]{0,200}\]/g, '$1');
        value = stripTagSpans(value, false);

        value = value.replace(/^[ \t]*```[^\n]*$/gm, '');
        value = value.replace(/```/g, ' ');

        value = value.split('\n').map((rawLine) => {
            let line = rawLine.replace(/[ \t]+/g, ' ').trim();
            if (/^[-=*_]+$/.test(line.replace(/\s/g, '')) && line.replace(/\s/g, '').length >= 3) {
                return ''; // horizontal rule
            }
            if (/^-+$/.test(line.replace(/[\s|]/g, '')) && line.indexOf('|') !== -1) {
                return ''; // markdown table separator
            }
            line = line.replace(/^#{1,6}\s+/, '');
            line = line.replace(/^(?:>\s?)+/, '');
            line = line.replace(/^(?:[-*+\u2022]\s+|\d+[.)]\s+)/, '');
            return line.replace(/\|/g, ' ').trim();
        }).join('\n');

        value = value.replace(/~~([^~]+)~~/g, '$1');
        value = value.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
        value = value.replace(/___([^_]+)___/g, '$1');
        value = value.replace(/\*\*([^*]+)\*\*/g, '$1');
        value = value.replace(/__([^_]+)__/g, '$1');
        value = value.replace(/(^|[\s(])\*([^*\s][^*]*?)\*(?=$|[\s).,;:!?])/g, '$1$2');
        value = value.replace(/(^|[\s(])_([^_\s][^_]*?)_(?=$|[\s).,;:!?])/g, '$1$2');
        value = value.replace(/``([^`]+)``/g, '$1');
        value = value.replace(/`([^`]+)`/g, '$1');

        value = value.replace(/[ \t]+/g, ' ');
        value = value.split('\n').map((line) => line.trim()).join('\n');
        value = value.replace(/\n{3,}/g, '\n\n');
        value = value.replace(/ ([.!?,;:%])/g, '$1');
        value = value.trim();

        if (value.length > maxLength) {
            value = value.slice(0, maxLength).replace(/\s+$/, '');
        }
        return value;
    }

    function tokenize(text) {
        // Normalize curly apostrophes so stopwords written with ’ (don’t)
        // match the straight-quote entries in STOPWORDS.
        const lowered = text.toLowerCase().replace(/\u2019/g, "'");
        return lowered.match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/gu) || [];
    }

    function keywordTokens(tokens) {
        return tokens.filter((token) => token.length >= 2 && !STOPWORDS.has(token));
    }

    const LINE_MERGE_CONTINUATION_WORDS = new Set([
        'and', 'or', 'but', 'with', 'by', 'of', 'to', 'for', 'the', 'a', 'an',
        'in', 'on', 'at', 'from', 'into', 'as', 'is', 'are', 'was', 'were',
        'be', 'been', 'that', 'which', 'who', 'while', 'when', 'because'
    ]);

    function splitProtectedLine(line) {
        const fragments = [];
        let buffer = '';
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            buffer += ch;
            if (ch === '.' || ch === '!' || ch === '?' || ch === '\u3002' || ch === '\uff01' || ch === '\uff1f') {
                while (i + 1 < line.length && '.!?\u3002\uff01\uff1f'.indexOf(line[i + 1]) !== -1) {
                    buffer += line[++i];
                }
                while (i + 1 < line.length && '"\'\u201d\u2019)]}'.indexOf(line[i + 1]) !== -1) {
                    buffer += line[++i];
                }
                const done = buffer.trim();
                if (done) fragments.push({ text: done, terminal: true });
                buffer = '';
            }
        }
        const tail = buffer.trim();
        if (tail) fragments.push({ text: tail, terminal: false });
        return fragments;
    }

    function splitSentences(cleaned) {
        const placeholder = '\u0001';
        // Collapse horizontal whitespace only: line breaks still carry
        // structure (headings, period-less bullets) that must not be glued
        // onto the following sentence.
        let protectedText = cleaned.replace(/[ \t]+/g, ' ').trim();
        // Keep decimals, versions and IPs ("3.14", "1.2.3", "192.168.0.1")
        // from looking like ends. A single (\d)\.(\d) pass misses every
        // second dot in a chain, so protect whole digit/dot sequences.
        protectedText = protectedText.replace(/(\d+(?:\.\d+)+)/g,
            (match) => match.replace(/\./g, placeholder));
        // Dotted acronyms (U.S.A.) and spaced initials (J. R. R. Tolkien).
        protectedText = protectedText.replace(/\b(?:[A-Za-z]\.){2,}/g,
            (match) => match.replace(/\./g, placeholder));
        // (Not before a sentence-opening function word, so a genuine
        // sentence-final single letter — "option B. The class..." — splits.)
        protectedText = protectedText.replace(/(\b[A-Z])\.(?=\s+(?!The\b|A\b|An\b|It\b|He\b|She\b|They\b|We\b|This\b|That\b|These\b|Those\b|In\b|On\b|At\b|As\b|But\b|And\b|Or\b|When\b)[A-Z])/g,
            '$1' + placeholder);
        // Ellipsis continuing into a lowercase word is not a boundary.
        protectedText = protectedText.replace(/(\.\.\.)(?=\s*\p{Ll})/gu,
            (match) => match.replace(/\./g, placeholder));
        // Keep decimals and common abbreviations from looking like ends.
        // "etc." is only protected mid-sentence: at a real boundary
        // ("...notebooks, etc. Then we...") its dot must close the sentence.
        protectedText = protectedText.replace(
            /\b(?:e\.g|i\.e|vs|dr|mr|mrs|ms|prof|sr|jr|st|fig)\./gi,
            (match) => match.replace(/\./g, placeholder)
        );
        // No /i flag here: case-insensitive matching would also fold
        // \p{Ll} onto uppercase letters and protect sentence-final "etc."
        protectedText = protectedText.replace(
            /\b(?:etc|Etc|ETC)\.(?=\s*[,;:)\]]|\s+\p{Ll})/gu,
            (match) => match.replace(/\./g, placeholder)
        );
        protectedText = protectedText.replace(/\bet al\./gi,
            (match) => match.replace(/\./g, placeholder));

        const fragments = [];
        protectedText.split('\n').forEach((rawLine) => {
            splitProtectedLine(rawLine.trim()).forEach((fragment) => fragments.push(fragment));
        });

        // Re-join wrapped lines: a non-terminal fragment continues onto the
        // next fragment when that one starts lowercase, or the fragment
        // ends in ,;: or a continuation word. Everything else (headings,
        // period-less bullet lines) stays its own sentence candidate.
        const sentences = [];
        fragments.forEach((fragment) => {
            const prev = sentences[sentences.length - 1];
            let merge = false;
            if (prev && !prev.terminal) {
                const nextFirstLetter = fragment.text.match(/\p{L}/u);
                const prevLastWord = prev.text.match(/[\p{L}]+$/u);
                merge = (nextFirstLetter && /\p{Ll}/u.test(nextFirstLetter[0]))
                    || /[,;:]$/.test(prev.text)
                    || (prevLastWord && LINE_MERGE_CONTINUATION_WORDS.has(prevLastWord[0].toLowerCase()));
            }
            if (merge) {
                prev.text += ' ' + fragment.text;
                prev.terminal = fragment.terminal;
            } else {
                sentences.push({ text: fragment.text, terminal: fragment.terminal });
            }
        });

        return sentences
            .map((sentence) => sentence.text.split(placeholder).join('.'))
            .filter((sentence) => sentence.trim());
    }

    function resolveSentenceCount(options, available) {
        let raw;
        if (typeof options === 'number') {
            raw = options;
        } else if (options && typeof options === 'object') {
            if (options.sentences !== undefined) raw = options.sentences;
            else if (options.count !== undefined) raw = options.count;
            else if (options.maxSentences !== undefined) raw = options.maxSentences;
            else if (options.sentenceCount !== undefined) raw = options.sentenceCount;
        }
        if (typeof raw === 'boolean' || raw === undefined || raw === null || raw === '') {
            return Math.min(DEFAULT_SUMMARY_SENTENCES, available);
        }
        const value = Number(raw);
        if (!Number.isFinite(value)) {
            return Math.min(DEFAULT_SUMMARY_SENTENCES, available);
        }
        const count = Math.floor(value);
        if (count <= 0) return 0;
        return Math.min(count, MAX_SUMMARY_SENTENCES, available);
    }

    /**
     * Extractive summary: score sentences by keyword frequency (length-
     * normalized, small first/last position bonus), then greedily pick
     * top-N with a redundancy penalty so near-duplicates lose to a
     * different key sentence. Returned in original order, plain text.
     * Empty/short/garbage input returns '' or the single fragment.
     */
    function summarizeNotes(text, options) {
        const cleaned = cleanNoteText(text);
        if (!cleaned) return '';

        const seen = new Set();
        const candidates = [];
        splitSentences(cleaned).forEach((sentence, index) => {
            const tokens = tokenize(sentence);
            if (tokens.length === 0) return;
            // Punctuation/case-insensitive dedupe: "…space." / "…space!" /
            // "…space" are the same sentence for summary purposes.
            const dedupeKey = sentence.toLowerCase()
                .replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
            if (seen.has(dedupeKey)) return;
            seen.add(dedupeKey);
            candidates.push({
                text: sentence,
                index,
                tokens,
                keywords: keywordTokens(tokens)
            });
        });
        if (candidates.length === 0) return '';

        // Prefer real sentences; fall back to fragments for very short input.
        const meaningful = candidates.filter((candidate) => candidate.tokens.length >= 2);
        const pool = meaningful.length > 0 ? meaningful : candidates;

        const wanted = resolveSentenceCount(options, pool.length);
        if (wanted <= 0) return '';
        if (pool.length <= wanted) {
            return pool.map((candidate) => candidate.text).join(' ');
        }

        // Frequencies count distinct sentences containing a term
        // (document frequency), not raw occurrences, and scoring sums
        // over distinct keywords (see the corroborated-repeat rule below),
        // while the length denominator still uses raw keyword occurrences.
        // A stuffed sentence repeating one word scores on that word once
        // and is length-penalized for the repeats, instead of winning on
        // its own repetitions inflating both the term frequency and score.
        const frequencies = new Map();
        pool.forEach((candidate) => {
            candidate.keywordSet = new Set(candidate.keywords);
            candidate.keywordSet.forEach((word) => {
                frequencies.set(word, (frequencies.get(word) || 0) + 1);
            });
        });

        pool.forEach((candidate) => {
            // Sum document frequencies over distinct keywords. A repeat
            // inside one sentence counts only when the term also appears
            // in other sentences (DF > 1), and at most twice: repetition
            // corroborated across the document is signal, repetition
            // stuffed into a single sentence is not.
            const counts = new Map();
            candidate.keywords.forEach((word) => {
                counts.set(word, (counts.get(word) || 0) + 1);
            });
            let total = 0;
            candidate.keywordSet.forEach((word) => {
                const df = frequencies.get(word) || 0;
                const counted = df > 1 ? Math.min(counts.get(word) || 1, 2) : 1;
                total += df * counted;
            });
            let score = total / Math.sqrt(candidate.keywords.length || 1);
            if (candidate.index === 0) score *= 1.15;
            else if (candidate.index === pool[pool.length - 1].index && pool.length > 2) score *= 1.05;
            candidate.score = score;
        });

        function overlapWith(candidate, others) {
            let worst = 0;
            others.forEach((other) => {
                let shared = 0;
                candidate.keywordSet.forEach((word) => {
                    if (other.keywordSet.has(word)) shared++;
                });
                const denominator = Math.min(candidate.keywordSet.size, other.keywordSet.size);
                const overlap = denominator > 0 ? shared / denominator : 0;
                if (overlap > worst) worst = overlap;
            });
            return worst;
        }

        const remaining = pool.slice();
        const selected = [];
        while (selected.length < wanted && remaining.length > 0) {
            let bestPos = 0;
            let bestAdjusted = -Infinity;
            remaining.forEach((candidate, pos) => {
                const penalty = selected.length > 0 ? overlapWith(candidate, selected) : 0;
                const adjusted = candidate.score * (1 - 0.7 * penalty);
                if (adjusted > bestAdjusted) {
                    bestAdjusted = adjusted;
                    bestPos = pos;
                }
            });
            selected.push(remaining.splice(bestPos, 1)[0]);
        }

        return selected
            .sort((a, b) => a.index - b.index)
            .map((candidate) => candidate.text)
            .join(' ');
    }

    function firstDefined(source, keys) {
        for (let i = 0; i < keys.length; i++) {
            const value = source[keys[i]];
            if (value !== undefined && value !== null && value !== '') return value;
        }
        return undefined;
    }

    function formatNumber(value) {
        return String(Number(value.toFixed(2)));
    }

    const INVALID_ATTENDANCE_MESSAGE = "I couldn't work that out from those numbers. "
        + 'Please share the classes attended, the classes held, and your target '
        + 'percentage, then try again.';

    /**
     * Plain-English attendance answer. Accepts
     * `{ attended, held, target }` (target is a percentage such as 75;
     * a fraction such as 0.75 is also understood — see the fraction note
     * below) or positional `(attended, held, target)`. Counts mirror the
     * server planner's exact BigInt rational math (attendance-planner
     * .service.js), retained 1e-9-class tolerance included: held = 0
     * means "attend the first class", and a missed class at a 100%
     * target is unrecoverable.
     */
    function answerAttendanceQuestion(input, maybeHeld, maybeTarget) {
        let source;
        if (typeof input === 'number' || (typeof input === 'string' && input.trim() !== '' && Number.isFinite(Number(input)))) {
            source = { attended: input, held: maybeHeld, target: maybeTarget };
        } else if (input && typeof input === 'object' && !Array.isArray(input)) {
            source = input;
        } else {
            return INVALID_ATTENDANCE_MESSAGE;
        }

        const attendedRaw = firstDefined(source, ['attended', 'present', 'present_count', 'attendedCount']);
        const heldRaw = firstDefined(source, ['held', 'total', 'totalClasses', 'heldClasses', 'total_classes']);
        const targetRaw = firstDefined(source, ['target', 'threshold', 'targetPercent', 'target_percentage']);

        if (attendedRaw === undefined || heldRaw === undefined) return INVALID_ATTENDANCE_MESSAGE;

        let attended = Number(attendedRaw);
        let held = Number(heldRaw);
        let target = targetRaw === undefined ? DEFAULT_ATTENDANCE_TARGET : Number(targetRaw);

        if (!Number.isFinite(attended) || !Number.isFinite(held) || !Number.isFinite(target) || target <= 0) {
            return INVALID_ATTENDANCE_MESSAGE;
        }
        // Intentional, tested feature — NOT the planner's semantics:
        // a target <= 1 is read as a fraction of 1 and scaled to a
        // percent (0.75 -> 75%, 0.999 -> 99.9%), whereas the server
        // planner would read 0.75 as 0.75%. Keep the raw value so the
        // exact math below can use the fraction's decimal as written
        // instead of the float product (0.29 * 100 is 28.999999999999996
        // in float, not the intended 29%).
        const targetWasFraction = target <= 1;
        const rawTarget = target;
        if (targetWasFraction) target *= 100;
        target = Math.min(100, Math.max(1, target));

        attended = Math.floor(attended);
        held = Math.floor(held);
        if (attended < 0 || held < 0) return INVALID_ATTENDANCE_MESSAGE;
        if (attended > held) {
            return "That doesn't look right: you can't have attended " + attended
                + ' classes if only ' + held + ' have been held. '
                + 'Please check the numbers and try again.';
        }
        // Planner semantics for held = 0: neededToAttend is 1 (attending
        // the next class gives 100%) at every target, 100% included —
        // never "unrecoverable", never a can-miss count.
        if (held === 0) {
            return 'No classes have been held yet, so there is no attendance '
                + 'percentage yet. Attend your first class and check again '
                + 'once classes have been held.';
        }

        const percentage = (attended / held) * 100;
        const pctText = formatNumber(percentage);
        const targetText = formatNumber(target);

        // Exact boundary math mirroring server/services/
        // attendance-planner.service.js (which this browser file cannot
        // require): the target is read as the decimal its shortest
        // round-trip string names (99.9 means exactly 99.9%) and
        // converted to a reduced BigInt ratio, with the planner's
        // retained 1e-9-class tolerance on the deficit. The old float
        // formula (ceil(deficit / (1 - ratio) - 1e-9)) inflated recovery
        // by one whenever the true quotient was an exact integer that
        // landed >1e-9 above it in float — systematically at 99.9%
        // (0/10 said 9991 instead of 9990; dividing by 1 - ratio
        // amplifies the error) and at large held counts. A fraction
        // target (<= 1, scaled above) uses its raw decimal as the ratio
        // directly, unless the >= 1% clamp above took over.
        const EPSILON_SCALE = 1000000000n;
        function gcdBigInt(a, b) {
            let x = a < 0n ? -a : a;
            let y = b < 0n ? -b : b;
            while (y !== 0n) {
                const remainder = x % y;
                x = y;
                y = remainder;
            }
            return x;
        }
        function decimalToRatio(text, asPercent) {
            const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
            if (!match) return null;
            const intPart = match[1];
            const fracPart = match[2] || '';
            const exponent = match[3] ? Number(match[3]) : 0;
            const digits = (intPart + fracPart).replace(/^0+/, '') || '0';
            const scale = exponent - fracPart.length;
            let ratioNum;
            let ratioDen;
            if (scale >= 0) {
                ratioNum = BigInt(digits) * (10n ** BigInt(scale));
                ratioDen = 1n;
            } else {
                ratioNum = BigInt(digits);
                ratioDen = 10n ** BigInt(-scale);
            }
            if (asPercent) ratioDen *= 100n;
            const divisor = gcdBigInt(ratioNum, ratioDen);
            return { ratioNum: ratioNum / divisor, ratioDen: ratioDen / divisor };
        }
        function exactRatio() {
            if (targetWasFraction && target > 1) {
                return decimalToRatio(String(rawTarget), false);
            }
            return decimalToRatio(String(target), true);
        }

        let exactPlan = null;
        try {
            const ratioInfo = exactRatio();
            if (ratioInfo && ratioInfo.ratioNum > 0n) {
                const ratioNum = ratioInfo.ratioNum;
                const ratioDen = ratioInfo.ratioDen;
                // Exact deficit in classes, as deficitNum / ratioDen.
                // Meeting the target (within tolerance) is
                // deficitNum * EPSILON_SCALE <= ratioDen (planner test).
                const deficitNum = (ratioNum * BigInt(held)) - (BigInt(attended) * ratioDen);
                const meetsTarget = (deficitNum * EPSILON_SCALE) <= ratioDen;
                if (meetsTarget) {
                    const numerator = ratioDen - (deficitNum * EPSILON_SCALE);
                    exactPlan = {
                        meetsTarget: true,
                        canMiss: Number(numerator / (ratioNum * EPSILON_SCALE))
                    };
                } else if (ratioNum >= ratioDen) {
                    // 100% target after a miss: planner neededToAttend is
                    // null — unrecoverable, however many classes follow.
                    exactPlan = { meetsTarget: false, unrecoverable: true };
                } else {
                    // Smallest n with the deficit after n attended classes
                    // within tolerance: the planner's exact-rational ceil.
                    const numerator = (deficitNum * EPSILON_SCALE) - ratioDen;
                    const denominator = (ratioDen - ratioNum) * EPSILON_SCALE;
                    const needed = (numerator + denominator - 1n) / denominator;
                    exactPlan = {
                        meetsTarget: false,
                        recoverNeeded: Number(needed < 1n ? 1n : needed)
                    };
                }
            }
        } catch (_) {
            exactPlan = null;
        }
        if (exactPlan) {
            if (exactPlan.meetsTarget) {
                const canMiss = exactPlan.canMiss;
                return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes). '
                    + 'You can miss ' + canMiss + ' more ' + (canMiss === 1 ? 'class' : 'classes')
                    + ' and stay at or above ' + targetText + '%'
                    + (canMiss === 0 ? ' — attend every upcoming class to stay on target' : '') + '.';
            }
            if (exactPlan.unrecoverable) {
                return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
                    + 'below the ' + targetText + '% target. A 100% target cannot be '
                    + 'recovered once a class is missed, so attend every future class '
                    + "and check your college's rules for any exception.";
            }
            const recoverNeeded = exactPlan.recoverNeeded;
            return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
                + 'below the ' + targetText + '% target. Attend the next ' + recoverNeeded
                + ' more ' + (recoverNeeded === 1 ? 'class' : 'classes') + ' in a row to reach '
                + targetText + '%, assuming you attend every class from now on.';
        }

        // Fallback only if the exact path is unavailable (unparseable
        // decimal / BigInt conversion failure); the float formulas below
        // are the previous behaviour, kept so the answer never crashes.
        const ratio = target / 100;
        const deficit = ratio * held - attended;

        if (deficit <= ATTENDANCE_EPSILON) {
            const canMiss = Math.max(0, Math.floor(attended / ratio - held + ATTENDANCE_EPSILON));
            return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes). '
                + 'You can miss ' + canMiss + ' more ' + (canMiss === 1 ? 'class' : 'classes')
                + ' and stay at or above ' + targetText + '%'
                + (canMiss === 0 ? ' — attend every upcoming class to stay on target' : '') + '.';
        }

        if (ratio >= 1) {
            return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
                + 'below the ' + targetText + '% target. A 100% target cannot be '
                + 'recovered once a class is missed, so attend every future class '
                + "and check your college's rules for any exception.";
        }

        const recoverNeeded = Math.max(1, Math.ceil(deficit / (1 - ratio) - ATTENDANCE_EPSILON));
        return 'You are at ' + pctText + '% (' + attended + ' of ' + held + ' classes), '
            + 'below the ' + targetText + '% target. Attend the next ' + recoverNeeded
            + ' more ' + (recoverNeeded === 1 ? 'class' : 'classes') + ' in a row to reach '
            + targetText + '%, assuming you attend every class from now on.';
    }

    const StudyTools = {
        summarizeNotes,
        cleanNoteText,
        answerAttendanceQuestion,
        MAX_NOTE_LENGTH,
        DEFAULT_SUMMARY_SENTENCES,
        MAX_SUMMARY_SENTENCES,
        DEFAULT_ATTENDANCE_TARGET,
        ATTENDANCE_EPSILON
    };

    if (typeof window !== 'undefined') {
        window.StudyTools = StudyTools;
        window.studyTools = StudyTools;
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = StudyTools;
    }
})();
