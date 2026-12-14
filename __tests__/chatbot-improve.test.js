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
    <textarea id="inp" class="chatbot-input" rows="1"></textarea>
    <div id="counter" class="chatbot-char-counter" hidden></div>
    <span id="statusDot" class="chatbot-status-dot"></span>
    <span id="statusText" class="chatbot-status-text"></span>
    <button id="send" type="button">Send</button>
    <button id="stop" type="button" hidden>Stop</button>
    <button id="clear" type="button">Clear</button>
    <div id="quick"><button type="button" class="quick-action-btn">Q</button></div>
  `;
  const bot = makeBot();
  bot.messagesContainer = document.getElementById('msgs');
  bot.input = document.getElementById('inp');
  bot.charCounter = document.getElementById('counter');
  bot.statusDot = document.getElementById('statusDot');
  bot.statusTextEl = document.getElementById('statusText');
  bot.sendBtn = document.getElementById('send');
  bot.stopBtn = document.getElementById('stop');
  bot.clearBtn = document.getElementById('clear');
  bot.quickActionsContainer = document.getElementById('quick');
  return bot;
}

// Bot wired through the real attachEventListeners() (exact IDs it looks up).
function botWithAttachDom() {
  document.body.innerHTML = `
    <button id="tgl" type="button">toggle</button>
    <div id="panel">
      <span id="chatbotStatusDot" class="chatbot-status-dot"></span>
      <span id="chatbotStatusText" class="chatbot-status-text"></span>
      <button type="button" class="chatbot-close">x</button>
      <button type="button" id="chatbotClear" class="quick-action-btn chatbot-clear">Clear</button>
      <div id="chatbotMessages"></div>
      <div id="chatbotQuickActions"></div>
      <textarea id="chatbotInput" class="chatbot-input" rows="1"></textarea>
      <div id="chatbotCharCounter" class="chatbot-char-counter" hidden></div>
      <button id="chatbotSend" type="button">Send</button>
      <button id="chatbotStop" type="button" hidden>Stop</button>
    </div>
  `;
  const bot = makeBot();
  bot.container = document.getElementById('panel');
  bot.toggleBtn = document.getElementById('tgl');
  bot.messagesContainer = document.getElementById('chatbotMessages');
  bot.input = document.getElementById('chatbotInput');
  bot.quickActionsContainer = document.getElementById('chatbotQuickActions');
  bot.sendBtn = document.getElementById('chatbotSend');
  bot.stopBtn = document.getElementById('chatbotStop');
  bot.statusDot = document.getElementById('chatbotStatusDot');
  bot.statusTextEl = document.getElementById('chatbotStatusText');
  bot.clearBtn = document.getElementById('chatbotClear');
  bot.charCounter = document.getElementById('chatbotCharCounter');
  bot.attachEventListeners();
  return bot;
}

// jsdom has no layout; stub the three metrics scroll stickiness reads.
function stubScroll(el, scrollTop) {
  Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: 200, configurable: true });
  Object.defineProperty(el, 'scrollTop', { value: scrollTop, writable: true, configurable: true });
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

  test('unclosed code fence renders to end of reply, escaped', () => {
    const html = bot.renderSafeMarkdown('before\n```\ncode <b>still code</b>');
    expect(html).toContain('<pre><code>');
    expect(html).toContain('code &lt;b&gt;still code&lt;/b&gt;');
    expect(html).not.toContain('<b>');
  });

  test('mixed markdown + HTML payload: markup escaped, bad link stays literal', () => {
    const html = bot.renderSafeMarkdown('**<script>alert(1)</script>** [x](javascript:alert(1)) <img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<a ');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img');
  });

  test('link URL with quote-breakout attempt stays literal text', () => {
    const html = bot.renderSafeMarkdown('[x](https://example.com/"onclick="alert(1))');
    expect(html).not.toContain('<a ');
    expect(html).toContain('&quot;onclick=&quot;');
  });

  test('link URL with balanced parens is not truncated at the first ")"', () => {
    const html = bot.renderSafeMarkdown('[wiki](https://en.example/wiki/Foo_(bar))');
    expect(html).toContain('href="https://en.example/wiki/Foo_(bar)"');
  });

  test('nested bullet lines keep their text (flattened, never dropped)', () => {
    const html = bot.renderSafeMarkdown('- one\n  - nested\n- two');
    expect(html).toContain('• one');
    expect(html).toContain('• nested');
    expect(html).toContain('• two');
  });

  test('backslash URLs stay literal (protocol-relative bypass via /\\ and /\\/ rejected)', () => {
    const bad = [
      '[x](/\\evil.example/phish)',
      '[x](/\\/evil.example/phish)',
      '[x](https:\\\\evil.example/phish)',
      '[x](https://example.com/a\\b)'
    ];
    for (const input of bad) {
      const html = bot.renderSafeMarkdown(input);
      expect(html).not.toContain('<a ');
      expect(html).not.toContain('evil.example"');
      expect(html).not.toContain('href="/');
    }
    // Positive controls: ordinary internal + external links still render.
    expect(bot.renderSafeMarkdown('[marks](/dashboard/student-marks.html)'))
      .toContain('<a href="/dashboard/student-marks.html">marks</a>');
    expect(bot.renderSafeMarkdown('[docs](https://example.com/a)'))
      .toContain('<a href="https://example.com/a"');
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

  test('401 returns a session message with a labelled sign-in link', async () => {
    const bot = makeBot();
    global.fetch.mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false, message: 'Unauthorized' })
    });
    const out = await bot.getResponse('explain photosynthesis');
    expect(out.toLowerCase()).toContain('session');
    expect(out).toContain('href="/login.html"');
    expect(out).toContain('sign in again');
  });

  test('network failure (offline / dropped connection) returns a network message', async () => {
    const bot = makeBot();
    global.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const out = await bot.getResponse('explain photosynthesis');
    expect(out).toContain("couldn't reach");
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

  test('buildConversationContext excludes a >500-char current turn (stored form is sliced)', () => {
    const bot = makeBot();
    bot.messages = [
      { role: 'assistant', content: 'previous answer' },
      { role: 'user', content: 'y'.repeat(500) }
    ];
    const ctx = bot.buildConversationContext('User role: student', 'y'.repeat(600));
    expect(ctx).toContain('previous answer');
    // The current turn must not be duplicated into context (it is the `message`).
    expect(ctx).not.toContain('yyy');
  });

  test('buildConversationContext budget slice drops the partial first line', () => {
    const bot = makeBot();
    bot.messages = Array.from({ length: 10 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `turn${i} ${'z'.repeat(200)}`
    }));
    const ctx = bot.buildConversationContext('User role: student', 'latest question');
    expect(ctx.length).toBeLessThanOrEqual(1000);
    const historyPart = ctx.split('Recent conversation:\n')[1] || '';
    expect(historyPart.split('\n')[0]).toMatch(/^(User|Assistant):/);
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

  test('Stop during the pre-fetch pause still cancels a local (greeting) reply', async () => {
    const bot = botWithDom();
    bot.input.value = 'hello';
    const pending = bot.sendMessage();
    expect(bot.isLoading).toBe(true);
    bot.stopRequest();
    await pending;
    expect(global.fetch).not.toHaveBeenCalled();
    expect(bot.messagesContainer.textContent).toContain('Stopped');
    expect(bot.isLoading).toBe(false);
    expect(document.getElementById('typingIndicator')).toBeNull();
  });

  test('AbortError without Stop (30s timeout firing) shows the timeout wording', async () => {
    const bot = botWithDom();
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    global.fetch.mockRejectedValue(abortError);
    bot.input.value = 'explain gravity in detail';
    await bot.sendMessage();
    expect(bot.messagesContainer.textContent).toContain('too long');
    expect(bot.isLoading).toBe(false);
  });

  test('send while loading explains once, keeps the draft, and fetches nothing', async () => {
    const bot = botWithDom();
    bot.isLoading = true;
    bot.input.value = 'next question';
    await bot.sendMessage();
    await bot.sendMessage();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(bot.input.value).toBe('next question');
    const notices = bot.messagesContainer.textContent.match(/still answering/g) || [];
    expect(notices.length).toBe(1);
  });

  test('over-long draft is explained even while a reply is in flight', async () => {
    const bot = botWithDom();
    bot.isLoading = true;
    bot.input.value = 'x'.repeat(2001);
    await bot.sendMessage();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(bot.messagesContainer.textContent).toContain('2000 characters');
  });

  test('a stale request finishing does not hide the newer typing indicator', async () => {
    const bot = botWithDom();
    let resolveFetch;
    global.fetch.mockImplementation(() => new Promise((resolve) => { resolveFetch = resolve; }));
    bot.input.value = 'explain gravity';
    const pending = bot.sendMessage();
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(bot.isLoading).toBe(true);
    bot._requestSeq += 1; // a newer request now owns loading state/typing
    resolveFetch({ ok: true, status: 200, json: async () => ({ success: true, response: 'late answer' }) });
    await pending;
    expect(bot.messagesContainer.textContent).not.toContain('late answer');
    expect(document.getElementById('typingIndicator')).not.toBeNull();
    expect(bot.isLoading).toBe(true);
  });

  test('completion does not steal focus from where the user moved it', async () => {
    const bot = botWithDom();
    bot.isOpen = true;
    const elsewhere = document.createElement('button');
    elsewhere.type = 'button';
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    bot.input.value = 'hello';
    await bot.sendMessage();
    expect(document.activeElement).toBe(elsewhere);
  });

  test('completion returns focus to the input when composing there', async () => {
    const bot = botWithDom();
    bot.isOpen = true;
    bot.input.focus();
    bot.input.value = 'hello';
    await bot.sendMessage();
    // sendMessage clears the input but focus (already in it) is retained.
    expect(document.activeElement).toBe(bot.input);
  });
});

describe('open/close — inert closed panel, focus restore, history retained', () => {
  test('open removes inert/aria-hidden and focuses input; close restores focus to toggle', () => {
    document.body.innerHTML = `
      <button id="tgl" type="button">toggle</button>
      <div id="panel"><div id="msgs"></div><textarea id="inp" rows="1"></textarea></div>
    `;
    const bot = makeBot();
    bot.container = document.getElementById('panel');
    bot.toggleBtn = document.getElementById('tgl');
    bot.messagesContainer = document.getElementById('msgs');
    bot.input = document.getElementById('inp');

    bot.open();
    expect(bot.container.hasAttribute('inert')).toBe(false);
    expect(bot.container.hasAttribute('aria-hidden')).toBe(false);
    expect(bot.toggleBtn.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(bot.input);

    bot.addMessage('keep me across reopen', 'bot');
    bot.close();
    expect(bot.container.hasAttribute('inert')).toBe(true);
    expect(bot.container.getAttribute('aria-hidden')).toBe('true');
    expect(bot.toggleBtn.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(bot.toggleBtn);

    // Reopen: conversation DOM/history are retained, not rebuilt.
    bot.open();
    expect(bot.messagesContainer.textContent).toContain('keep me across reopen');
    expect(bot.messages.some((turn) => turn.content.includes('keep me'))).toBe(true);
  });

  test('a real instance starts closed with no input maxlength (paste is explained, not silently truncated)', () => {
    document.body.innerHTML = '';
    const bot = new Chatbot();
    expect(bot.input.getAttribute('maxlength')).toBeNull();
    // Multiline compose: auto-growing textarea, one row to start.
    expect(bot.input.tagName).toBe('TEXTAREA');
    expect(bot.input.getAttribute('rows')).toBe('1');
    expect(bot.container.hasAttribute('inert')).toBe(true);
    expect(bot.isOpen).toBe(false);
    document.body.innerHTML = '';
  });
});

describe('Escape and IME Enter handling', () => {
  test('Escape claims only the open panel: first press stops, second (even while settling) closes', () => {
    const bot = botWithAttachDom();
    const abort = jest.fn();
    bot.abortController = { abort };
    bot.isLoading = true;

    bot.isOpen = false;
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(abort).not.toHaveBeenCalled();
    expect(bot._stopRequested).toBeFalsy();

    bot.isOpen = true;
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(abort).toHaveBeenCalledTimes(1);
    expect(bot.isOpen).toBe(true);

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(bot.isOpen).toBe(false);
  });

  test('Enter during IME composition does not send; plain Enter does', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.input.value = 'hello';

    const composing = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true });
    bot.input.dispatchEvent(composing);
    expect(bot.sendMessage).not.toHaveBeenCalled();

    bot.input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('Shift+Enter in the textarea does not send (newline allowed)', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.input.value = 'line one';
    bot.input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });
});

describe('scroll stickiness', () => {
  test('bot reply does not yank a reader scrolled up through history', () => {
    const bot = botWithDom();
    stubScroll(bot.messagesContainer, 0);
    bot.addMessage('new reply while reading history', 'bot');
    expect(bot.messagesContainer.scrollTop).toBe(0);
  });

  test('bot reply sticks when the reader is already near the bottom', () => {
    const bot = botWithDom();
    stubScroll(bot.messagesContainer, 800);
    bot.addMessage('new reply at bottom', 'bot');
    expect(bot.messagesContainer.scrollTop).toBe(1000);
  });

  test('the user own message always sticks to the bottom', () => {
    const bot = botWithDom();
    stubScroll(bot.messagesContainer, 0);
    bot.addMessage('my own message', 'user');
    expect(bot.messagesContainer.scrollTop).toBe(1000);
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

  test('classifyQuestion tolerates null/undefined/non-string instead of throwing', () => {
    const bot = makeBot();
    expect(bot.classifyQuestion(null)).toBe('general');
    expect(bot.classifyQuestion(undefined)).toBe('general');
    expect(bot.classifyQuestion(42)).toBe('general');
  });

  test('solveMath returns null for non-finite results instead of "Infinity"', () => {
    const bot = makeBot();
    expect(bot.solveMath('999 ^ 999')).toBeNull();
    expect(bot.solveMath('2 + 2')).toContain('4');
  });
});

describe('source tags — every bot bubble labelled by provenance', () => {
  test('bot bubbles carry the right tag + data-source; user bubbles carry none', () => {
    const bot = botWithDom();
    bot.addMessage('server text', 'bot', 'ai');
    bot.addMessage('faq text', 'bot', 'portal');
    bot.addMessage('maths text', 'bot', 'offline');
    bot.addMessage('down text', 'bot', 'unavailable');
    bot.addMessage('mine', 'user');

    const bubbles = bot.messagesContainer.querySelectorAll('.chat-message.bot');
    expect(bubbles.length).toBe(4);
    expect(bubbles[0].dataset.source).toBe('ai');
    expect(bubbles[0].querySelector('.chat-source-tag').textContent).toBe('AI answer');
    expect(bubbles[1].dataset.source).toBe('portal');
    expect(bubbles[1].querySelector('.chat-source-tag').textContent).toBe('Built-in portal answer');
    expect(bubbles[2].dataset.source).toBe('offline');
    expect(bubbles[2].querySelector('.chat-source-tag').textContent).toBe('Offline helper');
    expect(bubbles[3].dataset.source).toBe('unavailable');
    expect(bubbles[3].querySelector('.chat-source-tag').textContent).toBe('Unavailable notice');

    const userBubble = bot.messagesContainer.querySelector('.chat-message.user');
    expect(userBubble.querySelector('.chat-source-tag')).toBeNull();
    expect(userBubble.querySelector('.chat-copy-btn')).toBeNull();
    // History stores the answer text only — tag/button text never enters it.
    expect(bot.messages.some((turn) => turn.content.includes('AI answer'))).toBe(false);
  });

  test('a bot bubble with no explicit source still gets a tag (portal default); blank fallback is unavailable', () => {
    const bot = botWithDom();
    bot.addMessage('plain bot reply', 'bot');
    bot.addMessage('   ', 'bot');
    const bubbles = bot.messagesContainer.querySelectorAll('.chat-message.bot');
    expect(bubbles[0].querySelector('.chat-source-tag').textContent).toBe('Built-in portal answer');
    expect(bubbles[1].dataset.source).toBe('unavailable');
    expect(bubbles[1].querySelector('.chat-source-tag').textContent).toBe('Unavailable notice');
  });

  test('getResponse records provenance: ai / portal (FAQ+greeting) / unavailable / offline', async () => {
    const faqBot = makeBot();
    faqBot.initRoleConfig();
    const faqOut = await faqBot.getResponse('how do I check my attendance');
    expect(faqOut).toContain('Attendance');
    expect(faqBot._lastResponseSource).toBe('portal');
    expect(global.fetch).not.toHaveBeenCalled();

    const greetBot = makeBot();
    await greetBot.getResponse('hello');
    expect(greetBot._lastResponseSource).toBe('portal');

    const aiBot = makeBot();
    global.fetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, response: '**Paris** is the capital.' })
    });
    const aiOut = await aiBot.getResponse('what is the capital of France');
    expect(aiOut).toContain('<strong>Paris</strong>');
    expect(aiBot._lastResponseSource).toBe('ai');

    const downBot = makeBot();
    global.fetch.mockResolvedValue({
      ok: false, status: 503,
      json: async () => ({ success: false, code: 'AI_PROVIDER_UNAVAILABLE', message: 'configure OPENROUTER_API_KEY' })
    });
    await downBot.getResponse('what is the capital of France');
    expect(downBot._lastResponseSource).toBe('unavailable');

    const offlineBot = makeBot();
    global.fetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, response: '   ' })
    });
    const offlineOut = await offlineBot.getResponse('what is the capital of France');
    expect(offlineOut).toContain('Forum');
    expect(offlineBot._lastResponseSource).toBe('offline');
  });

  test('sendMessage tags the rendered bubble from the recorded source', async () => {
    const bot = botWithDom();
    global.fetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, response: 'Fresh answer.' })
    });
    bot.input.value = 'explain gravity in detail';
    await bot.sendMessage();
    const tagged = bot.messagesContainer.querySelector('.chat-message.bot .chat-source-tag');
    expect(tagged).not.toBeNull();
    expect(tagged.textContent).toBe('AI answer');
    expect(bot.messagesContainer.textContent).toContain('Fresh answer.');
  });
});

