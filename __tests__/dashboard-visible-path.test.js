/**
 * @jest-environment jsdom
 */

// Loads the REAL client scripts (not copies) at the URLs production serves them from.
// In production every page is served at /r/<base64 of the real path>, so a raw
// location.pathname never starts with /dashboard/.

const fs = require('fs');
const path = require('path');

const CLIENT_JS = path.join(__dirname, '..', 'client', 'js');
const encodePath = (value) => Buffer.from(value).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function run(file) {
  // The scripts are plain browser IIFEs; evaluate them against the jsdom globals.
  // eslint-disable-next-line no-new-func
  new Function(fs.readFileSync(path.join(CLIENT_JS, file), 'utf8')).call(window);
}

function openAs(urlPath, { role = 'student', signedIn = true } = {}) {
  localStorage.clear();
  sessionStorage.clear();
  if (signedIn) {
    localStorage.setItem('accessToken', 'access-token');
    localStorage.setItem('user', JSON.stringify({ id: 'STU1', role }));
    localStorage.setItem('lastActivityTimestamp', String(Date.now()));
  }
  window.history.pushState({}, '', urlPath);
  delete window.PageAccessToken;
  delete window.SessionTimeout;
}

describe('dashboard scripts on /r/<encoded> URLs', () => {
  const dashboardUrl = `/r/${encodePath('/dashboard/student-marks')}`;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('the page access guard recognises the dashboard behind the encoded URL', () => {
    openAs(dashboardUrl);

    run('page-access-token.js');

    // It ran: a signed-in student gets a token for the real page path.
    expect(sessionStorage.getItem('pageAccessTokenPath')).toBe('/dashboard/student-marks');
  });

  test('a signed-in user with no page token (new tab, bookmark) is let in, not bounced to login', () => {
    openAs('/dashboard/student-marks');
    expect(sessionStorage.getItem('pageAccessToken')).toBeNull();

    run('page-access-token.js');

    expect(window.PageAccessToken.validatePageAccessToken()).toMatchObject({ valid: true });
    expect(sessionStorage.getItem('pageAccessToken')).toBeTruthy();
  });

  test('the role check still applies behind the encoded URL', () => {
    openAs(dashboardUrl, { role: 'teacher' });

    run('page-access-token.js');

    // A teacher may not open a student dashboard: the guard clears everything.
    expect(sessionStorage.getItem('pageAccessToken')).toBeNull();
  });

  test('someone who is not signed in is still turned away', () => {
    openAs(dashboardUrl, { signedIn: false });

    run('page-access-token.js');

    expect(window.PageAccessToken.validatePageAccessToken()).toMatchObject({ valid: false, reason: 'not_authenticated' });
    expect(sessionStorage.getItem('pageAccessToken')).toBeNull();
  });

  test('public pages are left alone', () => {
    openAs('/login');

    run('page-access-token.js');

    expect(sessionStorage.getItem('pageAccessToken')).toBeNull();
  });

  test('the session timeout starts on a dashboard behind the encoded URL', () => {
    openAs(dashboardUrl);

    run('session-timeout.js');

    // init() only gets as far as creating a session id on a recognised dashboard page.
    expect(sessionStorage.getItem('sessionId')).toBeTruthy();
  });

  test('the session timeout does not start on a public page', () => {
    openAs('/login');

    run('session-timeout.js');

    expect(sessionStorage.getItem('sessionId')).toBeNull();
  });
});
