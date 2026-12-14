/**
 * Portal Scraper Service Tests
 * Tests for retry logic, availability checks, and error handling
 */

// Mock axios and dependencies before importing the scraper
jest.mock('axios');
jest.mock('axios-cookiejar-support', () => ({
    wrapper: (client) => client
}));
jest.mock('tough-cookie', () => ({
    CookieJar: jest.fn().mockImplementation(() => ({}))
}));
// v6-shaped worker: createWorker('eng', undefined, opts) already loads and
// initializes 'eng', so a v6 worker exposes neither loadLanguage nor
// initialize (the service feature-detects those legacy steps). The service
// captures this module at require-time via
// require(process.env.TESSERACT_MODULE || 'tesseract.js'), so jest.mock is
// the injection seam - there is no constructor/module injection point.
jest.mock('tesseract.js', () => ({
    createWorker: jest.fn().mockResolvedValue({
        setParameters: jest.fn().mockResolvedValue(undefined),
        recognize: jest.fn().mockResolvedValue({
            data: { text: 'ABC123' }
        }),
        terminate: jest.fn().mockResolvedValue(undefined)
    })
}));
jest.mock('sharp', () => {
    return jest.fn().mockReturnValue({
        greyscale: jest.fn().mockReturnThis(),
        normalize: jest.fn().mockReturnThis(),
        threshold: jest.fn().mockReturnThis(),
        sharpen: jest.fn().mockReturnThis(),
        toBuffer: jest.fn().mockResolvedValue(Buffer.from('test'))
    });
});

const axios = require('axios');
const { createScraper, CaptchaSolver, STATUS_SUCCESS, STATUS_AUTH_FAILED, STATUS_SCRAPE_ERROR, STATUS_PORTAL_UNREACHABLE } = require('../server/services/portal-scraper.service');

