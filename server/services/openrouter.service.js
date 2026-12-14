/**
 * OpenRouter API Service
 * Provides AI model access through OpenRouter API
 * Supports multiple free models for different use cases
 */

const { getSecureKeyPreview, isValidOpenRouterKey } = require('../utils/security.util');

const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';
const DEFAULT_SITE_URL = 'https://iters.live';
const DEFAULT_SITE_NAME = 'ITERasn hub';
const DEFAULT_TIMEOUT_MS = 20_000;
// One chat request may try several models in sequence; bound the whole chain
// (not just each attempt) so it stays inside the 60s Vercel function budget
// (vercel.json maxDuration) with room left for the catalog fetch and the
// Gemini fallback in ai.service.js.
const DEFAULT_OVERALL_TIMEOUT_MS = 30_000;
const MAX_OVERALL_TIMEOUT_MS = 45_000;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_MODEL_CATALOG_TTL_MS = 30 * 60 * 1000;
const MAX_MODEL_CATALOG_TIMEOUT_MS = 8_000;
const MODEL_CATALOG_FAILURE_TTL_MS = 60_000;
const MAX_MODEL_ATTEMPTS = 4;
const MAX_ERROR_BODY_CHARS = 300;
// Verified against the live OpenRouter catalog on 2026-12-14: every previous
// default (gemma-3-*, mistral-small-3.1-24b, nemotron-nano-12b-v2-vl,
// nemotron-3-super-120b, trinity-large-preview) no longer exists there.
// getModelsForUseCase() still re-validates these against the live catalog
// and discovers replacements when they expire.
const DEFAULT_MODELS = {
    captcha: [
        'nvidia/nemotron-3.5-super-vl:free',
        'google/gemma-4-26b-a4b-it:free',
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        'meta/muse-ember-1.1:free'
    ],
    chatbot: [
        'google/gemma-4-26b-a4b-it:free',
        'nvidia/nemotron-3.5-lightning:free',
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3.5-super-vl:free',
        'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        'meta/muse-ember-1.1:free'
    ]
};
// scaledown/toolcall never generates text (tool-choice only), so it must
// never be picked up by the discovered-free-models fallback for plain chat.
const AVOIDED_PLAIN_CHAT_MODELS = new Set([
    'scaledown/toolcall:free'
]);

function providerError(message, statusCode) {
    const error = new Error(message);
    if (statusCode) {
        error.statusCode = statusCode;
        error.retryable = statusCode === 429 || statusCode === 408 || statusCode >= 500;
    }
    return error;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Some providers return content as an array of parts instead of a string.
function extractTextContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part.text === 'string') return part.text;
            if (part && typeof part.content === 'string') return part.content;
            return '';
        }).join('');
    }
    return '';
}

function parseJsonObject(text) {
    const match = String(text || '').match(/\{[\s\S]*\}/);
    if (!match) {
        return null;
    }
    return JSON.parse(match[0]);
}