describe('header status — dynamic Online/Offline + AI-unavailable, never always Online', () => {
  function stubOnLine(value) {
    Object.defineProperty(window.navigator, 'onLine', { value, configurable: true });
  }

  afterEach(() => { stubOnLine(true); });

  test('online state shows Online + role mode; offline state shows Offline and dims the dot', () => {
    const bot = botWithDom();
    stubOnLine(true);
    bot.updateStatusDisplay();
    expect(bot.statusTextEl.textContent).toContain('Online');
    expect(bot.statusTextEl.textContent).toContain('Student');
    expect(bot.statusDot.classList.contains('chatbot-status-dot-offline')).toBe(false);

    stubOnLine(false);
    bot.updateStatusDisplay();
    expect(bot.statusTextEl.textContent).toContain('Offline');
    expect(bot.statusDot.classList.contains('chatbot-status-dot-offline')).toBe(true);
  });

  test('window offline/online events repaint the status', () => {
    const bot = botWithAttachDom();
    stubOnLine(false);
    window.dispatchEvent(new window.Event('offline'));
    expect(bot.statusTextEl.textContent).toContain('Offline');
    stubOnLine(true);
    window.dispatchEvent(new window.Event('online'));
    expect(bot.statusTextEl.textContent).toContain('Online');
  });

  test('an unavailable bubble flips the header to AI unavailable; an AI answer restores Online', () => {
    const bot = botWithDom();
    stubOnLine(true);
    bot.addMessage('The AI assistant is taking a short break.', 'bot', 'unavailable');
    expect(bot.statusTextEl.textContent).toContain('AI unavailable');
    bot.addMessage('Recovered answer.', 'bot', 'ai');
    expect(bot.statusTextEl.textContent).toContain('Online');
  });
});

