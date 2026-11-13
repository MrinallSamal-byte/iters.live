/**
 * Link Redirect Routes
 * Handles the /r/:encoded redirect mechanism for encoded links
 * Decodes Base64 URL-safe encoded links and serves files directly
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { rateLimitKey } = require('../middleware/request-context');
const path = require('path');

// Rate limiter for redirect routes
const redirectLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minute
    // Every production page view is served through /r/..., so this budget has to
    // cover normal browsing from many students behind one campus IP.
    max: 600,
    keyGenerator: rateLimitKey,
    message: { success: false, message: 'Too many requests, please try again later.' }
});

router.use(redirectLimiter);

const HOME_FRAGMENT_ROUTES = new Set(['/about', '/features', '/academics', '/contact']);

/**
 * Decode a Base64 URL-safe encoded string
 * @param {string} encoded - Encoded string
 * @returns {string|null} Decoded string or null on error
 */
function decodeLink(encoded) {
    if (!encoded || typeof encoded !== 'string') return null;
    
    try {
        let b64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        
        const decoded = Buffer.from(b64, 'base64').toString('utf-8');
        return decoded;
    } catch (error) {
        console.error('Error decoding link:', error);
        return null;
    }
}

/**
 * Validate that a decoded URL is safe to redirect to
 * Only allows relative URLs to prevent open redirect vulnerabilities
 * @param {string} url - URL to validate
 * @returns {boolean} True if the URL is safe
 */
