/**
 * @jest-environment jsdom
 *
 * Phase 1 AI-client regressions for the REAL Chatbot class
 * (client/js/chatbot.js) and the student AI assistant page markup.
 * All fetch calls are mocked — no real network requests are made.
 */

const fs = require('fs');
const path = require('path');

const Chatbot = require('../client/js/chatbot.js');

// Prototype-only instance: methods under test do not need the constructor.
function makeBot(overrides = {}) {
  const bot = Object.create(Chatbot.prototype);
  bot.userRole = 'student';
  bot.pageContext = 'dashboard';
  bot.messages = [];
  bot.isLoading = false;
  bot.isOpen = false;
  bot.faqDatabases = { student: {}, teacher: {}, admin: {}, guest: {} };
  Object.assign(bot, overrides);
  return bot;
}

function botWithDom() {
  document.body.innerHTML = `
    <div id="msgs"></div>
    <input id="inp" type="text">
    <button id="send" type="button">Send</button>
    <button id="stop" type="button" hidden>Stop</button>
    <div id="quick"><button type="button" class="quick-action-btn">Q</button></div>
  `;
  const bot = makeBot();
  bot.messagesContainer = document.getElementById('msgs');
  bot.input = document.getElementById('inp');
  bot.sendBtn = document.getElementById('send');
  bot.stopBtn = document.getElementById('stop');
  bot.quickActionsContainer = document.getElementById('quick');
  return bot;
}

beforeEach(() => {
  jest.restoreAllMocks();
  localStorage.clear();
  global.fetch = jest.fn();
});

describe('renderSafeMarkdown — escape first, allow-listed links only', () => {
  const bot = makeBot();

  test('escapes raw HTML instead of injecting it', () => {
    const html = bot.renderSafeMarkdown('<script>alert(1)</script> <img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  test('renders bold/italic/inline code', () => {
    const html = bot.renderSafeMarkdown('**bold** and *italic* and `x < y`');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<code>x &lt; y</code>');
  });

  test('fenced code is escaped and not formatted', () => {
    const html = bot.renderSafeMarkdown('```\n<b>**not bold**</b>\n```');
    expect(html).toContain('<pre><code>');
    expect(html).toContain('&lt;b&gt;**not bold**&lt;/b&gt;');
    expect(html).not.toContain('<b>');
  });

  test('https links get noopener; javascript:/data:/protocol-relative stay literal', () => {
    const ok = bot.renderSafeMarkdown('[docs](https://example.com/a?x=1&y=2)');
    expect(ok).toContain('href="https://example.com/a?x=1&amp;y=2"');
    expect(ok).toContain('target="_blank"');
    expect(ok).toContain('rel="noopener noreferrer"');

    for (const bad of ['[x](javascript:alert(1))', '[x](JaVaScRiPt:alert(1))', '[x](data:text/html,hi)', '[x](//evil.example/phish)']) {
      const html = bot.renderSafeMarkdown(bad);
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('href="javascript:');
      expect(html).not.toContain('href="//evil');
    }
  });

  test('internal links render without target', () => {
    const html = bot.renderSafeMarkdown('[marks](/dashboard/student-marks.html)');
    expect(html).toContain('<a href="/dashboard/student-marks.html">marks</a>');
    expect(html).not.toContain('target=');
  });
});

describe('getAiUnavailableResponse — friendly, specific, never leaks server config', () => {
  const bot = makeBot();

  test.each([
    ['timeout', 'too long'],
    ['rate-limit', 'Too many'],
    ['session', 'session'],
    ['network', "couldn't reach"],
    ['empty', 'empty reply']
  ])('%s -> friendly specific message, never blank', (kind, needle) => {
    const text = bot.getAiUnavailableResponse(kind);
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text.toLowerCase()).toContain(needle.toLowerCase());
  });

  test('default (no provider) says AI is not available right now', () => {
    expect(bot.getAiUnavailableResponse()).toContain('available right now');
    expect(bot.getAiUnavailableResponse('unavailable')).toContain('available right now');
  });

  test('raw server reason mentioning env vars is never echoed', () => {
    const text = bot.getAiUnavailableResponse('Please configure OPENROUTER_API_KEY or GEMINI_API_KEY.');
    expect(text).not.toContain('OPENROUTER_API_KEY');
    expect(text).not.toContain('GEMINI_API_KEY');
    expect(text).toContain('available right now');
  });
});

