/** @jest-environment node */

// CSP report collector (POST /api/security/csp-report, server/index.js)
// regression tests. Contract: /tmp/opencode/iters-live/fix-csp-collector.md;
// fixture list mirrors the smoke script
// /tmp/opencode/iters-live/csp-collector-smoke.js.
//
// Unlike the router-harness suites, this boots the REAL Express app from
// server/index.js once, on an ephemeral localhost port, and talks real HTTP
// to it — the collector's behaviour depends on its exact position in the
// middleware chain (after helmet/CORS, before the global limiter/parser),
// so a mounted-router harness would not be testing the same thing.
//
// App-boot approach (same as the smoke script): set VERCEL=1 BEFORE
// requiring server/index.js. That flips IS_SERVERLESS, so index.js skips
// port binding, Socket.IO, Redis init and the reminder/keep-alive
// schedulers, and just exports { app, server: null, io: noop }. We then
// wrap the app in our own http.createServer on port 0, exactly like the
// smoke script.
//
// Rate-limit accounting: the collector limiter is 60 POSTs/min/IP and every
// test here comes from 127.0.0.1 against the single app instance, so tests
// MUST run in declaration order and every POST is counted via postCsp().
// Posts before the burst test: legacy 1 + report-to 1 + path-trim 1 +
// batch-cap 1 + unknown/empty 3 + malformed 1 + oversized 1 = 9
// (malformed/oversized count too — the limiter runs before the parser).
// The burst therefore gets 51 more 204s before the first 429. Keep new
// POSTs above the burst test accounted for in `priorPostCount` below (it is
// tracked dynamically, so the exact assertion stays correct as long as
// tests stay in order).

process.env.VERCEL = '1';

jest.setTimeout(30000);

const http = require('http');

let server = null;
let port = null;
let warnSpy = null;
const warnLines = [];
let cspPostCount = 0;

function cspLines() {
  return warnLines.filter((line) => line.startsWith('{"event":"csp-report"'));
}

function request({ method = 'POST', path, body, contentType }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : body;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        agent: false,
        headers: {
          ...(payload !== null
            ? { 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          })
        );
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error(`request to ${path} timed out`)));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function postCsp(rawBody, contentType) {
  cspPostCount += 1;
  return request({ path: '/api/security/csp-report', body: rawBody, contentType });
}