describe('bubble Copy button', () => {
  function stubClipboard() {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, 'clipboard', { value: { writeText }, configurable: true });
    return writeText;
  }

  afterEach(() => {
    try { delete window.navigator.clipboard; } catch (_) { /* jsdom shape varies */ }
    try { delete document.execCommand; } catch (_) { /* absent by default */ }
  });

  test('clipboard API copies bubble text without the source tag or button labels', async () => {
    const bot = botWithDom();
    bot.addMessage('<strong>Paris</strong> answer', 'bot', 'ai');
    const bubble = bot.messagesContainer.querySelector('.chat-message.bot');
    const btn = bubble.querySelector('.chat-copy-btn');
    expect(btn).not.toBeNull();
    const writeText = stubClipboard();
    const ok = await bot.copyBubbleText(bubble, btn);
    expect(ok).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe('Paris answer');
    expect(btn.textContent).toBe('Copied');
  });

  test('without the clipboard API it falls back to textarea-select + execCommand', async () => {
    try { delete window.navigator.clipboard; } catch (_) { /* ignore */ }
    document.execCommand = jest.fn(() => true);
    const bot = botWithDom();
    bot.addMessage('fallback copy text', 'bot', 'portal');
    const bubble = bot.messagesContainer.querySelector('.chat-message.bot');
    const btn = bubble.querySelector('.chat-copy-btn');
    const ok = await bot.copyBubbleText(bubble, btn);
    expect(ok).toBe(true);
    expect(document.execCommand).toHaveBeenCalledWith('copy');
    expect(btn.textContent).toBe('Copied');
    // The temporary textarea is removed afterwards.
    expect(document.querySelectorAll('textarea').length).toBe(1); // only the compose box
  });

  test('clicking Copy in the wired panel copies through the delegation handler', async () => {
    const bot = botWithAttachDom();
    bot.addMessage('delegated copy', 'bot', 'ai');
    const writeText = stubClipboard();
    const btn = bot.messagesContainer.querySelector('.chat-copy-btn');
    expect(btn).not.toBeNull();
    btn.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledWith('delegated copy');
  });
});

