/**
 * Portal Scraper Service - Axios/HTTP Implementation
 * 
 * Features:
 * - HTTP-based scraping using axios
 * - CAPTCHA solving using Tesseract.js OCR
 * - Session cookie management with tough-cookie
 * - Comprehensive data extraction from SOA portal API
 * 
 * This implementation uses direct HTTP requests instead of Puppeteer
 * for better performance and lower memory usage.
 */

const axios = require('axios');
// OCR is optional: loaded through a non-static require so serverless bundlers
// (which cannot run a browser anyway) can exclude the ~30MB tesseract stack.
let Tesseract = null;
try {
    Tesseract = require(process.env.TESSERACT_MODULE || 'tesseract.js');
} catch (error) {
    console.warn('[Portal Scraper] tesseract.js not available - CAPTCHA OCR disabled');
}
const sharp = require('sharp');
const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');

// Status constants
const STATUS_SUCCESS = 'SUCCESS';
const STATUS_AUTH_FAILED = 'AUTH_FAILED';
const STATUS_SCRAPE_ERROR = 'SCRAPE_ERROR';
const STATUS_PORTAL_UNREACHABLE = 'PORTAL_UNREACHABLE';

// Portal configuration
const PORTAL_BASE_URL = process.env.PORTAL_URL || 'https://soaportals.com';
const API_BASE_URL = `${PORTAL_BASE_URL}/api`;
const TIMEOUT = 30000; // 30 seconds
const CAPTCHA_MAX_ATTEMPTS = 3;
const MIN_CAPTCHA_LENGTH = 4;
// Generous upper bounds (real portal CAPTCHAs are a handful of characters /
// a few KB) that reject OCR run-on garbage and oversized portal responses
// instead of feeding them to sharp/Tesseract or the portal login form.
const MAX_CAPTCHA_LENGTH = 32;
const MAX_CAPTCHA_IMAGE_BYTES = 2 * 1024 * 1024;
const CAPTCHA_INIT_TIMEOUT_MS = 30000;
const CAPTCHA_RECOGNIZE_TIMEOUT_MS = 15000;
const CAPTCHA_TERMINATE_TIMEOUT_MS = 2000;

// Bound a Tesseract operation so a stuck worker thread cannot pin a scrape
// attempt (and its caller-side login retry loop) forever. Callers terminate
// the worker on a recognize/parameter timeout where a handle exists.
function withCaptchaTimeout(promise, timeoutMs, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`[CAPTCHA] ${label} timed out after ${timeoutMs}ms`)),
            timeoutMs
        );
    });
    return Promise.race([Promise.resolve(promise), timeout])
        .finally(() => clearTimeout(timer));
}

