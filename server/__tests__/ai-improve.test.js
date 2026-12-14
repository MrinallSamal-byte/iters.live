/** @jest-environment node */

/**
 * Phase-1 AI server tests (mocked providers only — no real network).
 *
 * Covers the fallback chain end to end: success on the first model, fallback
 * to the next model on 5xx/429/malformed/empty responses, overall-deadline
 * and attempt-cap bounds, request timeouts, study-plan JSON validation
 * inside the chain, missing-key behaviour, the Gemini fallback (including
 * its SDK timeout and retired-model remap), and the route-level validation
 * and empty-answer guard added for the AI endpoints.
 */

jest.mock('@google/generative-ai', () => {
  const generateContent = jest.fn();
  const getGenerativeModel = jest.fn(() => ({ generateContent }));
  const GoogleGenerativeAI = jest.fn(() => ({ getGenerativeModel }));
  return { GoogleGenerativeAI, __generateContent: generateContent, __getGenerativeModel: getGenerativeModel };
});

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const ORIGINAL_ENV = { ...process.env };
const AI_ENV_KEYS = [
  'OPENROUTER_API_KEY', 'OPENROUTER_CHAT_MODEL', 'OPENROUTER_CHAT_FALLBACK_MODELS',
  'OPENROUTER_CAPTCHA_MODEL', 'OPENROUTER_CAPTCHA_FALLBACK_MODELS',
  'OPENROUTER_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL'
];

function loadServices(overrides = {}) {
  jest.resetModules();
  const env = { ...ORIGINAL_ENV };
  AI_ENV_KEYS.forEach((key) => delete env[key]);
  process.env = {
    ...env,
    OPENROUTER_TIMEOUT_MS: '2000',
    OPENROUTER_OVERALL_TIMEOUT_MS: '8000',
    OPENROUTER_RETRY_BASE_DELAY_MS: '0',
    GEMINI_TIMEOUT_MS: '1234',
    ...overrides
  };

  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const geminiSdk = require('@google/generative-ai');
  const openRouter = require('../services/openrouter.service');
  const ai = require('../services/ai.service');
  return { openRouter, ai, geminiSdk };
}

const textModel = (id) => ({
  id,
  architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  supported_parameters: ['temperature', 'max_tokens', 'top_p']
});

const CATALOG = [textModel('test/model-a:free'), textModel('test/model-b:free'), textModel('test/model-c:free')];

const CHAT_ENV = {
  OPENROUTER_API_KEY: 'sk-or-v1-test-key-12345678901234567890',
  OPENROUTER_CHAT_MODEL: 'test/model-a:free',
  OPENROUTER_CHAT_FALLBACK_MODELS: 'test/model-b:free,test/model-c:free'
};

function chatResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload)
  };
}

function okText(text) {
  return chatResponse({ choices: [{ message: { content: text } }] });
}

function errorStatus(status) {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: async () => JSON.stringify({ error: { message: `provider ${status}` } })
  };
}

function installFetch(chatHandler, catalogModels = CATALOG) {
  const calls = [];
  global.fetch = jest.fn(async (url, opts = {}) => {
    if (String(url).endsWith('/models')) {
      return chatResponse({ data: catalogModels });
    }
    const body = JSON.parse(opts.body || '{}');
    calls.push({ body, signal: opts.signal });
    return chatHandler(body, opts);
  });
  return calls;
}

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
  process.env = { ...ORIGINAL_ENV };
});

