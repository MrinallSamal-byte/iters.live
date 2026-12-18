(function() {
    'use strict';

    function initRevealOnScroll() {
        const elements = document.querySelectorAll('.reveal-on-scroll');
        if (!elements.length) {
            return;
        }

        const reveal = (el) => {
            el.classList.add('is-visible');
        };

        if (!('IntersectionObserver' in window)) {
            elements.forEach(reveal);
            return;
        }

        // Immediately reveal anything already in or above the viewport so
        // deep-links and fast scrolling never leave blank invisible bands.
        const revealVisibleOrPassed = () => {
            const vh = window.innerHeight || document.documentElement.clientHeight || 800;
            elements.forEach((el) => {
                if (el.classList.contains('is-visible')) return;
                const rect = el.getBoundingClientRect();
                if (rect.top < vh * 1.08) {
                    reveal(el);
                }
            });
        };

        const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting && entry.boundingClientRect.top > 0) {
                    return;
                }
                reveal(entry.target);
                observer.unobserve(entry.target);
            });
        }, {
            threshold: 0.01,
            rootMargin: '0px 0px 80px 0px'
        });

        elements.forEach((element) => observer.observe(element));
        revealVisibleOrPassed();
        window.addEventListener('scroll', revealVisibleOrPassed, { passive: true });
        window.addEventListener('hashchange', () => window.setTimeout(revealVisibleOrPassed, 60));
    }

    function initCounters() {
        const counters = document.querySelectorAll('.counter');
        if (!counters.length) {
            return;
        }

        const observer = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) {
                    return;
                }

                const counter = entry.target;
                const target = Number(counter.dataset.target || 0);
                const suffix = counter.dataset.suffix || '';

                if (!Number.isFinite(target) || target <= 0) {
                    counter.textContent = `${counter.textContent || target}${suffix}`;
                    observer.unobserve(counter);
                    return;
                }

                const duration = 1400;
                const startTime = performance.now();

                function step(currentTime) {
                    const progress = Math.min((currentTime - startTime) / duration, 1);
                    const eased = 1 - Math.pow(1 - progress, 3);
                    const value = Math.round(target * eased);

                    counter.textContent = `${value.toLocaleString('en-US')}${suffix}`;

                    if (progress < 1) {
                        window.requestAnimationFrame(step);
                    }
                }

                window.requestAnimationFrame(step);
                observer.unobserve(counter);
            });
        }, {
            threshold: 0.35
        });

        counters.forEach((counter) => observer.observe(counter));
    }

    function initStatusRotation() {
        const statusElement = document.getElementById('liveStatus');
        if (!statusElement) {
            return;
        }

        const messages = [
            'Simple. Useful. Fast.',
            'Built for direct access.',
            'Premium without the clutter.'
        ];

        let index = 0;
        window.setInterval(() => {
            index = (index + 1) % messages.length;
            statusElement.textContent = messages[index];
        }, 2400);
    }

    function initCurrentYear() {
        const yearElement = document.getElementById('currentYear');
        if (yearElement) {
            yearElement.textContent = String(new Date().getFullYear());
        }
    }

    function initLogoShortcut() {
        const logoLink = document.querySelector('.nav-logo');
        if (!logoLink) {
            return;
        }

        logoLink.addEventListener('click', (event) => {
            const isHome = window.location.pathname === '/' || window.location.pathname.endsWith('/index.html');
            if (!isHome) {
                return;
            }

            event.preventDefault();
            window.scrollTo({
                top: 0,
                behavior: 'smooth'
            });
        });
    }

    function closePrimaryMobileMenu() {
        const menuButton = document.getElementById('mobileMenuBtn');
        const navLinks = document.querySelector('.nav-links');
        const overlay = document.querySelector('.mobile-nav-overlay');

        if (!menuButton || !navLinks) {
            return;
        }

        menuButton.classList.remove('active');
        navLinks.classList.remove('active', 'mobile-open');
        overlay?.classList.remove('active');
        document.body.classList.remove('nav-open');
        menuButton.setAttribute('aria-expanded', 'false');
    }

    function scrollToHomeSection(hash) {
        if (!hash || !hash.startsWith('#')) {
            return false;
        }

        const target = document.querySelector(hash);
        if (!target) {
            return false;
        }

        if (window.NavbarScrollBehavior?.show) {
            window.NavbarScrollBehavior.show();
        }

        const navbar = document.querySelector('.navbar');
        const navbarHeight = navbar ? navbar.offsetHeight : 70;
        const targetPosition = target.getBoundingClientRect().top + window.scrollY - navbarHeight - 20;

        closePrimaryMobileMenu();
        window.scrollTo({
            top: Math.max(targetPosition, 0),
            behavior: 'smooth'
        });

        if (window.history?.replaceState) {
            window.history.replaceState(window.history.state, document.title, hash);
        }

        window.requestAnimationFrame(() => {
            window.NavbarActiveLinks?.update?.();
        });

        return true;
    }

    function isPrimaryInternalLink(link, href, event) {
        if (!link || !href || href.startsWith('#')) {
            return false;
        }

        if (link.hasAttribute('download') || link.getAttribute('target') === '_blank') {
            return false;
        }

        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button === 1) {
            return false;
        }

        if (/^(mailto:|tel:|javascript:)/i.test(href)) {
            return false;
        }

        try {
            const url = new URL(href, window.location.origin);
            return url.origin === window.location.origin;
        } catch (_) {
            return href.startsWith('/') || href.startsWith('./') || href.startsWith('../');
        }
    }

    function initPrimaryNavLinks() {
        const navLinks = document.querySelectorAll('.navbar .nav-links a[href]');
        if (!navLinks.length) {
            return;
        }

        navLinks.forEach((link) => {
            if (link.dataset.primaryNavBound === 'true') {
                return;
            }

            link.dataset.primaryNavBound = 'true';
            link.addEventListener('click', (event) => {
                const href = link.getAttribute('href');
                if (!href) {
                    return;
                }

                if (href.startsWith('#')) {
                    const handled = scrollToHomeSection(href);
                    if (handled) {
                        event.preventDefault();
                        event.stopPropagation();
                    }
                    return;
                }

                if (isPrimaryInternalLink(link, href, event) && window.LinkEncoding?.navigateTo) {
                    event.preventDefault();
                    event.stopPropagation();
                    closePrimaryMobileMenu();
                    window.LinkEncoding.navigateTo(href);
                }
            });
        });
    }

    function initMobileAriaState() {
        const menuButton = document.getElementById('mobileMenuBtn');
        const navLinks = document.querySelector('.nav-links');

        if (!menuButton || !navLinks) {
            return;
        }

        const updateExpandedState = () => {
            menuButton.setAttribute('aria-expanded', navLinks.classList.contains('active') ? 'true' : 'false');
        };

        menuButton.addEventListener('click', () => {
            window.requestAnimationFrame(updateExpandedState);
        });

        document.addEventListener('click', (event) => {
            if (!event.target.closest('.navbar')) {
                window.requestAnimationFrame(updateExpandedState);
            }
        });

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                window.requestAnimationFrame(updateExpandedState);
            }
        });

        updateExpandedState();
    }

    function initScrollProgress() {
        const navbar = document.querySelector('.navbar');
        if (!navbar || navbar.querySelector('.nav-scroll-progress')) return;
        const bar = document.createElement('div');
        bar.className = 'nav-scroll-progress';
        bar.setAttribute('aria-hidden', 'true');
        navbar.appendChild(bar);
        let ticking = false;
        const update = () => {
            const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
            const pct = Math.min(1, Math.max(0, (window.scrollY || 0) / max));
            bar.style.transform = `scaleX(${pct})`;
            ticking = false;
        };
        window.addEventListener('scroll', () => {
            if (!ticking) {
                ticking = true;
                window.requestAnimationFrame(update);
            }
        }, { passive: true });
        window.addEventListener('resize', update, { passive: true });
        update();
    }

    function initHeroConsole() {
        const shell = document.getElementById('heroConsole');
        if (!shell) return;

        const tabs = Array.from(shell.querySelectorAll('[data-console-tab]'));
        const panels = Array.from(shell.querySelectorAll('[data-console-panel]'));
        const progress = document.getElementById('consoleProgress');
        const clockEl = document.getElementById('consoleClock');
        const dlCountEl = document.getElementById('consoleDlCount');
        if (!tabs.length || !panels.length) return;

        const reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        let currentIndex = 0;
        let timerId = null;
        let paused = false;
        const CYCLE_MS = 4800;

        const updateClock = () => {
            if (!clockEl) return;
            const now = new Date();
            clockEl.textContent = now.toLocaleTimeString('en-GB', { hour12: false });
        };
        updateClock();
        window.setInterval(updateClock, 1000);

        const restartProgress = () => {
            if (!progress || reduceMotion) return;
            progress.classList.remove('is-running');
            void progress.offsetWidth;
            progress.classList.add('is-running');
        };

        const scheduleNext = () => {
            window.clearTimeout(timerId);
            if (paused || reduceMotion) return;
            timerId = window.setTimeout(() => {
                if (paused) return;
                selectTab((currentIndex + 1) % tabs.length, false);
            }, CYCLE_MS);
        };

        const selectTab = (index, userTriggered) => {
            currentIndex = (index + tabs.length) % tabs.length;
            const targetKey = tabs[currentIndex].dataset.consoleTab;
            tabs.forEach((t, i) => {
                const active = i === currentIndex;
                t.classList.toggle('is-active', active);
                t.setAttribute('aria-selected', String(active));
                t.setAttribute('tabindex', active ? '0' : '-1');
            });
            panels.forEach((p) => {
                const active = p.dataset.consolePanel === targetKey;
                p.hidden = !active;
                p.classList.remove('is-active');
                if (active) {
                    void p.offsetWidth;
                    p.classList.add('is-active');
                }
            });
            if (userTriggered) {
                paused = true;
                shell.classList.add('is-paused');
                window.clearTimeout(timerId);
                if (progress) progress.classList.remove('is-running');
            } else {
                restartProgress();
                scheduleNext();
            }
        };

        tabs.forEach((tab, idx) => {
            tab.addEventListener('click', () => selectTab(idx, true));
            tab.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowRight') {
                    e.preventDefault();
                    selectTab(idx + 1, true);
                    tabs[currentIndex].focus();
                } else if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    selectTab(idx - 1, true);
                    tabs[currentIndex].focus();
                }
            });
        });

        shell.addEventListener('mouseenter', () => {
            window.clearTimeout(timerId);
        });
        shell.addEventListener('mouseleave', () => {
            if (!paused) scheduleNext();
        });

        // Interactive bookmarks in Notes preview
        shell.querySelectorAll('.c-save-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                const saved = !btn.classList.contains('is-saved');
                btn.classList.toggle('is-saved', saved);
                btn.setAttribute('aria-pressed', String(saved));
                btn.textContent = saved ? '★' : '☆';
            });
        });

        // Interactive check-off toggles in Deadlines preview
        const updateDlCount = () => {
            if (!dlCountEl) return;
            const pending = shell.querySelectorAll('.c-dl-row:not(.is-done)').length;
            dlCountEl.textContent = pending === 0 ? 'All done' : `${pending} pending`;
        };
        shell.querySelectorAll('.c-dl-row').forEach((row) => {
            row.addEventListener('click', () => {
                const done = !row.classList.contains('is-done');
                row.classList.toggle('is-done', done);
                row.setAttribute('aria-pressed', String(done));
                updateDlCount();
            });
        });
        updateDlCount();

        if (!reduceMotion) {
            restartProgress();
            scheduleNext();
        }
    }

    document.addEventListener('DOMContentLoaded', () => {
        initRevealOnScroll();
        initScrollProgress();
        initHeroConsole();
        initCounters();
        initStatusRotation();
        initCurrentYear();
        initLogoShortcut();
        initPrimaryNavLinks();
        initMobileAriaState();
    });

    window.Landing = {
        initRevealOnScroll,
        initCounters,
        initPrimaryNavLinks,
        scrollToHomeSection
    };
})();
