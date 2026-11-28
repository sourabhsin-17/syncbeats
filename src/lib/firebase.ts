import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  browserSessionPersistence,
  getAuth,
  setPersistence,
  signInAnonymously,
  type Auth,
  type User,
} from 'firebase/auth';
import { getDatabase, type Database } from 'firebase/database';

const firebaseConfig = {
  apiKey: String(import.meta.env.VITE_FIREBASE_API_KEY || '').trim(),
  authDomain: String(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim(),
  projectId: String(import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim(),
  databaseURL: String(import.meta.env.VITE_FIREBASE_DATABASE_URL || '').trim(),
  appId: String(import.meta.env.VITE_FIREBASE_APP_ID || '').trim(),
};

const REQUIRED_KEYS: Array<{ env: string; value: string }> = [
  { env: 'VITE_FIREBASE_API_KEY', value: firebaseConfig.apiKey },
  { env: 'VITE_FIREBASE_AUTH_DOMAIN', value: firebaseConfig.authDomain },
  { env: 'VITE_FIREBASE_PROJECT_ID', value: firebaseConfig.projectId },
  { env: 'VITE_FIREBASE_DATABASE_URL', value: firebaseConfig.databaseURL },
  { env: 'VITE_FIREBASE_APP_ID', value: firebaseConfig.appId },
];

export const missingFirebaseEnvVars: string[] = REQUIRED_KEYS.filter((k) => !k.value).map(
  (k) => k.env,
);

export const isFirebaseConfigured = missingFirebaseEnvVars.length === 0;

let appInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Database | null = null;
let authSignInPromise: Promise<User> | null = null;

if (isFirebaseConfigured) {
  appInstance = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
  authInstance = getAuth(appInstance);
  dbInstance = getDatabase(appInstance);
}

export function getFirebaseAuth(): Auth {
  if (!authInstance) {
    throw new Error(
      `Firebase is not configured. Missing environment variables: ${missingFirebaseEnvVars.join(', ')}`,
    );
  }
  return authInstance;
}

export function getFirebaseDb(): Database {
  if (!dbInstance) {
    throw new Error(
      `Firebase Realtime Database is not configured. Missing: ${missingFirebaseEnvVars.join(', ')}`,
    );
  }
  return dbInstance;
}

export async function ensureSignedIn(): Promise<User> {
  const auth = getFirebaseAuth();
  if (auth.currentUser) {
    return auth.currentUser;
  }

  if (!authSignInPromise) {
    authSignInPromise = (async () => {
      try {
        await setPersistence(auth, browserSessionPersistence);
      } catch {
        // Fallback silently if browser storage is restricted
      }
      try {
        const cred = await signInAnonymously(auth);
        return cred.user;
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        if (code === 'auth/operation-not-allowed') {
          throw new Error(
            'Firebase Anonymous Authentication is disabled. Enable Anonymous sign-in under Firebase Console -> Authentication -> Sign-in method.',
          );
        }
        if (code === 'auth/configuration-not-found') {
          throw new Error(
            'Firebase Authentication is not initialized for this project. Enable Authentication in the Firebase Console.',
          );
        }
        throw new Error(
          err instanceof Error ? err.message : 'Unable to authenticate with Firebase.',
        );
      } finally {
        authSignInPromise = null;
      }
    })();
  }

  return authSignInPromise;
}

export function formatFirebaseError(err: unknown, fallback: string): string {
  const code = (err as { code?: string })?.code || '';
  const msg = err instanceof Error ? err.message : String(err || '');

  if (code === 'PERMISSION_DENIED' || /permission_denied/i.test(msg)) {
    return 'Permission denied by Firebase Realtime Database rules. Verify your session authentication or database rules.';
  }
  if (code === 'NETWORK_ERROR' || /network/i.test(msg)) {
    return 'Network error reaching Firebase Realtime Database. Check your connection and try again.';
  }
  if (msg.trim()) {
    return msg;
  }
  return fallback;
}
