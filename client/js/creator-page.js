// Creator Page JavaScript
document.addEventListener('DOMContentLoaded', () => {
    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.documentElement.classList.add('js');

    // Navbar scroll progress hairline (matches landing page)
    const progressEl = document.getElementById('navScrollProgress');
    const syncScrollProgress = () => {
        if (!progressEl) return;
        const maxScroll = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
        const ratio = Math.min(1, Math.max(0, window.scrollY / maxScroll));
        progressEl.style.transform = `scaleX(${ratio.toFixed(4)})`;
    };

    // Scroll-spy for the Quick Map section jump bar
    const sectionLinks = Array.from(document.querySelectorAll('.creator-section-link'));
    const observedSections = sectionLinks
        .map((link) => {
            const href = link.getAttribute('href');
            return href && href.startsWith('#') ? document.querySelector(href) : null;
        })
        .filter(Boolean);

    const setActiveSectionLink = (sectionId) => {
        sectionLinks.forEach((link) => {
            const isActive = link.getAttribute('href') === `#${sectionId}`;
            link.classList.toggle('is-active', isActive);
            if (isActive) {
                link.setAttribute('aria-current', 'true');
            } else {
                link.removeAttribute('aria-current');
            }
        });
    };

    const syncActiveSectionLink = () => {
        if (!observedSections.length) return;
        const probeY = window.innerHeight * 0.3;
        let currentId = observedSections[0].id;

        observedSections.forEach((section) => {
            const rect = section.getBoundingClientRect();
            if (rect.top <= probeY) {
                currentId = section.id;
            }
        });

        // If scrolled all the way to the bottom, activate the last section
        if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 40) {
            currentId = observedSections[observedSections.length - 1].id;
        }

        setActiveSectionLink(currentId);
    };

    // Safe reveal-on-scroll (elements stay opacity:1 by default; gentle rise when intersecting)
    const revealTargets = Array.from(document.querySelectorAll(
        '.creator-overview-section, .creator-essay-section, .education-section, .skills-section, .projects-section, .tech-stack-section, .contact-creator-section'
    ));
    if (!prefersReducedMotion && 'IntersectionObserver' in window) {
        revealTargets.forEach((el) => el.classList.add('reveal-on-scroll'));
        const observer = new IntersectionObserver(
            (entries, obs) => {
                entries.forEach((entry) => {
                    if (entry.isIntersecting) {
                        entry.target.classList.add('is-visible');
                        obs.unobserve(entry.target);
                    }
                });
            },
            { threshold: 0.01, rootMargin: '0px 0px -24px 0px' }
        );
        revealTargets.forEach((el) => observer.observe(el));
    }

    // Smooth anchor scrolling respecting reduced motion
    document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
        anchor.addEventListener('click', (event) => {
            const href = anchor.getAttribute('href');
            if (!href || href === '#' || href.length < 2) return;
            const target = document.querySelector(href);
            if (!target) return;
            event.preventDefault();
            if (anchor.classList.contains('creator-section-link')) {
                setActiveSectionLink(href.slice(1));
            }
            target.scrollIntoView({
                behavior: prefersReducedMotion ? 'instant' : 'smooth',
                block: 'start'
            });
            if (history.replaceState) {
                history.replaceState(null, '', href);
            }
        });
    });

    // Coalesce scroll work to one rAF per frame
    let scrollTicking = false;
    const onScroll = () => {
        if (scrollTicking) return;
        scrollTicking = true;
        window.requestAnimationFrame(() => {
            syncScrollProgress();
            syncActiveSectionLink();
            scrollTicking = false;
        });
    };

    syncScrollProgress();
    syncActiveSectionLink();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
});
