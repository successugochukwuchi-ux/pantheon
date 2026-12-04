import { initializeApp, getApps, getApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';
import { getAuth, signInAnonymously } from 'firebase/auth';
import fs from 'fs';
import path from 'path';
// Locate firebase-applet-config.json safely in both CJS bundle and TSX/ESM dev
const possibleConfigPaths = [
  path.resolve(process.cwd(), 'firebase-applet-config.json'),
  path.resolve(process.cwd(), '../firebase-applet-config.json'),
  typeof __dirname !== 'undefined' ? path.resolve(__dirname, '../firebase-applet-config.json') : '',
  typeof __dirname !== 'undefined' ? path.resolve(__dirname, 'firebase-applet-config.json') : '',
].filter(Boolean);

const configPath = possibleConfigPaths.find(p => fs.existsSync(p)) || possibleConfigPaths[0];

let firebaseConfig: Record<string, string> = {
  projectId: 'pantheon-study',
};

try {
  if (fs.existsSync(configPath)) {
    firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  }
} catch (e) {
  console.warn('[FirebaseServer] Could not parse firebase-applet-config.json, using defaults:', e);
}

const serverApp = getApps().find(a => a.name === 'server-app') || initializeApp(firebaseConfig, 'server-app');
export const serverDb = getFirestore(serverApp, firebaseConfig.firestoreDatabaseId || '(default)');
export const serverAuth = getAuth(serverApp);

let serverAuthPromise: Promise<void> | null = null;

export function ensureServerFirestoreAuth(): Promise<void> {
  if (serverAuth.currentUser) {
    return Promise.resolve();
  }
  if (!serverAuthPromise) {
    serverAuthPromise = signInAnonymously(serverAuth)
      .then(() => undefined)
      .catch((err) => {
        console.warn('[FirebaseServer] Anonymous auth notice:', err?.message || err);
      })
      .finally(() => {
        if (!serverAuth.currentUser) {
          serverAuthPromise = null;
        }
      });
  }
  return serverAuthPromise;
}

export function getFirebaseProjectConfig(): { projectId: string; firestoreDatabaseId: string; apiKey?: string } {
  return {
    projectId: firebaseConfig.projectId || 'pantheon-study',
    firestoreDatabaseId: firebaseConfig.firestoreDatabaseId || '(default)',
    apiKey: firebaseConfig.apiKey,
  };
}

// Initialize server session so serverDb operations have an authenticated context
void ensureServerFirestoreAuth();