// Terminate a worker with a hard bound: past the deadline the terminate
// promise is left fire-and-forget (its late rejection is swallowed here).
async function terminateWorkerBounded(worker) {
    if (!worker || typeof worker.terminate !== 'function') {
        return;
    }
    let terminatePromise;
    try {
        terminatePromise = Promise.resolve(worker.terminate());
    } catch (e) {
        return;
    }
    terminatePromise.catch(() => {});
    let timer = null;
    const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, CAPTCHA_TERMINATE_TIMEOUT_MS);
    });
    try {
        await Promise.race([terminatePromise, timeout]);
    } catch (e) {
        // ignore terminate errors
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

// Retry configuration
const MAX_RETRY_ATTEMPTS = 3;
const RETRY_DELAYS = [500, 1000, 2000]; // Incremental delays in milliseconds (0.5s, 1s, 2s)

/**
 * CAPTCHA Solver using Tesseract.js
 */
class CaptchaSolver {
    constructor() {
        this.worker = null;
        this._initPromise = null;
        this._pendingCreatePromise = null;
        // Bumped by cleanup() and by each new init attempt: an init whose
        // generation no longer matches has been superseded and must not
        // assign this.worker (no resurrection after cleanup).
        this._initGeneration = 0;
    }

    /**
     * Initialize Tesseract worker
     */
    async initialize() {
        if (this.worker) {
            return;
        }
        if (this._initPromise) {
            return this._initPromise;
        }
        if (!Tesseract || typeof Tesseract.createWorker !== 'function') {
            console.warn('[CAPTCHA] Tesseract module unavailable - CAPTCHA OCR disabled');
            return null;
        }

        const generation = ++this._initGeneration;
        const isCurrent = () => generation === this._initGeneration;

        const initPromise = (async () => {
            let worker = null;
            let createPromise = null;
            let createSettled = false;
            let orphanCleanupAttached = false;
            // If createWorker is still pending when we give up (timeout), the
            // local `worker` never gets assigned, so terminate the late
            // worker as soon as it resolves instead of orphaning the thread.
            const attachOrphanCleanup = () => {
                if (!createPromise || orphanCleanupAttached) {
                    return;
                }
                orphanCleanupAttached = true;
                createPromise.then((lateWorker) => {
                    void terminateWorkerBounded(lateWorker);
                }, () => { /* createWorker failed: no worker to terminate */ });
            };
            // Superseded by cleanup()/a newer init while awaiting a step:
            // terminate this attempt's worker and bail without assigning it.
            const abandonIfSuperseded = async () => {
                if (isCurrent()) {
                    return false;
                }
                const orphan = worker;
                worker = null;
                await terminateWorkerBounded(orphan);
                return true;
            };
            try {
                const isDevelopment = process.env.NODE_ENV === 'development';
                // tesseract.js >= 5: createWorker(langs, oem, options) already
                // loads and initializes 'eng'. The old call passed {logger} as
                // `langs`, which crashes v6 outright (DataCloneError in dev,
                // "langsArr.map is not a function" in prod) instead of
                // rejecting - verified against the installed 6.0.1.
                // NOTE: omit `logger` entirely outside development - v6 calls
                // options.logger(...) on progress messages and crashes the
                // process when the key is present but undefined (verified).
                const workerOptions = isDevelopment
                    ? { logger: (m => console.log('[Tesseract]', m.status, m.progress)) }
                    : {};
                try {
                    createPromise = Promise.resolve(Tesseract.createWorker('eng', undefined, workerOptions));
                } catch (syncError) {
                    createPromise = Promise.reject(syncError);
                }
                this._pendingCreatePromise = createPromise;
                worker = await withCaptchaTimeout(
                    createPromise,
                    CAPTCHA_INIT_TIMEOUT_MS,
                    'worker initialization'
                );
                createSettled = true;
                if (this._pendingCreatePromise === createPromise) {
                    this._pendingCreatePromise = null;
                }
                if (await abandonIfSuperseded()) {
                    return;
                }
                // Legacy workers (and test doubles) expose explicit steps;
                // v6 workers expose neither loadLanguage nor initialize.
                if (typeof worker.loadLanguage === 'function') {
                    await withCaptchaTimeout(worker.loadLanguage('eng'), CAPTCHA_INIT_TIMEOUT_MS, 'language load');
                    if (await abandonIfSuperseded()) {
                        return;
                    }
                }
                if (typeof worker.initialize === 'function') {
                    await withCaptchaTimeout(worker.initialize('eng'), CAPTCHA_INIT_TIMEOUT_MS, 'worker initialize');
                    if (await abandonIfSuperseded()) {
                        return;
                    }
                }
                await withCaptchaTimeout(
                    worker.setParameters({
                        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
                    }),
                    CAPTCHA_INIT_TIMEOUT_MS,
                    'worker parameters'
                );
                if (await abandonIfSuperseded()) {
                    return;
                }
                this.worker = worker;
                worker = null; // ownership transferred to this.worker
                console.log('[CAPTCHA] Tesseract initialized successfully');
            } catch (error) {
                console.error('[CAPTCHA] Failed to initialize Tesseract:', error.message || error);
                if (!createSettled) {
                    attachOrphanCleanup();
                }
                // Only the current generation may clear this.worker: a
                // superseded attempt must never null a newer init's worker.
                if (isCurrent()) {
                    this.worker = null;
                }
                if (worker) {
                    const failedWorker = worker;
                    worker = null;
                    await terminateWorkerBounded(failedWorker);
                }
            } finally {
                if (this._pendingCreatePromise === createPromise) {
                    this._pendingCreatePromise = null;
                }
                if (this._initPromise === initPromise) {
                    this._initPromise = null;
                }
            }
        })();
        this._initPromise = initPromise;
        return initPromise;
    }

    /**
     * Preprocess CAPTCHA image for better OCR accuracy
     */
    async preprocessImage(imageBuffer) {
        try {
            // Cap decoded pixels so a hostile/corrupt portal response cannot
            // force a huge sharp allocation before size checks downstream.
            return await sharp(imageBuffer, { limitInputPixels: 4194304 })
                .greyscale()
                .normalize()
                .threshold(128)
                .sharpen()
                .toBuffer();
        } catch (error) {
            console.error('[CAPTCHA] Image preprocessing error:', error);
            return imageBuffer;
        }
    }

    /**
     * Solve CAPTCHA from image buffer
     */
    async solve(imageBuffer) {
        try {
            if (!Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0 || imageBuffer.length > MAX_CAPTCHA_IMAGE_BYTES) {
                console.warn(`[CAPTCHA] Invalid CAPTCHA image (bytes: ${imageBuffer && imageBuffer.length ? imageBuffer.length : 0})`);
                return null;
            }

            if (!this.worker) {
                await this.initialize();
            }

            if (!this.worker) {
                console.error('[CAPTCHA] Worker not available');
                return null;
            }

            // Preprocess image
            const processedImage = await this.preprocessImage(imageBuffer);

            // Perform OCR (bounded: a wedged worker must not hang the scrape)
            const recognizeResult = await withCaptchaTimeout(
                this.worker.recognize(processedImage),
                CAPTCHA_RECOGNIZE_TIMEOUT_MS,
                'recognize'
            );

            // Clean up the text - removes non-alphanumeric characters
            // Note: Assumes CAPTCHA only contains letters and numbers (A-Z, a-z, 0-9)
            const captchaText = String(recognizeResult?.data?.text || '').replace(/[^a-zA-Z0-9]/g, '').trim();

            // Reject implausible OCR output outright. Previously any output
            // of length >= MIN_CAPTCHA_LENGTH was accepted on the first
            // attempt and submitted to the portal login form.
            if (captchaText.length < MIN_CAPTCHA_LENGTH || captchaText.length > MAX_CAPTCHA_LENGTH) {
                console.warn(`[CAPTCHA] OCR output rejected (length ${captchaText.length}, expected ${MIN_CAPTCHA_LENGTH}-${MAX_CAPTCHA_LENGTH})`);
                return null;
            }

            // Never log the CAPTCHA text itself: it is a live login secret
            // for the portal session in progress.
            console.log(`[CAPTCHA] OCR produced a plausible CAPTCHA (length ${captchaText.length})`);
            return captchaText;
        } catch (error) {
            console.error('[CAPTCHA] Solving error:', error.message || error);
            if (String(error?.message || '').includes('timed out')) {
                // A worker that missed the recognize deadline may be wedged;
                // terminate it so the next attempt starts from a clean worker
                // (or fails fast) instead of queueing behind the stuck job.
                await this.cleanup();
            }
            return null;
        }
    }

    /**
     * Cleanup worker
     */
    async cleanup() {
        // Invalidate any in-flight init first, so its continuation cannot
        // resurrect a worker after cleanup, and detach the dedup promise so
        // a fresh initialize() does not join the abandoned attempt.
        this._initGeneration++;
        this._initPromise = null;
        this._pendingCreatePromise = null;
        // Null before terminate: a wedged worker is never reused, and the
        // bounded terminate below returns promptly even if terminate hangs.
        const worker = this.worker;
        this.worker = null;
        if (worker) {
            await terminateWorkerBounded(worker);
        }
    }
}

/**
 * Portal Scraper using Axios
 */
class PortalScraper {
    constructor() {
        this.jar = new CookieJar();
        this.client = wrapper(axios.create({
            jar: this.jar,
            timeout: TIMEOUT,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'application/json, text/plain, */*',
                'Accept-Language': 'en-US,en;q=0.9',
            },
            validateStatus: () => true // Don't throw on any status
        }));
        this.captchaSolver = new CaptchaSolver();
        this.sessionToken = null;
    }

    /**
     * Check if portal is reachable
     * @returns {Promise<{reachable: boolean, statusCode: number|null, error: string|null}>}
     */
    async checkPortalReachability() {
        try {
            console.log('[Portal] Checking reachability:', PORTAL_BASE_URL);
            const response = await this.client.get(PORTAL_BASE_URL, { timeout: 10000 });
            const reachable = response.status === 200 || response.status === 302;
            console.log(`[Portal] Reachability check: ${reachable ? 'SUCCESS' : 'FAILED'} (status: ${response.status})`);
            return {
                reachable,
                statusCode: response.status,
                error: null
            };
        } catch (error) {
            console.error('[Portal] Reachability check failed:', error.message);
            return {
                reachable: false,
                statusCode: null,
                error: error.message
            };
        }
    }
    
    /**
     * Wait/sleep for specified milliseconds
     * @param {number} ms - Milliseconds to wait
     */
    async sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * Get CAPTCHA image
     */
    async getCaptchaImage() {
        try {
            const response = await this.client.get(`${API_BASE_URL}/captcha`, {
                responseType: 'arraybuffer',
                // Bound the download: a 200 with an unbounded body (portal
                // error page, captive challenge, ...) must not allocate
                // arbitrarily before sharp/Tesseract ever see it. The
                // client-level 30s timeout (TIMEOUT) still applies.
                maxContentLength: MAX_CAPTCHA_IMAGE_BYTES,
                maxBodyLength: MAX_CAPTCHA_IMAGE_BYTES
            });

            if (response.status !== 200 || !response.data) {
                return null;
            }

            const contentType = String(response.headers?.['content-type'] || '').toLowerCase();
            if (contentType.includes('text/html')) {
                console.warn('[CAPTCHA] Portal returned HTML instead of a CAPTCHA image');
                return null;
            }

            const imageBuffer = Buffer.from(response.data);
            if (imageBuffer.length === 0 || imageBuffer.length > MAX_CAPTCHA_IMAGE_BYTES) {
                console.warn(`[CAPTCHA] Portal CAPTCHA image rejected (bytes: ${imageBuffer.length})`);
                return null;
            }
            return imageBuffer;
        } catch (error) {
            console.error('[CAPTCHA] Failed to get captcha image:', error.message);
            return null;
        }
    }

    /**
     * Solve CAPTCHA
     */
    async solveCaptcha() {
        for (let attempt = 1; attempt <= CAPTCHA_MAX_ATTEMPTS; attempt++) {
            try {
                console.log(`[CAPTCHA] Solving attempt ${attempt}/${CAPTCHA_MAX_ATTEMPTS}`);
                
                const imageBuffer = await this.getCaptchaImage();
                if (!imageBuffer) {
                    console.warn('[CAPTCHA] No image received');
                    continue;
                }
                
                const captchaText = await this.captchaSolver.solve(imageBuffer);

                if (captchaText && captchaText.length >= MIN_CAPTCHA_LENGTH && captchaText.length <= MAX_CAPTCHA_LENGTH) {
                    console.log(`[CAPTCHA] Solved on attempt ${attempt} (length ${captchaText.length})`);
                    return captchaText;
                }
                console.warn(`[CAPTCHA] Attempt ${attempt} did not produce a plausible CAPTCHA (length ${captchaText ? captchaText.length : 0})`);
            } catch (error) {
                console.error(`[CAPTCHA] Attempt ${attempt} failed:`, error.message);
            }
        }
        
        return null;
    }

    /**
     * Login to the portal
     */
    async login(regNo, password) {
        try {
            console.log('[Login] Starting login process for:', regNo);
            
            // Solve CAPTCHA
            const captchaText = await this.solveCaptcha();
            if (!captchaText) {
                // CAPTCHA solving failed - return error to avoid potential account lockout
                return {
                    success: false,
                    status: STATUS_SCRAPE_ERROR,
                    message: 'Failed to solve CAPTCHA after multiple attempts. Please try again later.'
                };
            }
            
            // Prepare login payload
            const loginData = {
                username: regNo,
                password: password,
                captcha: captchaText || '',
                rememberMe: false
            };
            
            // Attempt login
            const response = await this.client.post(`${API_BASE_URL}/login`, loginData, {
                headers: {
                    'Content-Type': 'application/json',
                    'Origin': PORTAL_BASE_URL,
                    'Referer': `${PORTAL_BASE_URL}/login`
                }
            });
            
            console.log('[Login] Response status:', response.status);
            
            // Check for successful login
            if (response.status === 200 && response.data) {
                if (response.data.token || response.data.success) {
                    this.sessionToken = response.data.token;
                    console.log('[Login] Login successful');
                    return { success: true, status: STATUS_SUCCESS };
                }
                
                if (response.data.error || response.data.message) {
                    const errorMsg = response.data.error || response.data.message;
                    if (errorMsg.toLowerCase().includes('invalid') || 
                        errorMsg.toLowerCase().includes('incorrect') ||
                        errorMsg.toLowerCase().includes('wrong')) {
                        return { success: false, status: STATUS_AUTH_FAILED, message: 'Invalid credentials' };
                    }
                    if (errorMsg.toLowerCase().includes('captcha')) {
                        return { success: false, status: STATUS_SCRAPE_ERROR, message: 'CAPTCHA verification failed' };
                    }
                }
            }
            
            if (response.status === 401 || response.status === 403) {
                return { success: false, status: STATUS_AUTH_FAILED, message: 'Invalid credentials' };
            }
            
            return { success: false, status: STATUS_SCRAPE_ERROR, message: 'Login failed - unexpected response' };
        } catch (error) {
            console.error('[Login] Error:', error.message);
            
            if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
                return { success: false, status: STATUS_PORTAL_UNREACHABLE, message: 'Portal is unreachable' };
            }
            
            return { success: false, status: STATUS_SCRAPE_ERROR, message: error.message };
        }
    }

    /**
     * Fetch data from portal API
     */
    async fetchData(endpoint) {
        try {
            const headers = {
                'Authorization': this.sessionToken ? `Bearer ${this.sessionToken}` : undefined
            };
            
            const response = await this.client.get(`${API_BASE_URL}${endpoint}`, { headers });
            
            if (response.status === 200 && response.data) {
                return response.data;
            }
            
            return null;
        } catch (error) {
            console.error(`[Fetch] Error fetching ${endpoint}:`, error.message);
            return null;
        }
    }

    /**
     * Scrape all data from portal with retry logic
     */
    async scrape(regNo, password) {
        let lastError = null;
        const failureReasons = [];
        
        console.log('[Scraper] Starting scrape with retry logic for:', regNo);
        console.log(`[Scraper] Max attempts: ${MAX_RETRY_ATTEMPTS}, Delays: ${RETRY_DELAYS.join('ms, ')}ms`);
        
        // Perform retry attempts
        for (let attempt = 1; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
            try {
                console.log(`\n[Scraper] ===== Attempt ${attempt}/${MAX_RETRY_ATTEMPTS} =====`);
                
                // Check portal reachability before each attempt
                const reachabilityCheck = await this.checkPortalReachability();
                if (!reachabilityCheck.reachable) {
                    const reason = `Portal unreachable (${reachabilityCheck.error || 'Unknown error'})`;
                    failureReasons.push(`Attempt ${attempt}: ${reason}`);
                    console.warn(`[Scraper] ${reason}`);
                    
                    // If portal is unreachable, wait before next attempt
                    if (attempt < MAX_RETRY_ATTEMPTS) {
                        // Safely get delay with fallback
                        const delay = RETRY_DELAYS[attempt - 1] || 1000;
                        console.log(`[Scraper] Waiting ${delay}ms before retry...`);
                        await this.sleep(delay);
                        continue;
                    }
                    
                    // Final attempt failed due to unreachability
                    return {
                        status: STATUS_PORTAL_UNREACHABLE,
                        message: 'Cannot fetch data from college website after 3 attempts. The portal may be down for maintenance.',
                        failureReasons
                    };
                }
                
                console.log(`[Scraper] Portal is reachable, proceeding with attempt ${attempt}`);
                
                // Login
                const loginResult = await this.login(regNo, password);
                if (!loginResult.success) {
                    const reason = loginResult.message || 'Login failed';
                    failureReasons.push(`Attempt ${attempt}: ${reason}`);
                    console.warn(`[Scraper] Login failed: ${reason}`);
                    
                    // Don't retry on authentication failures
                    if (loginResult.status === STATUS_AUTH_FAILED) {
                        return {
                            status: STATUS_AUTH_FAILED,
                            message: loginResult.message,
                            failureReasons
                        };
                    }
                    
                    // Retry on other errors
                    if (attempt < MAX_RETRY_ATTEMPTS) {
                        // Safely get delay with fallback
                        const delay = RETRY_DELAYS[attempt - 1] || 1000;
                        console.log(`[Scraper] Waiting ${delay}ms before retry...`);
                        await this.sleep(delay);
                        continue;
                    }
                    
                    return {
                        status: loginResult.status || STATUS_SCRAPE_ERROR,
                        message: `Cannot fetch data from college website after ${MAX_RETRY_ATTEMPTS} attempts`,
                        failureReasons
                    };
                }
                
                // Fetch all data in parallel
                console.log('[Scraper] Fetching portal data...');
                const [profile, attendance, marks, backlogs, internal] = await Promise.all([
                    this.fetchData('/StudentProfile/Get'),
                    this.fetchData('/StudentAttendance/Get'),
                    this.fetchData('/StudentMarks/Get'),
                    this.fetchData('/StudentBacklogs/Get'),
                    this.fetchData('/StudentSubjects/GetInternalMarks')
                ]);
                
                console.log(`[Scraper] ✅ Successfully fetched data on attempt ${attempt}`);
                
                return {
                    status: STATUS_SUCCESS,
                    data: {
                        profile: profile || {},
                        attendance: attendance || [],
                        marks: marks || [],
                        backlogs: backlogs || [],
                        internal_assessments: internal || [],
                        timetable: [],
                        courses: [],
                        results: [],
                        notifications: [],
                        fees: {}
                    }
                };
            } catch (error) {
                const reason = error.message || 'Unknown error';
                failureReasons.push(`Attempt ${attempt}: ${reason}`);
                console.error(`[Scraper] Attempt ${attempt} failed:`, reason);
                lastError = error;
                
                // Wait before retry (except on last attempt)
                if (attempt < MAX_RETRY_ATTEMPTS) {
                    // Safely get delay with fallback
                    const delay = RETRY_DELAYS[attempt - 1] || 1000;
                    console.log(`[Scraper] Waiting ${delay}ms before retry...`);
                    await this.sleep(delay);
                }
            } finally {
                // Cleanup after each attempt
                await this.cleanup();
            }
        }
        
        // All retry attempts exhausted
        console.error(`[Scraper] ❌ All ${MAX_RETRY_ATTEMPTS} attempts failed`);
        console.error('[Scraper] Failure reasons:', failureReasons);
        
        return {
            status: STATUS_SCRAPE_ERROR,
            message: `Cannot fetch data from college website after ${MAX_RETRY_ATTEMPTS} attempts`,
            failureReasons,
            lastError: lastError?.message
        };
    }

    /**
     * Cleanup resources
     */
    async cleanup() {
        try {
            await this.captchaSolver.cleanup();
        } catch (error) {
            console.error('[Cleanup] Error:', error);
        }
    }
}

/**
 * Create a new scraper instance
 */
function createScraper() {
    return new PortalScraper();
}

module.exports = {
    createScraper,
    PortalScraper,
    CaptchaSolver,
    STATUS_SUCCESS,
    STATUS_AUTH_FAILED,
    STATUS_SCRAPE_ERROR,
    STATUS_PORTAL_UNREACHABLE
};
