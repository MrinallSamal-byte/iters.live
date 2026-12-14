// Universal Profile Component - Complete Implementation
(function() {
    'use strict';

    const UniversalProfile = {
        currentUser: null,
        selectedFile: null,

        notify(message, type = 'info') {
            if (typeof Toast !== 'undefined' && typeof Toast[type] === 'function') {
                Toast[type](message);
            } else if (window.Toast && typeof window.Toast.show === 'function') {
                window.Toast.show({ type, message });
            } else {
                alert(message);
            }
        },

        getAcademicYearLabel() {
            const now = new Date();
            const year = now.getFullYear();
            // Academic session flips mid-year (June onwards -> YYYY-(YY+1))
            const startYear = now.getMonth() >= 5 ? year : year - 1;
            return `${startYear}-${String(startYear + 1).slice(-2)}`;
        },

        init() {
            this.createProfileMenu();
            this.loadUserData();
            this.setupEventListeners();
            window.syncAppOverlayState = this.syncOverlayState.bind(this);
            this.syncOverlayState();
        },

        getInitials(name) {
            if (!name) return 'U';
            const parts = name.trim().split(' ');
            if (parts.length >= 2) {
                return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
            }
            return name[0].toUpperCase();
        },

        formatRole(role) {
            if (!role) return 'User';
            return role.charAt(0).toUpperCase() + role.slice(1);
        },

        loadUserData() {
            try {
                const user = JSON.parse(localStorage.getItem('user') || '{}');
                this.currentUser = user;
                
                const userName = user.name || 'User';
                const userRole = user.role || 'user';
                const userId = user.registration_number || user.id || '--';
                const userEmail = user.email || '--';
                const userDept = user.department || '--';
                const userYear = user.year || null;

                // Update avatar initials
                const initials = this.getInitials(userName);
                const profileAvatarInitials = document.getElementById('profileAvatarInitials');
                const profileDropdownInitials = document.getElementById('profileDropdownInitials');
                
                if (profileAvatarInitials) profileAvatarInitials.textContent = initials;
                if (profileDropdownInitials) profileDropdownInitials.textContent = initials;

                // Update dropdown info
                const profileDropdownName = document.getElementById('profileDropdownName');
                const profileDropdownRole = document.getElementById('profileDropdownRole');
                const profileDropdownId = document.getElementById('profileDropdownId');
                
                if (profileDropdownName) profileDropdownName.textContent = userName;
                if (profileDropdownRole) profileDropdownRole.textContent = this.formatRole(userRole);
                if (profileDropdownId) profileDropdownId.textContent = `ID: ${userId}`;

                // Load profile picture if exists
                this.loadProfilePicture();
            } catch (error) {
                console.error('Error loading user data:', error);
            }
        },

        renderSlotImage(container, id, className, alt, src, placeholderEl) {
            if (!container) return;
            // Only ever assign an <img> src we trust: data:image previews from
            // FileReader, http(s) URLs (e.g. Google), or site-relative paths
            // from the server (/static/uploads/...). Anything else stored in
            // localStorage falls back to the initials placeholder.
            // The URL parse matters for the relative branch: '/\\evil.com/x'
            // passes startsWith('/') yet resolves off-origin in browsers.
            let relativeIsSameOrigin = false;
            if (typeof src === 'string' && src.startsWith('/') && !src.startsWith('//')) {
                try {
                    relativeIsSameOrigin = new URL(src, window.location.href).origin === window.location.origin;
                } catch (e) {
                    relativeIsSameOrigin = false;
                }
            }
            const safeSrc = (typeof src === 'string' && (/^(data:image\/|https?:\/\/)/i.test(src) || relativeIsSameOrigin)) ? src : null;
            if (!safeSrc) {
                const stale = document.getElementById(id);
                if (stale) stale.remove();
                if (placeholderEl) placeholderEl.style.display = '';
                return;
            }
            let img = document.getElementById(id);
            if (!img) {
                img = document.createElement('img');
                img.id = id;
                if (className) img.className = className;
                img.alt = alt;
                container.insertBefore(img, container.firstChild);
            }
            img.onerror = () => {
                img.remove();
                if (placeholderEl) placeholderEl.style.display = '';
            };
            // decoding=async only: the header avatar slot is above the
            // fold, so loading=lazy would be wrong here; async decoding
            // still keeps avatar decode off the critical path.
            img.setAttribute('decoding', 'async');
            img.src = safeSrc;
            img.style.display = 'block';
            if (placeholderEl) placeholderEl.style.display = 'none';
        },

        loadProfilePicture() {
            const savedPicture = localStorage.getItem('profilePicture');
            if (savedPicture) {
                const avatarBtn = document.getElementById('profileAvatarBtn');
                const dropdownAvatar = document.querySelector('.profile-dropdown-avatar');
                const profileAvatarInitials = document.getElementById('profileAvatarInitials');
                const profileDropdownInitials = document.getElementById('profileDropdownInitials');

                this.renderSlotImage(avatarBtn, 'profileAvatarImg', 'profile-avatar-img', 'Profile', savedPicture, profileAvatarInitials);
                this.renderSlotImage(dropdownAvatar, 'profileDropdownImg', 'profile-dropdown-img', 'Profile', savedPicture, profileDropdownInitials);
            }
        },

        setupEventListeners() {
            const avatarBtn = document.getElementById('profileAvatarBtn');
            const dropdown = document.getElementById('profileDropdown');
            
            if (avatarBtn && dropdown) {
                avatarBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const isOpening = !dropdown.classList.contains('active');
                    dropdown.classList.toggle('active');
                    avatarBtn.setAttribute('aria-expanded', String(isOpening));

                    if (isOpening) {
                        window.requestAnimationFrame(() => this.positionDropdown());
                    } else {
                        this.resetDropdownPosition();
                    }
                });
            }

            document.addEventListener('click', (e) => {
                if (dropdown && !e.target.closest('.universal-profile')) {
                    this.closeDropdown();
                    this.resetDropdownPosition();
                }
            });

            window.addEventListener('resize', () => {
                if (dropdown?.classList.contains('active')) {
                    this.positionDropdown();
                } else {
                    this.resetDropdownPosition();
                }
            });

            document.addEventListener('keydown', (e) => {
                // Keep Tab inside an open aria-modal dialog (focus moved in by
                // openModal must not be able to tab onto the page behind it).
                if (e.key === 'Tab') {
                    const openDialog = ['profilePicModal', 'idCardModal', 'settingsModal']
                        .map((id) => document.getElementById(id))
                        .find((modal) => modal && modal.style.display === 'flex');
                    if (openDialog) {
                        const focusables = Array.from(openDialog.querySelectorAll(
                            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'
                        )).filter((el) => !el.hidden && el.style.display !== 'none');
                        if (focusables.length) {
                            const first = focusables[0];
                            const last = focusables[focusables.length - 1];
                            if (!openDialog.contains(document.activeElement)) {
                                e.preventDefault();
                                first.focus();
                            } else if (e.shiftKey && document.activeElement === first) {
                                e.preventDefault();
                                last.focus();
                            } else if (!e.shiftKey && document.activeElement === last) {
                                e.preventDefault();
                                first.focus();
                            }
                        }
                    }
                    return;
                }
                if (e.key !== 'Escape') return;
                if (dropdown?.classList.contains('active')) {
                    this.closeDropdown();
                    this.resetDropdownPosition();
                    const avatarBtn = document.getElementById('profileAvatarBtn');
                    if (avatarBtn && typeof avatarBtn.focus === 'function') avatarBtn.focus();
                }
                ['profilePicModal', 'idCardModal', 'settingsModal'].forEach((id) => {
                    const modal = document.getElementById(id);
                    if (modal && modal.style.display === 'flex') {
                        this.closeModal(id);
                    }
                });
            });

            this.setupModalListeners();
        },

        positionDropdown() {
            const avatarBtn = document.getElementById('profileAvatarBtn');
            const dropdown = document.getElementById('profileDropdown');

            if (!avatarBtn || !dropdown) return;

            if (window.innerWidth > 768) {
                this.resetDropdownPosition();
                return;
            }

            const buttonRect = avatarBtn.getBoundingClientRect();
            const viewportWidth = Math.max(document.documentElement.clientWidth || 0, window.innerWidth || 0);
            const viewportHeight = Math.max(document.documentElement.clientHeight || 0, window.innerHeight || 0);
            const gutter = 12;
            const availableWidth = Math.max(220, viewportWidth - (gutter * 2));
            const menuWidth = Math.min(320, availableWidth);
            const top = Math.max(buttonRect.bottom + 10, gutter);
            const right = Math.max(gutter, viewportWidth - buttonRect.right);
            const maxHeight = Math.max(220, viewportHeight - top - gutter);

            dropdown.style.position = 'fixed';
            dropdown.style.top = `${top}px`;
            dropdown.style.right = `${right}px`;
            dropdown.style.left = 'auto';
            dropdown.style.width = `${menuWidth}px`;
            dropdown.style.maxWidth = `${availableWidth}px`;
            dropdown.style.maxHeight = `${maxHeight}px`;
            dropdown.style.overflowY = 'auto';
        },

        resetDropdownPosition() {
            const dropdown = document.getElementById('profileDropdown');
            if (!dropdown) return;

            dropdown.style.position = '';
            dropdown.style.top = '';
            dropdown.style.right = '';
            dropdown.style.left = '';
            dropdown.style.width = '';
            dropdown.style.maxWidth = '';
            dropdown.style.maxHeight = '';
            dropdown.style.overflowY = '';
        },

        setupModalListeners() {
            // Change Profile Picture
            const changeProfilePicBtn = document.getElementById('changeProfilePicBtn');
            if (changeProfilePicBtn) {
                changeProfilePicBtn.addEventListener('click', () => {
                    this.closeDropdown();
                    this.openModal('profilePicModal');
                });
            }

            const closeProfilePicModal = document.getElementById('closeProfilePicModal');
            if (closeProfilePicModal) {
                closeProfilePicModal.addEventListener('click', () => {
                    this.closeModal('profilePicModal');
                });
            }

            // Profile picture input
            const profilePicInput = document.getElementById('profilePicInput');
            if (profilePicInput) {
                profilePicInput.addEventListener('change', (e) => {
                    this.handleProfilePicSelect(e);
                });
            }

            const uploadProfilePicBtn = document.getElementById('uploadProfilePicBtn');
            if (uploadProfilePicBtn) {
                uploadProfilePicBtn.addEventListener('click', () => {
                    this.uploadProfilePic();
                });
            }

            // ID Card
            const viewIdCardBtn = document.getElementById('viewIdCardBtn');
            if (viewIdCardBtn) {
                viewIdCardBtn.addEventListener('click', () => {
                    this.closeDropdown();
                    this.openModal('idCardModal');
                    this.populateIdCard();
                });
            }

            const closeIdCardModal = document.getElementById('closeIdCardModal');
            if (closeIdCardModal) {
                closeIdCardModal.addEventListener('click', () => {
                    this.closeModal('idCardModal');
                });
            }

            // Settings
            const settingsBtn = document.getElementById('settingsBtn');
            if (settingsBtn) {
                settingsBtn.addEventListener('click', () => {
                    this.closeDropdown();
                    this.openModal('settingsModal');
                    this.populateSettings();
                });
            }

            const closeSettingsModal = document.getElementById('closeSettingsModal');
            if (closeSettingsModal) {
                closeSettingsModal.addEventListener('click', () => {
                    this.closeModal('settingsModal');
                });
            }

            const cancelSettingsBtn = document.getElementById('cancelSettingsBtn');
            if (cancelSettingsBtn) {
                cancelSettingsBtn.addEventListener('click', () => {
                    this.closeModal('settingsModal');
                });
            }

            const saveSettingsBtn = document.getElementById('saveSettingsBtn');
            if (saveSettingsBtn) {
                saveSettingsBtn.addEventListener('click', () => {
                    this.saveSettings();
                });
            }

            // Logout
            const logoutBtn = document.getElementById('logoutBtn');
            if (logoutBtn) {
                logoutBtn.addEventListener('click', () => {
                    this.logout();
                });
            }

            // Close modals when clicking the backdrop outside the dialog
            ['profilePicModal', 'idCardModal', 'settingsModal'].forEach((id) => {
                const modal = document.getElementById(id);
                if (modal) {
                    modal.addEventListener('click', (e) => {
                        if (e.target === modal) {
                            this.closeModal(id);
                        }
                    });
                }
            });
        },

        closeDropdown() {
            const dropdown = document.getElementById('profileDropdown');
            if (dropdown) {
                dropdown.classList.remove('active');
            }
            const avatarBtn = document.getElementById('profileAvatarBtn');
            if (avatarBtn) avatarBtn.setAttribute('aria-expanded', 'false');
        },

        syncOverlayState() {
            const overlaySelectors = [
                '.profile-modal[style*="display: flex"]',
                '.profile-modal[style*="display:flex"]',
                '.idcard-modal[aria-hidden="false"]',
                '.profile-edit-panel[aria-hidden="false"]',
                '#fallbackIdCardOverlay'
            ];
            const hasOpenOverlay = overlaySelectors.some((selector) => document.querySelector(selector));
            document.body.classList.toggle('app-overlay-open', hasOpenOverlay);
        },

        openModal(modalId) {
            const modal = document.getElementById(modalId);
            if (modal) {
                // Remember the opener so keyboard focus can return to it on
                // close; move focus into the dialog (these are aria-modal
                // dialogs, so focus must not stay on the page behind them).
                this._modalReturnFocus = document.activeElement;
                modal.style.display = 'flex';
                this.syncOverlayState();
                const focusTarget = modal.querySelector('.profile-modal-close') || modal.querySelector('button, input');
                if (focusTarget && typeof focusTarget.focus === 'function') {
                    try { focusTarget.focus({ preventScroll: true }); } catch (e) { focusTarget.focus(); }
                }
            }
        },

        closeModal(modalId) {
            const modal = document.getElementById(modalId);
            if (modal) {
                const wasOpen = modal.style.display === 'flex';
                modal.style.display = 'none';
                this.syncOverlayState();
                // Modals opened from the (now closed) profile dropdown would
                // otherwise try to refocus a visibility:hidden menu item.
                let returnFocus = this._modalReturnFocus;
                if (returnFocus && typeof returnFocus.closest === 'function'
                    && returnFocus.closest('.profile-dropdown')) {
                    returnFocus = document.getElementById('profileAvatarBtn') || returnFocus;
                }
                if (wasOpen && returnFocus && document.contains(returnFocus)
                    && typeof returnFocus.focus === 'function') {
                    try { returnFocus.focus({ preventScroll: true }); } catch (e) { returnFocus.focus(); }
                }
                this._modalReturnFocus = null;
            }
        },

        handleProfilePicSelect(e) {
            const file = e.target.files[0];
            if (file) {
                if (file.size > 2 * 1024 * 1024) {
                    this.notify('File size must be 2MB or less', 'error');
                    return;
                }

                if (!file.type.startsWith('image/')) {
                    this.notify('Please select an image file', 'error');
                    return;
                }

                this.selectedFile = file;
                const reader = new FileReader();
                
                reader.onload = (e) => {
                    const previewWrap = document.querySelector('.profile-upload-preview');
                    const placeholder = document.getElementById('profilePreviewPlaceholder');
                    const uploadBtn = document.getElementById('uploadProfilePicBtn');
                    
                    if (previewWrap && placeholder && uploadBtn) {
                        this.renderSlotImage(previewWrap, 'profilePreviewImg', '', 'Preview', e.target.result, placeholder);
                        uploadBtn.disabled = false;
                    }
                };
                
                reader.readAsDataURL(file);
            }
        },

        async uploadProfilePic() {
            if (!this.selectedFile) return;

            // Enforce server 2MB limit proactively
            const MAX = 2 * 1024 * 1024;
            if (this.selectedFile.size > MAX) {
                if (typeof Toast !== 'undefined') {
                    Toast.error('File too large. Max 2MB.');
                } else {
                    alert('File too large. Max 2MB.');
                }
                return;
            }

            const formData = new FormData();
            // Server expects 'avatar' field per profile.routes.js
            formData.append('avatar', this.selectedFile);

            try {
                const token = APP.Storage.get('accessToken');
                const apiBase = (window.APP && window.APP.API_URL) ? window.APP.API_URL : '/api';
                const response = await fetch(`${apiBase}/profile/photo`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`
                    },
                    body: formData
                });

                const data = await response.json().catch(() => ({}));
                if (response.ok && data && data.success) {
                    // Prefer server public URL; fallback to data URL for immediate preview
                    if (data.data && data.data.profile_pic) {
                        localStorage.setItem('profilePicture', data.data.profile_pic);
                    } else {
                        const reader = new FileReader();
                        reader.onload = (e) => localStorage.setItem('profilePicture', e.target.result);
                        reader.readAsDataURL(this.selectedFile);
                    }
                    this.loadProfilePicture();
                    this.closeModal('profilePicModal');
                    if (typeof Toast !== 'undefined') {
                        Toast.success('Profile picture updated successfully!');
                    } else {
                        alert('Profile picture updated successfully!');
                    }
                } else {
                    const msg = (data && (data.error || data.message)) || 'Upload failed';
                    throw new Error(msg);
                }
            } catch (error) {
                console.error('Error uploading profile picture:', error);
                if (typeof Toast !== 'undefined') {
                    Toast.error(error.message || 'Failed to upload profile picture');
                } else {
                    alert(error.message || 'Failed to upload profile picture');
                }
            }
        },

        populateIdCard() {
            const user = this.currentUser || JSON.parse(localStorage.getItem('user') || '{}');
            
            const userName = user.name || 'User Name';
            const userId = user.registration_number || user.id || 'N/A';
            const userRole = this.formatRole(user.role || 'user');
            const userDept = user.department || 'N/A';
            const userYear = user.year || null;
            const userEmail = user.email || 'N/A';
            const bloodGroup = user.blood_group || 'O+';

            document.getElementById('idCardName').textContent = userName;
            document.getElementById('idCardId').textContent = userId;
            document.getElementById('idCardRole').textContent = userRole;
            document.getElementById('idCardDept').textContent = userDept;
            document.getElementById('idCardEmail').textContent = userEmail;
            document.getElementById('idCardBlood').textContent = bloodGroup;

            const idCardInitials = document.getElementById('idCardInitials');
            if (idCardInitials) {
                idCardInitials.textContent = this.getInitials(userName);
            }

            // Show year field only for students
            const yearField = document.getElementById('idCardYearField');
            const yearSpan = document.getElementById('idCardYear');
            if (user.role === 'student' && userYear && yearField && yearSpan) {
                yearField.style.display = 'flex';
                yearSpan.textContent = `Year ${userYear}`;
            } else if (yearField) {
                yearField.style.display = 'none';
            }

            // Load profile picture in ID card
            const savedPicture = localStorage.getItem('profilePicture');
            const idCardPhotoContainer = document.querySelector('.id-card-photo');
            const idCardPhotoPlaceholder = document.getElementById('idCardPhotoPlaceholder');
            
            if (savedPicture && idCardPhotoContainer && idCardPhotoPlaceholder) {
                this.renderSlotImage(idCardPhotoContainer, 'idCardPhoto', '', 'Photo', savedPicture, idCardPhotoPlaceholder);
            } else if (idCardPhotoPlaceholder) {
                const existingPhoto = document.getElementById('idCardPhoto');
                if (existingPhoto) existingPhoto.remove();
                idCardPhotoPlaceholder.style.display = 'block';
            }
        },

        async downloadIdCard() {
            try {
                const node = document.getElementById('idCardContent');
                if (!node) {
                    throw new Error('ID Card element not found');
                }

                // Clone the node and inline computed styles so styles are preserved inside foreignObject
                const clone = node.cloneNode(true);

                const inlineAllStyles = (srcEl, dstEl) => {
                    const computed = window.getComputedStyle(srcEl);
                    dstEl.style.cssText = computed.cssText || Array.from(computed).map(k => `${k}: ${computed.getPropertyValue(k)};`).join('');
                    // Ensure images are visible
                    if (dstEl.tagName === 'IMG') {
                        dstEl.setAttribute('crossorigin', 'anonymous');
                    }
                    // Recurse
                    const srcChildren = Array.from(srcEl.children);
                    const dstChildren = Array.from(dstEl.children);
                    for (let i = 0; i < srcChildren.length; i++) {
                        inlineAllStyles(srcChildren[i], dstChildren[i]);
                    }
                };

                inlineAllStyles(node, clone);

                const rect = node.getBoundingClientRect();
                const width = Math.ceil(rect.width);
                const height = Math.ceil(rect.height);
                const scale = Math.min(window.devicePixelRatio || 2, 3); // limit scale to avoid huge files

                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
                svg.setAttribute('width', String(width));
                svg.setAttribute('height', String(height));

                const foreignObject = document.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
                foreignObject.setAttribute('x', '0');
                foreignObject.setAttribute('y', '0');
                foreignObject.setAttribute('width', String(width));
                foreignObject.setAttribute('height', String(height));

                const container = document.createElement('div');
                container.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
                container.style.width = width + 'px';
                container.style.height = height + 'px';
                container.appendChild(clone);
                foreignObject.appendChild(container);
                svg.appendChild(foreignObject);

                const serializer = new XMLSerializer();
                const svgString = serializer.serializeToString(svg);
                const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
                const url = URL.createObjectURL(svgBlob);

                const img = new Image();
                const canvas = document.createElement('canvas');
                canvas.width = Math.ceil(width * scale);
                canvas.height = Math.ceil(height * scale);
                const ctx = canvas.getContext('2d');
                ctx.scale(scale, scale);

                await new Promise((resolve, reject) => {
                    img.onload = () => resolve();
                    img.onerror = reject;
                    img.src = url;
                });

                ctx.fillStyle = '#0b1020'; // fallback dark bg in case transparency exists
                ctx.fillRect(0, 0, width, height);
                ctx.drawImage(img, 0, 0, width, height);
                URL.revokeObjectURL(url);

                const dataUrl = canvas.toDataURL('image/png');
                const a = document.createElement('a');
                const user = JSON.parse(localStorage.getItem('user') || '{}');
                const id = user.registration_number || user.id || 'idcard';
                a.download = `ID_Card_${id}.png`;
                a.href = dataUrl;
                document.body.appendChild(a);
                a.click();
                a.remove();

                if (typeof Toast !== 'undefined') {
                    Toast.success('ID Card downloaded');
                }
            } catch (err) {
                console.error('ID Card download failed:', err);
                if (typeof Toast !== 'undefined') {
                    Toast.error('Failed to download ID Card');
                } else {
                    alert('Failed to download ID Card');
                }
            }
        },

        populateSettings() {
            const user = this.currentUser || JSON.parse(localStorage.getItem('user') || '{}');
            
            const settingsName = document.getElementById('settingsName');
            const settingsEmail = document.getElementById('settingsEmail');
            const settingsPhone = document.getElementById('settingsPhone');
            
            if (settingsName) settingsName.value = user.name || '';
            if (settingsEmail) settingsEmail.value = user.email || '';
            if (settingsPhone) settingsPhone.value = user.phone || '';

            // Email is not editable for regular users
            if (settingsEmail) {
                settingsEmail.readOnly = true;
                settingsEmail.title = 'Email can only be changed by an admin';
            }
            if (settingsName) {
                settingsName.readOnly = true; // Name changes are admin-managed only
            }

            // Load preferences
            const emailNotifications = document.getElementById('emailNotifications');
            const pushNotifications = document.getElementById('pushNotifications');
            
            if (emailNotifications) {
                emailNotifications.checked = localStorage.getItem('emailNotifications') !== 'false';
            }
            if (pushNotifications) {
                pushNotifications.checked = localStorage.getItem('pushNotifications') !== 'false';
            }
        },

    async saveSettings() {
            const currentPassword = document.getElementById('currentPassword').value;
            const newPassword = document.getElementById('newPassword').value;
            const confirmPassword = document.getElementById('confirmPassword').value;
            const name = document.getElementById('settingsName').value;
            const email = document.getElementById('settingsEmail').value; // read-only for non-admin
            const phone = document.getElementById('settingsPhone').value;
            const emailNotifications = document.getElementById('emailNotifications').checked;
            const pushNotifications = document.getElementById('pushNotifications').checked;

            // Validate password change if attempted
            if (currentPassword || newPassword || confirmPassword) {
                if (!currentPassword) {
                    this.notify('Please enter your current password', 'error');
                    return;
                }
                if (newPassword !== confirmPassword) {
                    this.notify('New passwords do not match', 'error');
                    return;
                }
                if (newPassword.length < 8) {
                    this.notify('New password must be at least 8 characters', 'error');
                    return;
                }
            }

            try {
                const token = APP.Storage.get('accessToken');
                // Self-service settings updates phone via /api/users/me; name & email are read-only
                const updateData = { phone };

                const apiBase = (window.APP && window.APP.API_URL) ? window.APP.API_URL : '/api';
                const response = await fetch(`${apiBase}/users/me`, {
                    method: 'PUT',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify(updateData)
                });

                if (response.ok) {
                    const data = await response.json().catch(() => ({}));
                    
                    // Update localStorage
                    const user = JSON.parse(localStorage.getItem('user') || '{}');
                    user.name = name;
                    user.phone = phone;
                    localStorage.setItem('user', JSON.stringify(user));
                    localStorage.setItem('emailNotifications', emailNotifications);
                    localStorage.setItem('pushNotifications', pushNotifications);

                    // Change password (optional)
                    if (newPassword) {
                        try {
                            await APP.API.put('/users/password', { currentPassword, newPassword });
                            // The server ends every session on a password change
                            // (including this one), so sign in again with the new password.
                            if (typeof Toast !== 'undefined') {
                                Toast.success('Password updated. Please sign in again.');
                            } else {
                                alert('Password updated. Please sign in again.');
                            }
                            setTimeout(() => {
                                if (window.APP?.logout) {
                                    APP.logout('password_changed');
                                } else if (window.SessionTimeout?.logout) {
                                    window.SessionTimeout.logout('password_changed');
                                } else {
                                    window.location.href = '/login.html';
                                }
                            }, 1200);
                            return;
                        } catch (err) {
                            APP.showToast(err.message, 'error');
                            return;
                        }
                    }

                    this.closeModal('settingsModal');
                    
                    if (typeof Toast !== 'undefined') {
                        Toast.success('Settings updated successfully!');
                    } else {
                        alert('Settings updated successfully!');
                    }

                    // Clear password fields
                    document.getElementById('currentPassword').value = '';
                    document.getElementById('newPassword').value = '';
                    document.getElementById('confirmPassword').value = '';
                } else {
                    if (response.status === 401) {
                        if (typeof Toast !== 'undefined') {
                            Toast.error('Session expired. Please log in again.');
                        }
                        setTimeout(() => { window.location.href = '/login.html'; }, 1000);
                        return;
                    }
                    const error = await response.json().catch(() => ({}));
                    throw new Error((error && (error.error || error.message)) || 'Update failed');
                }
            } catch (error) {
                console.error('Error saving settings:', error);
                if (typeof Toast !== 'undefined') {
                    Toast.error(error.message || 'Failed to update settings');
                } else {
                    alert(error.message || 'Failed to update settings');
                }
            }
        },

        logout() {
            if (confirm('Are you sure you want to logout?')) {
                // ponytail: optional chaining assumes ES2020+ -> transpile if legacy browser support is required
                window.APP?.logout ? APP.logout('user_initiated') : window.SessionTimeout?.logout?.('user_initiated');
            }
        },

        // Method to create profile menu HTML (moved from createProfileMenu to separate concerns)
        createProfileMenu() {
            // Check if already exists
            if (document.getElementById('universalProfileContainer')) {
                return;
            }

            const profileHTML = `
                <div id="universalProfileContainer" class="universal-profile">
                    <button type="button" class="profile-avatar-btn" id="profileAvatarBtn" title="Profile Menu" aria-label="Profile Menu" aria-haspopup="true" aria-controls="profileDropdown" aria-expanded="false">
                        <span class="profile-avatar-initials" id="profileAvatarInitials">U</span>
                        <span class="profile-status-indicator"></span>
                    </button>

                    <div class="profile-dropdown" id="profileDropdown">
                        <div class="profile-dropdown-header">
                            <div class="profile-dropdown-avatar">
                                <span class="profile-dropdown-initials" id="profileDropdownInitials">U</span>
                            </div>
                            <div class="profile-dropdown-info">
                                <div class="profile-dropdown-name" id="profileDropdownName">User</div>
                                <div class="profile-dropdown-role" id="profileDropdownRole">Role</div>
                                <div class="profile-dropdown-id" id="profileDropdownId">ID: --</div>
                            </div>
                        </div>

                        <div class="profile-dropdown-divider"></div>

                        <ul class="profile-dropdown-menu">
                            <li>
                                <button type="button" class="profile-dropdown-item" id="changeProfilePicBtn">
                                    <span class="profile-dropdown-icon" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7.5h3.2l1.6-2.25h6.4l1.6 2.25H20v11.5H4z"/><circle cx="12" cy="12.25" r="3.25"/></svg></span>
                                    <span>Change Profile Picture</span>
                                </button>
                            </li>
                            <li>
                                <button type="button" class="profile-dropdown-item" id="viewIdCardBtn">
                                    <span class="profile-dropdown-icon" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M14 10h3.5"/><path d="M14 13.5h3.5"/><path d="M6.5 16.25c.5-1.2 1.4-1.85 2.5-1.85s2 .65 2.5 1.85"/></svg></span>
                                    <span>View ID Card</span>
                                </button>
                            </li>
                            <li>
                                <button type="button" class="profile-dropdown-item" id="settingsBtn">
                                    <span class="profile-dropdown-icon" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7.5h9"/><path d="M17 7.5h3"/><circle cx="15" cy="7.5" r="2"/><path d="M4 16.5h3"/><path d="M11 16.5h9"/><circle cx="9" cy="16.5" r="2"/></svg></span>
                                    <span>Settings</span>
                                </button>
                            </li>
                            <li>
                                <div class="profile-dropdown-divider"></div>
                            </li>
                            <li>
                                <button type="button" class="profile-dropdown-item profile-dropdown-item-danger" id="logoutBtn">
                                    <span class="profile-dropdown-icon" aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.5"/><path d="M15.5 16.5L20 12l-4.5-4.5"/><path d="M20 12H9.5"/></svg></span>
                                    <span>Logout</span>
                                </button>
                            </li>
                        </ul>
                    </div>
                </div>

                <!-- Profile Picture Upload Modal -->
                <div class="profile-modal" id="profilePicModal" style="display: none;" role="dialog" aria-modal="true" aria-label="Change Profile Picture">
                    <div class="profile-modal-content">
                        <div class="profile-modal-header">
                            <h3>Change Profile Picture</h3>
                            <button type="button" class="profile-modal-close" id="closeProfilePicModal" aria-label="Close">&times;</button>
                        </div>
                        <div class="profile-modal-body">
                            <div class="profile-upload-preview">
                                <div class="profile-preview-placeholder" id="profilePreviewPlaceholder">
                                    <span aria-hidden="true"><svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7.5h3.2l1.6-2.25h6.4l1.6 2.25H20v11.5H4z"/><circle cx="12" cy="12.25" r="3.25"/></svg></span>
                                    <p>No image selected</p>
                                </div>
                            </div>
                            <div style="text-align: center; display: flex; gap: 10px; justify-content: center;">
                                <input type="file" id="profilePicInput" accept="image/*" style="display: none;">
                                <button type="button" class="btn btn-secondary" onclick="document.getElementById('profilePicInput').click()">
                                    Choose Image
                                </button>
                                <button type="button" class="btn btn-primary" id="uploadProfilePicBtn" disabled>
                                    Upload
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- ID Card Modal -->
                <div class="profile-modal" id="idCardModal" style="display: none;" role="dialog" aria-modal="true" aria-label="Digital ID Card">
                    <div class="profile-modal-content profile-modal-large">
                        <div class="profile-modal-header">
                            <h3>Digital ID Card</h3>
                            <button type="button" class="profile-modal-close" id="closeIdCardModal" aria-label="Close">&times;</button>
                        </div>
                        <div class="profile-modal-body">
                            <div class="id-card" id="idCardContent">
                                <div class="id-card-header">
                                    <img src="/assets/soa-logo.png" alt="ITER Logo" class="id-card-logo" loading="lazy" decoding="async" onerror="this.style.display='none'">
                                    <div class="id-card-college">
                                        <h4>ITERasn hub</h4>
                                        <p>Institute of Technical Education and Research</p>
                                    </div>
                                </div>
                                <div class="id-card-body">
                                    <div class="id-card-photo">
                                        <div class="id-card-photo-placeholder" id="idCardPhotoPlaceholder">
                                            <span id="idCardInitials">U</span>
                                        </div>
                                    </div>
                                    <div class="id-card-details">
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">Name:</span>
                                            <span id="idCardName">--</span>
                                        </div>
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">ID:</span>
                                            <span id="idCardId">--</span>
                                        </div>
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">Role:</span>
                                            <span id="idCardRole">--</span>
                                        </div>
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">Department:</span>
                                            <span id="idCardDept">--</span>
                                        </div>
                                        <div class="id-card-field" id="idCardYearField" style="display: none;">
                                            <span class="id-card-field-label">Year:</span>
                                            <span id="idCardYear">--</span>
                                        </div>
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">Email:</span>
                                            <span id="idCardEmail">--</span>
                                        </div>
                                        <div class="id-card-field">
                                            <span class="id-card-field-label">Blood Group:</span>
                                            <span id="idCardBlood">O+</span>
                                        </div>
                                    </div>
                                </div>
                                <div class="id-card-footer">
                                    <p>Valid for Academic Year ${this.getAcademicYearLabel()}</p>
                                    <div class="id-card-qr">
                                        <svg width="50" height="50" viewBox="0 0 50 50">
                                            <rect x="5" y="5" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="17" y="5" width="4" height="8" fill="#ff6b5e"/>
                                            <rect x="25" y="5" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="37" y="5" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="5" y="17" width="4" height="4" fill="#ff6b5e"/>
                                            <rect x="13" y="17" width="4" height="4" fill="#ff6b5e"/>
                                            <rect x="25" y="17" width="4" height="4" fill="#ff6b5e"/>
                                            <rect x="37" y="17" width="8" height="4" fill="#ff6b5e"/>
                                            <rect x="5" y="25" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="17" y="25" width="4" height="8" fill="#ff6b5e"/>
                                            <rect x="25" y="25" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="37" y="25" width="4" height="8" fill="#ff6b5e"/>
                                            <rect x="5" y="37" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="17" y="37" width="8" height="8" fill="#ff6b5e"/>
                                            <rect x="29" y="37" width="4" height="8" fill="#ff6b5e"/>
                                            <rect x="37" y="37" width="8" height="8" fill="#ff6b5e"/>
                                        </svg>
                                    </div>
                                </div>
                            </div>
                            <div class="id-card-actions">
                                <button type="button" class="btn btn-primary" onclick="UniversalProfile.downloadIdCard()">
                                    <svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.5' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><path d='M12 4v11'/><path d='M7.5 10.5L12 15l4.5-4.5'/><path d='M5 19.5h14'/></svg> Download ID card
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Settings Modal -->
                <div class="profile-modal" id="settingsModal" style="display: none;" role="dialog" aria-modal="true" aria-label="Settings">
                    <div class="profile-modal-content">
                        <div class="profile-modal-header">
                            <h3>Settings</h3>
                            <button type="button" class="profile-modal-close" id="closeSettingsModal" aria-label="Close">&times;</button>
                        </div>
                        <div class="profile-modal-body">
                            <div class="settings-section">
                                <h4>Account Information</h4>
                                <div class="form-group">
                                    <label for="settingsName">Name</label>
                                    <input type="text" id="settingsName" class="form-control" readonly>
                                </div>
                                <div class="form-group">
                                    <label for="settingsEmail">Email</label>
                                    <input type="email" id="settingsEmail" class="form-control" readonly title="Email can only be changed by an admin">
                                </div>
                                <div class="form-group">
                                    <label for="settingsPhone">Phone</label>
                                    <input type="tel" id="settingsPhone" class="form-control" placeholder="Optional">
                                </div>
                            </div>
                            <div class="settings-section">
                                <h4>Change Password</h4>
                                <div class="form-group">
                                    <label for="currentPassword">Current Password</label>
                                    <input type="password" id="currentPassword" class="form-control">
                                </div>
                                <div class="form-group">
                                    <label for="newPassword">New Password</label>
                                    <input type="password" id="newPassword" class="form-control">
                                </div>
                                <div class="form-group">
                                    <label for="confirmPassword">Confirm New Password</label>
                                    <input type="password" id="confirmPassword" class="form-control">
                                </div>
                            </div>
                            <div class="settings-section">
                                <h4>Preferences</h4>
                                <div class="form-group">
                                    <label style="display: flex; align-items: center; gap: 10px; cursor: pointer;">
                                        <input type="checkbox" id="emailNotifications" style="width: auto;">
                                        <span>Email Notifications</span>
                                    </label>
                                </div>
                                <div class="form-group">
                                    <label style="display: flex; align-items: center; gap: 10px; cursor: pointer;">
                                        <input type="checkbox" id="pushNotifications" style="width: auto;">
                                        <span>Push Notifications</span>
                                    </label>
                                </div>
                            </div>
                            <div style="display: flex; gap: 10px; justify-content: flex-end;">
                                <button type="button" class="btn btn-secondary" id="cancelSettingsBtn">Cancel</button>
                                <button type="button" class="btn btn-primary" id="saveSettingsBtn">Save Changes</button>
                            </div>
                        </div>
                    </div>
                </div>
            `;

            document.body.insertAdjacentHTML('beforeend', profileHTML);

            // Inject CSS
            if (!document.getElementById('universalProfileStyles')) {
                this.injectStyles();
            }

            // Notify other scripts (e.g., universal-sidebar) that the global profile control exists
            try {
                window.dispatchEvent(new CustomEvent('profileControlLoaded', {
                    detail: { container: 'universalProfileContainer' }
                }));
            } catch (e) {
                // no-op
            }
        },

        injectStyles() {
            const link = document.createElement('link');
            link.id = 'universalProfileStyles';
            link.rel = 'stylesheet';
            // Use absolute path to work from any page (root or /dashboard/*)
            link.href = '/css/universal-profile.css';
            document.head.appendChild(link);
        }
    };

    // Initialize when DOM is ready
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
            UniversalProfile.init();
        });
    } else {
        UniversalProfile.init();
    }

    // Expose globally
    window.UniversalProfile = UniversalProfile;
})();
