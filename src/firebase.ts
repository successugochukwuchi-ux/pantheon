import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, setPersistence, browserLocalPersistence } from 'firebase/auth';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, getFirestore, Firestore } from 'firebase/firestore';
import firebaseConfigJson from '../firebase-applet-config.json';
import { toast } from 'sonner';

const firebaseConfig = {
  apiKey: firebaseConfigJson.apiKey,
  authDomain: firebaseConfigJson.authDomain,
  projectId: firebaseConfigJson.projectId,
  storageBucket: firebaseConfigJson.storageBucket,
  messagingSenderId: firebaseConfigJson.messagingSenderId,
  appId: firebaseConfigJson.appId,
};

const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

// Use browser persistence for session management
setPersistence(auth, browserLocalPersistence).catch(err => console.error("Persistence failed:", err));

// Enable persistent multi-tab local cache for robust resource/read cost reduction
let firestoreDb: Firestore;
try {
  firestoreDb = initializeFirestore(
    app,
    {
      experimentalAutoDetectLongPolling: true,
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager()
      })
    },
    firebaseConfigJson.firestoreDatabaseId
  );
} catch (e) {
  console.warn("[COLEARN] Failed to initialize persistent Firestore, falling back to standard getFirestore():", e);
  firestoreDb = getFirestore(app, firebaseConfigJson.firestoreDatabaseId);
}

export const db = firestoreDb;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errorMessage = error instanceof Error ? error.message : String(error);
  
  const errInfo: FirestoreErrorInfo = {
    error: errorMessage,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous
    },
    operationType,
    path
  };

  console.error('Firestore Error Details:', errInfo);

  if (errorMessage.toLowerCase().includes('permission') || errorMessage.toLowerCase().includes('denied')) {
    console.warn("Permission Denied at:", path);
    toast.error(
      "Permission Denied: You may have insufficient access for this section or your session has timed out. Try refreshing the page.",
      { duration: 6000 }
    );
  } else {
    toast.error(`Operation failed: ${errorMessage}`);
  }
}