describe('Clear chat — header button empties DOM + history, welcome returns', () => {
  test('clear button removes old turns from DOM and history and resets the draft', () => {
    const bot = botWithAttachDom();
    bot.addMessage('unique-old-turn-xyz', 'bot', 'ai');
    bot.lastUserMessage = 'unique-old-question';
    bot.input.value = 'typed draft';
    expect(bot.messagesContainer.textContent).toContain('unique-old-turn-xyz');

    document.getElementById('chatbotClear').click();

    expect(bot.messagesContainer.textContent).not.toContain('unique-old-turn-xyz');
    expect(bot.messages.some((turn) => turn.content.includes('unique-old-turn-xyz'))).toBe(false);
    expect(bot.messages.some((turn) => turn.content.includes('unique-old-question'))).toBe(false);
    expect(bot.lastUserMessage).toBeNull();
    expect(bot.input.value).toBe('');
    // Fresh welcome bubble is the new start.
    expect(bot.messagesContainer.textContent).toContain('ITER Assistant');
    expect(bot.messagesContainer.querySelectorAll('.chat-message.bot').length).toBe(1);
  });

  test('clearChat during an in-flight request suppresses the late reply but still resets loading', async () => {
    const bot = botWithDom();
    global.fetch.mockImplementation((url, opts) => new Promise((resolve, reject) => {
      const fail = () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); };
      if (opts.signal && opts.signal.aborted) { fail(); return; }
      opts.signal.addEventListener('abort', fail);
    }));
    bot.input.value = 'explain gravity in detail';
    const pending = bot.sendMessage();
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(bot.isLoading).toBe(true);

    bot.clearChat();
    await pending;

    // Cleared DOM stays cleared: neither the sent question nor a stopped
    // notice from the aborted request reappears after the welcome bubble.
    expect(bot.messagesContainer.textContent).not.toContain('explain gravity in detail');
    expect(bot.messagesContainer.textContent).not.toContain('Stopped');
    expect(bot.isLoading).toBe(false);
    expect(document.getElementById('typingIndicator')).toBeNull();
  });
});