describe('Portal Scraper Service', () => {
    let scraper;
    
    beforeEach(() => {
        jest.clearAllMocks();
        // Mock axios.create BEFORE creating the scraper so this.client.get/post === axios.get/post
        axios.create = jest.fn().mockReturnValue({
            get: axios.get,
            post: axios.post
        });
        scraper = createScraper();
    });
    
    afterEach(async () => {
        if (scraper) {
            await scraper.cleanup();
        }
    });
    
    describe('checkPortalReachability', () => {
        it('should return reachable true when portal responds with 200', async () => {
            axios.get.mockResolvedValueOnce({ status: 200 });
            
            const result = await scraper.checkPortalReachability();
            
            expect(result.reachable).toBe(true);
            expect(result.statusCode).toBe(200);
            expect(result.error).toBeNull();
        });
        
        it('should return reachable true when portal responds with 302', async () => {
            axios.get.mockResolvedValueOnce({ status: 302 });
            
            const result = await scraper.checkPortalReachability();
            
            expect(result.reachable).toBe(true);
            expect(result.statusCode).toBe(302);
            expect(result.error).toBeNull();
        });
        
        it('should return reachable false when portal is unreachable', async () => {
            const error = new Error('ENOTFOUND');
            error.code = 'ENOTFOUND';
            axios.get.mockRejectedValueOnce(error);
            
            const result = await scraper.checkPortalReachability();
            
            expect(result.reachable).toBe(false);
            expect(result.statusCode).toBeNull();
            expect(result.error).toBe('ENOTFOUND');
        });
    });
    
    describe('scrape - retry logic', () => {
        it('should succeed on first attempt when portal is reachable', async () => {
            // Mock reachability check
            axios.get.mockResolvedValueOnce({ status: 200 });
            
            // Mock CAPTCHA image
            axios.get.mockResolvedValueOnce({ 
                status: 200, 
                data: Buffer.from('captcha-image') 
            });
            
            // Mock login
            axios.post.mockResolvedValueOnce({ 
                status: 200, 
                data: { success: true, token: 'test-token' } 
            });
            
            // Mock data fetches (5 endpoints)
            for (let i = 0; i < 5; i++) {
                axios.get.mockResolvedValueOnce({ 
                    status: 200, 
                    data: {} 
                });
            }
            
            const result = await scraper.scrape('TEST123', 'password');
            
            expect(result.status).toBe(STATUS_SUCCESS);
            expect(result.data).toBeDefined();
            expect(result.data.profile).toBeDefined();
        });
        
        it('should retry 3 times when portal is unreachable', async () => {
            const error = new Error('ENOTFOUND');
            error.code = 'ENOTFOUND';
            
            // All 3 reachability checks fail
            axios.get.mockRejectedValue(error);
            
            const result = await scraper.scrape('TEST123', 'password');
            
            expect(result.status).toBe(STATUS_PORTAL_UNREACHABLE);
            expect(result.message).toContain('Cannot fetch data from college website after 3 attempts');
            expect(result.failureReasons).toHaveLength(3);
            expect(result.failureReasons[0]).toContain('Attempt 1');
            expect(result.failureReasons[1]).toContain('Attempt 2');
            expect(result.failureReasons[2]).toContain('Attempt 3');
        });
        
        it('should not retry on authentication failure', async () => {
            // Portal is reachable
            axios.get.mockResolvedValueOnce({ status: 200 });
            
            // CAPTCHA solved
            axios.get.mockResolvedValueOnce({ 
                status: 200, 
                data: Buffer.from('captcha-image') 
            });
            
            // Login fails with 401
            axios.post.mockResolvedValueOnce({ 
                status: 401, 
                data: { error: 'Invalid credentials' } 
            });
            
            const result = await scraper.scrape('TEST123', 'wrongpassword');
            
            expect(result.status).toBe(STATUS_AUTH_FAILED);
            expect(result.failureReasons).toHaveLength(1);
        });
        
        it('should apply incremental delays between retries', async () => {
            const error = new Error('ECONNREFUSED');
            error.code = 'ECONNREFUSED';
            axios.get.mockRejectedValue(error);
            
            const startTime = Date.now();
            await scraper.scrape('TEST123', 'password');
            const duration = Date.now() - startTime;
            
            // Should have delays: 500ms + 1000ms = 1500ms minimum
            // Allow some margin for processing time
            expect(duration).toBeGreaterThanOrEqual(1400);
            expect(duration).toBeLessThan(3000);
        });
        
        it('should return error status after all retries exhausted', async () => {
            // Portal reachable but CAPTCHA always fails (returns non-200)
            // Each scrape attempt: 1 reachability GET (200) + 3 CAPTCHA GETs (500)
            axios.get
                .mockResolvedValueOnce({ status: 200 })   // attempt 1 reachability
                .mockResolvedValueOnce({ status: 500 })    // attempt 1 captcha 1
                .mockResolvedValueOnce({ status: 500 })    // attempt 1 captcha 2
                .mockResolvedValueOnce({ status: 500 })    // attempt 1 captcha 3
                .mockResolvedValueOnce({ status: 200 })    // attempt 2 reachability
                .mockResolvedValueOnce({ status: 500 })    // attempt 2 captcha 1
                .mockResolvedValueOnce({ status: 500 })    // attempt 2 captcha 2
                .mockResolvedValueOnce({ status: 500 })    // attempt 2 captcha 3
                .mockResolvedValueOnce({ status: 200 })    // attempt 3 reachability
                .mockResolvedValueOnce({ status: 500 })    // attempt 3 captcha 1
                .mockResolvedValueOnce({ status: 500 })    // attempt 3 captcha 2
                .mockResolvedValueOnce({ status: 500 });   // attempt 3 captcha 3
            
            const result = await scraper.scrape('TEST123', 'password');
            
            expect(result.status).toBe(STATUS_SCRAPE_ERROR);
            expect(result.message).toContain('after 3 attempts');
            expect(result.failureReasons).toHaveLength(3);
        });
    });
    
    describe('response format standardization', () => {
        it('should return standardized success response', async () => {
            // Mock successful flow with correct call sequence
            axios.get
                .mockResolvedValueOnce({ status: 200 })                              // reachability check
                .mockResolvedValueOnce({ status: 200, data: Buffer.from('captcha') }) // CAPTCHA image
                .mockResolvedValue({ status: 200, data: {} });                        // data fetches
            axios.post.mockResolvedValueOnce({ 
                status: 200, 
                data: { success: true, token: 'test-token' } 
            });
            
            const result = await scraper.scrape('TEST123', 'password');
            
            expect(result).toHaveProperty('status');
            expect(result.status).toBe(STATUS_SUCCESS);
            expect(result).toHaveProperty('data');
            expect(result.data).toHaveProperty('profile');
            expect(result.data).toHaveProperty('attendance');
            expect(result.data).toHaveProperty('marks');
        });
        
        it('should return standardized error response', async () => {
            const error = new Error('Network error');
            axios.get.mockRejectedValue(error);
            
            const result = await scraper.scrape('TEST123', 'password');
            
            expect(result).toHaveProperty('status');
            expect(result).toHaveProperty('message');
            expect(result).toHaveProperty('failureReasons');
            expect(Array.isArray(result.failureReasons)).toBe(true);
        });
    });
    
    describe('sleep utility', () => {
        it('should wait for specified milliseconds', async () => {
            const startTime = Date.now();
            await scraper.sleep(100);
            const duration = Date.now() - startTime;

            expect(duration).toBeGreaterThanOrEqual(95);
            expect(duration).toBeLessThan(150);
        });
    });
});