describe('CSP report collector (real app, VERCEL=1, ephemeral port)', () => {
  beforeAll(async () => {
    // Capture console.warn before importing the app (the collector logs via
    // console.warn) so import-time warnings land in the same bucket; the
    // '{"event":"csp-report"' prefix filter isolates collector lines.
    warnSpy = jest
      .spyOn(console, 'warn')
      .mockImplementation((...args) => warnLines.push(args.map(String).join(' ')));

    // Import-time side effect: server/utils/url-router.util.js starts a
    // ref'd hourly setInterval at module load, and express-rate-limit's
    // MemoryStore starts its cleanup interval when the limiters are
    // created during import. Either would keep the Jest worker alive after
    // the suite (no --forceExit). unref() them during the import only —
    // semantics are unchanged while the test process is running anyway.
    const realSetInterval = global.setInterval;
    global.setInterval = (...args) => {
      const timer = realSetInterval(...args);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return timer;
    };
    let app;
    try {
      ({ app } = require('../index.js'));
    } finally {
      global.setInterval = realSetInterval;
    }

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    expect(port).toBeGreaterThan(0);
  }, 30000);

  afterAll(async () => {
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
      server = null;
    }
    if (warnSpy) warnSpy.mockRestore();
  });

  test('legacy csp-report shape: 204, sanitized log line only', async () => {
    const before = cspLines().length;
    const longPolicy = `default-src 'self'; ${'x'.repeat(300)}`;
    const res = await postCsp(
      JSON.stringify({
        'csp-report': {
          'document-uri': 'https://iters.live/dashboard/student.html?token=SECRET_DOC_TOKEN#frag',
          'blocked-uri': 'https://user:SECRET_PASS@evil.example/x.js?api_key=SECRET_BLOCKED#frag2',
          'violated-directive': 'script-src-elem',
          disposition: 'report',
          'original-policy': longPolicy,
          referrer: 'SECRET_REFERRER',
          'source-file': 'SECRET_SOURCE',
          sample: 'SECRET_SAMPLE',
        },
      }),
      'application/csp-report'
    );

    expect(res.status).toBe(204);
    expect(res.bodyText).toBe('');
    expect(res.headers['content-security-policy-report-only'] || '').toContain(
      '/api/security/csp-report'
    );

    const lines = cspLines().slice(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/SECRET/);
    expect(lines[0]).not.toMatch(/referrer|source-file|sample/);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.event).toBe('csp-report');
    expect(parsed.document).toBe('/dashboard/student.html'); // path only, no query/fragment
    expect(parsed.blocked).toBe('https://evil.example/x.js'); // no query/credentials/fragment
    expect(parsed.directive).toBe('script-src-elem');
    expect(parsed.disposition).toBe('report');
    expect(parsed.originalPolicy).toHaveLength(200);
    expect(Object.keys(parsed).sort()).toEqual(
      ['blocked', 'directive', 'disposition', 'document', 'event', 'originalPolicy'].sort()
    );
  });

  test('report-to batch shape: 204, csp-violation logged, other types dropped', async () => {
    const before = cspLines().length;
    const res = await postCsp(
      JSON.stringify([
        {
          type: 'csp-violation',
          body: {
            documentURL: 'https://iters.live/login?token=SECRET_DOC2',
            blockedURL: 'inline',
            effectiveDirective: 'script-src',
            disposition: 'enforce',
            originalPolicy: "default-src 'self'",
            sourceFile: 'SECRET_SOURCE2',
            sample: 'SECRET_SAMPLE2',
          },
        },
        { type: 'other-report', body: { documentURL: 'https://iters.live/SECRET_OTHER' } },
      ]),
      'application/reports+json'
    );

    expect(res.status).toBe(204);
    expect(res.bodyText).toBe('');

    const lines = cspLines().slice(before);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(/SECRET/);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.document).toBe('/login');
    expect(parsed.blocked).toBe('inline');
    expect(parsed.directive).toBe('script-src');
    expect(parsed.disposition).toBe('enforce');
    expect(parsed.originalPolicy).toBe("default-src 'self'");
  });

  test('path trimming: blocked = origin+first segment, /r/ document token dropped, normal document path kept', async () => {
    const before = cspLines().length;
    const res = await postCsp(
      JSON.stringify([
        {
          type: 'csp-violation',
          body: {
            documentURL: 'https://iters.live/r/SECRET_DOC_TOKEN/extra?token=SECRET_Q',
            blockedURL: 'https://user:SECRET_PASS@evil.example/r/SECRET_BLOCKED_TOKEN/deep/file.js?api_key=SECRET_B#frag',
            effectiveDirective: 'script-src',
          },
        },
        {
          type: 'csp-violation',
          body: {
            documentURL: 'https://iters.live/dashboard/student.html?token=SECRET_Q2',
            blockedURL: 'https://cdn.example/assets/js/vendor.js?v=SECRET_V',
            effectiveDirective: 'style-src',
          },
        },
      ]),
      'application/reports+json'
    );

    expect(res.status).toBe(204);
    const lines = cspLines().slice(before);
    expect(lines).toHaveLength(2);
    expect(lines.join('\n')).not.toMatch(/SECRET/);

    const first = JSON.parse(lines[0]);
    expect(first.document).toBe('/r'); // /r/<token>/... collapsed, token dropped
    expect(first.blocked).toBe('https://evil.example/r'); // origin + first segment only

    const second = JSON.parse(lines[1]);
    expect(second.document).toBe('/dashboard/student.html'); // page route kept whole
    expect(second.blocked).toBe('https://cdn.example/assets'); // later segments dropped
  });

  test('batch cap: a POST with >10 csp-violation reports logs at most 10 lines', async () => {
    const before = cspLines().length;
    const reports = Array.from({ length: 25 }, (_, i) => ({
      type: 'csp-violation',
      body: {
        documentURL: `https://iters.live/page-${i}`,
        blockedURL: 'inline',
        effectiveDirective: 'script-src',
      },
    }));
    const payload = JSON.stringify(reports);
    expect(Buffer.byteLength(payload)).toBeLessThan(8 * 1024);

    const res = await postCsp(payload, 'application/reports+json');
    expect(res.status).toBe(204);

    const lines = cspLines().slice(before);
    expect(lines).toHaveLength(10);
    const documents = lines.map((line) => JSON.parse(line).document);
    expect(documents).toEqual(Array.from({ length: 10 }, (_, i) => `/page-${i}`));
  });

  test('unknown shapes and allowlist-empty reports: 204, no log', async () => {
    const before = cspLines().length;

    const bare = await postCsp(JSON.stringify({ hello: 'SECRET_UNKNOWN' }), 'application/json');
    expect(bare.status).toBe(204);
    expect(bare.bodyText).toBe('');

    const otherType = await postCsp(
      JSON.stringify([{ type: 'other-report', body: {} }]),
      'application/reports+json'
    );
    expect(otherType.status).toBe(204);

    // Recognised legacy shape carrying only non-allowlisted fields.
    const emptyAllowlist = await postCsp(
      JSON.stringify({ 'csp-report': { referrer: 'SECRET_REF_ONLY', sample: 'SECRET_SAMPLE_ONLY' } }),
      'application/csp-report'
    );
    expect(emptyAllowlist.status).toBe(204);

    expect(cspLines()).toHaveLength(before);
  });

  test('malformed JSON: 400, empty body, input not echoed, nothing logged', async () => {
    const before = cspLines().length;
    const res = await postCsp('{not-json SECRET_MALFORMED', 'application/csp-report');

    expect(res.status).toBe(400);
    expect(res.bodyText).toBe('');
    expect(res.bodyText).not.toMatch(/SECRET_MALFORMED|not-json/);
    expect(cspLines()).toHaveLength(before);
  });

  test('oversized body (>8kb): 413, empty body', async () => {
    const res = await postCsp(
      JSON.stringify({ 'csp-report': { 'original-policy': 'y'.repeat(9000) } }),
      'application/json'
    );

    expect(res.status).toBe(413);
    expect(res.bodyText).toBe('');
  });

  test('rate limit: clean 204 -> 429 transition at 60/min/IP including earlier POSTs', async () => {
    const priorPostCount = cspPostCount;
    const before = cspLines().length;

    const codes = [];
    for (let i = 0; i < 70; i += 1) {
      // '{}' is an unknown shape: 204 with no log line while under the limit.
      const res = await postCsp('{}', 'application/json');
      codes.push(res.status);
    }

    const first429 = codes.indexOf(429);
    expect(first429).toBeGreaterThanOrEqual(0);
    expect(codes[codes.length - 1]).toBe(429);
    // Everything before the first 429 was accepted, everything from it on is
    // rejected — the limiter is a hard budget, not a sampler.
    expect(codes.slice(0, first429).every((c) => c === 204)).toBe(true);
    expect(codes.slice(first429).every((c) => c === 429)).toBe(true);
    // Exact accounting: 60/min budget minus the POSTs earlier tests made
    // against this same limiter instance/IP.
    expect(first429).toBe(60 - priorPostCount);
    // The burst bodies are unknown shapes (or rejected before the handler),
    // so none of them may produce a collector log line.
    expect(cspLines()).toHaveLength(before);
  }, 30000);

  test('GET /health still 200 after the collector limiter is exhausted', async () => {
    const res = await request({ method: 'GET', path: '/health' });
    expect(res.status).toBe(200);
  });
});