describe('Retry on error/unavailable bubbles', () => {
  test('unavailable bubbles get Retry (ai bubbles do not); Retry re-sends the last user message', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.lastUserMessage = 'explain gravity';
    bot.addMessage('good answer', 'bot', 'ai');
    bot.addMessage('The AI assistant is taking a short break.', 'bot', 'unavailable');

    const bubbles = bot.messagesContainer.querySelectorAll('.chat-message.bot');
    expect(bubbles[0].querySelector('.chat-retry-btn')).toBeNull();
    const retryBtn = bubbles[1].querySelector('.chat-retry-btn');
    expect(retryBtn).not.toBeNull();

    retryBtn.click();
    expect(bot.input.value).toBe('explain gravity');
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('retry on an OLD unavailable bubble resends ITS prompt, not the latest (fetch body)', async () => {
    const bot = botWithAttachDom();
    global.fetch.mockResolvedValue({
      ok: false, status: 503,
      json: async () => ({ success: false, code: 'AI_PROVIDER_UNAVAILABLE', message: 'configure OPENROUTER_API_KEY' })
    });

    bot.input.value = 'quantum zebra first prompt';
    await bot.sendMessage();
    bot.input.value = 'quantum zebra second prompt';
    await bot.sendMessage();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(bot.lastUserMessage).toBe('quantum zebra second prompt');

    const bubbles = bot.messagesContainer.querySelectorAll('.chat-message.bot[data-source="unavailable"]');
    expect(bubbles.length).toBe(2);
    // Each bubble carries its own originating prompt, snapshotted at creation.
    expect(bubbles[0].dataset.retryMessage).toBe('quantum zebra first prompt');
    expect(bubbles[1].dataset.retryMessage).toBe('quantum zebra second prompt');
    // Bound prompt lives in dataset only: not in bubble text, not in history.
    expect(bubbles[0].textContent).not.toContain('quantum zebra first prompt');
    expect(bot.messages.some((turn) => turn.content.includes('quantum zebra'))).toBe(true); // user turns recorded by sendMessage
    expect(bot.messages.filter((turn) => turn.role === 'assistant')
      .some((turn) => turn.content.includes('quantum zebra'))).toBe(false);

    const retryBtns = bot.messagesContainer.querySelectorAll('.chat-retry-btn');
    expect(retryBtns.length).toBe(2);
    retryBtns[0].click(); // OLD bubble, although lastUserMessage is now the second prompt

    // Retry goes through the normal send path (120ms pause before fetch).
    for (let i = 0; i < 100 && (global.fetch.mock.calls.length < 3 || bot.isLoading); i++) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(global.fetch).toHaveBeenCalledTimes(3);
    // Assert on the parsed `message` field: `context` legitimately contains
    // recent history (both prompts), so a raw-body substring check cannot
    // distinguish which prompt was actually resent.
    const retryBody = JSON.parse(global.fetch.mock.calls[2][1].body);
    expect(retryBody.message).toBe('quantum zebra first prompt');
    expect(retryBody.message).not.toContain('second');
    expect(bot.isLoading).toBe(false);
  });

  test('directly added unavailable bubbles snapshot lastUserMessage at creation; loading retry keeps the draft', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.lastUserMessage = 'prompt alpha';
    bot.addMessage('down one', 'bot', 'unavailable');
    bot.lastUserMessage = 'prompt beta';
    bot.addMessage('down two', 'bot', 'unavailable');

    const retryBtns = bot.messagesContainer.querySelectorAll('.chat-retry-btn');
    expect(retryBtns.length).toBe(2);
    retryBtns[0].click();
    expect(bot.input.value).toBe('prompt alpha');
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
    // Snapshot is dataset-only: recorded history holds bubble text, never prompts.
    expect(bot.messages.some((turn) => turn.content.includes('prompt alpha'))).toBe(false);
    expect(bot.messages.some((turn) => turn.content.includes('prompt beta'))).toBe(false);

    bot.isLoading = true;
    bot.sendMessage.mockClear();
    bot.input.value = 'draft in progress';
    retryBtns[1].click();
    expect(bot.sendMessage).not.toHaveBeenCalled();
    expect(bot.input.value).toBe('draft in progress');
  });

  test('Retry while a request is in flight does not send; it shows the loading notice once', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.isLoading = true;
    bot.lastUserMessage = 'explain gravity';
    bot.addMessage('The AI assistant is taking a short break.', 'bot', 'unavailable');
    const retryBtn = bot.messagesContainer.querySelector('.chat-retry-btn');
    retryBtn.click();
    retryBtn.click();
    expect(bot.sendMessage).not.toHaveBeenCalled();
    const notices = bot.messagesContainer.textContent.match(/still answering/g) || [];
    expect(notices.length).toBe(1);
  });

  test('Retry with no last user message is a no-op', () => {
    const bot = botWithAttachDom();
    bot.sendMessage = jest.fn();
    bot.lastUserMessage = null;
    bot.retryLastMessage();
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });
});

