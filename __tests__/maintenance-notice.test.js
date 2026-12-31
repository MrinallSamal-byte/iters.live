/**
 * @jest-environment jsdom
 */
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '../client/js/maintenance.js'), 'utf8');
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const answer = (contentType) => Promise.resolve({ headers: { get: () => contentType } });

// Each test runs the script against its own document, so listeners never carry over.
async function load(fetchImpl) {
    const doc = document.implementation.createHTMLDocument('login');
    doc.body.innerHTML = '<form id="loginForm"><button id="googleLoginBtn" type="button"></button></form>';
    const fetchMock = jest.fn(fetchImpl);
    const signIn = jest.fn((event) => event.preventDefault());
    const form = doc.getElementById('loginForm');
    form.addEventListener('submit', signIn);
    new Function('window', 'document', 'fetch', source)({}, doc, fetchMock);
    await flush();
    const submit = () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    return { document: doc, fetch: fetchMock, signIn, submit };
}

describe('maintenance notice', () => {
    test('a static host with no server shows the notice and stops the sign-in', async () => {
        const page = await load(() => answer('text/html; charset=utf-8'));
        expect(page.fetch).toHaveBeenCalledWith('/api/health', expect.any(Object));
        expect(page.document.querySelector('.maint').textContent).toContain('under maintenance');
        page.submit();
        expect(page.signIn).not.toHaveBeenCalled();
    });

    test('a working server leaves sign-in alone', async () => {
        const page = await load(() => answer('application/json; charset=utf-8'));
        expect(page.document.querySelector('.maint')).toBeNull();
        page.submit();
        expect(page.signIn).toHaveBeenCalledTimes(1);
    });

    test('a failed request is not reported as maintenance', async () => {
        const page = await load(() => Promise.reject(new TypeError('offline')));
        expect(page.document.querySelector('.maint')).toBeNull();
        page.submit();
        expect(page.signIn).toHaveBeenCalledTimes(1);
    });
});
