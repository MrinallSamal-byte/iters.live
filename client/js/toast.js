/**
 * Toast Notification System
 * Minimal dark toasts with coral accent rule; GSAP optional
 */

class ToastNotification {
    constructor() {
        this.container = null;
        this.toasts = [];
        this.maxToasts = 5;
        this.defaultDuration = 4000;
        this.init();
    }

    init() {
        // Create toast container if it doesn't exist
        if (!document.getElementById('toast-container')) {
            this.container = document.createElement('div');
            this.container.id = 'toast-container';
            this.container.className = 'toast-container';
            this.container.setAttribute('role', 'status');
            this.container.setAttribute('aria-live', 'polite');
            document.body.appendChild(this.container);
        } else {
            this.container = document.getElementById('toast-container');
        }

        // Add styles if not already present
        this.addStyles();
    }

    addStyles() {
        if (document.getElementById('toast-styles')) return;

        const style = document.createElement('style');
        style.id = 'toast-styles';
        style.textContent = `
            .toast-container {
                position: fixed;
                bottom: var(--space-lg, 24px);
                right: var(--space-md, 16px);
                z-index: var(--z-toast, 500);
                display: flex;
                flex-direction: column-reverse;
                gap: var(--space-xs, 8px);
                width: min(380px, calc(100vw - 32px));
                pointer-events: none;
            }
            body:has(.chatbot-toggle) .toast-container {
                bottom: 78px;
            }
            @media (max-width: 768px) {
                body:has(#mobile-bottom-nav) .toast-container {
                    bottom: calc(60px + 14px + env(safe-area-inset-bottom, 0px));
                    right: 12px;
                }
                body:has(#mobile-bottom-nav):has(.chatbot-toggle) .toast-container {
                    bottom: calc(60px + 48px + 26px + env(safe-area-inset-bottom, 0px));
                    right: 12px;
                }
            }

            .toast {
                --toast-surface: var(--color-paper-2);
                --toast-border: var(--color-rule);
                --toast-text: var(--color-ink);
                --toast-text-muted: var(--color-muted);
                --toast-accent: var(--color-accent);

                position: relative;
                overflow: hidden;
                width: 100%;
                padding: 12px 14px 14px;
                background: var(--toast-surface);
                border: 1px solid var(--toast-border);
                border-left: 3px solid var(--toast-accent);
                border-radius: var(--radius-card, 6px);
                box-shadow: var(--shadow-popover);
                color: var(--toast-text);
                display: flex;
                align-items: flex-start;
                gap: 12px;
                pointer-events: auto;
                cursor: pointer;
                transition: border-color 140ms var(--ease-out, ease), transform 140ms var(--ease-out, ease);
            }

            .toast:hover {
                transform: translateY(-2px);
                border-color: color-mix(in oklab, var(--color-ink) 26%, var(--color-rule));
            }

            .toast-success { --toast-accent: var(--color-success); }
            .toast-error { --toast-accent: var(--color-error); }
            .toast-warning { --toast-accent: var(--color-warn); }
            .toast-info { --toast-accent: var(--color-accent); }

            .toast-icon {
                flex-shrink: 0;
                min-width: 18px;
                padding-top: 1px;
                font-family: var(--font-outlier, ui-monospace, monospace);
                font-size: 13px;
                font-weight: 500;
                line-height: 1.5;
                color: var(--toast-accent);
            }

            .toast-content {
                flex: 1;
                min-width: 0;
            }

            .toast-title {
                font-family: var(--font-outlier, ui-monospace, monospace);
                font-size: 11px;
                font-weight: 500;
                letter-spacing: 0.06em;
                text-transform: uppercase;
                color: var(--toast-text-muted);
                margin-bottom: 2px;
            }

            .toast-message {
                font-size: 13px;
                line-height: 1.45;
                color: var(--toast-text);
                overflow-wrap: anywhere;
            }

            .toast-close {
                flex-shrink: 0;
                width: 28px;
                height: 28px;
                background: transparent;
                border: 0;
                border-radius: 999px;
                cursor: pointer;
                display: grid;
                place-items: center;
                color: var(--toast-text-muted);
                font-size: 16px;
                line-height: 1;
                transition: color 120ms ease, background-color 120ms ease;
            }

            .toast-close:hover {
                color: var(--toast-text);
                background: var(--color-paper-3);
            }

            .toast-progress {
                position: absolute;
                bottom: 0;
                left: 0;
                height: 2px;
                width: 100%;
                background: var(--toast-accent);
                opacity: 0.9;
                transition: width linear;
            }

            @media (max-width: 640px) {
                .toast-container {
                    left: 20px;
                    right: 20px;
                }

                .toast {
                    min-width: auto;
                    max-width: none;
                }
            }

            @media (prefers-reduced-motion: reduce) {
                .toast,
                .toast-progress,
                .toast-close {
                    transition: none;
                }
            }
        `;
        document.head.appendChild(style);
    }

