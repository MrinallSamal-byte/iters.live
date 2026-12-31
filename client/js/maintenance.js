// Maintenance notice for sign-in and registration.
// Some hosts (Cloudflare Pages) publish these pages without the server behind them. A working server
// answers /api/health with JSON; anything else there means signing in cannot work, so say so instead
// of letting someone type a password into a form that will fail. The notice goes away by itself once
// a server answers. Styles: css/site/studio.css (".maint").
(function () {
    'use strict';

    const apiBase = (window.APP && window.APP.API_URL) || '/api';
    let down = null; // null until the health check answers
    let dialog = null;

    const check = fetch(`${apiBase}/health`, { cache: 'no-store', headers: { Accept: 'application/json' } })
        .then((response) => !String(response.headers.get('content-type') || '').includes('application/json'))
        // No answer at all is the visitor's own connection; the form reports that itself.
        .catch(() => false)
        .then((result) => (down = result));

    function show() {
        if (!dialog) {
            dialog = document.createElement('dialog');
            dialog.className = 'maint';
            dialog.setAttribute('aria-labelledby', 'maint-title');
            dialog.innerHTML = `
                <div class="maint-board">
                    ${window.Studio ? window.Studio.ghanti('sleep') : ''}
                    <p class="maint-kicker">Back soon</p>
                    <h2 id="maint-title">We’re under maintenance</h2>
                    <p>The website will be live soon. Sign-in and registration are switched off until then.</p>
                    <div class="maint-actions">
                        <a class="maint-home" href="/index.html">Back to home</a>
                        <button type="button" class="maint-close">Close</button>
                    </div>
                </div>`;
            dialog.querySelector('.maint-close').addEventListener('click', () => {
                if (typeof dialog.close === 'function') dialog.close();
                else dialog.removeAttribute('open');
            });
            document.body.appendChild(dialog);
        }
        if (dialog.open || dialog.hasAttribute('open')) return;
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
    }

    function stop(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
    }

    // Capture phase on the document, so this runs before the page's own sign-in handlers.
    document.addEventListener('submit', (event) => {
        const form = event.target;
        if (!form.matches || !form.matches('#loginForm, #registerForm') || down === false) return;
        stop(event);
        if (down) {
            show();
            return;
        }
        check.then(() => {
            if (down) show();
            else form.requestSubmit();
        });
    }, true);

    document.addEventListener('click', (event) => {
        if (!down || !event.target.closest || !event.target.closest('#googleLoginBtn')) return;
        stop(event);
        show();
    }, true);

    check.then(() => {
        if (down) show();
    });
})();
