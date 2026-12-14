/** @jest-environment node */

// Performance slice: static-asset cache headers, compression negotiation
// and API Cache-Control defaults in server/index.js. Contract:
// /tmp/opencode/iters-live/perf-caching.md (before/after header table).
//
// Like csp-collector-improve.test.js this boots the REAL Express app once
// (VERCEL=1 set before require, ephemeral localhost port, real HTTP),
// because the behaviour under test is middleware ordering in index.js:
// compression -> API cache-header wrappers -> static mounts -> routes.
//
// UPLOAD_DIR is redirected to a fresh temp dir BEFORE the app is required
// so the avatar static mount serves a file this suite controls (the same
// getUploadsBaseDir() resolution index.js uses at load time).
//
// What is pinned here:
//  - Brotli/gzip negotiation by compression@1.8.1 (br preferred), the 1kb
//    default threshold (245-byte JS file stays identity), incompressible
//    PNGs stay identity, ETag/304 and HEAD behave.
//  - /css /js /assets keep `public, max-age=3600` (no immutable: unhashed
//    filenames, service worker fetches JS/CSS network-first with
//    cache:no-cache so it revalidates via ETag instead).
//  - HTML stays no-store; /service-worker.js is now explicit `no-cache`.
//  - Avatar URLs (crypto.randomUUID() filenames, replaced-by-new-URL on
//    re-upload) are `public, max-age=31536000, immutable`.
//  - API Cache-Control is decided at send time by final status:
//    only exact-path GET/HEAD /api/events and /api/hostel/menu[/week]
//    anonymous 200s are `public, max-age=60`; signed-in events 200s are
//    `private, no-cache`; everything else under /api/ defaults to
//    `private, no-store` (previously: bare-prefix `public` on 401/404s
//    from /api/clubs, /api/agenda, /api/events/registrations/mine and
//    /api/eventsXYZ, and no header at all on other API responses).
//    Handler-set Cache-Control values are preserved (proven via
//    GET /api/health/ready, whose handler sets exactly `no-store`).

process.env.VERCEL = '1';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const uploadTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-cache-headers-uploads-'));
process.env.UPLOAD_DIR = uploadTmp;
fs.mkdirSync(path.join(uploadTmp, 'avatars'), { recursive: true });
const AVATAR_NAME = '123e4567-e89b-12d3-a456-426614174000.png';
fs.writeFileSync(
  path.join(uploadTmp, 'avatars', AVATAR_NAME),
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
);

jest.setTimeout(30000);

let server = null;
let port = null;
let errorSpy = null;

const BR = { 'Accept-Encoding': 'br, gzip' };
const GZ = { 'Accept-Encoding': 'gzip' };

function request({ method = 'GET', path: reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, agent: false, headers },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          bodyBytes: Buffer.concat(chunks),
        }));
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error(`request to ${reqPath} timed out`)));
    req.on('error', reject);
    req.end();
  });
}

function clientFileSize(...segments) {
  return fs.statSync(path.join(__dirname, '..', '..', 'client', ...segments)).size;
}