    show(options = {}) {
        const {
            type = 'info',
            title = '',
            message = '',
            duration = this.defaultDuration,
            closable = true,
            showProgress = true
        } = options;

        // Remove oldest toast if max reached
        if (this.toasts.length >= this.maxToasts) {
            this.remove(this.toasts[0]);
        }

        // Create toast element (built via DOM APIs so dynamic strings are never parsed as HTML)
        const toast = document.createElement('div');
        toast.className = `toast toast-${type}`;

        const icons = {
            success: '✓',
            error: '✕',
            warning: '!',
            info: 'i'
        };

        const iconEl = document.createElement('div');
        iconEl.className = 'toast-icon';
        iconEl.textContent = icons[type] || icons.info;
        toast.appendChild(iconEl);

        const contentEl = document.createElement('div');
        contentEl.className = 'toast-content';

        if (title) {
            const titleEl = document.createElement('div');
            titleEl.className = 'toast-title';
            titleEl.textContent = title;
            contentEl.appendChild(titleEl);
        }

        if (message) {
            const messageEl = document.createElement('div');
            messageEl.className = 'toast-message';
            messageEl.textContent = message;
            contentEl.appendChild(messageEl);
        }

        toast.appendChild(contentEl);

        let closeBtn = null;
        if (closable) {
            closeBtn = document.createElement('button');
            closeBtn.type = 'button';
            closeBtn.className = 'toast-close';
            closeBtn.setAttribute('aria-label', 'Close');
            closeBtn.textContent = '×';
            toast.appendChild(closeBtn);
        }

        let progressBar = null;
        if (showProgress && duration > 0) {
            progressBar = document.createElement('div');
            progressBar.className = 'toast-progress';
            toast.appendChild(progressBar);
        }

        // Add to container
        this.container.appendChild(toast);
        this.toasts.push(toast);

        // Animate in
        this.animateIn(toast);

        // Setup close button
        if (closeBtn) {
            closeBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.remove(toast);
            });
        }

        // Setup click to close
        toast.addEventListener('click', () => {
            this.remove(toast);
        });

        // Setup progress bar
        if (progressBar) {
            progressBar.style.width = '100%';
            progressBar.style.transitionDuration = `${duration}ms`;
            setTimeout(() => {
                progressBar.style.width = '0%';
            }, 10);
        }

        // Auto-remove after duration
        if (duration > 0) {
            setTimeout(() => {
                if (this.toasts.includes(toast)) {
                    this.remove(toast);
                }
            }, duration);
        }

        return toast;
    }

    animateIn(toast) {
        if (typeof gsap !== 'undefined') {
            gsap.from(toast, {
                x: 100,
                opacity: 0,
                duration: 0.4,
                ease: 'power3.out'
            });
        } else {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(100px)';
            toast.style.transition = 'opacity 0.4s, transform 0.4s';
            setTimeout(() => {
                toast.style.opacity = '1';
                toast.style.transform = 'translateX(0)';
            }, 10);
        }
    }

    animateOut(toast) {
        return new Promise((resolve) => {
            if (typeof gsap !== 'undefined') {
                gsap.to(toast, {
                    x: 100,
                    opacity: 0,
                    duration: 0.3,
                    ease: 'power3.in',
                    onComplete: resolve
                });
            } else {
                toast.style.transition = 'opacity 0.3s, transform 0.3s';
                toast.style.opacity = '0';
                toast.style.transform = 'translateX(100px)';
                setTimeout(resolve, 300);
            }
        });
    }

    async remove(toast) {
        const index = this.toasts.indexOf(toast);
        if (index === -1) return;

        this.toasts.splice(index, 1);
        await this.animateOut(toast);
        toast.remove();
    }

    // Convenience methods
    success(message, title = 'Success') {
        return this.show({ type: 'success', title, message });
    }

    error(message, title = 'Error') {
        return this.show({ type: 'error', title, message });
    }

    warning(message, title = 'Warning') {
        return this.show({ type: 'warning', title, message });
    }

    info(message, title = 'Info') {
        return this.show({ type: 'info', title, message });
    }

    // Clear all toasts
    clearAll() {
        [...this.toasts].forEach(toast => this.remove(toast));
    }
}

// Create global instance
const Toast = new ToastNotification();

// Add to window for easy access
if (typeof window !== 'undefined') {
    window.Toast = Toast;
}

// Export for module systems
if (typeof module !== 'undefined' && module.exports) {
    module.exports = ToastNotification;
}
