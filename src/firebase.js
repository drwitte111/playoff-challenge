import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';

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
export const auth = getAuth(app);
export const db = getFirestore(app);
export const googleProvider = new GoogleAuthProvider();
// Local testing against the Firebase emulators: npm run emulators + npm run dev:emu
if (env.VITE_USE_EMULATORS) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
}

export const SEASON_ID = env.VITE_SEASON_ID || '2026-27';