describe('textarea compose — auto-grow and character counter', () => {
  test('counter hidden at <=1600 chars; shows n/2000 above the threshold', () => {
    const bot = botWithDom();
    bot.input.value = 'x'.repeat(1600);
    bot.updateCharCounter();
    expect(bot.charCounter.hidden).toBe(true);

    bot.input.value = 'x'.repeat(1601);
    bot.updateCharCounter();
    expect(bot.charCounter.hidden).toBe(false);
    expect(bot.charCounter.textContent).toBe('1601/2000');

    bot.input.value = 'x'.repeat(2001);
    bot.updateCharCounter();
    expect(bot.charCounter.textContent).toBe('2001/2000');

    bot.input.value = 'short';
    bot.updateCharCounter();
    expect(bot.charCounter.hidden).toBe(true);
    expect(bot.charCounter.textContent).toBe('');
  });

  test('typing in the wired textarea updates the counter via the input event', () => {
    const bot = botWithAttachDom();
    bot.input.value = 'y'.repeat(1700);
    bot.input.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(bot.charCounter.hidden).toBe(false);
    expect(bot.charCounter.textContent).toBe('1700/2000');
  });

  test('autoGrowInput fits scrollHeight and caps at 120px', () => {
    const bot = botWithDom();
    Object.defineProperty(bot.input, 'scrollHeight', { value: 80, configurable: true });
    bot.autoGrowInput();
    expect(bot.input.style.height).toBe('80px');
    Object.defineProperty(bot.input, 'scrollHeight', { value: 500, configurable: true });
    bot.autoGrowInput();
    expect(bot.input.style.height).toBe('120px');
  });

  test('sending clears the draft, the counter, and the grown height', async () => {
    const bot = botWithDom();
    global.fetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ success: true, response: 'ok answer' })
    });
    bot.input.value = 'z'.repeat(1700);
    bot.updateCharCounter();
    expect(bot.charCounter.hidden).toBe(false);
    await bot.sendMessage();
    expect(bot.input.value).toBe('');
    expect(bot.charCounter.hidden).toBe(true);
  });
});

