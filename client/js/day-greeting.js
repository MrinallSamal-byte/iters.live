// Home dashboards: a dated, personal line above the page title.
(function () {
    'use strict';

    const title = document.querySelector('.page-hero .page-title');
    if (!title) return;

    let name = '';
    try {
        const user = JSON.parse(localStorage.getItem('user') || sessionStorage.getItem('user') || '{}');
        const parts = String(user.name || '').trim().split(/\s+/);
        // Skip an honorific so "Dr. Priya Sharma" is greeted as Priya.
        name = /^(dr|prof|mr|mrs|ms)\.?$/i.test(parts[0]) ? parts[1] || '' : parts[0];
    } catch (error) {
        // A greeting without a name is fine.
    }

    const now = new Date();
    const hour = now.getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    const date = now.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' });

    const line = document.createElement('p');
    line.className = 'page-eyebrow';
    line.textContent = greeting + (name ? ', ' + name : '') + ' · ' + date;
    title.parentNode.insertBefore(line, title);
})();
