// Studio layer: page drawings, the bell mascot in empty states, and a back-to-top button.
// Decoration and small comforts only — every page works without this file. Styles: css/site/studio.css.
(function () {
    'use strict';

    const body = document.body;
    if (!body) return;

    const svg = (viewBox, inner, cls) =>
        `<svg class="${cls || ''}" viewBox="${viewBox}" aria-hidden="true" focusable="false">${inner}</svg>`;
    const p = (d, extra) => `<path class="sk ${extra || ''}" d="${d}"/>`;
    const r = (x, y, w, h, rx, extra) => `<rect class="sk ${extra || ''}" x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}"/>`;
    const c = (x, y, rad, extra) => `<circle class="sk ${extra || ''}" cx="${x}" cy="${y}" r="${rad}"/>`;

    /* ---------- The mascot: "Ghanti", the first bell ---------- */
    const eyes = {
        open: '<circle class="gh-eye" cx="48" cy="56" r="4.5"/><circle class="gh-eye" cx="72" cy="56" r="4.5"/>',
        shut: '<path class="gh-line" d="M42 57q6 5 12 0M66 57q6 5 12 0"/>',
        glad: '<path class="gh-line" d="M42 58q6-8 12 0M66 58q6-8 12 0"/>'
    };
    const poses = {
        wave: { eyes: eyes.open, mouth: 'M50 68q10 9 20 0', arms: 'M27 68q-14-2-17-18M93 68q12 4 15 14', extra: '<path class="gh-air" d="M10 24q-7 8-6 18M20 14q-5 3-8 7"/>' },
        sleep: { eyes: eyes.shut, mouth: 'M55 71q5 3 10 0', arms: 'M28 72q-10 6-9 15M92 72q10 6 9 15', extra: '<path class="gh-air" d="M92 24h12l-12 13h12M108 6h8l-8 9h8"/>' },
        search: { eyes: eyes.open, mouth: 'M53 72q7-3 14 0', arms: 'M28 70q-10 6-10 16M92 66q10 0 13-10', extra: '<circle class="gh-line" cx="104" cy="42" r="14"/><circle class="gh-air" cx="104" cy="42" r="18"/>' },
        cheer: { eyes: eyes.glad, mouth: 'M48 66q12 18 24 0z', arms: 'M27 66q-14-8-14-26M93 66q14-8 14-26', extra: '<path class="gh-air" d="M10 22l6 6M110 22l-6 6M60 4v6M30 10l3 7M90 10l-3 7"/>' }
    };
    const ghanti = (pose) => {
        const m = poses[pose] || poses.sleep;
        return svg('0 0 120 120',
            `<g class="gh-body">
                <path class="gh-line" d="M52 22a8 9 0 0 1 16 0"/>
                <path class="gh-line gh-brass" d="M60 22c-21 0-29 16-30 35-1 15-4 22-12 29h84c-8-7-11-14-12-29-1-19-9-35-30-35z"/>
                <circle class="gh-line gh-brass" cx="60" cy="101" r="7"/>
                <rect class="gh-line gh-brass" x="14" y="85" width="92" height="10" rx="5"/>
                <circle class="gh-cheek" cx="40" cy="68" r="5"/><circle class="gh-cheek" cx="80" cy="68" r="5"/>
                ${m.eyes}
                <path class="gh-line" d="${m.mouth}"/>
            </g>
            <path class="gh-line gh-arms" style="stroke:var(--color-highlight)" d="${m.arms}"/>
            ${m.extra}`,
            `ghanti ghanti--${pose}`);
    };

    /* ---------- One drawing for each kind of page (200 x 140) ---------- */
    const ART = {
        bell: () => ghanti('wave'),
        attendance: () => r(38, 14, 124, 112, 10, 'sk-paper') + p('M38 40h124') +
            p('M58 58v30M70 58v30M82 58v30M94 58v30M50 84l54-22') +
            c(134, 92, 24, 'sk-mark') + p('M123 92l8 8 15-17', 'sk-on'),
        chart: () => p('M30 16v108h148') + r(48, 88, 22, 36, 3, 'sk-leaf') + r(84, 66, 22, 58, 3, 'sk-paper') +
            r(120, 44, 22, 80, 3, 'sk-mark sk-on') + p('M158 6l5 13 14 1-11 9 4 14-12-8-12 8 4-14-11-9 14-1z', 'sk-seal sk-thin'),
        clock: () => r(20, 26, 96, 96, 8, 'sk-paper') + p('M20 50h96M52 50v72M84 50v72M20 74h96M20 98h96', 'sk-thin') +
            r(53, 75, 30, 22, 0, 'sk-mark sk-thin') + c(140, 62, 40, 'sk-paper') + p('M140 40v22l17 10') + p('M112 26l-10-9M168 26l10-9'),
        clipboard: () => r(46, 18, 100, 112, 10, 'sk-paper') + r(74, 8, 44, 20, 6, 'sk-mark sk-on') +
            p('M62 52l6 6 10-12M86 54h44M62 80l6 6 10-12M86 82h44M62 108h16v-12H62zM86 108h30') + p('M162 32l14 8-34 62-16 8 2-18z', 'sk-leaf'),
        book: () => p('M100 36C80 20 48 20 22 30v88c26-10 58-10 78 6 20-16 52-16 78-6V30c-26-10-58-10-78 6z', 'sk-paper') +
            p('M100 36v88M40 54c14-3 30-2 42 5M40 74c14-3 30-2 42 5M40 94c14-3 30-2 42 5M118 59c12-7 28-8 42-5M118 79c12-7 28-8 42-5', 'sk-thin') +
            p('M140 22v44l10-9 10 9V26', 'sk-mark sk-on'),
        chat: () => p('M24 26h100a10 10 0 0 1 10 10v44a10 10 0 0 1-10 10H66l-26 22V90H24a10 10 0 0 1-10-10V36a10 10 0 0 1 10-10z', 'sk-paper') +
            p('M62 48c2-12 26-12 24 2-1 9-12 8-12 18M74 78v1') + p('M146 58h28a10 10 0 0 1 10 10v30a10 10 0 0 1-10 10h-8v18l-20-18h-22a10 10 0 0 1-10-10v-8h22a10 10 0 0 0 10-10z', 'sk-mark sk-on'),
        flags: () => p('M10 22q90 44 180 0') + p('M36 34l8 30 18-23', 'sk-mark sk-on') + p('M78 44l14 30 12-30', 'sk-seal') + p('M122 43l16 28 12-33', 'sk-leaf') +
            p('M100 86l9 19 21 3-15 14 4 20-19-10-19 10 4-20-15-14 21-3z', 'sk-mark sk-on'),
        people: () => c(100, 46, 20, 'sk-mark sk-on') + p('M64 120c0-26 16-42 36-42s36 16 36 42z', 'sk-leaf') +
            c(44, 62, 14, 'sk-paper') + p('M18 120c0-20 11-32 26-32 8 0 15 3 20 10') + c(156, 62, 14, 'sk-paper') + p('M182 120c0-20-11-32-26-32-8 0-15 3-20 10') + p('M10 124h180'),
        thali: () => `<ellipse class="sk sk-paper" cx="100" cy="82" rx="86" ry="44"/><ellipse class="sk sk-thin" cx="100" cy="82" rx="74" ry="35"/>` +
            c(62, 72, 17, 'sk-mark sk-on') + c(104, 62, 15, 'sk-leaf') + c(140, 74, 16, 'sk-seal') +
            p('M70 100c10-14 46-14 58 0-12 12-46 12-58 0z', 'sk-paper') + p('M88 26c-8-8 8-12 0-20M112 26c-8-8 8-12 0-20', 'sk-thin'),
        idcard: () => p('M70 6l30 36 30-36') + r(52, 40, 96, 92, 10, 'sk-paper') + r(90, 36, 20, 12, 4, 'sk-mark sk-on') +
            c(78, 78, 12, 'sk-leaf') + p('M62 112c2-22 30-22 32 0z', 'sk-leaf') + p('M106 70h28M106 84h28M106 98h18M62 122h76', 'sk-thin'),
        receipt: () => p('M52 10h92v118l-12-9-11 9-11-9-12 9-11-9-12 9-11-9-12 9z', 'sk-paper') +
            p('M78 38h36M78 50h36M84 38c30 0 30 30-4 30l26 28') + p('M70 108h56', 'sk-thin') + c(156, 96, 24, 'sk-mark sk-on') + p('M146 96l7 8 14-16', 'sk-on'),
        spark: () => p('M100 18c-26 0-42 19-42 40 0 16 10 24 17 34 3 5 4 8 4 14h42c0-6 1-9 4-14 7-10 17-18 17-34 0-21-16-40-42-40z', 'sk-mark sk-on') +
            p('M80 118h40M86 130h28') + p('M84 62l16 16 16-16M100 78v26', 'sk-on') + p('M30 28l14 10M170 28l-14 10M18 70h20M182 70h-20') + c(28, 108, 7, 'sk-leaf') + c(174, 112, 9, 'sk-seal'),
        plug: () => r(10, 46, 52, 48, 8, 'sk-paper') + p('M62 58h16M62 82h16') + r(138, 46, 52, 48, 8, 'sk-leaf') +
            p('M122 58h16M122 82h16') + p('M78 50h16a20 20 0 0 1 0 40H78zM122 50h-10v40h10', 'sk-mark sk-on') + p('M26 64h20M26 76h14M154 70l8 8 14-16', 'sk-thin'),
        cards: () => `<g transform="rotate(-10 70 80)">${r(30, 36, 84, 96, 8, 'sk-leaf')}</g><g transform="rotate(8 130 76)">${r(88, 26, 84, 96, 8, 'sk-paper')}</g>` +
            r(56, 20, 88, 104, 8, 'sk-paper') + p('M86 48c2-16 30-16 28 2-1 10-14 10-14 22M100 90v1') + p('M72 108h56', 'sk-thin'),
        ruler: () => r(22, 24, 128, 96, 6, 'sk-paper') + p('M22 48h128M62 24v96M106 24v96M22 84h128', 'sk-thin') + r(63, 49, 42, 34, 0, 'sk-mark sk-thin') +
            p('M150 132l34-108 12 4-34 108z', 'sk-leaf') + p('M180 38l7 2M174 56l7 2M168 74l7 2M162 92l7 2', 'sk-thin'),
        building: () => p('M22 126h156M36 126V62h128v64') + p('M26 62l74-42 74 42z', 'sk-mark sk-on') + c(100, 46, 9, 'sk-paper') +
            r(52, 76, 18, 20, 2, 'sk-leaf') + r(130, 76, 18, 20, 2, 'sk-leaf') + p('M88 126V88a12 12 0 0 1 24 0v38', 'sk-paper') + p('M100 20V4h22l-6 7 6 7h-22', 'sk-seal'),
        stamp: () => r(30, 58, 100, 70, 6, 'sk-paper') + p('M46 80h68M46 94h68M46 108h40', 'sk-thin') +
            p('M132 34a18 18 0 1 1 28 0c-6 8-6 16 0 24h-28c6-8 6-16 0-24z', 'sk-leaf') + r(122, 58, 48, 16, 5, 'sk-mark sk-on') + p('M122 86h48', 'sk-seal'),
        horn: () => p('M42 58h28l72-38v102l-72-38H42a13 13 0 0 1 0-26z', 'sk-mark sk-on') + p('M56 86l10 40h20l-12-40', 'sk-paper') +
            p('M158 50a30 30 0 0 1 0 42M172 38a48 48 0 0 1 0 66'),
        gears: () => `<circle class="sk sk-mark sk-on" cx="82" cy="78" r="34" stroke-dasharray="12 9" style="stroke-width:11"/>` +
            c(82, 78, 28, 'sk-mark sk-on') + c(82, 78, 11, 'sk-paper') + `<circle class="sk" cx="146" cy="42" r="19" stroke-dasharray="8 7" style="stroke-width:8"/>` + c(146, 42, 15, 'sk-leaf') + c(146, 42, 5, 'sk-paper')
    };

    const PAGE_ART = {
        student: 'bell', teacher: 'bell', admin: 'bell',
        'student-attendance': 'attendance', 'teacher-attendance': 'attendance',
        'student-marks': 'chart', 'teacher-marks': 'chart', 'admin-analytics': 'chart',
        'student-timetable': 'clock', 'student-events': 'flags', 'student-hostel-menu': 'thali',
        'student-assignments': 'clipboard', 'teacher-assignments': 'clipboard',
        'student-notes': 'book', 'teacher-notes': 'book', 'student-forum': 'chat',
        'student-clubs': 'people', 'teacher-students': 'people', 'admin-users': 'people',
        'student-admit-card': 'idcard',
        'student-payment-details': 'receipt', 'student-payment-history': 'receipt', 'student-payment-make': 'receipt',
        'student-ai-assistant': 'spark', 'student-personal-info': 'plug',
        'teacher-question-bank': 'cards', 'teacher-rubric-creator': 'ruler',
        'admin-departments': 'building', 'admin-approvals': 'stamp', 'admin-announcements': 'horn', 'admin-settings': 'gears'
    };

    function drawHeading() {
        const art = PAGE_ART[body.dataset.page];
        const host = document.querySelector('.dashboard-main :is(.page-hero, .ai-header)');
        if (!art || !host || host.querySelector('.studio-art')) return;
        const holder = document.createElement('span');
        holder.className = 'studio-art';
        holder.setAttribute('aria-hidden', 'true');
        holder.innerHTML = art === 'bell' ? ART.bell() : svg('0 0 200 140', ART[art]());
        host.appendChild(holder);
    }

    /* ---------- Empty, loading and no-figure states ---------- */
    const STATES = '.empty-state, .chart-empty, .chart-empty-state, .empty-deadlines, .empty-assignments, .soa-empty, .error-state, .loading-text, td[colspan]';
    const FIGURES = '.stat-number, .today-value, .badge-value';

    function poseFor(text) {
        if (/match|filter|found|result|search/i.test(text)) return 'search';
        if (/due|waiting|pending|clear|attention/i.test(text)) return 'cheer';
        return 'sleep';
    }

    function dressStates(root) {
        root.querySelectorAll(STATES).forEach((el) => {
            const text = el.textContent.trim();
            const loading = /^(loading|checking|fetching)\b/i.test(text);
            const empty = !loading && (/^(no |nothing\b)/i.test(text) || el.matches('.empty-state'));
            // A box inside another empty box is already covered by the outer mascot.
            const nested = el.parentElement && el.parentElement.closest('.studio-empty');
            el.classList.toggle('studio-loading', loading);
            if (empty && !nested && !el.querySelector('.ghanti')) {
                el.insertAdjacentHTML('afterbegin', ghanti(poseFor(text)));
                el.classList.add('studio-empty');
            } else if (!empty && el.classList.contains('studio-empty')) {
                el.classList.remove('studio-empty');
                el.querySelector('.ghanti')?.remove();
            }
        });
        root.querySelectorAll(FIGURES).forEach((el) => {
            el.classList.toggle('studio-blank', /^[-—–]+\s*%?$/.test(el.textContent.trim()));
        });
    }

    /* Clubs store an icon key ("coding", "photo"); draw it instead of printing the word. */
    const CLUB_ART = {
        coding: p('M60 40L30 70l30 30M140 40l30 30-30 30M112 28L88 112'),
        ai: c(100, 70, 16, 'sk-mark sk-on') + p('M86 60L52 40M114 60l34-20M86 80l-34 20M114 80l34 20M100 54V24M100 86v30') + c(46, 36, 10) + c(154, 36, 10) + c(46, 104, 10) + c(154, 104, 10) + c(100, 16, 8) + c(100, 124, 8),
        photo: r(36, 42, 128, 84, 12) + p('M70 42l10-18h40l10 18') + c(100, 84, 26, 'sk-mark sk-on') + c(100, 84, 12),
        dance: p('M76 106V36l72-14v68') + c(62, 108, 15, 'sk-mark sk-on') + c(134, 92, 15, 'sk-mark sk-on') + p('M76 58l72-14'),
        other: p('M54 126V18M54 24h96l-18 28 18 28H54')
    };

    function drawClubs(root) {
        root.querySelectorAll('.club-header > span, .my-club-icon').forEach((el) => {
            const key = el.textContent.trim().toLowerCase();
            if (!/^[a-z][a-z-]+$/.test(key)) return;
            el.innerHTML = svg('0 0 200 140', CLUB_ART[key] || CLUB_ART.other, 'studio-club');
        });
    }

    function watchMain() {
        const main = document.querySelector('.dashboard-main');
        if (!main) return;
        let queued = false;
        const run = () => { queued = false; dressStates(main); drawClubs(main); };
        const queue = () => {
            if (queued) return;
            queued = true;
            requestAnimationFrame(run);
        };
        run();
        new MutationObserver(queue).observe(main, { childList: true, subtree: true, characterData: true });
    }

    /* ---------- Public pages ---------- */
    const SKYLINE = p('M0 90h1200', 'sk-thin') +
        p('M40 90V58h70v32M52 68h10v10H52zM80 68h10v10H80z', 'sk-thin') +
        p('M150 90c0-20 8-28 16-28s16 8 16 28M166 90V68', 'sk-thin') +
        p('M230 90V40h150v50M222 40l83-30 83 30M305 10V0h20l-5 5 5 5h-20M250 55h16v14h-16zM290 55h16v14h-16zM344 55h16v14h-16zM318 90V66a11 11 0 0 1 22 0v24', 'sk-thin') +
        p('M430 90V50h44v40M444 50V34h16v16', 'sk-thin') +
        p('M520 90c0-26 10-38 22-38s22 12 22 38M542 90V60M578 90c0-14 6-20 12-20s12 6 12 20', 'sk-thin') +
        p('M650 90V30h56v60M662 42h10v8h-10zM684 42h10v8h-10zM662 60h10v8h-10zM684 60h10v8h-10z', 'sk-thin') + c(678, 16, 8, 'sk-thin') +
        p('M760 90V62h130v28M760 62q65-34 130 0M786 90V72M812 90V72M838 90V72M864 90V72', 'sk-thin') +
        p('M940 90c0-20 8-30 18-30s18 10 18 30M958 90V68', 'sk-thin') +
        p('M1020 90V46h90v44M1014 46h102M1036 58h14v12h-14zM1080 58h14v12h-14zM1056 90V74h18v16', 'sk-thin') +
        p('M1140 90V70m0 0c-14 0-14-26 0-26s14 26 0 26', 'sk-thin');

    /* The hero preview is a classroom board: give it a ledge with chalk, a duster and the bell. */
    function drawBoardLedge() {
        const board = document.querySelector('.landing-page .console-shell');
        if (!board || board.querySelector('.board-ledge')) return;
        board.insertAdjacentHTML('beforeend', `<div class="board-ledge" aria-hidden="true">
            <i class="board-chalk board-chalk--white"></i><i class="board-chalk board-chalk--gold"></i><i class="board-chalk board-chalk--red"></i>
            <i class="board-duster"></i>${ghanti('wave')}</div>`);
        board.insertAdjacentHTML('afterend',
            `<p class="studio-note" aria-hidden="true">${svg('0 0 44 34', p('M40 30C20 30 8 20 8 5M2 13l6-9 7 8', 'sk-thin'))}a sample day: tap a word on the board</p>`);
    }

    /* ---------- Landing sections: one drawing for each hour, step, programme and contact card ---------- */
    const DAY_ART = [
        /* alarm clock */ c(100, 76, 48, 'sk-paper') + p('M100 48v28l20 12') + p('M58 26a22 22 0 0 0-30 26zM142 26a22 22 0 0 1 30 26z', 'sk-mark sk-on') + p('M68 116l-14 16M132 116l14 16'),
        /* classroom door */ r(56, 12, 88, 120, 4, 'sk-paper') + r(70, 28, 60, 40, 3, 'sk-leaf') + c(128, 88, 6, 'sk-mark sk-on') + p('M30 132h140M78 40h44M78 52h30', 'sk-thin'),
        /* kulhad of chai */ p('M58 56h84l-12 70a8 8 0 0 1-8 6H78a8 8 0 0 1-8-6z', 'sk-mark sk-on') + p('M64 78h72', 'sk-on') + p('M82 42c-10-10 10-16 0-28M108 42c-10-10 10-16 0-28') + p('M40 134h120'),
        /* study lamp */ p('M46 132h72M82 132V96l34-42') + p('M100 34l46 34c10-20 4-40-10-46s-28-2-36 12z', 'sk-mark sk-on') + p('M118 82l-6 14M140 86l2 16M160 74l12 10', 'sk-thin') + p('M36 20a18 18 0 1 0 22 24 20 20 0 0 1-22-24z', 'sk-leaf')
    ];
    const STEP_ART = [
        ART.idcard,
        /* captcha slip */ () => r(20, 34, 160, 78, 8, 'sk-paper') + p('M44 92l10-38 10 38M48 78h12M80 58l24 30M104 58L80 88M122 56h22l-18 34', 'sk-on') + p('M36 70c30-20 60 18 90-4s34 4 40 0', 'sk-thin sk-seal') + c(166, 34, 16, 'sk-mark sk-on') + p('M159 34l5 5 9-10', 'sk-on'),
        /* phone with the day */ () => r(62, 6, 76, 128, 14, 'sk-paper') + p('M88 18h24') + r(74, 32, 52, 22, 4, 'sk-mark sk-on') + p('M76 68h48M76 82h36M76 96h42', 'sk-thin') + c(100, 118, 6) + p('M152 42a30 30 0 0 1 0 40M166 30a50 50 0 0 1 0 64M48 42a30 30 0 0 0 0 40', 'sk-thin')
    ];
    const PROGRAM_ART = {
        CSE: r(30, 24, 140, 86, 8) + p('M18 122h164M70 52L52 67l18 15M130 52l18 15-18 15M110 46L90 90'),
        ECE: r(60, 36, 80, 70, 8) + r(82, 56, 36, 30, 3) + p('M74 36V16M100 36V16M126 36V16M74 106v20M100 106v20M126 106v20M60 52H36M60 72H36M60 92H36M140 52h24M140 72h24M140 92h24'),
        MEC: `<circle class="sk" cx="100" cy="70" r="42" stroke-dasharray="15 11" style="stroke-width:14"/>` + c(100, 70, 32) + c(100, 70, 12),
        CIV: p('M10 108h180M10 86h180M40 86V40h0M160 86V40M40 40c30 50 90 50 120 0M10 86c8-26 18-40 30-46M190 86c-8-26-18-40-30-46M70 70v16M100 78v8M130 70v16'),
        EEE: p('M112 10L58 80h36l-10 52 58-74h-38z'),
        MIT: r(34, 46, 132, 82, 10) + p('M76 46V30h48v16M34 80h132M88 72h24v18H88z')
    };
    const CONTACT_ART = [
        p('M62 26c-14 4-22 14-18 30 12 40 44 68 82 74 14 2 26-6 28-20l-32-16-14 14c-18-8-32-22-40-42l14-12z', 'sk-mark sk-on'),
        p('M100 128s42-42 42-72a42 42 0 0 0-84 0c0 30 42 72 42 72z', 'sk-paper') + c(100, 56, 15, 'sk-seal') + p('M46 130h108', 'sk-thin'),
        c(100, 70, 54, 'sk-paper') + p('M46 70h108M100 16c-34 34-34 74 0 108M100 16c34 34 34 74 0 108M58 40c24 12 60 12 84 0M58 100c24-12 60-12 84 0', 'sk-thin')
    ];
    const art = (inner) => svg('0 0 200 140', inner, 'sec-art');

    function drawSections() {
        if (!body.classList.contains('landing-page') || body.classList.contains('creator-page')) return;
        const each = (selector, fn) => document.querySelectorAll(selector).forEach((el, i) => {
            if (!el.querySelector('.sec-art')) fn(el, i);
        });
        each('.day li', (el, i) => el.insertAdjacentHTML('afterbegin', art(DAY_ART[i] || DAY_ART[0])));
        each('.steps li', (el, i) => el.insertAdjacentHTML('afterbegin', art((STEP_ART[i] || STEP_ART[0])())));
        each('.index-row', (el) => {
            const code = el.querySelector('.index-code')?.textContent.trim();
            if (PROGRAM_ART[code]) el.insertAdjacentHTML('beforeend', art(PROGRAM_ART[code]));
        });
        each('.rows > .row', (el, i) => el.insertAdjacentHTML('afterbegin', art(CONTACT_ART[i] || CONTACT_ART[2])));
        const badge = document.querySelector('.id-badge');
        if (badge && !badge.querySelector('.id-barcode')) badge.insertAdjacentHTML('beforeend', '<span class="id-barcode" aria-hidden="true"></span>');
    }

    function drawPublic() {
        drawBoardLedge();
        const statement = document.querySelector('.landing-page .statement');
        if (statement) statement.insertAdjacentHTML('beforeend', `<span class="studio-peek" aria-hidden="true">${ghanti('cheer')}</span>`);
        const footer = document.querySelector('.site-footer');
        if (footer) footer.insertAdjacentHTML('afterbegin', `<svg class="studio-skyline" viewBox="0 0 1200 92" preserveAspectRatio="xMidYMax slice" aria-hidden="true" focusable="false">${SKYLINE}</svg>`);
        const board = document.querySelector('.public-auth-page .auth-brand');
        if (board) board.insertAdjacentHTML('beforeend', `<span class="studio-auth-mascot" aria-hidden="true">${ghanti('wave')}</span>`);
    }

    /* ---------- Back to top, on any page long enough to need it ---------- */
    function addBackToTop() {
        if (body.classList.contains('public-auth-page') || body.classList.contains('notice-page')) return;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'studio-top';
        button.setAttribute('aria-label', 'Back to top');
        button.innerHTML = svg('0 0 24 24', p('M12 20V5M5 11l7-7 7 7'));
        button.addEventListener('click', () => {
            const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            window.scrollTo({ top: 0, behavior: still ? 'auto' : 'smooth' });
        });
        body.appendChild(button);
        let ticking = false;
        window.addEventListener('scroll', () => {
            if (ticking) return;
            ticking = true;
            requestAnimationFrame(() => {
                button.classList.toggle('is-on', window.scrollY > 700);
                ticking = false;
            });
        }, { passive: true });
    }

    // The maintenance notice (js/maintenance.js) uses the same bell.
    window.Studio = { ghanti };

    drawHeading();
    watchMain();
    drawPublic();
    drawSections();
    addBackToTop();
})();
