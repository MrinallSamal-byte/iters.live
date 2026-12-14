/**
 * Regression suite for bug fixes across backend routes & shared client components.
 * @jest-environment jsdom
 */

const fs = require('fs');
const path = require('path');

describe('client component bug-fix regressions', () => {
  beforeEach(() => {
    jest.resetModules();
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
  });

  test('Chatbot decodes /r/<base64> routes and never points to non-existent forum pages', () => {
    const Chatbot = require('../client/js/chatbot.js');
    const encoded = Buffer.from('/dashboard/student-attendance')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    window.history.pushState({}, '', `/r/${encoded}`);

    const bot = Object.create(Chatbot.prototype);
    expect(bot.detectPageContext()).toBe('attendance');

    for (const role of ['student', 'teacher', 'admin', 'guest']) {
      bot.userRole = role;
      const links = bot.getRoleLinks();
      expect(links.forum).not.toContain('teacher-forum');
      expect(links.forum).not.toContain('admin-forum');
    }
  });

  test('UniversalProfile creates no empty img tags and mounts image cleanly when profilePicture is stored', () => {
    localStorage.setItem('user', JSON.stringify({ id: 'STU1', name: 'Test User', role: 'student' }));
    require('../client/js/universal-profile.js');
    document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));

    expect(Array.from(document.querySelectorAll('img')).filter((img) => !img.getAttribute('src'))).toHaveLength(0);

    const footerText = document.querySelector('.id-card-footer p')?.textContent || '';
    expect(footerText).toMatch(/Academic Year \d{4}-\d{2}/);
    expect(footerText).not.toContain('2024-25');

    localStorage.setItem('profilePicture', '/assets/icon.png');
    window.UniversalProfile.loadProfilePicture();
    expect(document.getElementById('profileAvatarImg')?.getAttribute('src')).toBe('/assets/icon.png');
  });

  test('MobileNavigation renders button for More (no href="#") and resolves active /r/<base64> route', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 390 });
    localStorage.setItem('user', JSON.stringify({ role: 'student' }));
    const encoded = Buffer.from('/dashboard/student-marks')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    window.history.pushState({}, '', `/r/${encoded}`);

    require('../client/js/components/mobile-navigation.js');

    const moreItem = document.querySelector('#mobile-bottom-nav [data-route="more"]');
    expect(moreItem).not.toBeNull();
    expect(moreItem.tagName).toBe('BUTTON');
    expect(document.querySelector('#mobile-bottom-nav a[href="#"]')).toBeNull();

    const marksItem = document.querySelector('#mobile-bottom-nav [data-route="marks"]');
    expect(marksItem.classList.contains('active')).toBe(true);
  });

  test('notification-center.css hides closed .notification-panel from pointer hit-testing', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'client', 'css', 'base', 'notification-center.css'), 'utf8');
    expect(css).toMatch(/\.notification-panel\s*\{[^}]*pointer-events:\s*none/);
    expect(css).toMatch(/\.notification-panel\.open\s*\{[^}]*pointer-events:\s*auto/);
  });

  test('universal-profile.css scopes .btn and .form-control so dashboard styles are not overwritten', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'client', 'css', 'universal-profile.css'), 'utf8');
    expect(css).not.toMatch(/^\.(btn|btn-primary|btn-secondary|form-control|form-group)\s*\{/m);
    expect(css).toContain('.profile-modal .btn-primary');
    expect(css).toContain('.profile-modal .form-control');
  });
});
