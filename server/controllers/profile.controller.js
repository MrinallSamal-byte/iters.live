/**
 * Profile Controller
 * Handles user profile operations: view, update, photo upload
 */

const { isFirebaseAdminReady } = require('../database/firebase');
const { getRecord, updateRecord } = require('../services/firebase-data.service');
const path = require('path');
const fs = require('fs').promises;
const { getPortalSnapshotForUser } = require('../services/soa-data.service');
const { getUploadsBaseDir } = require('../utils/uploads-dir.util');
const { redactCredentials } = require('../utils/app-session');

function asRegNumberString(value) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return undefined;
}

// Mirrors ai.routes.js (audit F5): only server-written portal fields on the
// owner's own users doc may act as a registration-number lookup key. The
// top-level registration_number field (and req.user claims echoing it) are
// client-claimed at open registration and must never unlock a snapshot.
function portalRegistrationNumberOf(userData) {
    if (!userData || typeof userData !== 'object') return undefined;
    return asRegNumberString(userData.portalRegistrationNumber)
        || asRegNumberString(userData.profile && (userData.profile.registrationNumber || userData.profile.registration_number))
        || asRegNumberString(userData.portalData && userData.portalData.profile && userData.portalData.profile.registrationNumber)
        || undefined;
}

function snapshotRegNumbersOf(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return [];
    const raw = snapshot.rawUserData && typeof snapshot.rawUserData === 'object' ? snapshot.rawUserData : {};
    const candidates = [
        raw.portalRegistrationNumber,
        raw.profile && raw.profile.registration_number,
        raw.profile && raw.profile.registrationNumber,
        snapshot.normalizedData && snapshot.normalizedData.profile && snapshot.normalizedData.profile.registrationNumber,
        snapshot.status && snapshot.status.profileSummary && snapshot.status.profileSummary.registrationNumber
    ];
    return candidates.map(asRegNumberString).filter(Boolean);
}

/**
 * Portal snapshot tier, gated like the AI loader (ai.routes.js F5).
 * ownerId/ownerDoc identify the data subject whose snapshot may be read;
 * for this self-service endpoint the owner is the caller. The lookup is
 * keyed by the verified owner doc id plus ONLY the owner's server-written
 * portal marker (from a fresh getRecord of the owner doc), and the
 * returned snapshot is post-validated because the SQL tier matches
 * `user_id = $1 OR registration_number = $1` for the same key. Accepted:
 * a Firestore hit on the owner's own doc, or any tier whose registration
 * numbers include the owner's verified portal marker. Otherwise null
 * (callers fall back as for a missing snapshot).
 */
async function getOwnedPortalSnapshot({ ownerId, ownerDoc } = {}) {
    const resolvedOwnerId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
    const resolvedOwnerDoc = ownerDoc
        || (resolvedOwnerId ? await getRecord('users', resolvedOwnerId).catch(() => null) : null);
    const verifiedPortalRegNumber = portalRegistrationNumberOf(resolvedOwnerDoc);
    const snapshot = await getPortalSnapshotForUser({
        userId: resolvedOwnerId || undefined,
        registrationNumber: verifiedPortalRegNumber
    }).catch(() => null);
    if (!snapshot) return null;
    const isOwnSnapshotDoc = Boolean(
        resolvedOwnerId && snapshot.source === 'firestore' && String(snapshot.userId || '') === resolvedOwnerId
    );
    const matchesVerifiedReg = Boolean(
        verifiedPortalRegNumber && snapshotRegNumbersOf(snapshot).includes(verifiedPortalRegNumber)
    );
    return isOwnSnapshotDoc || matchesVerifiedReg ? snapshot : null;
}

/**
 * GET /api/users/me
 * Get current user profile
 */
const getCurrentUser = async (req, res) => {
    try {
        // req.user is already populated by authMiddleware from Firestore
        const user = req.user;
        let portalSnapshot = null;

        // Shallow copy only; credential stripping happens on the way out
        // (see redactCredentials below) so nested snapshot fields added
        // after this point are covered too. Auth already strips these, but
        // never rely on it.
        const safeUser = { ...user };

        // If student, fetch admit card (mock implementation for now as we migrate)
        if (user.role === 'student') {
            // TODO: Fetch admit card from Firestore 'admit_cards' collection
            safeUser.admit_card = null;
            try {
                // Self-service: owner is the caller (user.id). Never key by
                // user.registration_number (client-claimed at registration);
                // getOwnedPortalSnapshot re-reads the owner's doc fresh and
                // post-validates the returned snapshot (see helper above).
                portalSnapshot = await getOwnedPortalSnapshot({ ownerId: user.id });
                safeUser.portal = portalSnapshot ? portalSnapshot.status : null;
                safeUser.portalProfile = portalSnapshot?.normalizedData?.profile || null;
            } catch (_) {
                safeUser.portal = null;
                safeUser.portalProfile = null;
            }
        }

        // Deep strip: req.user may carry nested profile/portalData credential
        // keys, and the portal snapshot status/profile added above come from
        // the SOA tier, not from the (already-stripped) auth layer.
        res.json({
            success: true,
            data: redactCredentials(safeUser)
        });

    } catch (error) {
        console.error('Get current user error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to fetch user profile'
        });
    }
};