function isValidRedirectUrl(url) {
    if (!url || typeof url !== 'string') return false;
    
    // Must start with / (relative URL)
    if (!url.startsWith('/')) return false;
    
    // Prevent protocol-relative URLs
    if (url.startsWith('//')) return false;
    
    // Prevent URLs with protocol schemes
    if (url.includes('://')) return false;
    
    // Prevent directory traversal
    if (url.includes('..')) return false;
    
    // Parse URL to separate path, query string, and hash fragment
    let path = url;
    let queryString = '';
    let hashFragment = '';
    
    const queryStart = url.indexOf('?');
    const hashStart = url.indexOf('#');
    
    // Handle both query and hash - find earliest separator
    if (queryStart !== -1 && (hashStart === -1 || queryStart < hashStart)) {
        // Query comes first (or only query exists)
        path = url.substring(0, queryStart);
        const afterQuery = url.substring(queryStart);
        const hashInQuery = afterQuery.indexOf('#');
        if (hashInQuery !== -1) {
            queryString = afterQuery.substring(0, hashInQuery);
            hashFragment = afterQuery.substring(hashInQuery);
        } else {
            queryString = afterQuery;
        }
    } else if (hashStart !== -1) {
        // Only hash exists (or hash comes first - unusual but handle it)
        path = url.substring(0, hashStart);
        hashFragment = url.substring(hashStart);
    }
    
    // Validate query string (only allow safe characters)
    // Format: ?key=value&key2=value2
    if (queryString) {
        // Allow alphanumeric, hyphen, underscore, equals, ampersand, percent, plus, dot
        if (!/^\?[a-z0-9\-_=&%+.]*$/i.test(queryString)) return false;
    }
    
    // Validate hash fragment (only allow safe characters)
    // Format: #section-name or #id_value
    if (hashFragment) {
        // Allow alphanumeric, hyphen, underscore only in hash (no query chars like = or &)
        if (!/^#[a-z0-9\-_]*$/i.test(hashFragment)) return false;
    }
    
    // Root path
    if (path === '/') return true;
    
    // HTML files in root (login.html, register.html, etc.)
    if (/^\/[a-z0-9\-_]+\.html$/i.test(path)) return true;
    
    // Dashboard pages, with or without the legacy .html suffix
    if (/^\/dashboard\/[a-z0-9\-_]+(?:\.html)?$/i.test(path)) return true;
    
    // Simple paths without extensions (like /login, /register)
    if (/^\/[a-z0-9\-_]+$/i.test(path)) return true;
    
    // Obfuscated URLs (/web/srv-xxx)
    if (/^\/web\/[a-z0-9\-_]+$/i.test(path)) return true;
    
    return false;
}

function resolveDecodedPathToFile(clientDir, decodedPath) {
    if (!decodedPath || decodedPath === '/' || decodedPath === '/index.html' || decodedPath === '/home' || HOME_FRAGMENT_ROUTES.has(decodedPath)) {
        return path.join(clientDir, 'index.html');
    }

    const dashboardMatch = decodedPath.match(/^\/dashboard\/([a-z0-9\-_]+)(?:\.html)?$/i);
    if (dashboardMatch) {
        return path.join(clientDir, 'dashboard', `${dashboardMatch[1]}.html`);
    }

    const rootMatch = decodedPath.match(/^\/([a-z0-9\-_]+)(?:\.html)?$/i);
    if (rootMatch) {
        return path.join(clientDir, `${rootMatch[1]}.html`);
    }

    return path.join(clientDir, decodedPath);
}

/**
 * GET /r/:encoded
 * Decodes the encoded link and serves the file directly
 * This keeps the encoded URL in the browser address bar
 */
router.get('/:encoded', (req, res) => {
    try {
        const { encoded } = req.params;
        
        if (!encoded) {
            console.warn('Redirect request with empty encoded parameter');
            return res.redirect('/');
        }
        
        const decoded = decodeLink(encoded);
        
        if (!decoded) {
            console.warn('Failed to decode redirect link:', encoded);
            return res.redirect('/');
        }
        
        // Validate the decoded URL for security
        if (!isValidRedirectUrl(decoded)) {
            console.warn('Invalid redirect URL attempted:', decoded);
            return res.redirect('/');
        }

        // Preserve legacy encoded /web/* links by handing them back to the web router.
        if (decoded.startsWith('/web/')) {
            return res.redirect(decoded);
        }
        
        // Extract path without hash and query for file serving
        let filePath = decoded;
        let hashFragment = '';
        
        const hashIndex = decoded.indexOf('#');
        if (hashIndex !== -1) {
            filePath = decoded.substring(0, hashIndex);
            hashFragment = decoded.substring(hashIndex);
        }
        
        const queryIndex = filePath.indexOf('?');
        if (queryIndex !== -1) {
            filePath = filePath.substring(0, queryIndex);
        }
        
        // Determine the actual file to serve
        const clientDir = path.join(__dirname, '../../client');
        
        // Construct full file path from both clean and legacy page routes
        const fullPath = resolveDecodedPathToFile(clientDir, filePath);
        
        // Security check: ensure the resolved path is within client directory
        const resolvedPath = path.resolve(fullPath);
        const resolvedClientDir = path.resolve(clientDir);
        
        if (!resolvedPath.startsWith(resolvedClientDir)) {
            console.warn('Path traversal attempt blocked:', decoded);
            return res.status(403).json({
                success: false,
                message: 'Access denied'
            });
        }
        
        // Serve the file directly (keeps encoded URL in browser)
        res.sendFile(resolvedPath, (err) => {
            if (err && !res.headersSent) {
                if (err.code === 'ENOENT') {
                    // File not found - serve a 404 page or redirect
                    console.error('File not found:', decoded);
                    return res.status(404).send(`
                        <!DOCTYPE html>
                        <html><head><title>Page Not Found</title>
                        <meta http-equiv="refresh" content="3;url=/">
                        <style>body{font-family:system-ui;text-align:center;padding:50px;}</style>
                        </head><body>
                        <h1>Page Not Found</h1>
                        <p>Redirecting to home...</p>
                        </body></html>
                    `);
                }
                console.error('Error serving file:', err);
                // Fallback: redirect to home
                res.redirect('/');
            }
        });
        
    } catch (error) {
        console.error('Error in redirect handler:', error);
        res.redirect('/');
    }
});

module.exports = router;