describe('getResponse — API contract and failure handling (fetch mocked)', () => {
  test('503 AI_PROVIDER_UNAVAILABLE returns friendly unavailable, without leaking config', async () => {
    const bot = makeBot();
    global.fetch.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ success: false, code: 'AI_PROVIDER_UNAVAILABLE', message: 'configure OPENROUTER_API_KEY' })
    });
    const out = await bot.getResponse('what is the capital of France');
    expect(out).toContain('available right now');
    expect(out).not.toContain('OPENROUTER_API_KEY');
    expect(global.fetch.mock.calls[0][1].body.toString()).toContain('capital of France');
  });

  test('429 returns a rate-limit message instead of a generic break', async () => {
    const bot = makeBot();
    global.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ success: false, message: 'Too many chat requests. Please sign in or try again later.' })
    });
    const out = await bot.getResponse('explain photosynthesis');
    expect(out).toContain('Too many chat requests');
  });

  test('200 with whitespace-only response falls back locally — never a blank bubble', async () => {
    const bot = makeBot();
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, response: '   ' })
    });
    const out = await bot.getResponse('what is the capital of France');
    expect(typeof out).toBe('string');
    expect(out.trim().length).toBeGreaterThan(0);
    expect(out).toContain('Forum');
  });

  test('200 with only data.content (contract variant) is rendered as safe markdown', async () => {
    const bot = makeBot();
    global.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { role: 'assistant', content: '**Paris** is the capital.' } })
    });
    const out = await bot.getResponse('what is the capital of France');
    expect(out).toContain('<strong>Paris</strong>');
  });

  test('AbortError from fetch propagates so sendMessage can show stopped/timeout', async () => {
    const bot = makeBot();
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    global.fetch.mockRejectedValue(abortError);
    const signal = { aborted: false };
    let caught = null;
    try {
      await bot.getResponse('explain gravity', signal);
    } catch (err) {
      caught = err;
    }
    expect(caught && caught.name).toBe('AbortError');
    expect(global.fetch.mock.calls[0][1].signal).toBe(signal);
  });

  test('no network call is made for greetings', async () => {
    const bot = makeBot();
    const out = await bot.getResponse('hello');
    expect(out.trim().length).toBeGreaterThan(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('conversation history — kept and bounded', () => {
  test('addMessage records plain-text turns and caps history at 20', () => {
    const bot = botWithDom();
    for (let i = 0; i < 30; i++) {
      bot.addMessage(`<strong>turn ${i}</strong>`, i % 2 ? 'user' : 'bot');
    }
    expect(bot.messages.length).toBeLessThanOrEqual(20);
    expect(bot.messages[bot.messages.length - 1].content).toContain('turn 29');
    // Tags are stripped from stored history.
    expect(bot.messages.every((turn) => !turn.content.includes('<strong>'))).toBe(true);
  });

  test('addMessage never renders a blank bot bubble', () => {
    const bot = botWithDom();
    bot.addMessage('   ', 'bot');
    bot.addMessage(null, 'bot');
    const bubbles = bot.messagesContainer.querySelectorAll('.chat-message.bot');
    expect(bubbles.length).toBe(2);
    bubbles.forEach((bubble) => expect(bubble.textContent.trim().length).toBeGreaterThan(0));
  });

  test('buildConversationContext stays within the server 1000-char context cap', () => {
    const bot = makeBot();
    bot.messages = Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `turn ${i} ${'x'.repeat(400)}`
    }));
    const ctx = bot.buildConversationContext('User role: student', 'latest question');
    expect(ctx.length).toBeLessThanOrEqual(1000);
    expect(ctx).toContain('User role: student');
    expect(ctx).toContain('Recent conversation:');
  });
});

