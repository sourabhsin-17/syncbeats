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
import { fetchApi } from './config';

export interface FirebasePublicConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  databaseURL: string;
  appId: string;
}

function cleanConfigValue(raw: unknown, stripTrailingSlash = false): string {
  let val = String(raw || '').trim();
  if (
    val.length >= 2 &&
    ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
  ) {
    val = val.slice(1, -1).trim();
  }
  return stripTrailingSlash ? val.replace(/\/+$/, '') : val;
}

function readBuildTimeConfig(): FirebasePublicConfig {
  return {
    apiKey: cleanConfigValue(import.meta.env.VITE_FIREBASE_API_KEY),
    authDomain: cleanConfigValue(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN),
    projectId: cleanConfigValue(import.meta.env.VITE_FIREBASE_PROJECT_ID),
    databaseURL: cleanConfigValue(import.meta.env.VITE_FIREBASE_DATABASE_URL, true),
    appId: cleanConfigValue(import.meta.env.VITE_FIREBASE_APP_ID),
  };
}

function computeMissingKeys(cfg: FirebasePublicConfig): string[] {
  const missing: string[] = [];
  if (!cfg.apiKey) missing.push('VITE_FIREBASE_API_KEY');
  if (!cfg.authDomain) missing.push('VITE_FIREBASE_AUTH_DOMAIN');
  if (!cfg.projectId) missing.push('VITE_FIREBASE_PROJECT_ID');
  if (!cfg.databaseURL) missing.push('VITE_FIREBASE_DATABASE_URL');
  if (!cfg.appId) missing.push('VITE_FIREBASE_APP_ID');
  return missing;
}

const buildConfig = readBuildTimeConfig();

export let missingFirebaseEnvVars: string[] = computeMissingKeys(buildConfig);
export let isFirebaseConfigured = missingFirebaseEnvVars.length === 0;

let appInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Database | null = null;
let authSignInPromise: Promise<User> | null = null;
let runtimeInitPromise: Promise<boolean> | null = null;

const listeners = new Set<() => void>();

function notifyConfigListeners() {
  for (const cb of listeners) {
    cb();
  }
}

function activateFirebase(cfg: FirebasePublicConfig): boolean {
  const missing = computeMissingKeys(cfg);
  missingFirebaseEnvVars = missing;
  if (missing.length > 0) {
    isFirebaseConfigured = false;
    notifyConfigListeners();
    return false;
  }

  if (!appInstance) {
    appInstance = getApps().length > 0 ? getApps()[0] : initializeApp(cfg);
    authInstance = getAuth(appInstance);
    dbInstance = getDatabase(appInstance);
  }
  isFirebaseConfigured = true;
  notifyConfigListeners();
  return true;
}

if (isFirebaseConfigured) {
  activateFirebase(buildConfig);
}

export function subscribeFirebaseConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export async function ensureFirebaseInitialized(): Promise<boolean> {
  if (isFirebaseConfigured && dbInstance && authInstance) {
    return true;
  }
  if (!runtimeInitPromise) {
    runtimeInitPromise = (async () => {
      try {
        const resp = await fetchApi('/api/firebase-config', { cache: 'no-store' });
        if (!resp.ok) {
          notifyConfigListeners();
          return false;
        }
        const payload = (await resp.json()) as {
          configured?: boolean;
          config?: FirebasePublicConfig | null;
          missing?: string[];
        };
        if (payload.configured && payload.config) {
          return activateFirebase({
            apiKey: cleanConfigValue(payload.config.apiKey),
            authDomain: cleanConfigValue(payload.config.authDomain),
            projectId: cleanConfigValue(payload.config.projectId),
            databaseURL: cleanConfigValue(payload.config.databaseURL, true),
            appId: cleanConfigValue(payload.config.appId),
          });
        }
        if (Array.isArray(payload.missing) && payload.missing.length > 0) {
          missingFirebaseEnvVars = payload.missing;
        }
        notifyConfigListeners();
        return false;
      } catch {
        notifyConfigListeners();
        return false;
      } finally {
        if (!isFirebaseConfigured) {
          runtimeInitPromise = null;
        }
      }
    })();
  }
  return runtimeInitPromise;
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
  await ensureFirebaseInitialized();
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