describe('staged waiting text — honest label after the delay, no fake progress', () => {
  test('showStagedWaitingText labels the typing indicator once (idempotent)', () => {
    const bot = botWithDom();
    bot.showTypingIndicator();
    bot.showStagedWaitingText();
    bot.showStagedWaitingText();
    const indicator = document.getElementById('typingIndicator');
    expect(indicator.querySelectorAll('.typing-label').length).toBe(1);
    expect(indicator.querySelector('.typing-label').textContent)
      .toBe('Still thinking — this can take a moment. Press Stop to cancel.');
    expect(indicator.textContent).not.toContain('%');
    bot.hideTypingIndicator();
    expect(document.getElementById('typingIndicator')).toBeNull();
  });

  test('a request pending past the staged delay shows the staged text, then Stop clears it', async () => {
    const bot = botWithDom();
    bot._stagedWaitingMs = 50;
    global.fetch.mockImplementation((url, opts) => new Promise((resolve, reject) => {
      const fail = () => { const err = new Error('aborted'); err.name = 'AbortError'; reject(err); };
      if (opts.signal && opts.signal.aborted) { fail(); return; }
      opts.signal.addEventListener('abort', fail);
    }));
    bot.input.value = 'explain gravity in detail';
    const pending = bot.sendMessage();
    await new Promise((resolve) => setTimeout(resolve, 160));
    const indicator = document.getElementById('typingIndicator');
    expect(indicator).not.toBeNull();
    expect(indicator.textContent).toContain('Still thinking — this can take a moment. Press Stop to cancel.');

    bot.stopRequest();
    await pending;
    expect(document.getElementById('typingIndicator')).toBeNull();
    expect(bot.isLoading).toBe(false);
  });
});