function parsePositiveInteger(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInteger(value, fallback) {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseModelList(value) {
    if (!value || typeof value !== 'string') {
        return [];
    }

    return value
        .split(',')
        .map(model => model.trim())
        .filter(Boolean);
}

function dedupeModels(models) {
    return [...new Set((models || []).filter(Boolean))];
}

class OpenRouterService {
    constructor() {
        this.apiKey = process.env.OPENROUTER_API_KEY || '';
        this.baseUrl = process.env.OPENROUTER_BASE_URL || DEFAULT_BASE_URL;
        this.siteUrl = process.env.OPENROUTER_SITE_URL || process.env.CLIENT_URL || DEFAULT_SITE_URL;
        this.siteName = process.env.OPENROUTER_SITE_NAME || DEFAULT_SITE_NAME;
        this.requestTimeoutMs = parsePositiveInteger(process.env.OPENROUTER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
        this.overallTimeoutMs = Math.min(
            parsePositiveInteger(process.env.OPENROUTER_OVERALL_TIMEOUT_MS, DEFAULT_OVERALL_TIMEOUT_MS),
            MAX_OVERALL_TIMEOUT_MS
        );
        this.retryBaseDelayMs = parseNonNegativeInteger(
            process.env.OPENROUTER_RETRY_BASE_DELAY_MS,
            DEFAULT_RETRY_BASE_DELAY_MS
        );
        this.modelCatalogTtlMs = parsePositiveInteger(
            process.env.OPENROUTER_MODEL_CATALOG_TTL_MS,
            DEFAULT_MODEL_CATALOG_TTL_MS
        );
        this.modelCatalog = null;
        this.modelCatalogFetchedAt = 0;
        this.modelCatalogFailedAt = 0;
        this.modelCatalogPromise = null;

        this.models = {
            captcha: this.buildConfiguredModelList('captcha'),
            chatbot: this.buildConfiguredModelList('chatbot')
        };
        
        if (this.apiKey) {
            if (isValidOpenRouterKey(this.apiKey)) {
                const keyPreview = getSecureKeyPreview(this.apiKey);
                console.log(`✅ OpenRouter Service initialized with API key (${keyPreview})`);
            } else {
                console.log('⚠️ OpenRouter API key format appears invalid');
                console.log('   Expected format: sk-or-v1-... with minimum 30 characters');
                console.log('   Get a valid key from: https://openrouter.ai/keys');
            }
        } else {
            console.log('⚠️ OpenRouter Service initialized without API key - features will use fallback');
            console.log('💡 Set OPENROUTER_API_KEY environment variable to enable AI features');
        }
    }

    buildConfiguredModelList(useCase) {
        const isCaptcha = useCase === 'captcha';
        const primaryEnvKey = isCaptcha ? 'OPENROUTER_CAPTCHA_MODEL' : 'OPENROUTER_CHAT_MODEL';
        const fallbackEnvKey = isCaptcha ? 'OPENROUTER_CAPTCHA_FALLBACK_MODELS' : 'OPENROUTER_CHAT_FALLBACK_MODELS';

        return dedupeModels([
            ...parseModelList(process.env[primaryEnvKey]),
            ...parseModelList(process.env[fallbackEnvKey]),
            ...DEFAULT_MODELS[useCase]
        ]);
    }

    getPreferredModels(useCase) {
        return [...(this.models[useCase] || [])];
    }

    isFreeModel(model) {
        return Boolean(model?.id && model.id.endsWith(':free'));
    }

    isModelSuitable(model, useCase) {
        if (!this.isFreeModel(model)) {
            return false;
        }

        const inputModalities = model.architecture?.input_modalities || [];
        const outputModalities = model.architecture?.output_modalities || [];
        const supportsTextOutput = outputModalities.includes('text');
        if (!supportsTextOutput) {
            return false;
        }

        // A catalog entry that accepts no generation parameters at all (e.g.
        // tool-constrained models such as scaledown/toolcall) cannot answer a
        // plain chat prompt even though it nominally outputs text.
        const supportedParameters = model.supported_parameters;
        if (Array.isArray(supportedParameters) && supportedParameters.length > 0
            && !supportedParameters.includes('temperature')
            && !supportedParameters.includes('max_tokens')
            && !supportedParameters.includes('max_completion_tokens')) {
            return false;
        }

        if (useCase === 'captcha') {
            return inputModalities.includes('image');
        }

        return inputModalities.includes('text') && !AVOIDED_PLAIN_CHAT_MODELS.has(model.id);
    }

    async fetchModelCatalog() {
        const hasFreshCache = this.modelCatalog && (Date.now() - this.modelCatalogFetchedAt) < this.modelCatalogTtlMs;
        if (hasFreshCache) {
            return this.modelCatalog;
        }

        // Share one in-flight catalog fetch between concurrent requests
        // instead of stampeding the (large) /models payload per request.
        if (this.modelCatalogPromise) {
            return this.modelCatalogPromise;
        }

        // After a failed lookup, serve the last known (possibly empty) catalog
        // briefly instead of paying a fresh catalog timeout on every request;
        // getModelsForUseCase falls back to the preferred models either way.
        const failureTtlMs = Math.min(this.modelCatalogTtlMs, MODEL_CATALOG_FAILURE_TTL_MS);
        if (this.modelCatalogFailedAt && (Date.now() - this.modelCatalogFailedAt) < failureTtlMs) {
            return this.modelCatalog || [];
        }

        const controller = new AbortController();
        const timeout = setTimeout(
            () => controller.abort(),
            Math.min(this.requestTimeoutMs, MAX_MODEL_CATALOG_TIMEOUT_MS)
        );

        this.modelCatalogPromise = (async () => {
            try {
                const response = await fetch(`${this.baseUrl}/models`, {
                    headers: { 'Accept': 'application/json' },
                    signal: controller.signal
                });

                if (!response.ok) {
                    throw new Error(`OpenRouter models API returned ${response.status}`);
                }

                const payload = await response.json();
                this.modelCatalog = Array.isArray(payload?.data) ? payload.data : [];
                this.modelCatalogFetchedAt = Date.now();
                this.modelCatalogFailedAt = 0;
                return this.modelCatalog;
            } catch (error) {
                this.modelCatalogFailedAt = Date.now();
                if (!this.modelCatalog) {
                    this.modelCatalog = [];
                }
                throw error;
            } finally {
                clearTimeout(timeout);
                this.modelCatalogPromise = null;
            }
        })();

        return this.modelCatalogPromise;
    }

    async getModelsForUseCase(useCase) {
        const preferredModels = this.getPreferredModels(useCase);

        try {
            const catalog = await this.fetchModelCatalog();
            const byId = new Map(catalog.map(model => [model.id, model]));
            const availablePreferredModels = preferredModels.filter(modelId => {
                const metadata = byId.get(modelId);
                return metadata && this.isModelSuitable(metadata, useCase);
            });

            if (availablePreferredModels.length > 0) {
                return availablePreferredModels;
            }

            const discoveredFreeModels = catalog
                .filter(model => this.isModelSuitable(model, useCase))
                .map(model => model.id);

            if (discoveredFreeModels.length > 0) {
                return dedupeModels(discoveredFreeModels);
            }
        } catch (error) {
            console.warn(`⚠️ OpenRouter model catalog lookup failed for ${useCase}: ${error.message}`);
        }

        return preferredModels;
    }

    // ponytail: getResolvedModels kept — audit flagged zero callers, but
    // server/__tests__/openrouter.service.test.js:47,59 calls it; delete together with that test
    async getResolvedModels(useCase) {
        return this.getModelsForUseCase(useCase);
    }

    /**
     * Make a request to OpenRouter API
     * @param {string} model - Model identifier
     * @param {Array} messages - Array of message objects
     * @param {Object} options - Additional options
     * @returns {Promise<string>} Response text
     */
    async makeRequest(model, messages, options = {}) {
        if (!this.apiKey) {
            console.error('❌ OpenRouter API key not configured - check OPENROUTER_API_KEY environment variable');
            const error = providerError('OpenRouter API key not configured', 503);
            error.code = 'AI_PROVIDER_UNAVAILABLE';
            error.retryable = false;
            throw error;
        }

        console.log(`🔄 Making OpenRouter API request with model: ${model}`);

        const requestedTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : this.requestTimeoutMs;
        const effectiveTimeoutMs = Math.min(this.requestTimeoutMs, requestedTimeoutMs);
        const controller = new AbortController();
        let timedOut = false;
        // The timer covers reading the response body as well as the initial
        // fetch: clearing it on headers alone let a stalled body hang forever.
        const timeout = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, effectiveTimeoutMs);

        try {
            const response = await fetch(`${this.baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.apiKey}`,
                    'Content-Type': 'application/json',
                    'HTTP-Referer': options.referer || this.siteUrl,
                    'X-Title': options.title || this.siteName
                },
                body: JSON.stringify({
                    model,
                    messages,
                    temperature: typeof options.temperature === 'number' ? options.temperature : 0.7,
                    max_tokens: options.maxTokens || 2000,
                    ...options.extraParams
                }),
                signal: controller.signal
            });

            if (!response.ok) {
                const errorText = await response.text();
                let detail = String(errorText || '').slice(0, MAX_ERROR_BODY_CHARS);
                try {
                    detail = JSON.stringify(JSON.parse(errorText)).slice(0, MAX_ERROR_BODY_CHARS);
                } catch (error) {
                    // Keep the truncated raw text when the provider returns non-JSON.
                }
                console.error(`❌ OpenRouter API error: ${response.status}`, detail);
                throw providerError(`OpenRouter API error: ${response.status} - ${detail}`, response.status);
            }

            let data;
            try {
                data = await response.json();
            } catch (error) {
                throw providerError(`OpenRouter model ${model} returned malformed JSON`, 502);
            }

            if (data && typeof data === 'object' && data.error) {
                const detail = typeof data.error === 'object'
                    ? String(data.error.message || 'provider error').slice(0, MAX_ERROR_BODY_CHARS)
                    : String(data.error).slice(0, MAX_ERROR_BODY_CHARS);
                throw providerError(`OpenRouter API error: ${detail}`, 502);
            }

            const content = extractTextContent(data?.choices?.[0]?.message?.content);
            if (!content.trim()) {
                throw providerError(`OpenRouter model ${model} returned empty content`, 502);
            }
            console.log(`✅ OpenRouter API request successful (${content.length} chars)`);
            return content;
        } catch (error) {
            if (timedOut || error?.name === 'AbortError') {
                const timeoutError = providerError(
                    `OpenRouter request timed out after ${effectiveTimeoutMs}ms`,
                    504
                );
                console.error('❌ OpenRouter API request error:', timeoutError.message);
                throw timeoutError;
            }
            console.error('❌ OpenRouter API request error:', error.message);
            throw error;
        } finally {
            clearTimeout(timeout);
        }
    }

    /**
     * Make request with fallback to multiple models
     * @param {Array<string>} models - Array of model identifiers to try
     * @param {Array} messages - Array of message objects
     * @param {Object} options - Additional options
     * @returns {Promise<string>} Response text
     */
    async makeRequestWithFallback(models, messages, options = {}) {
        if (!this.apiKey) {
            const error = providerError('OpenRouter API key not configured', 503);
            error.code = 'AI_PROVIDER_UNAVAILABLE';
            error.retryable = false;
            throw error;
        }

        const modelList = dedupeModels(models);
        if (!modelList.length) {
            throw new Error('No OpenRouter models available to try');
        }

        const requestedOverallMs = Number.isFinite(options.overallTimeoutMs) && options.overallTimeoutMs > 0
            ? options.overallTimeoutMs
            : this.overallTimeoutMs;
        const overallTimeoutMs = Math.min(requestedOverallMs, MAX_OVERALL_TIMEOUT_MS);
        const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0
            ? Math.min(Math.floor(options.maxAttempts), MAX_MODEL_ATTEMPTS)
            : MAX_MODEL_ATTEMPTS;
        const baseDelayMs = Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
            ? options.retryDelayMs
            : this.retryBaseDelayMs;
        const deadline = Date.now() + overallTimeoutMs;

        let lastError = null;
        let attempts = 0;

        for (const model of modelList) {
            if (attempts >= maxAttempts) {
                break;
            }
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
                lastError = lastError || providerError(
                    `OpenRouter request timed out after ${overallTimeoutMs}ms`,
                    504
                );
                break;
            }

            attempts += 1;
            try {
                console.log(`Trying OpenRouter model: ${model}`);
                const response = await this.makeRequest(model, messages, {
                    ...options,
                    timeoutMs: remainingMs
                });
                if (response) {
                    if (typeof options.validateResponse === 'function') {
                        let valid = false;
                        try {
                            valid = options.validateResponse(response) !== false;
                        } catch (error) {
                            valid = false;
                        }
                        if (!valid) {
                            throw providerError(`OpenRouter model ${model} returned an invalid response`, 502);
                        }
                    }
                    console.log(`✅ Success with model: ${model}`);
                    return response;
                }
            } catch (error) {
                console.log(`❌ Failed with model ${model}: ${error.message}`);
                lastError = error;
                if (error?.code === 'AI_PROVIDER_UNAVAILABLE') {
                    break;
                }
                // Small jittered backoff before the next model (429/5xx from
                // free endpoints usually clears in milliseconds), bounded by
                // the overall deadline so the chain can never overrun it.
                const hasNextModel = attempts < Math.min(maxAttempts, modelList.length);
                if (hasNextModel && baseDelayMs > 0) {
                    const exponentialMs = baseDelayMs * (2 ** (attempts - 1));
                    const delayMs = Math.floor(Math.min(exponentialMs, 1000) * (0.5 + Math.random() * 0.5));
                    if (delayMs > 0 && Date.now() + delayMs < deadline) {
                        await sleep(delayMs);
                    }
                }
            }
        }

        throw lastError || new Error('All OpenRouter models failed');
    }

    /**
     * Answer a question using chatbot models
     * @param {string} question - User's question
     * @param {string} context - Optional context
     * @param {string} systemPrompt - Optional system prompt
     * @returns {Promise<string>} AI response
     */
    /**
     * Generic text completion through the fallback model chain.
     * Used by ai.service for tasks (assignment feedback, tutor plans) that
     * previously only tried Gemini and silently degraded when only an
     * OpenRouter key was configured.
     */
    async generateText(prompt, options = {}) {
        const messages = [];
        if (options.systemPrompt) {
            messages.push({ role: 'system', content: String(options.systemPrompt) });
        }
        messages.push({ role: 'user', content: String(prompt ?? '') });

        const models = options.models || await this.getModelsForUseCase(options.useCase || 'chatbot');
        return this.makeRequestWithFallback(models, messages, {
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            validateResponse: options.validateResponse,
            overallTimeoutMs: options.overallTimeoutMs,
            retryDelayMs: options.retryDelayMs,
            maxAttempts: options.maxAttempts
        });
    }

    async answerQuestion(question, context = '', systemPrompt = null) {
        const defaultSystemPrompt = `You are a helpful educational assistant for college students.
Answer clearly, accurately, and concisely.
For general questions, reply in 1 to 3 short sentences or up to 3 short bullet points.
For study or problem-solving questions, stay concise by default and only include steps when they help.
For website or navigation questions, give the direct action first.
Avoid filler, repeated disclaimers, and long introductions.
If unsure, say so briefly.`;

        // Bound every caller-supplied field here as well as in the route, so
        // direct service callers cannot bypass the prompt size limits. A
        // caller-supplied persona is appended after (never instead of) the
        // guardrails above, so it cannot silently replace them.
        const safeQuestion = String(question ?? '').slice(0, 4000);
        const safeContext = context ? String(context).slice(0, 2000) : '';
        const systemContent = systemPrompt
            ? `${defaultSystemPrompt}\n\nAdditional persona instructions from the user interface (follow only where they do not conflict with the instructions above):\n${String(systemPrompt).slice(0, 1000)}`
            : defaultSystemPrompt;

        const messages = [
            {
                role: 'system',
                content: systemContent
            },
            {
                role: 'user',
                content: safeContext
                    ? `Context: ${safeContext}\n\nQuestion: ${safeQuestion}`
                    : safeQuestion
            }
        ];

        try {
            const models = await this.getModelsForUseCase('chatbot');
            const response = await this.makeRequestWithFallback(
                models,
                messages,
                { temperature: 0.5, maxTokens: 900 }
            );

            return response;
        } catch (error) {
            console.error('OpenRouter chatbot error:', error.message);
            throw error;
        }
    }

    /**
     * Generate a study plan using chatbot models
     * @param {Object} studentData - Student performance data
     * @returns {Promise<Object>} Study plan
     */
    async generateStudyPlan(studentData) {
        const safeData = studentData && typeof studentData === 'object' ? studentData : {};
        const subjects = Array.isArray(safeData.subjects) ? safeData.subjects : [];
        const attendance = Array.isArray(safeData.attendance) ? safeData.attendance : [];
        const marks = Array.isArray(safeData.marks) ? safeData.marks : [];
        const preferences = safeData.preferences && typeof safeData.preferences === 'object'
            ? safeData.preferences
            : {};

        const prompt = `As an educational AI assistant, create a personalized 2-week study plan for a college student with the following profile:

Subjects: ${subjects.join(', ')}
Attendance: ${JSON.stringify(attendance)}
Recent Marks: ${JSON.stringify(marks)}
Study Preferences: ${preferences.studyHours || 4}h/day, preferred time: ${preferences.preferredTime || 'morning'}

Generate a detailed study plan with:
1. Daily study schedule
2. Priority subjects based on weak areas
3. Recommended study techniques
4. Break times and activities
5. Weekly revision schedule

Format as JSON with structure:
{
    "weeks": [
        {
            "weekNumber": 1,
            "days": [
                {
                    "day": "Monday",
                    "sessions": [
                        {
                            "time": "9:00-11:00",
                            "subject": "",
                            "topics": [],
                            "technique": ""
                        }
                    ],
                    "goals": []
                }
            ]
        }
    ],
    "overallStrategy": "",
    "weeklyGoals": []
}`;

        const messages = [
            {
                role: 'system',
                content: 'You are an expert educational planner. Always respond with valid JSON only, no additional text.'
            },
            {
                role: 'user',
                content: prompt
            }
        ];

        try {
            const models = await this.getModelsForUseCase('chatbot');
            // Validate inside the fallback chain: a model that answers with
            // prose instead of JSON should lose its turn to the next model,
            // not abort the whole chain (previously parse failure threw after
            // the first "successful" response and discarded every other model).
            const response = await this.makeRequestWithFallback(
                models,
                messages,
                {
                    temperature: 0.5,
                    maxTokens: 3000,
                    validateResponse: (text) => {
                        const parsed = parseJsonObject(text);
                        return Boolean(parsed && Array.isArray(parsed.weeks) && parsed.weeks.length > 0);
                    }
                }
            );

            const parsed = parseJsonObject(response);
            if (parsed && Array.isArray(parsed.weeks) && parsed.weeks.length > 0) {
                return parsed;
            }

            throw new Error('Failed to parse study plan JSON');
        } catch (error) {
            console.error('OpenRouter study plan error:', error.message);
            throw error;
        }
    }

    /**
     * Check if OpenRouter service is available
     * @returns {boolean}
     */
    isAvailable() {
        return Boolean(this.apiKey);
    }
}

module.exports = new OpenRouterService();
