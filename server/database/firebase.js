const admin = require('firebase-admin');
require('dotenv').config();

// Initialize Firebase Admin SDK
let serviceAccount;
let db, auth, storage, realtimeDb;
let isFirebaseAdminReady = false;
let isRealtimeDbReady = false;

function normalizePrivateKey(value) {
    if (!value || typeof value !== 'string') return value;
    return value.replace(/\\n/g, '\n');
}

function createUninitializedService(label) {
    const throwErr = () => {
        throw new Error(`Firebase Admin SDK is not initialized (${label} unavailable). Configure server/serviceAccountKey.json or FIREBASE_* environment variables.`);
    };
    return new Proxy({}, {
        get(target, prop) {
            if (Reflect.getOwnPropertyDescriptor(target, prop)) return target[prop];
            // Keep the stub non-thenable and inspectable so generic runtime
            // probes (await, console.log, util.inspect) do not explode.
            if (prop === 'then' || prop === 'toJSON' || typeof prop === 'symbol') return undefined;
            return throwErr;
        }
    });
}

function loadServiceAccountFromEnv() {
    if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        let parsed;
        try {
            parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
        } catch (parseError) {
            // Do not echo the parse error: its snippet could contain key material.
            throw new Error('FIREBASE_SERVICE_ACCOUNT is not valid JSON; check the service-account env var format');
        }
        if (parsed.private_key) {
            parsed.private_key = normalizePrivateKey(parsed.private_key);
        }
        return parsed;
    }

    if (
        process.env.FIREBASE_PROJECT_ID &&
        process.env.FIREBASE_CLIENT_EMAIL &&
        process.env.FIREBASE_PRIVATE_KEY
    ) {
        return {
            type: 'service_account',
            project_id: process.env.FIREBASE_PROJECT_ID,
            private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
            private_key: normalizePrivateKey(process.env.FIREBASE_PRIVATE_KEY),
            client_email: process.env.FIREBASE_CLIENT_EMAIL,
            client_id: process.env.FIREBASE_CLIENT_ID,
            auth_uri: process.env.FIREBASE_AUTH_URI || 'https://accounts.google.com/o/oauth2/auth',
            token_uri: process.env.FIREBASE_TOKEN_URI || 'https://oauth2.googleapis.com/token',
            auth_provider_x509_cert_url: process.env.FIREBASE_AUTH_PROVIDER_CERT_URL || 'https://www.googleapis.com/oauth2/v1/certs',
            client_x509_cert_url: process.env.FIREBASE_CLIENT_CERT_URL
        };
    }

    return null;
}

try {
    // Try to load from file first
    try {
        serviceAccount = require('../serviceAccountKey.json');
    } catch (e) {
        serviceAccount = loadServiceAccountFromEnv();
    }

    if (serviceAccount && serviceAccount.private_key) {
        serviceAccount.private_key = normalizePrivateKey(serviceAccount.private_key);
    }

    if (serviceAccount && serviceAccount.private_key && !serviceAccount.private_key.includes('REPLACE_WITH_YOUR_PRIVATE_KEY')) {
        const appConfig = {
            credential: admin.credential.cert(serviceAccount),
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET || "iterslive.firebasestorage.app"
        };

        if (process.env.FIREBASE_DATABASE_URL) {
            appConfig.databaseURL = process.env.FIREBASE_DATABASE_URL;
        }

        // Reuse an existing default app instead of throwing "already exists"
        // when this module is evaluated again in the same process.
        const firebaseApp = admin.apps.length > 0 ? admin.app() : admin.initializeApp(appConfig);
        console.log('✓ Firebase Admin SDK initialized successfully');

        db = firebaseApp.firestore();
        auth = firebaseApp.auth();
        storage = firebaseApp.storage();
        isFirebaseAdminReady = true;

        if (process.env.FIREBASE_DATABASE_URL) {
            realtimeDb = firebaseApp.database();
            isRealtimeDbReady = true;
            console.log('✓ Firebase Realtime Database initialized successfully');
        } else {
            console.warn('⚠️ FIREBASE_DATABASE_URL not set. Realtime Database mirroring is disabled.');
        }
    } else {
        console.warn('⚠️ valid serviceAccountKey.json not found. Firebase Admin SDK not initialized.');
        console.warn('⚠️ Configure Firebase using server/serviceAccountKey.json or FIREBASE_* environment variables.');

        // Fallbacks that throw a descriptive error only when a method is
        // actually called. Property probes (typeof auth.updateUser) stay safe,
        // and unlisted methods (db.runTransaction, auth.getUser, ...) fail with
        // the same clear message instead of "is not a function".
        db = createUninitializedService('firestore');
        auth = createUninitializedService('auth');
        storage = createUninitializedService('storage');
        realtimeDb = createUninitializedService('realtime database');
    }
} catch (error) {
    console.error('✗ Failed to initialize Firebase Admin SDK:', error.message);
    db = createUninitializedService('firestore');
    auth = createUninitializedService('auth');
    storage = createUninitializedService('storage');
    realtimeDb = createUninitializedService('realtime database');
}

module.exports = {
    admin,
    db,
    auth,
    storage,
    realtimeDb,
    isFirebaseAdminReady,
    isRealtimeDbReady
};