describe('perf: compression + static cache headers (real app, VERCEL=1)', () => {
  beforeAll(async () => {
    // Auth middleware logs a Firebase-unconfigured stack trace for the
    // deliberate invalid-token probes below; swallow it (assertions are on
    // HTTP responses, not on the log).
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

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
    if (errorSpy) errorSpy.mockRestore();
    fs.rmSync(uploadTmp, { recursive: true, force: true });
  });

  describe('compression negotiation', () => {
    test('CSS is brotli-compressed when the client accepts br', async () => {
      const res = await request({ path: '/css/site/base.css', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['cache-control']).toBe('public, max-age=3600');
      expect(res.headers.vary).toContain('Accept-Encoding');
      expect(res.bodyBytes.length).toBeGreaterThan(0);
      expect(res.bodyBytes.length).toBeLessThan(clientFileSize('css', 'site', 'base.css'));
    });

    test('CSS is gzip-compressed when the client only accepts gzip', async () => {
      const res = await request({ path: '/css/site/base.css', headers: GZ });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('gzip');
    });

    test('large JS is brotli-compressed below its on-disk size', async () => {
      const res = await request({ path: '/js/main.js', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.bodyBytes.length).toBeLessThan(clientFileSize('js', 'main.js'));
    });

    test('a JS file under the 1kb threshold stays uncompressed (documented)', async () => {
      const filePath = path.join(__dirname, '..', '..', 'client', 'js', 'prevent-empty-hash.js');
      const size = fs.statSync(filePath).size;
      expect(size).toBeLessThan(1024); // the fixture this assertion is about
      const res = await request({ path: '/js/prevent-empty-hash.js', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['content-length']).toBe(String(size));
      expect(res.bodyBytes.length).toBe(size);
    });

    test('PNG assets are not compression-transformed but keep the static cache header', async () => {
      const res = await request({ path: '/assets/icon.png', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('public, max-age=3600');
    });

    test('conditional GET revalidates with 304 after max-age expiry headers', async () => {
      const first = await request({ path: '/css/site/base.css', headers: BR });
      expect(first.status).toBe(200);
      expect(first.headers.etag).toBeTruthy();

      const second = await request({
        path: '/css/site/base.css',
        headers: { ...BR, 'If-None-Match': first.headers.etag },
      });
      expect(second.status).toBe(304);
      expect(second.headers['cache-control']).toBe('public, max-age=3600');
      expect(second.bodyBytes.length).toBe(0);
    });

    test('HEAD reports the uncompressed length and no Content-Encoding', async () => {
      const res = await request({ method: 'HEAD', path: '/js/main.js', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['content-length']).toBe(String(clientFileSize('js', 'main.js')));
    });
  });

  describe('HTML, service worker and manifest', () => {
    test('HTML stays no-store and is still brotli-compressed', async () => {
      const res = await request({ path: '/', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBe('br');
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.headers['cache-control']).toContain('no-cache');
    });

    test('service-worker.js is explicit no-cache (was sendFile default public, max-age=0)', async () => {
      const res = await request({ path: '/service-worker.js', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-cache');
    });

    test('manifest.json keeps revalidate-always sendFile defaults', async () => {
      const res = await request({ path: '/manifest.json', headers: BR });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=0');
    });
  });

  describe('avatar static mounts', () => {
    test('canonical avatar URL is long-lived immutable (UUID filenames)', async () => {
      const res = await request({ path: `/static/uploads/avatars/${AVATAR_NAME}` });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    });

    test('legacy /uploads/avatars alias carries the same header', async () => {
      const res = await request({ path: `/uploads/avatars/${AVATAR_NAME}` });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    });
  });

  describe('API Cache-Control: verified public candidates', () => {
    test('GET /api/events anonymous 200 is public for 60s, varying on Authorization', async () => {
      const res = await request({ path: '/api/events' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      expect(res.headers.vary).toContain('Authorization');
    });

    test('GET /api/events/ (trailing slash, same route) is public too', async () => {
      const res = await request({ path: '/api/events/' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
    });

    test('HEAD /api/events anonymous is public like GET', async () => {
      const res = await request({ method: 'HEAD', path: '/api/events' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
    });

    test('GET /api/events with Authorization is never public (personalised registration state)', async () => {
      const res = await request({ path: '/api/events', headers: { Authorization: 'Bearer x' } });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-cache');
      expect(res.headers['cache-control']).not.toContain('public');
    });

    test('GET /api/hostel/menu and /menu/week anonymous 200s are public', async () => {
      for (const p of ['/api/hostel/menu?date=2026-01-01', '/api/hostel/menu/week']) {
        const res = await request({ path: p });
        expect(res.status).toBe(200);
        expect(res.headers['cache-control']).toBe('public, max-age=60');
      }
    });

    test('GET /api/hostel/menu with Authorization is not public', async () => {
      const res = await request({
        path: '/api/hostel/menu?date=2026-01-01',
        headers: { Authorization: 'Bearer x' },
      });
      expect([200, 401]).toContain(res.status);
      expect(res.headers['cache-control']).not.toContain('public');
    });
  });

  describe('API Cache-Control: no-store default and prefix regressions', () => {
    test('auth-required /api/agenda anonymous 401 is no-store, not public', async () => {
      const res = await request({ path: '/api/agenda' });
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('auth-required /api/clubs anonymous 401 is no-store, not public', async () => {
      const res = await request({ path: '/api/clubs' });
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('auth subpath /api/events/registrations/mine is not caught by the events prefix', async () => {
      const res = await request({ path: '/api/events/registrations/mine' });
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('bare-prefix lookalikes (/api/eventsXYZ, /api/hostel/menuXYZ, /api/agendaXYZ) get no-store 404s', async () => {
      for (const p of ['/api/eventsXYZ', '/api/hostel/menuXYZ', '/api/agendaXYZ']) {
        const res = await request({ path: p });
        expect(res.status).toBe(404);
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    });

    test('unknown API routes and anonymous auth failures now carry an explicit no-store', async () => {
      const unknown = await request({ path: '/api/unknown-xyz' });
      expect(unknown.status).toBe(404);
      expect(unknown.headers['cache-control']).toBe('private, no-store');

      const me = await request({ path: '/api/users/me' });
      expect(me.status).toBe(401);
      expect(me.headers['cache-control']).toBe('private, no-store');
    });

    test('admin-gated departments list is never public', async () => {
      const res = await request({ path: '/api/admin/departments' });
      expect(res.status).toBe(401);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('forum questions (optionalAuth, personalises upvote state) defaults to no-store', async () => {
      const res = await request({ path: '/api/forum/questions' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('private, no-store');
    });

    test('handler-set Cache-Control wins over the default (GET /api/health/ready)', async () => {
      const res = await request({ path: '/api/health/ready' });
      expect([200, 503]).toContain(res.status);
      // health.routes sets exactly `no-store`; the index.js default is
      // `private, no-store`, so an exact match proves preservation.
      expect(res.headers['cache-control']).toBe('no-store');
    });

    test('top-level GET /health keeps its existing no-store header', async () => {
      const res = await request({ path: '/health' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
    });
  });
});
