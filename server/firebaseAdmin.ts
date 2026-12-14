import { getApps, initializeApp, type App } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getFirebaseProjectConfig } from './firebaseServer.js';

const ADMIN_APP_NAME = 'admin-proxy';

let adminAppInstance: App | null = null;
let adminDbInstance: Firestore | null = null;
let adminAuthInstance: Auth | null = null;

// Circuit-breaker state when ADC / Cloud Datastore IAM isn't configured (e.g. external host without IAM grant)
let adminFirestoreDisabledUntil = 0;
let adminFirestoreLastError = '';
let adminAuthDisabledUntil = 0;

const DISABLE_COOLDOWN_MS = 5 * 60 * 1000;

export function getAdminApp(): App | null {
  if (adminAppInstance) return adminAppInstance;
  try {
    const existing = getApps().find((a) => a.name === ADMIN_APP_NAME);
    if (existing) {
      adminAppInstance = existing;
      return adminAppInstance;
    }
    const { projectId } = getFirebaseProjectConfig();
    adminAppInstance = initializeApp({ projectId: projectId || 'pantheon-study' }, ADMIN_APP_NAME);
    return adminAppInstance;
  } catch (err: any) {
    adminFirestoreLastError = err?.message || String(err);
    return null;
  }
}

export function getAdminFirestore(): Firestore | null {
  if (Date.now() < adminFirestoreDisabledUntil) return null;
  if (adminDbInstance) return adminDbInstance;
  const app = getAdminApp();
  if (!app) return null;
  try {
    const { firestoreDatabaseId } = getFirebaseProjectConfig();
    adminDbInstance =
      !firestoreDatabaseId || firestoreDatabaseId === '(default)'
        ? getFirestore(app)
        : getFirestore(app, firestoreDatabaseId);
    return adminDbInstance;
  } catch (err: any) {
    markAdminFirestoreError(err);
    return null;
  }
}

export function getAdminAuth(): Auth | null {
  if (Date.now() < adminAuthDisabledUntil) return null;
  if (adminAuthInstance) return adminAuthInstance;
  const app = getAdminApp();
  if (!app) return null;
  try {
    adminAuthInstance = getAuth(app);
    return adminAuthInstance;
  } catch {
    adminAuthDisabledUntil = Date.now() + DISABLE_COOLDOWN_MS;
    return null;
  }
}

export function isCredentialOrIamError(err: any): boolean {
  const code = String(err?.code ?? '').toLowerCase();
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    code === '7' ||
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    msg.includes('permission_denied') ||
    msg.includes('permission denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('could not load the default credentials') ||
    msg.includes('unable to detect a project id') ||
    msg.includes('default credentials') ||
    msg.includes('metadata server') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('could not refresh access token')
  );
}

export function markAdminFirestoreError(err: any): void {
  const msg = err?.message || String(err);
  adminFirestoreLastError = msg;
  if (isCredentialOrIamError(err)) {
    const firstDisable = Date.now() >= adminFirestoreDisabledUntil;
    adminFirestoreDisabledUntil = Date.now() + DISABLE_COOLDOWN_MS;
    if (firstDisable) {
      console.warn(
        '[FirebaseAdminProxy] Admin SDK Firestore unavailable (using shared server RAM + REST cache fallback):',
        msg
      );
    }
  }
}

export function getAdminSdkStatus(): {
  firestoreEnabled: boolean;
  cooldownRemainingMs: number;
  lastError: string | null;
} {
  const remaining = Math.max(0, adminFirestoreDisabledUntil - Date.now());
  return {
    firestoreEnabled: remaining === 0,
    cooldownRemainingMs: remaining,
    lastError: adminFirestoreLastError || null,
  };
}

export function markAdminAuthFailure(err: any): void {
  if (isCredentialOrIamError(err)) {
    adminAuthDisabledUntil = Date.now() + DISABLE_COOLDOWN_MS;
  }
}

export function serializeAdminDocData(data: any): any {
  if (data === null || data === undefined) return data;
  if (Array.isArray(data)) return data.map(serializeAdminDocData);
  if (typeof data === 'object') {
    // Convert Firestore Timestamp or Date objects to ISO strings cleanly for JSON responses
    if (typeof (data as any).toDate === 'function') {
      try {
        return (data as any).toDate().toISOString();
      } catch {
        return String(data);
      }
    }
    if (data instanceof Date) {
      return data.toISOString();
    }
    if (typeof (data as any)._seconds === 'number' && typeof (data as any)._nanoseconds === 'number') {
      return new Date((data as any)._seconds * 1000).toISOString();
    }
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(data)) {
      if (v !== undefined) {
        out[k] = serializeAdminDocData(v);
      }
    }
    return out;
  }
  return data;
}
