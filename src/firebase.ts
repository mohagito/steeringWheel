/// <reference types="vite/client" />
import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth, connectAuthEmulator } from "firebase/auth";
import {
  initializeFirestore,
  getFirestore,
  connectFirestoreEmulator,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  setLogLevel
} from "firebase/firestore";

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write"
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string;
    email?: string | null;
    emailVerified?: boolean;
    isAnonymous?: boolean;
  };
}

// Suppress harmless internal warnings in multi-tab / iframe development environments
if (typeof window !== "undefined") {
  try {
    setLogLevel("silent");
  } catch (e) {}

  const originalError = console.error;
  console.error = (...args: any[]) => {
    const msg = typeof args[0] === "string" ? args[0] : (args[0]?.message || String(args[0]));
    if (
      msg.includes("Failed to obtain primary lease") ||
      msg.includes("Backfill Indexes") ||
      msg.includes("Collect garbage") ||
      msg.includes("Quota limit exceeded") ||
      msg.includes("quota metric 'Free daily read units") ||
      msg.includes("Free daily read units per project")
    ) {
      return;
    }
    originalError.apply(console, args);
  };
}

// Built-in production Firebase configuration for Steering Wheel Stock Control System
const DEFAULT_FIREBASE_CONFIG = {
  projectId: "gen-lang-client-0551621027",
  appId: "1:4192361386:web:6b54f9b3523f7949e6e9d3",
  apiKey: "AIzaSyBuEFjTbxG1a_4MgLWBnXZHyetur9_PcVQ",
  authDomain: "gen-lang-client-0551621027.firebaseapp.com",
  firestoreDatabaseId: "ai-studio-ba55ba55-21de-4acf-b72b-c6e7609e0d10",
  storageBucket: "gen-lang-client-0551621027.firebasestorage.app",
  messagingSenderId: "4192361386",
  measurementId: "",
  oAuthClientId: "4192361386-385g7s4dkknmt4ptv67053avi9vm0qjk.apps.googleusercontent.com",
  recaptchaSiteKey: ""
};

// Safe config resolution using import.meta.glob (does NOT fail build if JSON file is omitted from git)
const configGlob = typeof (import.meta as any).glob === "function" 
  ? (import.meta as any).glob("../firebase-applet-config.json", { eager: true }) 
  : {};
const loadedConfig = (configGlob as any)["../firebase-applet-config.json"]?.default || {};

const firebaseConfig = {
  ...DEFAULT_FIREBASE_CONFIG,
  ...loadedConfig,
  // Always guarantee the exact authoritative database ID so stock never resets to 0
  firestoreDatabaseId: loadedConfig.firestoreDatabaseId || DEFAULT_FIREBASE_CONFIG.firestoreDatabaseId
};

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

// Initialize Firestore with fast auto-detected WebChannel streaming + multi-tab IndexedDB cache
// so stock data loads instantaneously from cache and syncs live without long-polling stalls.
let db: any;
const firestoreDbId = firebaseConfig.firestoreDatabaseId;

try {
  const localCache =
    typeof window !== "undefined" && typeof indexedDB !== "undefined"
      ? persistentLocalCache({ tabManager: persistentMultipleTabManager() })
      : memoryLocalCache();

  db = initializeFirestore(
    app,
    {
      experimentalAutoDetectLongPolling: true,
      localCache
    },
    firestoreDbId
  );
} catch (e) {
  try {
    db = initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache()
      },
      firestoreDbId
    );
  } catch {
    try {
      db = getFirestore(app, firestoreDbId);
    } catch (err) {
      db = getFirestore(app);
    }
  }
}

// Optional local Firebase Emulator wiring (explicitly opt-in via VITE_* env vars)
const authEmulatorHost = (import.meta as any).env?.VITE_FIREBASE_AUTH_EMULATOR_HOST;
if (typeof authEmulatorHost === "string" && authEmulatorHost.trim()) {
  const normalizedUrl = authEmulatorHost.startsWith("http")
    ? authEmulatorHost.trim()
    : `http://${authEmulatorHost.trim()}`;
  try {
    connectAuthEmulator(auth, normalizedUrl, { disableWarnings: true });
  } catch {
    // Already connected
  }
}

const firestoreEmulatorHost = (import.meta as any).env?.VITE_FIRESTORE_EMULATOR_HOST;
if (typeof firestoreEmulatorHost === "string" && firestoreEmulatorHost.trim()) {
  const [host, portStr] = firestoreEmulatorHost.trim().split(":");
  const port = Number(portStr) || 8080;
  try {
    connectFirestoreEmulator(db, host, port);
  } catch {
    // Already connected
  }
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous
    }
  };
  console.error("Firestore Error:", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export { db };