describe('Study tools quick action — student-only link to the assistant page', () => {
  test('student config renders a Study tools link; teacher config does not', () => {
    const student = makeBot();
    student.userRole = 'student';
    student.initRoleConfig();
    student.quickActionsContainer = document.createElement('div');
    document.body.appendChild(student.quickActionsContainer);
    student.renderQuickActions();
    expect(student.quickActionsContainer.innerHTML).toContain('href="/dashboard/student-ai-assistant.html"');
    expect(student.quickActionsContainer.textContent).toContain('Study tools');

    const teacher = makeBot();
    teacher.userRole = 'teacher';
    teacher.initRoleConfig();
    teacher.quickActionsContainer = document.createElement('div');
    document.body.appendChild(teacher.quickActionsContainer);
    teacher.renderQuickActions();
    expect(teacher.quickActionsContainer.innerHTML).not.toContain('student-ai-assistant');
  });

  test('clicking Study tools navigates (encoded) when authenticated, without sending a chat message', () => {
    localStorage.setItem('accessToken', 'test-token');
    localStorage.setItem('user', JSON.stringify({ role: 'student' }));
    const bot = botWithAttachDom();
    bot.userRole = 'student';
    bot.initRoleConfig();
    bot.renderQuickActions();
    bot.navigateToUrl = jest.fn();
    bot.sendMessage = jest.fn();
    const link = bot.quickActionsContainer.querySelector('a[href="/dashboard/student-ai-assistant.html"]');
    expect(link).not.toBeNull();
    link.click();
    expect(bot.navigateToUrl).toHaveBeenCalledWith('/dashboard/student-ai-assistant.html');
    expect(bot.sendMessage).not.toHaveBeenCalled();
  });

  test('a real student instance shows Study tools; a real guest instance does not', () => {
    document.body.innerHTML = '';
    localStorage.setItem('accessToken', 'test-token');
    localStorage.setItem('user', JSON.stringify({ role: 'student' }));
    const student = new Chatbot();
    expect(student.userRole).toBe('student');
    expect(student.container.querySelector('a[href="/dashboard/student-ai-assistant.html"]')).not.toBeNull();
    document.body.innerHTML = '';

    localStorage.clear();
    const guest = new Chatbot();
    expect(guest.userRole).toBe('guest');
    expect(guest.container.querySelector('a[href="/dashboard/student-ai-assistant.html"]')).toBeNull();
    document.body.innerHTML = '';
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