// CaptchaSolver in server/services/portal-scraper.service.js against a
// tesseract.js v6-shaped worker. Injection seam: the service does
//   let Tesseract = null;
//   try { Tesseract = require(process.env.TESSERACT_MODULE || 'tesseract.js'); } catch {}
// at module load, so jest.mock('tesseract.js') above is the seam (no
// constructor injection, and the service is not edited for these tests).
// Timeout seam: none - CAPTCHA_RECOGNIZE_TIMEOUT_MS (15000) is a
// module-private const, not exported and not env-configurable, so the
// timeout test drives it with fake timers. On timeout solve() does not
// throw: it catches, terminates the wedged worker via cleanup(), and
// returns null.
describe('CaptchaSolver (tesseract.js v6)', () => {
    const WHITELIST = {
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
    };
    const FAKE_IMAGE = Buffer.from('fake-captcha-image');

    // Fresh v6-shaped worker per test: no loadLanguage / initialize.
    const makeV6Worker = (text = 'ABC123') => ({
        setParameters: jest.fn().mockResolvedValue(undefined),
        recognize: jest.fn().mockResolvedValue({ data: { text } }),
        terminate: jest.fn().mockResolvedValue(undefined),
    });

    let Tesseract;
    let solver;
    let worker;
    let savedNodeEnv;

    const flushMicrotasks = async (times = 20) => {
        for (let i = 0; i < times; i++) {
            await Promise.resolve();
        }
    };

    const loggedText = () => [console.log, console.warn, console.error]
        .flatMap((spy) => spy.mock.calls)
        .map((args) => args.map((a) => String(a)).join(' '))
        .join('\n');

    beforeEach(() => {
        savedNodeEnv = process.env.NODE_ENV;
        process.env.NODE_ENV = 'test'; // non-development: workerOptions must be {}
        jest.spyOn(console, 'log').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(console, 'error').mockImplementation(() => {});
        Tesseract = require('tesseract.js');
        worker = makeV6Worker();
        Tesseract.createWorker.mockReset();
        Tesseract.createWorker.mockResolvedValue(worker);
        solver = new CaptchaSolver();
    });

    afterEach(async () => {
        jest.useRealTimers();
        if (savedNodeEnv === undefined) {
            delete process.env.NODE_ENV;
        } else {
            process.env.NODE_ENV = savedNodeEnv;
        }
        if (solver) {
            try { await solver.cleanup(); } catch (e) { /* ignore */ }
        }
        jest.restoreAllMocks();
    });

    it('initialize() calls createWorker(\'eng\', undefined, {}) outside development and applies the whitelist', async () => {
        expect(worker.loadLanguage).toBeUndefined();
        expect(worker.initialize).toBeUndefined();

        await solver.initialize();

        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);
        expect(Tesseract.createWorker).toHaveBeenCalledWith('eng', undefined, {});
        // v6 crashes if logger is present-but-undefined outside development,
        // so the key must be absent entirely, not merely undefined.
        expect(Tesseract.createWorker.mock.calls[0][2]).not.toHaveProperty('logger');
        expect(worker.setParameters).toHaveBeenCalledTimes(1);
        expect(worker.setParameters).toHaveBeenCalledWith(WHITELIST);
        expect(solver.worker).toBe(worker);
    });

    it('initialize() passes a { logger } function as third argument in development', async () => {
        process.env.NODE_ENV = 'development';

        await solver.initialize();

        expect(Tesseract.createWorker).toHaveBeenCalledWith(
            'eng',
            undefined,
            expect.objectContaining({ logger: expect.any(Function) })
        );
        const options = Tesseract.createWorker.mock.calls[0][2];
        expect(Object.keys(options)).toEqual(['logger']);
        expect(() => options.logger({ status: 'loading language', progress: 0.25 })).not.toThrow();
        expect(console.log).toHaveBeenCalledWith('[Tesseract]', 'loading language', 0.25);
    });

    it('initialize() still drives legacy loadLanguage/initialize steps when a worker exposes them', async () => {
        const legacyWorker = {
            ...makeV6Worker(),
            loadLanguage: jest.fn().mockResolvedValue(undefined),
            initialize: jest.fn().mockResolvedValue(undefined),
        };
        Tesseract.createWorker.mockResolvedValue(legacyWorker);

        await solver.initialize();

        expect(legacyWorker.loadLanguage).toHaveBeenCalledWith('eng');
        expect(legacyWorker.initialize).toHaveBeenCalledWith('eng');
        expect(legacyWorker.setParameters).toHaveBeenCalledWith(WHITELIST);
        expect(solver.worker).toBe(legacyWorker);
    });

    it('initialize() is de-duped sequentially: second call reuses the existing worker', async () => {
        await solver.initialize();
        await solver.initialize();
        await solver.initialize();

        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);
        expect(worker.setParameters).toHaveBeenCalledTimes(1);
        expect(solver.worker).toBe(worker);
    });

    it('initialize() is de-duped concurrently: overlapping calls share one createWorker', async () => {
        let resolveCreateWorker;
        Tesseract.createWorker.mockImplementation(() => new Promise((resolve) => {
            resolveCreateWorker = () => resolve(worker);
        }));

        const first = solver.initialize();
        const second = solver.initialize();
        const third = solver.initialize();

        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);
        resolveCreateWorker();
        await Promise.all([first, second, third]);

        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);
        expect(solver.worker).toBe(worker);
    });

    it('cleanup() terminates the worker and a later initialize() creates a fresh one', async () => {
        await solver.initialize();
        await solver.cleanup();

        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(solver.worker).toBeNull();

        await solver.initialize();
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
        expect(solver.worker).toBe(worker);
    });

    it.each([
        ['strips surrounding whitespace and newlines', '  AbC123 \n\t', 'AbC123'],
        ['strips punctuation, underscores and spaces between characters', ' A-b_C!1@2#3 ', 'AbC123'],
        ['accepts exactly 4 characters (minimum)', 'a1B2', 'a1B2'],
        ['accepts exactly 32 characters (maximum)', 'A'.repeat(32), 'A'.repeat(32)],
    ])('solve() %s and lazily initializes the worker', async (_label, ocrText, expected) => {
        worker.recognize.mockResolvedValue({ data: { text: ocrText } });

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBe(expected);
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);
        expect(worker.recognize).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['empty OCR output', ''],
        ['whitespace/punctuation garbage only', '  !!! --- \n'],
        ['only 3 characters (below minimum 4)', 'ab1'],
        ['33 characters (above maximum 32)', 'A'.repeat(33)],
    ])('solve() rejects %s with null', async (_label, ocrText) => {
        worker.recognize.mockResolvedValue({ data: { text: ocrText } });

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();
    });

    it('solve() returns null when recognize yields no data/text', async () => {
        worker.recognize.mockResolvedValueOnce({}).mockResolvedValueOnce(null);

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();
        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();
    });

    it('solve() returns null for non-buffer/empty/oversized images without creating a worker or calling recognize', async () => {
        await expect(solver.solve('not-a-buffer')).resolves.toBeNull();
        await expect(solver.solve(null)).resolves.toBeNull();
        await expect(solver.solve(Buffer.alloc(0))).resolves.toBeNull();
        await expect(solver.solve(Buffer.alloc(2 * 1024 * 1024 + 1))).resolves.toBeNull();

        expect(Tesseract.createWorker).not.toHaveBeenCalled();
        expect(worker.recognize).not.toHaveBeenCalled();
    });

    it('solve() returns null (does not throw) and terminates the worker when recognize exceeds the 15s timeout', async () => {
        await solver.initialize();
        worker.recognize.mockImplementation(() => new Promise(() => { /* never settles */ }));

        jest.useFakeTimers();
        try {
            const solvePromise = solver.solve(FAKE_IMAGE);
            // Let initialize/preprocess microtasks run so the 15s timer is armed.
            await flushMicrotasks();
            await jest.advanceTimersByTimeAsync(0);
            await flushMicrotasks();
            expect(worker.recognize).toHaveBeenCalledTimes(1);

            await jest.advanceTimersByTimeAsync(14999);
            expect(worker.terminate).not.toHaveBeenCalled();

            await jest.advanceTimersByTimeAsync(1);
            await flushMicrotasks();

            await expect(solvePromise).resolves.toBeNull();
            expect(worker.terminate).toHaveBeenCalledTimes(1);
            expect(solver.worker).toBeNull();
        } finally {
            jest.useRealTimers();
        }
    });

    it('solve() returns null without terminating the worker on a non-timeout recognize error', async () => {
        await solver.initialize();
        worker.recognize.mockRejectedValue(new Error('worker exploded'));

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();
        expect(worker.terminate).not.toHaveBeenCalled();
        expect(solver.worker).toBe(worker);
    });

    it('solve() logs only the OCR length on success, never the CAPTCHA text', async () => {
        const secret = 'S3cr3t99XY'; // 10 chars
        await solver.initialize();
        jest.clearAllMocks();
        worker.recognize.mockResolvedValue({ data: { text: ` ${secret} ` } });

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBe(secret);

        const logs = loggedText();
        expect(logs).toContain('length 10');
        expect(logs).not.toContain(secret);
    });

    it('solve() logs only the OCR length on rejection (>32), never the OCR text', async () => {
        const overlong = 'S3cr3t99' + 'A'.repeat(25); // 33 chars
        await solver.initialize();
        jest.clearAllMocks();
        worker.recognize.mockResolvedValue({ data: { text: overlong } });

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();

        const logs = loggedText();
        expect(logs).toContain('length 33');
        expect(logs).not.toContain(overlong);
    });

    it('initialize() failure leaves worker null, does not throw, and is not cached (solve retries creation)', async () => {
        Tesseract.createWorker.mockRejectedValue(new Error('eng data unavailable'));

        await expect(solver.initialize()).resolves.not.toThrow();
        expect(solver.worker).toBeNull();

        await expect(solver.solve(FAKE_IMAGE)).resolves.toBeNull();
        expect(solver.worker).toBeNull();
        // One attempt from initialize(), one retry from solve(): failure is not de-duped/cached.
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
        expect(worker.recognize).not.toHaveBeenCalled();
    });

    it('initialize() terminates a created worker when setParameters fails', async () => {
        worker.setParameters.mockRejectedValue(new Error('bad params'));

        await solver.initialize();

        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(solver.worker).toBeNull();
    });

    it('initialize() createWorker timeout attaches orphan cleanup: a late-resolving worker is terminated and never adopted', async () => {
        const lateWorker = makeV6Worker();
        let resolveCreateWorker;
        Tesseract.createWorker.mockImplementation(() => new Promise((resolve) => {
            resolveCreateWorker = () => resolve(lateWorker);
        }));

        jest.useFakeTimers();
        try {
            const initPromise = solver.initialize();
            await flushMicrotasks();
            expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);

            await jest.advanceTimersByTimeAsync(29999);
            await flushMicrotasks();
            expect(lateWorker.terminate).not.toHaveBeenCalled();
            expect(solver.worker).toBeNull();

            await jest.advanceTimersByTimeAsync(1);
            await expect(initPromise).resolves.toBeUndefined();
            expect(solver.worker).toBeNull();
            // createWorker still pending at timeout: nothing to terminate yet.
            expect(lateWorker.terminate).not.toHaveBeenCalled();

            resolveCreateWorker();
            await flushMicrotasks();

            // The late worker is terminated immediately, never adopted.
            expect(lateWorker.terminate).toHaveBeenCalledTimes(1);
            expect(lateWorker.setParameters).not.toHaveBeenCalled();
            expect(solver.worker).toBeNull();
        } finally {
            jest.useRealTimers();
        }
    });

    it('cleanup() during pending initialization terminates the abandoned worker and does not resurrect it; a later initialize() creates a fresh worker', async () => {
        let resolveCreateWorker;
        Tesseract.createWorker.mockImplementation(() => new Promise((resolve) => {
            resolveCreateWorker = () => resolve(worker);
        }));

        const initPromise = solver.initialize();
        const duplicatePromise = solver.initialize();
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);

        // Cleanup returns promptly even though createWorker is still pending.
        await solver.cleanup();
        expect(solver.worker).toBeNull();

        resolveCreateWorker();
        await expect(initPromise).resolves.toBeUndefined();
        await expect(duplicatePromise).resolves.toBeUndefined();
        await flushMicrotasks();

        expect(solver.worker).toBeNull();
        expect(worker.terminate).toHaveBeenCalledTimes(1);
        expect(worker.setParameters).not.toHaveBeenCalled();

        const freshWorker = makeV6Worker();
        Tesseract.createWorker.mockResolvedValue(freshWorker);
        await solver.initialize();
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
        expect(solver.worker).toBe(freshWorker);
    });

    it('initialize() started after cleanup during a pending init is not clobbered when the abandoned createWorker later resolves', async () => {
        const abandonedWorker = makeV6Worker();
        const freshWorker = makeV6Worker();
        let resolveAbandoned;
        Tesseract.createWorker
            .mockImplementationOnce(() => new Promise((resolve) => {
                resolveAbandoned = () => resolve(abandonedWorker);
            }))
            .mockResolvedValueOnce(freshWorker);

        const abandonedInit = solver.initialize();
        await solver.cleanup();

        const freshInit = solver.initialize();
        await freshInit;
        expect(solver.worker).toBe(freshWorker);

        resolveAbandoned();
        await expect(abandonedInit).resolves.toBeUndefined();
        await flushMicrotasks();

        expect(abandonedWorker.terminate).toHaveBeenCalledTimes(1);
        expect(abandonedWorker.setParameters).not.toHaveBeenCalled();
        expect(freshWorker.terminate).not.toHaveBeenCalled();
        expect(solver.worker).toBe(freshWorker);
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
    });

    it('cleanup() returns within the terminate bound when terminate() hangs, nulls the worker first, and reuse-after-cleanup creates a fresh worker', async () => {
        await solver.initialize();
        expect(solver.worker).toBe(worker);
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(1);

        worker.terminate.mockImplementation(() => new Promise(() => { /* never settles */ }));

        jest.useFakeTimers();
        try {
            let cleanupResolved = false;
            const cleanupPromise = solver.cleanup().then(() => { cleanupResolved = true; });

            // Nulled before the hanging terminate settles: never reused.
            expect(solver.worker).toBeNull();
            expect(worker.terminate).toHaveBeenCalledTimes(1);

            await flushMicrotasks();
            expect(cleanupResolved).toBe(false);

            await jest.advanceTimersByTimeAsync(1999);
            await flushMicrotasks();
            expect(cleanupResolved).toBe(false);

            await jest.advanceTimersByTimeAsync(1);
            await cleanupPromise;
            expect(cleanupResolved).toBe(true);
            expect(solver.worker).toBeNull();
            expect(worker.terminate).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }

        const freshWorker = makeV6Worker();
        Tesseract.createWorker.mockResolvedValue(freshWorker);
        await solver.initialize();
        expect(Tesseract.createWorker).toHaveBeenCalledTimes(2);
        expect(solver.worker).toBe(freshWorker);
        expect(freshWorker.setParameters).toHaveBeenCalledTimes(1);
        expect(freshWorker.terminate).not.toHaveBeenCalled();
    });

    it('initialize() returns within the terminate bound when terminate() hangs on the init-failure path', async () => {
        worker.setParameters.mockRejectedValue(new Error('bad params'));
        worker.terminate.mockImplementation(() => new Promise(() => { /* never settles */ }));

        jest.useFakeTimers();
        try {
            let initResolved = false;
            const initPromise = solver.initialize().then(() => { initResolved = true; });

            await flushMicrotasks(30);
            await jest.advanceTimersByTimeAsync(0);
            await flushMicrotasks(30);
            expect(worker.terminate).toHaveBeenCalledTimes(1);
            expect(initResolved).toBe(false);

            await jest.advanceTimersByTimeAsync(1999);
            await flushMicrotasks();
            expect(initResolved).toBe(false);

            await jest.advanceTimersByTimeAsync(1);
            await flushMicrotasks();
            await initPromise;
            expect(initResolved).toBe(true);
            expect(solver.worker).toBeNull();
            expect(worker.terminate).toHaveBeenCalledTimes(1);
        } finally {
            jest.useRealTimers();
        }
    });
});
