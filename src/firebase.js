import { initializeApp } from 'firebase/app';
import { initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, connectAuthEmulator } from 'firebase/auth';
import {
  initializeFirestore, persistentLocalCache, persistentSingleTabManager, memoryLocalCache, connectFirestoreEmulator,
} from 'firebase/firestore';

// Public web config (safe to commit: access is controlled by firestore.rules).
// Any VITE_FIREBASE_* value in .env overrides it, e.g. to point at a test project.
const env = import.meta.env;
const config = {
  apiKey: env.VITE_FIREBASE_API_KEY || 'AIzaSyAIqPSs3C_RBrBW8y24I4Cr0gz2rh717Go',
  authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'playoff-challenge-edb89.firebaseapp.com',
  projectId: env.VITE_USE_EMULATORS ? 'demo-playoff' : env.VITE_FIREBASE_PROJECT_ID || 'playoff-challenge-edb89',
  storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'playoff-challenge-edb89.firebasestorage.app',
  messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '1049527005611',
  appId: env.VITE_FIREBASE_APP_ID || '1:1049527005611:web:70020c781d78ece27822ee',
};

export const app = initializeApp(config);
// Name + PIN only: no Google popup/redirect helper, which getAuth() would
// load (a hidden iframe) before it could say who is signed in.
export const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
// Keep a copy of the data on the device so the app opens instantly with the
// last known standings, then updates live.
// Single-tab ownership: a frozen Safari tab can't make this one wait for its lock.
let localCache;
try { localCache = persistentLocalCache({ tabManager: persistentSingleTabManager({ forceOwnership: true }) }); } catch { localCache = memoryLocalCache(); }
// iPhones/iPads: long polling instead of a streaming connection. On cell data or
// iCloud Private Relay often hold streamed responses, and the SDK waits
// several seconds before it falls back. Long polling works everywhere at once.
const isIOS = typeof navigator !== 'undefined' && (/iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
export const db = initializeFirestore(app, { localCache, experimentalForceLongPolling: isIOS });
// Local testing against the Firebase emulators: npm run emulators + npm run dev:emu
if (env.VITE_USE_EMULATORS) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
}

export const SEASON_ID = env.VITE_SEASON_ID || '2026-27';