describe('OpenRouter fallback chain', () => {
  test('succeeds on the first model', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    const calls = installFetch(() => okText('hello from a'));

    await expect(openRouter.answerQuestion('hi')).resolves.toBe('hello from a');
    expect(calls.map((call) => call.body.model)).toEqual(['test/model-a:free']);
  });

  test('falls back to the next model after a 500', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    const calls = installFetch((body) =>
      (body.model === 'test/model-a:free' ? errorStatus(500) : okText('from b')));

    await expect(openRouter.answerQuestion('hi')).resolves.toBe('from b');
    expect(calls.map((call) => call.body.model)).toEqual(['test/model-a:free', 'test/model-b:free']);
  });

  test('falls back after a 429 and surfaces a structured retryable error when alone', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    installFetch((body) =>
      (body.model === 'test/model-a:free' ? errorStatus(429) : okText('from b')));
    await expect(openRouter.answerQuestion('hi')).resolves.toBe('from b');

    installFetch(() => errorStatus(429));
    await expect(
      openRouter.makeRequest('test/model-a:free', [{ role: 'user', content: 'x' }])
    ).rejects.toMatchObject({ statusCode: 429, retryable: true });
  });

  test('times out instead of hanging and tries the next model', async () => {
    const { openRouter } = loadServices({
      ...CHAT_ENV,
      OPENROUTER_TIMEOUT_MS: '60',
      OPENROUTER_OVERALL_TIMEOUT_MS: '500',
      OPENROUTER_CHAT_FALLBACK_MODELS: 'test/model-b:free'
    });
    const calls = installFetch((body, opts) => new Promise((resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));

    const startedAt = Date.now();
    let caught = null;
    try {
      await openRouter.answerQuestion('hi');
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ statusCode: 504 });
    expect(caught.message).toMatch(/timed out/);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(calls.map((call) => call.body.model)).toEqual(['test/model-a:free', 'test/model-b:free']);
  });

  test('falls back when the response body is not JSON', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    installFetch((body) => (body.model === 'test/model-a:free'
      ? {
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
          text: async () => '<html>not json</html>'
        }
      : okText('from b')));

    await expect(openRouter.answerQuestion('hi')).resolves.toBe('from b');
  });

  test('falls back when the model returns empty content', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    installFetch((body) => (body.model === 'test/model-a:free'
      ? chatResponse({ choices: [{ message: { content: '   ' } }] })
      : okText('from b')));

    await expect(openRouter.answerQuestion('hi')).resolves.toBe('from b');
  });

  test('joins array content parts instead of treating them as empty', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    installFetch(() => chatResponse({
      choices: [{
        message: {
          content: [
            { type: 'text', text: 'part one ' },
            { type: 'text', text: 'part two' }
          ]
        }
      }]
    }));

    await expect(openRouter.answerQuestion('hi')).resolves.toBe('part one part two');
  });

  test('never tries more than the attempt cap, however many models exist', async () => {
    const catalog = ['a', 'b', 'c', 'd', 'e', 'f'].map((suffix) => textModel(`test/model-${suffix}:free`));
    const { openRouter } = loadServices({
      ...CHAT_ENV,
      OPENROUTER_CHAT_FALLBACK_MODELS:
        'test/model-b:free,test/model-c:free,test/model-d:free,test/model-e:free,test/model-f:free'
    });
    const calls = installFetch(() => errorStatus(503), catalog);

    await expect(openRouter.answerQuestion('hi')).rejects.toMatchObject({ statusCode: 503 });
    expect(calls.map((call) => call.body.model)).toEqual([
      'test/model-a:free', 'test/model-b:free', 'test/model-c:free', 'test/model-d:free'
    ]);
  });

  test('missing API key fails fast without any chat-completions call', async () => {
    const { openRouter } = loadServices({ ...CHAT_ENV, OPENROUTER_API_KEY: '' });
    const calls = installFetch(() => okText('should not be called'));

    await expect(openRouter.answerQuestion('hi')).rejects.toThrow(/not configured/);
    expect(calls).toHaveLength(0);
  });

  test('never discovers the text-less toolcall model as a chat fallback', async () => {
    const toolcall = {
      id: 'scaledown/toolcall:free',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['tool_choice', 'tools']
    };
    const { openRouter } = loadServices({
      OPENROUTER_API_KEY: CHAT_ENV.OPENROUTER_API_KEY,
      OPENROUTER_CHAT_MODEL: 'dead/model:free',
      OPENROUTER_CHAT_FALLBACK_MODELS: ''
    });
    installFetch(() => okText('unused'), [toolcall, textModel('test/model-a:free')]);

    expect(openRouter.isModelSuitable(toolcall, 'chatbot')).toBe(false);
    await expect(openRouter.getResolvedModels('chatbot')).resolves.toEqual(['test/model-a:free']);
  });

  test('defaults are models that exist in the live catalog (checked 2026-12-14)', async () => {
    const { openRouter } = loadServices({ OPENROUTER_API_KEY: CHAT_ENV.OPENROUTER_API_KEY });
    global.fetch = jest.fn(async () => { throw new Error('catalog down'); });

    const chatbot = await openRouter.getResolvedModels('chatbot');
    const captcha = await openRouter.getResolvedModels('captcha');

    expect(chatbot[0]).toBe('google/gemma-4-26b-a4b-it:free');
    expect(captcha[0]).toBe('nvidia/nemotron-3.5-super-vl:free');
    const retired = [
      'google/gemma-3-27b-it:free', 'google/gemma-3-12b-it:free', 'google/gemma-3-4b-it:free',
      'mistralai/mistral-small-3.1-24b-instruct:free', 'nvidia/nemotron-nano-12b-v2-vl:free',
      'nvidia/nemotron-3-super-120b-a12b:free', 'arcee-ai/trinity-large-preview:free'
    ];
    expect([...chatbot, ...captcha].filter((model) => retired.includes(model))).toEqual([]);
  });

  test('study plan retries the next model when the first answers with prose, not JSON', async () => {
    const { openRouter } = loadServices(CHAT_ENV);
    const calls = installFetch((body) => (body.model === 'test/model-a:free'
      ? okText('Here is a lovely plan in prose.')
      : okText(JSON.stringify({ weeks: [{ weekNumber: 1, days: [] }] }))));

    const plan = await openRouter.generateStudyPlan({
      subjects: ['Maths'], attendance: [], marks: [], preferences: { studyHours: 4, preferredTime: 'morning' }
    });

    expect(plan.weeks).toHaveLength(1);
    expect(calls.map((call) => call.body.model)).toEqual(['test/model-a:free', 'test/model-b:free']);
  });
});

