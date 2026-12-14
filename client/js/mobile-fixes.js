/**
 * CRITICAL FIX: Mobile Touch & Scroll Issues
 * Fixes: Button clicks not working, scroll jumping to top
 * Updated: Fixed unwanted scroll-to-top behavior on scroll stop
 */

(function() {
    'use strict';

    function isCompactNavMode(menuButton) {
        if (!menuButton) return false;
        return window.getComputedStyle(menuButton).display !== 'none';
    }

    function isInteractiveTarget(target) {
        return Boolean(target?.closest('a, button, input, select, textarea, label, summary, [role="button"], [role="link"]'));
    }

    function isNativeButtonElement(element) {
        if (!element) return false;
        const tagName = element.tagName?.toLowerCase();
        if (tagName === 'button') return true;
        if (tagName !== 'input') return false;
        const type = (element.getAttribute('type') || '').toLowerCase();
        return type === 'button' || type === 'submit';
    }

    function hasDedicatedTouchHandling(element) {
        if (!element) return false;

        if (element.closest('.mobile-menu-btn, .hamburger-menu')) {
            return true;
        }

        if (document.body?.classList.contains('nothing-home') && element.closest('.navbar .nav-links a[href]')) {
            return true;
        }

        return false;
    }

    // ===================================
    // CRITICAL FIX 1: Prevent scroll jumps (IMPROVED)
    // ===================================
    
    // Disable scroll restoration completely
    if ('scrollRestoration' in history) {
        history.scrollRestoration = 'manual';
    }

    // Store scroll position continuously
    let lastScrollPosition = 0;
    let isScrolling = false;
    let scrollTimeout;
    let pageJustLoaded = true;
    let loadTime = Date.now();

    // Monitor and preserve scroll position
    function preserveScrollPosition() {
        if (!isScrolling) {
            lastScrollPosition = window.scrollY;
        }
    }

    // Track scrolling state. The 150ms timer is scheduled once per scroll
    // burst (not clear+set on every scroll event, which fires per frame).
    window.addEventListener('scroll', function() {
        lastScrollPosition = window.scrollY;
        if (isScrolling) return;
        isScrolling = true;
        scrollTimeout = setTimeout(function() {
            isScrolling = false;
        }, 150);
    }, { passive: true });

    // REMOVED: Problematic MutationObserver that caused unwanted scroll restoration
    // The observer was triggering on every DOM change and forcing scroll position
    // This caused the page to jump to top when users stopped scrolling

    // Prevent scroll jump on initial page load ONLY
    window.addEventListener('load', function() {
        const initialScrollY = window.scrollY;
        
        // Only restore if we were scrolled down before refresh
        // And only do this ONCE on page load, never again
        setTimeout(function() {
            if (initialScrollY > 0 && window.scrollY === 0 && Date.now() - loadTime < 500) {
                window.scrollTo(0, initialScrollY);
            }
            // Mark that page has finished loading - no more automatic restores
            pageJustLoaded = false;
        }, 100);
    });

    // ===================================
    // CRITICAL FIX 2: Enhanced Touch Detection for Mobile
    // ===================================
    
    // Selector shared by the full-page scan and the MutationObserver's
    // scoped scans of just-added nodes (see init()).
    const TOUCH_CLICKABLE_SELECTOR = `
        button,
        a,
        .btn,
        .nav-link,
        .mobile-menu-btn,
        .hamburger-menu,
        .feature-card,
        .why-card,
        .academic-card,
        .contact-card,
        .download-card,
        .facility-card,
        .creator-link,
        .back-to-top-btn,
        [role="button"],
        input[type="submit"],
        input[type="button"]
    `;

    // With no root, scans the whole document (initial load). With a root
    // element/fragment, enhances only that subtree: the observer passes
    // just-added nodes so continuous DOM churn no longer re-scans the
    // entire page (and walks every already-enhanced element) each burst.
    function enhanceTouchSupport(root) {
        if (typeof document === 'undefined' || !document.body) {
            return;
        }

        let clickableElements;
        if (root && root !== document) {
            const scoped = [];
            if (root.nodeType === 1 && typeof root.matches === 'function' && root.matches(TOUCH_CLICKABLE_SELECTOR)) {
                scoped.push(root);
            }
            // A leaf element cannot contain clickables; DocumentFragments
            // have no childElementCount but always may contain some.
            if (typeof root.querySelectorAll === 'function'
                && (root.nodeType !== 1 || (root.childElementCount || 0) > 0)) {
                scoped.push(...root.querySelectorAll(TOUCH_CLICKABLE_SELECTOR));
            }
            clickableElements = scoped;
        } else {
            // Get all clickable elements
            clickableElements = document.querySelectorAll(TOUCH_CLICKABLE_SELECTOR);
        }

        clickableElements.forEach(function(element) {
            if (hasDedicatedTouchHandling(element)) return;

            // Skip if already processed
            if (element.hasAttribute('data-touch-enhanced')) return;
            element.setAttribute('data-touch-enhanced', 'true');

            let touchStartX = 0;
            let touchStartY = 0;
            let touchStartTime = 0;
            let isTouching = false;

            // Touch start
            element.addEventListener('touchstart', function(e) {
                isTouching = true;
                touchStartX = e.touches[0].clientX;
                touchStartY = e.touches[0].clientY;
                touchStartTime = Date.now();
                
                // Add active state
                this.classList.add('touch-active');
            }, { passive: true });

            // Touch move - check if it's a swipe
            element.addEventListener('touchmove', function(e) {
                if (!isTouching) return;

                const touchX = e.touches[0].clientX;
                const touchY = e.touches[0].clientY;
                const diffX = Math.abs(touchX - touchStartX);
                const diffY = Math.abs(touchY - touchStartY);

                // If moved more than 10px, it's a swipe, not a tap
                if (diffX > 10 || diffY > 10) {
                    isTouching = false;
                    this.classList.remove('touch-active');
                }
            }, { passive: true });

            // Touch end - trigger click if it was a tap
            element.addEventListener('touchend', function(e) {
                this.classList.remove('touch-active');
                
                if (!isTouching) return;

                const touchEndTime = Date.now();
                const touchDuration = touchEndTime - touchStartTime;

                // If touch was quick (< 500ms) and didn't move much, treat as click
                if (touchDuration < 500) {
                    // Get the actual link/button target
                    const href = this.getAttribute('href');
                    const isLink = this.tagName.toLowerCase() === 'a';
                    
                    // Helper function to check if href is a safe navigation URL
                    const isSafeNavigationUrl = (url) => {
                        if (!url) return false;
                        // Block potentially dangerous protocols
                        const lowerUrl = url.toLowerCase().trim();
                        if (lowerUrl.startsWith('javascript:') || lowerUrl.startsWith('data:') || lowerUrl.startsWith('vbscript:')) {
                            return false;
                        }
                        // Allow http/https URLs
                        if (lowerUrl.startsWith('http://') || lowerUrl.startsWith('https://')) return true;
                        // Allow URLs containing .html (followed by end, query, or hash)
                        if (/\.html($|[?#])/.test(url)) return true;
                        // Allow relative paths starting with /, ./, or ../
                        if (url.startsWith('/') || url.startsWith('./') || url.startsWith('../')) return true;
                        // Allow mailto and tel links
                        if (lowerUrl.startsWith('mailto:') || lowerUrl.startsWith('tel:')) return true;
                        // Allow simple relative paths (like filename.html without leading /)
                        // This catches cases like "creator.html" that don't start with / but are safe
                        if (/^[a-zA-Z0-9_-]+\.html($|[?#])/.test(url)) return true;
                        return false;
                    };
                    
                    if (isLink && href) {
                        if (href.startsWith('#')) {
                            // Internal anchor link (same page)
                            e.preventDefault();
                            const target = document.querySelector(href);
                            if (target) {
                                smoothScrollToElement(target);
                            } else if (href === '#' || href === '#top') {
                                smoothScrollToTop();
                            }
                        } else if (isSafeNavigationUrl(href)) {
                            // Safe navigation URL - handle it ourselves
                            e.preventDefault();
                            const target = this.getAttribute('target');
                            if (target === '_blank') {
                                if (window.LinkEncoding && typeof window.LinkEncoding.openLink === 'function') {
                                    window.LinkEncoding.openLink(href, '_blank');
                                } else {
                                    window.open(href, '_blank', 'noopener,noreferrer');
                                }
                            } else {
                                const isInternalRoute = href.startsWith('/') || href.startsWith('./') || href.startsWith('../');
                                if (isInternalRoute && window.LinkEncoding && typeof window.LinkEncoding.navigateTo === 'function') {
                                    window.LinkEncoding.navigateTo(href);
                                } else {
                                    window.location.href = href;
                                }
                            }
                        }
                        // If URL is not recognized as safe, don't preventDefault - let browser handle it
                    } else {
                        if (isNativeButtonElement(this)) {
                            isTouching = false;
                            return;
                        }

                        // Regular button - trigger click
                        e.preventDefault();
                        this.click();
                    }
                }
                
                isTouching = false;
            }, { passive: false }); // passive: false allows preventDefault

            // Touch cancel
            element.addEventListener('touchcancel', function() {
                this.classList.remove('touch-active');
                isTouching = false;
            }, { passive: true });
        });
    }

    // ===================================
    // CRITICAL FIX 3: Improved Click/Tap Handler
    // ===================================
    
    function improveClickHandling() {
        // Handle all button clicks
        document.addEventListener('click', function(e) {
            const button = e.target.closest('button, .btn, a[href]');
            if (!button) return;

            const href = button.getAttribute('href');
            
            // Handle anchor links
            if (href && href.startsWith('#')) {
                e.preventDefault();
                
                if (href === '#' || href === '#top') {
                    smoothScrollToTop();
                } else {
                    const target = document.querySelector(href);
                    if (target) {
                        smoothScrollToElement(target);
                    }
                }
            }
        }, true); // Use capture phase for earlier handling
    }

    // ===================================
    // Helper: Smooth Scroll to Element
    // ===================================
    function smoothScrollToElement(element) {
        const navbar = document.querySelector('.navbar');
        const navbarHeight = navbar ? navbar.offsetHeight : 70;
        const targetPosition = element.getBoundingClientRect().top + window.scrollY - navbarHeight - 20;
        
        isScrolling = true;
        
        window.scrollTo({
            top: targetPosition,
            behavior: 'smooth'
        });
        
        // Close mobile menu if open
        closeMobileMenu();
        
        setTimeout(function() {
            isScrolling = false;
            lastScrollPosition = window.scrollY;
        }, 1000);
    }

    // ===================================
    // Helper: Smooth Scroll to Top
    // ===================================
    function smoothScrollToTop() {
        isScrolling = true;
        
        window.scrollTo({
            top: 0,
            behavior: 'smooth'
        });
        
        // Close mobile menu if open
        closeMobileMenu();
        
        setTimeout(function() {
            isScrolling = false;
            lastScrollPosition = 0;
        }, 1000);
    }

    // ===================================
    // Helper: Close Mobile Menu
    // ===================================
    function closeMobileMenu() {
        const mobileMenuBtn = document.getElementById('mobileMenuBtn') || document.querySelector('.mobile-menu-btn');
        const navLinks = document.querySelector('.nav-links');
        const overlay = document.querySelector('.mobile-nav-overlay');
        
        if (mobileMenuBtn && mobileMenuBtn.classList.contains('active')) {
            mobileMenuBtn.classList.remove('active');
            navLinks?.classList.remove('active', 'mobile-open');
            overlay?.classList.remove('active');
            document.body.classList.remove('nav-open');
            mobileMenuBtn.setAttribute('aria-expanded', 'false');
        }
    }

    // ===================================
    // CRITICAL FIX 4: Landscape Mode Fix
    // ===================================
    function fixLandscapeMode() {
        const updateOrientation = function() {
            const isLandscape = window.matchMedia('(orientation: landscape)').matches;
            const isMobile = window.innerWidth <= 900;

            if (isLandscape && isMobile) {
                document.body.classList.add('landscape-mode');
                // Increase touch target sizes in landscape
                document.documentElement.style.setProperty('--touch-target-size', '38px');
            } else {
                document.body.classList.remove('landscape-mode');
                document.documentElement.style.setProperty('--touch-target-size', '44px');
            }
        };

        // Resize fires continuously during a drag / mobile URL-bar show-hide;
        // coalesce to one update per frame instead of one per event.
        let orientationRaf = null;
        const scheduleOrientationUpdate = function() {
            if (orientationRaf !== null) return;
            orientationRaf = requestAnimationFrame(function() {
                orientationRaf = null;
                updateOrientation();
            });
        };

        window.addEventListener('orientationchange', scheduleOrientationUpdate);
        window.addEventListener('resize', scheduleOrientationUpdate);
        updateOrientation();
    }

    // ===================================
    // CRITICAL FIX 5: Prevent Double-Tap Zoom
    // ===================================
    function preventDoubleTapZoom() {
        let lastTouchEnd = 0;
        
        document.addEventListener('touchend', function(e) {
            if (isInteractiveTarget(e.target)) {
                lastTouchEnd = Date.now();
                return;
            }

            const now = Date.now();
            if (now - lastTouchEnd <= 300) {
                e.preventDefault();
            }
            lastTouchEnd = now;
        }, { passive: false });
    }

    // ===================================
    // CRITICAL FIX 6: Enhanced Mobile Menu
    // ===================================
    function enhanceMobileMenu() {
        const mobileMenuBtn = document.getElementById('mobileMenuBtn') || document.querySelector('.mobile-menu-btn');
        const navLinks = document.querySelector('.nav-links');
        
        if (!mobileMenuBtn || !navLinks) return;

        let activeMenuBtn = mobileMenuBtn;

        // Create overlay if it doesn't exist
        let overlay = document.querySelector('.mobile-nav-overlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.className = 'mobile-nav-overlay';
            document.body.appendChild(overlay);
        }

        let lastToggleAt = 0;
        const toggleGuardMs = 250;

        // Toggle menu function
        function toggleMenu(e) {
            if (e) {
                e.preventDefault();
                e.stopPropagation();

                const now = Date.now();
                if (now - lastToggleAt < toggleGuardMs) {
                    return;
                }
                lastToggleAt = now;
            }
            
            const isActive = activeMenuBtn.classList.contains('active');
            
            if (isActive) {
                activeMenuBtn.classList.remove('active');
                navLinks.classList.remove('active', 'mobile-open');
                overlay.classList.remove('active');
                document.body.classList.remove('nav-open');
                activeMenuBtn.setAttribute('aria-expanded', 'false');
            } else {
                activeMenuBtn.classList.add('active');
                navLinks.classList.add('active', 'mobile-open');
                overlay.classList.add('active');
                document.body.classList.add('nav-open');
                activeMenuBtn.setAttribute('aria-expanded', 'true');
            }
        }

        // Remove old listeners and add new ones
        const newMenuBtn = mobileMenuBtn.cloneNode(true);
        mobileMenuBtn.parentNode.replaceChild(newMenuBtn, mobileMenuBtn);
        activeMenuBtn = newMenuBtn;
        newMenuBtn.type = 'button';
        newMenuBtn.dataset.menuEnhanced = 'true';
        newMenuBtn.setAttribute('aria-expanded', 'false');
        document.body.dataset.mobileMenuEnhanced = 'true';

        // Add click listener
        newMenuBtn.addEventListener('click', toggleMenu, { passive: false });
        
        // Add touch listener for better mobile response
        newMenuBtn.addEventListener('touchend', function(e) {
            e.preventDefault();
            toggleMenu(e);
        }, { passive: false });

        // Close on overlay click
        overlay.addEventListener('click', toggleMenu);
        overlay.addEventListener('touchend', function(e) {
            e.preventDefault();
            toggleMenu(e);
        }, { passive: false });

        // Close on navigation link click
        const links = navLinks.querySelectorAll('a');
        links.forEach(function(link) {
            link.addEventListener('click', function(e) {
                if (isCompactNavMode(newMenuBtn)) {
                    setTimeout(toggleMenu, 100);
                }
            });
        });

        // Close on escape key
        document.addEventListener('keydown', function(e) {
            if (e.key === 'Escape' && newMenuBtn.classList.contains('active')) {
                toggleMenu();
            }
        });

        // Close on resize to desktop (rAF-coalesced: isCompactNavMode reads
        // getComputedStyle, and resize fires per drag frame)
        let menuResizeRaf = null;
        window.addEventListener('resize', function() {
            if (menuResizeRaf !== null) return;
            menuResizeRaf = requestAnimationFrame(function() {
                menuResizeRaf = null;
                if (!isCompactNavMode(newMenuBtn) && newMenuBtn.classList.contains('active')) {
                    toggleMenu();
                }
            });
        });
    }

    // ===================================
    // CRITICAL FIX 7: Back to Top Button
    // ===================================
    function fixBackToTop() {
        const backToTopBtn = document.getElementById('backToTopBtn');
        
        if (backToTopBtn) {
            // Remove old listeners
            const newBtn = backToTopBtn.cloneNode(true);
            backToTopBtn.parentNode.replaceChild(newBtn, backToTopBtn);
            
            // Add click listener
            newBtn.addEventListener('click', function(e) {
                e.preventDefault();
                smoothScrollToTop();
            });
            
            // Add touch listener
            newBtn.addEventListener('touchend', function(e) {
                e.preventDefault();
                smoothScrollToTop();
            }, { passive: false });
        }
    }

    // ===================================
    // CRITICAL FIX 8: Viewport Height for Mobile
    // ===================================
    function fixViewportHeight() {
        function applyVH() {
            const vh = window.innerHeight * 0.01;
            document.documentElement.style.setProperty('--vh', `${vh}px`);
        }

        // Resize fires continuously during a drag; coalesce to one
        // style write per frame (the delayed orientation call still
        // goes through the same coalescing after its 100ms settle).
        let vhRaf = null;
        function updateVH() {
            if (vhRaf !== null) return;
            vhRaf = requestAnimationFrame(function() {
                vhRaf = null;
                applyVH();
            });
        }

        applyVH();
        window.addEventListener('resize', updateVH, { passive: true });
        window.addEventListener('orientationchange', function() {
            setTimeout(updateVH, 100);
        });
    }

    // ===================================
    // CRITICAL FIX 9: Force Repaint on Scroll Stop
    // ===================================
    function preventScrollFreeze() {
        let scrollTimer = null;

        window.addEventListener('scroll', function() {
            // One pending timer per scroll burst instead of clear+set on
            // every scroll event (which fires per frame while scrolling)
            if (scrollTimer !== null) return;

            scrollTimer = setTimeout(function() {
                scrollTimer = null;
                // Safe reflow only; do NOT toggle display which can jump scroll to top
                void document.body.offsetHeight;
            }, 150);
        }, { passive: true });
    }

    // ===================================
    // Initialize All Fixes
    // ===================================
    function init() {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', init);
            return;
        }

        console.log('🔧 Applying critical mobile and scroll fixes...');

        try {
            // Apply all fixes
            preserveScrollPosition();
            enhanceTouchSupport();
            improveClickHandling();
            fixLandscapeMode();
            preventDoubleTapZoom();
            enhanceMobileMenu();
            fixBackToTop();
            fixViewportHeight();
            preventScrollFreeze();

            // Re-enhance touch on dynamic content. Only newly added element
            // nodes are enhanced (scoped), and bursts with no added elements
            // (removals, text churn) skip the scan entirely. Previously every
            // mutation burst re-ran a full-document querySelectorAll over all
            // clickable elements, however unrelated the change was.
            // ponytail: fixed 300ms debounce -> tune per measured mutation churn later
            let observerDebounce = null;
            const pendingRoots = new Set();
            const bodyObserver = new MutationObserver(function(mutations) {
                mutations.forEach(function(mutation) {
                    mutation.addedNodes.forEach(function(node) {
                        if (node.nodeType === 1) {
                            pendingRoots.add(node);
                        }
                    });
                });
                if (!pendingRoots.size) return;
                if (observerDebounce) {
                    clearTimeout(observerDebounce);
                }
                observerDebounce = setTimeout(function() {
                    observerDebounce = null;
                    const roots = Array.from(pendingRoots);
                    pendingRoots.clear();
                    roots.forEach(function(root) {
                        // A root detached again before the debounce fired
                        // (or nested inside an earlier root) needs no scan.
                        if (root.isConnected) {
                            enhanceTouchSupport(root);
                        }
                    });
                }, 300);
            });

            bodyObserver.observe(document.body, {
                childList: true,
                subtree: true
            });

            console.log('✅ All critical fixes applied successfully');
            
            // Add visual indicator for debugging
            if (window.location.search.includes('debug')) {
                const indicator = document.createElement('div');
                indicator.style.cssText = `
                    position: fixed;
                    bottom: 10px;
                    left: 10px;
                    background: #10b981;
                    color: white;
                    padding: 8px 12px;
                    border-radius: 8px;
                    font-size: 12px;
                    z-index: 99999;
                    font-family: monospace;
                `;
                indicator.textContent = '✓ Touch fixes active';
                document.body.appendChild(indicator);
                
                setTimeout(function() {
                    indicator.style.opacity = '0';
                    indicator.style.transition = 'opacity 0.5s';
                    setTimeout(function() {
                        indicator.remove();
                    }, 500);
                }, 3000);
            }
        } catch (error) {
            console.error('❌ Error applying fixes:', error);
        }
    }

    // Auto-initialize
    init();

    // Export for manual use
    window.MobileFixes = {
        init,
        enhanceTouchSupport,
        smoothScrollToTop,
        closeMobileMenu
    };

})();