describe('sendMessage — length guard, stop/cancel, loading reset', () => {
  test('over-long message is explained, draft kept, and no fetch is made', async () => {
    const bot = botWithDom();
    bot.input.value = 'x'.repeat(2001);
    await bot.sendMessage();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(bot.messagesContainer.textContent).toContain('2000 characters');
    expect(bot.input.value.length).toBe(2001);
    expect(bot.isLoading).toBe(false);
  });

  test('Stop aborts the in-flight request, shows a stopped notice, resets loading', async () => {
    const bot = botWithDom();
    // Pending forever unless aborted — like a slow provider. Stop must
    // settle it via the AbortSignal, not via a late resolution.
    global.fetch.mockImplementation((url, opts) => new Promise((resolve, reject) => {
      const fail = () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (opts.signal && opts.signal.aborted) { fail(); return; }
      opts.signal.addEventListener('abort', fail);
    }));

    bot.input.value = 'what is the capital of France';
    const pending = bot.sendMessage();
    // Let sendMessage reach the fetch, then stop it.
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(bot.isLoading).toBe(true);
    expect(document.getElementById('typingIndicator')).not.toBeNull();
    expect(bot.stopBtn.hidden).toBe(false);

    bot.stopRequest();
    await pending;

    expect(bot.messagesContainer.textContent).toContain('Stopped');
    expect(bot.messagesContainer.textContent).not.toContain('late answer');
    expect(bot.isLoading).toBe(false);
    expect(bot.stopBtn.hidden).toBe(true);
    expect(bot.sendBtn.disabled).toBe(false);
    expect(document.getElementById('typingIndicator')).toBeNull();
  });
});

describe('misc hardening', () => {
  test('escapeHtml escapes markup and quotes, tolerates null', () => {
    const bot = makeBot();
    expect(bot.escapeHtml('<a href="x">\'&')).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
    expect(bot.escapeHtml(null)).toBe('');
  });

  test('getAccessToken reads APP.Storage, JSON-stringified, and plain tokens', () => {
    const bot = makeBot();
    expect(bot.getAccessToken()).toBeNull();
    localStorage.setItem('accessToken', 'plain-token');
    expect(bot.getAccessToken()).toBe('plain-token');
    localStorage.setItem('accessToken', JSON.stringify('json-token'));
    expect(bot.getAccessToken()).toBe('json-token');
  });

  test('solveMath returns null for non-finite results instead of "Infinity"', () => {
    const bot = makeBot();
    expect(bot.solveMath('999 ^ 999')).toBeNull();
    expect(bot.solveMath('2 + 2')).toContain('4');
  });
});

describe('student-ai-assistant.html and chatbot CSS (static checks)', () => {
  const page = fs.readFileSync(path.join(__dirname, '../client/dashboard/student-ai-assistant.html'), 'utf8');
  const siteCss = fs.readFileSync(path.join(__dirname, '../client/css/site/chatbot.css'), 'utf8');
  // Legacy client/css/chatbot.css was deleted (cleanup-legacy-css12.md):
  // it was never loaded at runtime (all pages/SW precache resolve to
  // site/chatbot.css), so its mirrored assertions now target siteCss only.

  test('page AI fetches go through the timeout/abort helper with in-flight guards', () => {
    expect(page).toContain('fetchAiJson');
    expect(page).toContain('AbortController');
    expect(page).toContain('aiInFlight');
    // The old empty-Bearer header construction is gone.
    expect(page).not.toContain("|| ''}`");
    expect(page).toContain('id="studyHoursError"');
    expect(page).toContain('bot.open()');
  });

  test('chatbot stylesheet styles the Stop button, typing dots, and code blocks', () => {
    expect(siteCss).toContain('.chatbot-stop');
    expect(siteCss).toContain('pre-line');
    expect(siteCss).toContain('.chat-message code');
    expect(siteCss).toContain('.typing-indicator span');
    expect(siteCss).toMatch(/@keyframes chatbot-typing/);
    expect(siteCss).toContain('font-size: 16px');
  });
});