describe('AIService provider chain', () => {
  test('all providers failing yields the friendly 503 provider error, not a hang or empty answer', async () => {
    const { ai } = loadServices(CHAT_ENV);
    installFetch(() => errorStatus(500));

    await expect(ai.answerQuestion('hi')).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
      statusCode: 503
    });
  });

  test('Gemini fallback answers when OpenRouter has no key, with an explicit SDK timeout and current default model', async () => {
    const { ai, geminiSdk } = loadServices({ OPENROUTER_API_KEY: '', GEMINI_API_KEY: 'gemini-test-key' });
    geminiSdk.__generateContent.mockResolvedValue({ response: { text: () => 'gemini answer' } });

    await expect(ai.answerQuestion('hi')).resolves.toBe('gemini answer');
    expect(geminiSdk.__getGenerativeModel).toHaveBeenCalledWith(
      { model: 'gemini-3.5-flash-lite' },
      { timeout: 1234 }
    );
  });

  test('a retired GEMINI_MODEL from an old .env is remapped instead of failing every call', async () => {
    const { ai } = loadServices({ OPENROUTER_API_KEY: '', GEMINI_API_KEY: 'gemini-test-key', GEMINI_MODEL: 'gemini-1.5-flash' });

    expect(ai.model).toBe('gemini-3.5-flash-lite');
  });

  test('an empty Gemini completion is a provider failure, not a successful empty answer', async () => {
    const { ai, geminiSdk } = loadServices({ OPENROUTER_API_KEY: '', GEMINI_API_KEY: 'gemini-test-key' });
    geminiSdk.__generateContent.mockResolvedValue({ response: { text: () => '   ' } });

    await expect(ai.answerQuestion('hi')).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
      statusCode: 503
    });
  });

  test('missing keys degrade gracefully: chat 503s, plans/feedback/tutor return deterministic fallbacks', async () => {
    const { ai } = loadServices({ OPENROUTER_API_KEY: '', GEMINI_API_KEY: '' });

    expect(ai.isAvailable()).toBe(false);
    await expect(ai.answerQuestion('hi')).rejects.toMatchObject({ code: 'AI_PROVIDER_UNAVAILABLE' });

    const plan = await ai.generateStudyPlan(undefined);
    expect(plan.weeks).toHaveLength(2);
    expect(JSON.stringify(plan)).not.toContain('undefined');

    const feedback = await ai.generateAssignmentFeedback({ not: 'text' });
    expect(feedback.gradeRange).toBeDefined();

    const tutor = await ai.getPersonalizedTutorRecommendations(undefined);
    expect(tutor.actionPlan).toBeDefined();
  });

  test('assignment feedback uses OpenRouter when it is the only configured provider', async () => {
    const { ai } = loadServices(CHAT_ENV);
    installFetch(() => okText(JSON.stringify({ strengths: ['clear'], gradeRange: '80-90%' })));

    await expect(ai.generateAssignmentFeedback('my essay', 'standard rubric'))
      .resolves.toMatchObject({ gradeRange: '80-90%' });
  });

  test('study plan returns the deterministic fallback when every model returns malformed JSON', async () => {
    const { ai } = loadServices(CHAT_ENV);
    installFetch(() => okText('definitely not json'));

    const plan = await ai.generateStudyPlan({
      subjects: ['Maths'], attendance: [], marks: [], preferences: { studyHours: 4, preferredTime: 'morning' }
    });

    expect(plan.weeks).toHaveLength(2);
    expect(plan.weeks[0].days).toHaveLength(6);
  });

  test('an empty question is rejected at the service boundary', async () => {
    const { ai } = loadServices(CHAT_ENV);
    installFetch(() => okText('unused'));

    await expect(ai.answerQuestion('   ')).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('AI routes', () => {
  test('rejects non-string assignment text, bad study-plan preferences and non-string tutor goals', async () => {
    const { ai } = loadServices({ OPENROUTER_API_KEY: '', GEMINI_API_KEY: '' });
    const router = require('../routes/ai.routes');
    const firebase = require('../database/firebase');
    const { startHarness } = require('../test-utils/route-harness');
    const { tokenFor, USERS } = require('../test-utils/fixtures');

    firebase.__reset();
    firebase.__seed('users', USERS.student.id, USERS.student);

    const api = startHarness('/api/ai', router);
    try {
      const token = tokenFor(USERS.student);

      const badAssignment = await api.post('/api/ai/assignment-feedback', { assignmentText: { x: 1 } }, { token });
      expect(badAssignment.status).toBe(400);

      const badPreferences = await api.post('/api/ai/study-plan', { preferences: 'morning please' }, { token });
      expect(badPreferences.status).toBe(400);
      expect(badPreferences.body.message).toMatch(/preferences must be an object/);

      const badHours = await api.post('/api/ai/study-plan', { preferences: { studyHours: 'soon' } }, { token });
      expect(badHours.status).toBe(400);

      const badGoals = await api.post('/api/ai/tutor-recommendations', { goals: ['become', 'great'] }, { token });
      expect(badGoals.status).toBe(400);

      // The chat route must not report an empty completion as success.
      ai.useOpenRouter = true;
      ai.answerQuestion = jest.fn(async () => '   ');
      const emptyChat = await api.post('/api/ai/chat', { message: 'hi' });
      expect(emptyChat.status).toBe(503);
      expect(emptyChat.body.code).toBe('AI_PROVIDER_UNAVAILABLE');
      expect(ai.answerQuestion).toHaveBeenCalled();
      delete ai.answerQuestion;
    } finally {
      await api.close();
    }
  });
});