// updateProfile input rules: the values are stored verbatim in Firestore otherwise.
const PHONE_REGEX = /^[+\d][\d\s-]{0,19}$/;
const SOCIAL_LINK_KEYS = ['linkedin', 'github', 'twitter', 'instagram', 'website'];

const isValidHttpUrl = (value) => {
    if (typeof value !== 'string' || value.length > 2048) return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (_) {
        return false;
    }
};

/**
 * PUT /api/users/me
 * Update current user profile
 */
const updateProfile = async (req, res) => {
    try {
        const userId = req.user.id;
        // Allowlist only: role/id/email/is_active/password in the body are
        // ignored, so this endpoint cannot be used for privilege escalation.
        const { phone, bio, skills, social_links } = req.body || {};

        // The phone field is optional in the UI and sent as '' when empty: that
        // clears the stored value instead of failing the whole save.
        const clearPhone = phone === '' || phone === null;
        if (phone !== undefined && !clearPhone && (typeof phone !== 'string' || !PHONE_REGEX.test(phone))) {
            return res.status(400).json({
                success: false,
                error: 'Invalid phone: must be a string of up to 20 digits, optionally starting with +, with spaces or dashes allowed'
            });
        }

        if (bio !== undefined && (typeof bio !== 'string' || bio.length > 500)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid bio: must be a string of at most 500 characters'
            });
        }

        let normalizedSkills;
        if (skills !== undefined) {
            if (Array.isArray(skills)) {
                if (skills.length > 20 || skills.some((skill) => typeof skill !== 'string' || skill.length > 50)) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid skills: an array may contain at most 20 strings of at most 50 characters each'
                    });
                }
                normalizedSkills = skills;
            } else if (typeof skills === 'string') {
                normalizedSkills = skills.split(',').map((skill) => skill.trim()).filter(Boolean);
                if (normalizedSkills.length > 20 || normalizedSkills.some((skill) => skill.length > 50)) {
                    return res.status(400).json({
                        success: false,
                        error: 'Invalid skills: at most 20 skills of at most 50 characters each'
                    });
                }
            } else {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid skills: must be an array of strings or a comma-separated string'
                });
            }
        }

        if (social_links !== undefined) {
            if (typeof social_links !== 'object' || social_links === null || Array.isArray(social_links)) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid social_links: must be an object'
                });
            }
            const keys = Object.keys(social_links);
            if (keys.some((key) => !SOCIAL_LINK_KEYS.includes(key))) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid social_links: allowed keys are ${SOCIAL_LINK_KEYS.join(', ')}`
                });
            }
            if (keys.some((key) => !isValidHttpUrl(social_links[key]))) {
                return res.status(400).json({
                    success: false,
                    error: 'Invalid social_links: each value must be an http(s) URL of at most 2048 characters'
                });
            }
        }

        if (!isFirebaseAdminReady) {
            return res.status(503).json({
                success: false,
                error: 'Profile updates require database persistence to be configured'
            });
        }

        // updateRecord merges via setRecord, which would create a stub user
        // document for a missing id; the old Firestore .update() failed instead.
        const existingUser = await getRecord('users', userId);
        if (!existingUser) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }

        const updateData = {};
        if (phone !== undefined) updateData.phone_number = clearPhone ? null : phone;
        if (bio !== undefined) updateData.bio = bio;
        if (skills !== undefined) updateData.skills = normalizedSkills;
        if (social_links !== undefined) updateData.social_links = social_links;

        updateData.updated_at = new Date();

        if (Object.keys(updateData).length > 0) {
            await updateRecord('users', userId, updateData);
        }

        // Return updated user. redactCredentials copies (the stored record
        // keeps its password_hash for login) and strips credential keys at
        // any depth/case variant on this fresh DB read.
        const fetchedUser = await getRecord('users', userId);
        if (!fetchedUser) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }
        const updatedUser = redactCredentials(fetchedUser);
        updatedUser.id = updatedUser.id || userId;

        res.json({
            success: true,
            message: 'Profile updated successfully',
            data: updatedUser
        });

    } catch (error) {
        console.error('Update profile error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to update profile'
        });
    }
};

const AVATAR_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

// Multer trusts the client-declared MIME type; verify the actual bytes carry
// the signature of the type the stored extension claims before serving them.
async function hasValidImageSignature(filePath, ext) {
    let handle;
    try {
        handle = await fs.open(filePath, 'r');
        const head = Buffer.alloc(12);
        const { bytesRead } = await handle.read(head, 0, 12, 0);
        if (bytesRead < 4) return false;
        switch (ext) {
            case '.jpg':
            case '.jpeg':
                return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
            case '.png':
                return bytesRead >= 8
                    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
                    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a;
            case '.gif': {
                const sig = head.subarray(0, 6).toString('ascii');
                return sig === 'GIF87a' || sig === 'GIF89a';
            }
            case '.webp':
                return bytesRead >= 12
                    && head.subarray(0, 4).toString('ascii') === 'RIFF'
                    && head.subarray(8, 12).toString('ascii') === 'WEBP';
            default:
                return false;
        }
    } catch (_) {
        return false;
    } finally {
        if (handle) await handle.close().catch(() => {});
    }
}

// Delete a previously stored avatar file (only ever inside avatars/, only
// for the canonical /static/uploads/avatars/<name> URLs this app writes).
// External/default URLs are left untouched.
async function unlinkStoredAvatar(pictureUrl) {
    if (typeof pictureUrl !== 'string') return;
    const match = pictureUrl.match(/^\/(?:static\/uploads|uploads)\/avatars\/([^/]+)$/);
    if (!match) return;
    let name;
    try {
        name = decodeURIComponent(match[1]);
    } catch (_) {
        return;
    }
    name = path.posix.basename(name.replace(/\\/g, '/'));
    if (!name || name === '.' || name === '..') return;
    const avatarsDir = path.resolve(getUploadsBaseDir(), 'avatars');
    const target = path.resolve(avatarsDir, name);
    if (path.dirname(target) !== avatarsDir) return;
    await fs.unlink(target).catch(() => {});
}

const AVATAR_RESIZE_MAX_PX = 512;
const AVATAR_RESIZE_JPEG_QUALITY = 80;
// Static raster formats only: GIF (and animated WebP, caught via metadata
// below) keep their original bytes so animation is not flattened to a JPEG.
const AVATAR_RESIZABLE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
// 4096x4096: a <=2MB file can still claim huge dimensions, so cap the pixels
// sharp will decode (still far above the 512px output).
const AVATAR_RESIZE_LIMIT_INPUT_PIXELS = 16777216;

// Downscale a validated raster avatar to at most 512px JPEG so viewers do
// not download the full-size original. Returns { filename, path, size } for
// the resized file, or null to keep the original: non-resizable/animated
// formats, a resized output that is not smaller than the source, and every
// sharp failure (corrupt-after-signature bytes, broken native binary, ...)
// all fall back to serving the magic-byte-validated original untouched.
async function resizeAvatarToJpeg(filePath, ext) {
    if (!AVATAR_RESIZABLE_EXTENSIONS.has(ext)) return null;
    let sharp;
    try {
        // Lazy require: sharp is a declared dependency, but a deployment
        // where its native binary is unavailable must degrade to the
        // original file, not fail to load the profile routes.
        sharp = require('sharp');
    } catch (_) {
        return null;
    }
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    const stem = base.slice(0, base.length - ext.length);
    if (!stem) return null;
    const resizedFilename = `${stem}.jpg`;
    const resizedPath = path.join(dir, resizedFilename);
    const tmpPath = path.join(
        dir,
        `.avatar-resize-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.jpg`
    );
    try {
        const metadata = await sharp(filePath, { limitInputPixels: AVATAR_RESIZE_LIMIT_INPUT_PIXELS }).metadata();
        if (metadata.animated) return null;
        const info = await sharp(filePath, { limitInputPixels: AVATAR_RESIZE_LIMIT_INPUT_PIXELS })
            .rotate()
            .resize({
                width: AVATAR_RESIZE_MAX_PX,
                height: AVATAR_RESIZE_MAX_PX,
                fit: 'inside',
                withoutEnlargement: true
            })
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: AVATAR_RESIZE_JPEG_QUALITY })
            .toFile(tmpPath);
        const originalSize = (await fs.stat(filePath)).size;
        // A tiny/optimised source can re-encode larger than itself; keeping
        // it is strictly better for every viewer.
        if (!info.size || info.size >= originalSize) {
            await fs.unlink(tmpPath).catch(() => {});
            return null;
        }
        await fs.rename(tmpPath, resizedPath);
        if (resizedPath !== filePath) {
            await fs.unlink(filePath).catch(() => {});
        }
        return { filename: resizedFilename, path: resizedPath, size: info.size };
    } catch (_) {
        await fs.unlink(tmpPath).catch(() => {});
        return null;
    }
}

/**
 * POST /api/profile/photo
 * Upload profile photo
 */
const uploadPhoto = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: 'No file uploaded'
            });
        }

        if (!isFirebaseAdminReady) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(503).json({
                success: false,
                error: 'Photo uploads require database persistence to be configured'
            });
        }

        const userId = req.user.id;
        const file = req.file;

        // Only the basename of the stored filename may reach the public URL,
        // and its extension must be an image type we serve as an image.
        const safeFilename = path.posix.basename(String(file.filename || '').replace(/\\/g, '/'));
        const ext = path.posix.extname(safeFilename).toLowerCase();
        if (!safeFilename || !AVATAR_EXTENSIONS.has(ext)
            || (typeof file.size === 'number' && file.size > AVATAR_MAX_BYTES)
            || !(await hasValidImageSignature(file.path, ext))) {
            await fs.unlink(file.path).catch(() => {});
            return res.status(400).json({
                success: false,
                error: 'Invalid file: only JPG, PNG, GIF, or WEBP images up to 2MB are allowed'
            });
        }

        // As in updateProfile: refuse to create a stub user via merge-set.
        const existingUser = await getRecord('users', userId);
        if (!existingUser) {
            await fs.unlink(file.path).catch(() => {});
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }

        // Downscale raster photos before anyone downloads them (avatars
        // display at ~64px but uploads could be full-size originals);
        // `null` keeps the validated original. Pointing req.file at the
        // resized file keeps the catch-block orphan cleanup correct.
        const resized = await resizeAvatarToJpeg(file.path, ext);
        if (resized) {
            file.path = resized.path;
            file.filename = resized.filename;
            file.size = resized.size;
        }

        const publicUrl = `/static/uploads/avatars/${resized ? resized.filename : safeFilename}`;

        // Update user profile_pic via data service
        const previousPicture = existingUser.profile_picture;
        await updateRecord('users', userId, {
            profile_picture: publicUrl,
            updated_at: new Date()
        });

        // Replacing the photo must not orphan the previous file on disk.
        if (previousPicture && previousPicture !== publicUrl) {
            await unlinkStoredAvatar(previousPicture);
        }

        // Log activity (optional, skipping for now to simplify migration)

        res.json({
            success: true,
            message: 'Profile photo updated successfully',
            data: {
                profile_pic: publicUrl
            }
        });

    } catch (error) {
        console.error('Upload photo error:', error);
        // Delete uploaded file on error
        if (req.file) {
            try {
                await fs.unlink(req.file.path);
            } catch (err) {
                console.error('Failed to delete file on error:', err.message);
            }
        }
        res.status(500).json({
            success: false,
            error: 'Failed to upload photo'
        });
    }
};

/**
 * DELETE /api/profile/photo
 * Remove profile photo (set to default)
 */
const deletePhoto = async (req, res) => {
    try {
        if (!isFirebaseAdminReady) {
            return res.status(503).json({
                success: false,
                error: 'Profile photo changes require database persistence to be configured'
            });
        }

        const userId = req.user.id;
        const defaultPic = '/assets/default-avatar.svg';

        const existingUser = await getRecord('users', userId);
        if (!existingUser) {
            return res.status(404).json({
                success: false,
                error: 'User not found'
            });
        }

        const previousPicture = existingUser.profile_picture;
        await updateRecord('users', userId, {
            profile_picture: defaultPic,
            updated_at: new Date()
        });

        if (previousPicture && previousPicture !== defaultPic) {
            await unlinkStoredAvatar(previousPicture);
        }

        res.json({
            success: true,
            message: 'Profile photo removed',
            data: { profile_pic: defaultPic }
        });

    } catch (error) {
        console.error('Delete photo error:', error);
        res.status(500).json({
            success: false,
            error: 'Failed to delete photo'
        });
    }
};

module.exports = {
    getCurrentUser,
    updateProfile,
    uploadPhoto,
    deletePhoto
};
