/**
 * MISSION 2 — SERVER-SIDE PIN AUTHENTICATION & FIREBASE CUSTOM TOKEN SERVICE
 * -----------------------------------------------------------------------------
 * - Stores scrypt PIN hashes + per-user 16-byte random salts + AUTH_PIN_PEPPER
 *   exclusively in server-only `auth_credentials/{userId}`.
 * - Mirrors strictly non-secret profile fields (`id`, `username`, `fullName`, `role`)
 *   to `users/{userId}` (NEVER writes `pin`, `pinHash`, or `pinSalt` to `users`).
 * - Enforces sliding-window brute-force rate limiting (per IP:userId and per IP).
 * - Syncs Firebase Auth users & trusted Custom Claims (`role`, `username`, `fullName`, `appUserId`)
 *   and mints signed Firebase Custom Tokens (`createCustomToken`).
 * - Verifies Bearer ID tokens with `checkRevoked: true` and revokes refresh tokens on logout.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  initializeApp,
  getApps,
  applicationDefault,
  cert,
  type App as AdminApp,
  type Credential,
  type ServiceAccount
} from "firebase-admin/app";
import { getAuth, type Auth as AdminAuth } from "firebase-admin/auth";
import {
  getFirestore,
  initializeFirestore,
  type Firestore as AdminFirestore
} from "firebase-admin/firestore";
import type { UserRole } from "../types.js";

const VALID_ROLES: readonly UserRole[] = ["admin", "supervisor", "operator"] as const;
const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };
const DUMMY_SALT = "00112233445566778899aabbccddeeff";
const DUMMY_HASH = crypto.scryptSync("0000:dummy-timing-guard-pepper", DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_OPTIONS).toString("hex");

export interface PublicUserProfile {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
}

export interface AuthCredentialRecord {
  id: string;
  uid: string;
  username: string;
  fullName: string;
  role: UserRole;
  pinHash: string;
  pinSalt: string;
  hashAlgo: "scrypt-v1";
  disabled?: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface VerifiedAuthSession {
  uid: string;
  userId: string;
  username: string;
  fullName: string;
  role: UserRole;
  issuedAt: number;
  expiresAt: number;
}

export interface AuthCredentialStore {
  listProfiles(): Promise<PublicUserProfile[]>;
  getCredentialById(userId: string): Promise<AuthCredentialRecord | null>;
  getCredentialByUsername(username: string): Promise<AuthCredentialRecord | null>;
  saveCredential(record: AuthCredentialRecord): Promise<void>;
  deleteCredential(userId: string): Promise<void>;
  migrateLegacyUsersIfEmpty?(pepper: string): Promise<AuthCredentialRecord[]>;
}

export interface RateLimitConfig {
  maxAttemptsPerUser: number;
  maxAttemptsPerIp: number;
  windowMs: number;
  lockoutMs: number;
}

const DEFAULT_RATE_LIMIT_CONFIG: RateLimitConfig = {
  maxAttemptsPerUser: 5,
  maxAttemptsPerIp: 20,
  windowMs: 15 * 60 * 1000,
  lockoutMs: 15 * 60 * 1000
};

interface RateLimitBucket {
  count: number;
  firstAttemptAt: number;
  lockedUntil: number;
}

export class AuthServiceError extends Error {
  statusCode: number;
  code: string;
  retryAfterSeconds?: number;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "AuthServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function isValidUserRole(value: unknown): value is UserRole {
  return typeof value === "string" && (VALID_ROLES as readonly string[]).includes(value);
}

export function normalizeDisplayName(username: string, fullName: string): string {
  const lower = (username || "").trim().toLowerCase();
  const upper = (fullName || "").trim().toUpperCase();
  if (lower === "gonzalo" || upper === "GONZALO") return "Manager";
  if (upper === "SHIFT A") return "Shift A";
  if (upper === "SHIFT B") return "Shift B";
  return (fullName || username || "User").trim();
}

export function sanitizePublicProfile(record: {
  id: string;
  username: string;
  fullName: string;
  role: UserRole;
}): PublicUserProfile {
  return {
    id: record.id,
    username: record.username.trim().toLowerCase(),
    fullName: normalizeDisplayName(record.username, record.fullName),
    role: record.role
  };
}

export function validatePinFormat(pin: unknown): string {
  if (typeof pin !== "string") {
    throw new AuthServiceError(400, "INVALID_PIN_FORMAT", "PIN must be a 4-digit numeric string.");
  }
  const trimmed = pin.trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new AuthServiceError(400, "INVALID_PIN_FORMAT", "PIN must be exactly 4 numeric digits.");
  }
  return trimmed;
}

export function validateUserId(userId: unknown): string {
  if (typeof userId !== "string") {
    throw new AuthServiceError(400, "INVALID_USER_ID", "Valid userId is required.");
  }
  const trimmed = userId.trim();
  if (trimmed.length < 2 || trimmed.length > 128 || !/^[a-zA-Z0-9_\-:.]+$/.test(trimmed)) {
    throw new AuthServiceError(400, "INVALID_USER_ID", "Invalid userId format.");
  }
  return trimmed;
}

export function validateUsername(username: unknown): string {
  if (typeof username !== "string") {
    throw new AuthServiceError(400, "INVALID_USERNAME", "Valid username is required.");
  }
  const clean = username.trim().toLowerCase();
  if (clean.length < 2 || clean.length > 64 || !/^[a-z0-9_.\-]+$/.test(clean)) {
    throw new AuthServiceError(
      400,
      "INVALID_USERNAME",
      "Username must be 2-64 characters using lowercase letters, digits, '_', '-', or '.'."
    );
  }
  return clean;
}

export function validateFullName(fullName: unknown): string {
  if (typeof fullName !== "string") {
    throw new AuthServiceError(400, "INVALID_FULL_NAME", "Full name is required.");
  }
  const clean = fullName.trim();
  if (clean.length < 1 || clean.length > 100) {
    throw new AuthServiceError(400, "INVALID_FULL_NAME", "Full name must be 1-100 characters.");
  }
  return clean;
}

export function resolveAuthPinPepper(env: NodeJS.ProcessEnv = process.env): string {
  const pepper = (env.AUTH_PIN_PEPPER || "").trim();
  if (!pepper || pepper.length < 16) {
    throw new AuthServiceError(
      503,
      "AUTH_CONFIG_MISSING",
      "Server authentication secret AUTH_PIN_PEPPER is not configured (minimum 16 characters required)."
    );
  }
  return pepper;
}

export function hashPinWithScrypt(
  pin: string,
  pepper: string
): { pinHash: string; pinSalt: string; hashAlgo: "scrypt-v1" } {
  const cleanPin = validatePinFormat(pin);
  if (!pepper || pepper.length < 16) {
    throw new AuthServiceError(
      503,
      "AUTH_CONFIG_MISSING",
      "Server PIN pepper is missing or too short."
    );
  }
  const pinSalt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(`${cleanPin}:${pepper}`, pinSalt, SCRYPT_KEYLEN, SCRYPT_OPTIONS);
  return {
    pinHash: derived.toString("hex"),
    pinSalt,
    hashAlgo: "scrypt-v1"
  };
}

export function verifyPinWithScrypt(
  candidatePin: string,
  record: Pick<AuthCredentialRecord, "pinHash" | "pinSalt" | "hashAlgo"> | null,
  pepper: string
): boolean {
  const safePin = typeof candidatePin === "string" ? candidatePin.trim() : "";
  const salt = record?.pinSalt || DUMMY_SALT;
  const expectedHex = record?.pinHash || DUMMY_HASH;
  const derived = crypto.scryptSync(`${safePin}:${pepper}`, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS);

  let expectedBuf: Buffer;
  try {
    expectedBuf = Buffer.from(expectedHex, "hex");
  } catch {
    return false;
  }

  if (expectedBuf.length !== derived.length) {
    crypto.timingSafeEqual(derived, Buffer.from(DUMMY_HASH, "hex"));
    return false;
  }

  const matched = crypto.timingSafeEqual(derived, expectedBuf);
  return Boolean(record && record.hashAlgo === "scrypt-v1" && matched);
}

export class PinRateLimiter {
  private readonly userBuckets = new Map<string, RateLimitBucket>();
  private readonly ipBuckets = new Map<string, RateLimitBucket>();
  private readonly config: RateLimitConfig;

  constructor(config?: Partial<RateLimitConfig>) {
    this.config = { ...DEFAULT_RATE_LIMIT_CONFIG, ...config };
  }

  private pruneMap(map: Map<string, RateLimitBucket>, now: number): void {
    for (const [key, bucket] of map.entries()) {
      const expiredWindow = now - bucket.firstAttemptAt > this.config.windowMs;
      const expiredLock = bucket.lockedUntil <= now;
      if (expiredWindow && expiredLock) {
        map.delete(key);
      }
    }
  }

  private checkBucket(bucket: RateLimitBucket | undefined, now: number): number {
    if (!bucket) return 0;
    if (bucket.lockedUntil > now) {
      return Math.ceil((bucket.lockedUntil - now) / 1000);
    }
    return 0;
  }

  assertAllowed(clientIp: string, userId: string, now = Date.now()): void {
    const ipKey = `ip:${clientIp || "unknown"}`;
    const userKey = `user:${clientIp || "unknown"}:${userId}`;

    const userRetry = this.checkBucket(this.userBuckets.get(userKey), now);
    if (userRetry > 0) {
      throw new AuthServiceError(
        429,
        "RATE_LIMITED",
        `Too many failed PIN attempts. Please wait ${userRetry} seconds before retrying.`,
        userRetry
      );
    }

    const ipRetry = this.checkBucket(this.ipBuckets.get(ipKey), now);
    if (ipRetry > 0) {
      throw new AuthServiceError(
        429,
        "RATE_LIMITED",
        `Too many login attempts from this terminal. Please wait ${ipRetry} seconds before retrying.`,
        ipRetry
      );
    }
  }

  recordFailure(clientIp: string, userId: string, now = Date.now()): void {
    this.pruneMap(this.userBuckets, now);
    this.pruneMap(this.ipBuckets, now);
    const ipKey = `ip:${clientIp || "unknown"}`;
    const userKey = `user:${clientIp || "unknown"}:${userId}`;
    this.incrementBucket(this.userBuckets, userKey, this.config.maxAttemptsPerUser, now);
    this.incrementBucket(this.ipBuckets, ipKey, this.config.maxAttemptsPerIp, now);
  }

  recordSuccess(clientIp: string, userId: string): void {
    const userKey = `user:${clientIp || "unknown"}:${userId}`;
    this.userBuckets.delete(userKey);
  }

  private incrementBucket(
    map: Map<string, RateLimitBucket>,
    key: string,
    maxAttempts: number,
    now: number
  ): void {
    const existing = map.get(key);
    if (!existing || now - existing.firstAttemptAt > this.config.windowMs) {
      const count = 1;
      map.set(key, {
        count,
        firstAttemptAt: now,
        lockedUntil: count >= maxAttempts ? now + this.config.lockoutMs : 0
      });
      return;
    }
    existing.count += 1;
    if (existing.count >= maxAttempts) {
      existing.lockedUntil = now + this.config.lockoutMs;
    }
    map.set(key, existing);
  }
}

export class InMemoryAuthCredentialStore implements AuthCredentialStore {
  private readonly records = new Map<string, AuthCredentialRecord>();

  constructor(initialRecords: AuthCredentialRecord[] = []) {
    for (const r of initialRecords) {
      this.records.set(r.id, { ...r });
    }
  }

  async listProfiles(): Promise<PublicUserProfile[]> {
    const out: PublicUserProfile[] = [];
    for (const r of this.records.values()) {
      if (!r.disabled) {
        out.push(sanitizePublicProfile(r));
      }
    }
    return out;
  }

  async getCredentialById(userId: string): Promise<AuthCredentialRecord | null> {
    const rec = this.records.get(userId);
    return rec ? { ...rec } : null;
  }

  async getCredentialByUsername(username: string): Promise<AuthCredentialRecord | null> {
    const target = username.trim().toLowerCase();
    for (const rec of this.records.values()) {
      if (rec.username.toLowerCase() === target) {
        return { ...rec };
      }
    }
    return null;
  }

  async saveCredential(record: AuthCredentialRecord): Promise<void> {
    this.records.set(record.id, { ...record });
  }

  async deleteCredential(userId: string): Promise<void> {
    this.records.delete(userId);
  }
}

export class FirestoreAuthCredentialStore implements AuthCredentialStore {
  private readonly db: AdminFirestore;
  private legacyMigrationChecked = false;
  private legacyMigrationInFlight: Promise<AuthCredentialRecord[]> | null = null;

  constructor(db: AdminFirestore) {
    this.db = db;
  }

  /**
   * One-time idempotent migration: if `auth_credentials` is empty while legacy `users`
   * documents still carry 4-digit `pin` values, hashes them with scrypt + salt + pepper
   * into `auth_credentials` and strips plaintext `pin` fields from `users`.
   * Becomes a permanent no-op as soon as `auth_credentials` contains any document.
   */
  async migrateLegacyUsersIfEmpty(pepper: string): Promise<AuthCredentialRecord[]> {
    if (this.legacyMigrationChecked) return [];
    if (this.legacyMigrationInFlight) return this.legacyMigrationInFlight;

    this.legacyMigrationInFlight = (async () => {
      const existingSnap = await this.db.collection("auth_credentials").limit(1).get();
      if (!existingSnap.empty) {
        this.legacyMigrationChecked = true;
        return [];
      }

      const legacySnap = await this.db.collection("users").get();
      if (legacySnap.empty) {
        this.legacyMigrationChecked = true;
        return [];
      }

      const now = new Date().toISOString();
      const migrated: AuthCredentialRecord[] = [];

      for (const docSnap of legacySnap.docs) {
        const data = docSnap.data() as Record<string, unknown>;
        const rawPin = typeof data.pin === "string" ? data.pin.trim() : "";
        const rawUsername = typeof data.username === "string" ? data.username.trim().toLowerCase() : "";
        const rawFullName = typeof data.fullName === "string" ? data.fullName.trim() : rawUsername;
        const rawRole = data.role;

        if (!rawUsername || !isValidUserRole(rawRole) || !/^\d{4}$/.test(rawPin)) {
          continue;
        }

        const hashed = hashPinWithScrypt(rawPin, pepper);
        const record: AuthCredentialRecord = {
          id: docSnap.id,
          uid: docSnap.id,
          username: rawUsername,
          fullName: normalizeDisplayName(rawUsername, rawFullName),
          role: rawRole,
          pinHash: hashed.pinHash,
          pinSalt: hashed.pinSalt,
          hashAlgo: hashed.hashAlgo,
          disabled: false,
          createdAt: now,
          updatedAt: now,
          updatedBy: "legacy-pin-migration"
        };

        await this.saveCredential(record);
        migrated.push(record);
      }

      this.legacyMigrationChecked = true;
      return migrated;
    })().finally(() => {
      this.legacyMigrationInFlight = null;
    });

    return this.legacyMigrationInFlight;
  }

  async listProfiles(): Promise<PublicUserProfile[]> {
    const snap = await this.db.collection("auth_credentials").get();
    const profiles: PublicUserProfile[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as Partial<AuthCredentialRecord>;
      if (data && !data.disabled && isValidUserRole(data.role) && data.username) {
        profiles.push(
          sanitizePublicProfile({
            id: docSnap.id,
            username: data.username,
            fullName: data.fullName || data.username,
            role: data.role
          })
        );
      }
    });
    return profiles;
  }

  async getCredentialById(userId: string): Promise<AuthCredentialRecord | null> {
    const snap = await this.db.collection("auth_credentials").doc(userId).get();
    if (!snap.exists) return null;
    const data = snap.data() as AuthCredentialRecord;
    return { ...data, id: snap.id };
  }

  async getCredentialByUsername(username: string): Promise<AuthCredentialRecord | null> {
    const target = username.trim().toLowerCase();
    const snap = await this.db
      .collection("auth_credentials")
      .where("username", "==", target)
      .limit(1)
      .get();
    if (snap.empty) return null;
    const docSnap = snap.docs[0];
    return { ...(docSnap.data() as AuthCredentialRecord), id: docSnap.id };
  }

  async saveCredential(record: AuthCredentialRecord): Promise<void> {
    const batch = this.db.batch();
    batch.set(this.db.collection("auth_credentials").doc(record.id), record);
    // Mirror ONLY strictly non-secret fields to `users/{id}` (never pin/pinHash/pinSalt)
    batch.set(
      this.db.collection("users").doc(record.id),
      sanitizePublicProfile(record),
      { merge: false }
    );
    await batch.commit();
  }

  async deleteCredential(userId: string): Promise<void> {
    const batch = this.db.batch();
    batch.delete(this.db.collection("auth_credentials").doc(userId));
    batch.delete(this.db.collection("users").doc(userId));
    await batch.commit();
  }
}

export interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId: string;
  defaultSigningServiceAccount?: string;
}

export function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  const defaults: FirebaseAppletConfig = {
    projectId: process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0551621027",
    firestoreDatabaseId:
      process.env.FIREBASE_DATABASE_ID || "ai-studio-ba55ba55-21de-4acf-b72b-c6e7609e0d10"
  };
  try {
    const cfgPath = path.resolve(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const projectNumber =
        typeof parsed.messagingSenderId === "string" && /^\d+$/.test(parsed.messagingSenderId.trim())
          ? parsed.messagingSenderId.trim()
          : "";
      return {
        projectId: process.env.FIREBASE_PROJECT_ID || parsed.projectId || defaults.projectId,
        firestoreDatabaseId:
          process.env.FIREBASE_DATABASE_ID ||
          parsed.firestoreDatabaseId ||
          defaults.firestoreDatabaseId,
        defaultSigningServiceAccount: projectNumber
          ? `${projectNumber}-compute@developer.gserviceaccount.com`
          : undefined
      };
    }
  } catch {
    // Use defaults
  }
  return defaults;
}

function normalizePrivateKey(rawKey: string): string {
  let cleaned = rawKey.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.replace(/\\n/g, "\n");
}

function parseServiceAccountObject(
  rawObj: unknown,
  sourceLabel: string,
  fallbackProjectId?: string
): ServiceAccount {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new AuthServiceError(
      503,
      "AUTH_CONFIG_MISSING",
      `Invalid Firebase Admin service account JSON in ${sourceLabel}.`
    );
  }
  const obj = rawObj as Record<string, unknown>;
  const clientEmail = String(obj.client_email || obj.clientEmail || "").trim();
  const rawPrivateKey = String(obj.private_key || obj.privateKey || "");
  const projectId = String(obj.project_id || obj.projectId || fallbackProjectId || "").trim();

  if (!clientEmail || !rawPrivateKey.trim()) {
    throw new AuthServiceError(
      503,
      "AUTH_CONFIG_MISSING",
      `Firebase Admin service account in ${sourceLabel} is missing client_email or private_key.`
    );
  }

  return {
    projectId: projectId || undefined,
    clientEmail,
    privateKey: normalizePrivateKey(rawPrivateKey)
  };
}

/**
 * Resolves explicit Firebase Admin service-account credentials from server-only env vars
 * for Vercel / external hosting, returning null when unset so GCP/AI Studio can fall back
 * to `applicationDefault()`. Never logs or exposes credential contents.
 */
export function resolveFirebaseAdminServiceAccount(
  env: NodeJS.ProcessEnv = process.env,
  fallbackProjectId?: string
): ServiceAccount | null {
  const b64 = (env.FIREBASE_SERVICE_ACCOUNT_BASE64 || "").trim();
  if (b64) {
    try {
      const decoded = Buffer.from(b64, "base64").toString("utf8");
      const parsed = JSON.parse(decoded);
      return parseServiceAccountObject(parsed, "FIREBASE_SERVICE_ACCOUNT_BASE64", fallbackProjectId);
    } catch (err) {
      if (err instanceof AuthServiceError) throw err;
      throw new AuthServiceError(
        503,
        "AUTH_CONFIG_MISSING",
        "Unable to decode FIREBASE_SERVICE_ACCOUNT_BASE64. Ensure it is valid Base64-encoded service account JSON."
      );
    }
  }

  let rawJson = (env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    if (
      (rawJson.startsWith("'") && rawJson.endsWith("'")) ||
      (rawJson.startsWith('"') && rawJson.endsWith('"') && rawJson.includes('\\"'))
    ) {
      rawJson = rawJson.slice(1, -1).trim();
    }
    try {
      const parsed = JSON.parse(rawJson);
      return parseServiceAccountObject(parsed, "FIREBASE_SERVICE_ACCOUNT_JSON", fallbackProjectId);
    } catch (err) {
      if (err instanceof AuthServiceError) throw err;
      throw new AuthServiceError(
        503,
        "AUTH_CONFIG_MISSING",
        "Unable to parse FIREBASE_SERVICE_ACCOUNT_JSON. Ensure it is valid JSON (or use FIREBASE_SERVICE_ACCOUNT_BASE64)."
      );
    }
  }

  const clientEmail = (env.FIREBASE_CLIENT_EMAIL || "").trim();
  const privateKey = (env.FIREBASE_PRIVATE_KEY || "").trim();
  if (clientEmail || privateKey) {
    if (!clientEmail || !privateKey) {
      throw new AuthServiceError(
        503,
        "AUTH_CONFIG_MISSING",
        "Both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY must be configured together."
      );
    }
    return {
      projectId: (env.FIREBASE_PROJECT_ID || fallbackProjectId || "").trim() || undefined,
      clientEmail,
      privateKey: normalizePrivateKey(privateKey)
    };
  }

  return null;
}

const IMPERSONATED_AUTH_APP_NAME = "firebase-admin-impersonated-auth";
const CUSTOM_TOKEN_SIGNER_APP_NAME = "firebase-admin-custom-token-signer";

function createImpersonatedServiceAccountCredential(targetServiceAccount: string): Credential {
  const baseAdc = applicationDefault();
  let cachedToken: { access_token: string; expiresAtMs: number } | null = null;

  return {
    async getAccessToken() {
      const now = Date.now();
      if (cachedToken && cachedToken.expiresAtMs - now > 60_000) {
        return {
          access_token: cachedToken.access_token,
          expires_in: Math.max(60, Math.floor((cachedToken.expiresAtMs - now) / 1000))
        };
      }

      const baseToken = await baseAdc.getAccessToken();
      const resp = await fetch(
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(
          targetServiceAccount
        )}:generateAccessToken`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${baseToken.access_token}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            scope: [
              "https://www.googleapis.com/auth/cloud-platform",
              "https://www.googleapis.com/auth/firebase",
              "https://www.googleapis.com/auth/identitytoolkit"
            ]
          })
        }
      );

      const data = (await resp.json().catch(() => ({}))) as {
        accessToken?: string;
        expireTime?: string;
        error?: { message?: string };
      };
      if (!resp.ok || !data.accessToken) {
        throw new Error(
          `Service account token impersonation failed (${resp.status}): ${
            data?.error?.message || "Missing accessToken"
          }`
        );
      }

      const parsedExpire = data.expireTime ? Date.parse(data.expireTime) : NaN;
      const expiresAtMs = Number.isFinite(parsedExpire) ? parsedExpire : now + 3500_000;
      cachedToken = { access_token: data.accessToken, expiresAtMs };

      return {
        access_token: data.accessToken,
        expires_in: Math.max(60, Math.floor((expiresAtMs - now) / 1000))
      };
    }
  };
}

export function getOrInitFirebaseAdmin(options?: {
  projectId?: string;
  databaseId?: string;
  serviceAccountId?: string;
}): { app: AdminApp; adminAuth: AdminAuth; customTokenAuth: AdminAuth; adminDb: AdminFirestore } {
  const cfg = loadFirebaseAppletConfig();
  const projectId = options?.projectId || cfg.projectId;
  const databaseId = options?.databaseId || cfg.firestoreDatabaseId;
  const serviceAccountId =
    options?.serviceAccountId ||
    (process.env.FIREBASE_SIGNING_SERVICE_ACCOUNT || "").trim() ||
    cfg.defaultSigningServiceAccount ||
    undefined;
  const isEmulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST);
  const explicitServiceAccount = isEmulator
    ? null
    : resolveFirebaseAdminServiceAccount(process.env, projectId);

  const existing = getApps();
  let app = existing.find((a) => a.name === "[DEFAULT]") || existing[0];
  if (!app) {
    if (isEmulator) {
      app = initializeApp({ projectId });
    } else if (explicitServiceAccount) {
      app = initializeApp({
        projectId: explicitServiceAccount.projectId || projectId,
        credential: cert(explicitServiceAccount)
      });
    } else if (process.env.VERCEL && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      throw new AuthServiceError(
        503,
        "AUTH_CONFIG_MISSING",
        "Firebase Admin credentials are not configured on Vercel. Add FIREBASE_SERVICE_ACCOUNT_BASE64 (or FIREBASE_SERVICE_ACCOUNT_JSON) and AUTH_PIN_PEPPER in Vercel Environment Variables."
      );
    } else {
      app = initializeApp({
        projectId,
        credential: applicationDefault(),
        ...(serviceAccountId ? { serviceAccountId } : {})
      });
    }
  }

  const defaultAuth = getAuth(app);
  let adminAuth = defaultAuth;
  let customTokenAuth = defaultAuth;

  if (!isEmulator && !explicitServiceAccount && serviceAccountId) {
    let impersonatedApp = getApps().find((a) => a.name === IMPERSONATED_AUTH_APP_NAME);
    if (!impersonatedApp) {
      impersonatedApp = initializeApp(
        {
          projectId,
          credential: createImpersonatedServiceAccountCredential(serviceAccountId)
        },
        IMPERSONATED_AUTH_APP_NAME
      );
    }
    adminAuth = getAuth(impersonatedApp);

    // Initialize custom-token signer WITHOUT projectId so firebase-admin@12
    // does not attach `x-goog-user-project` to IAM `signBlob` under ADC.
    let signerApp = getApps().find((a) => a.name === CUSTOM_TOKEN_SIGNER_APP_NAME);
    if (!signerApp) {
      signerApp = initializeApp(
        {
          credential: applicationDefault(),
          serviceAccountId
        },
        CUSTOM_TOKEN_SIGNER_APP_NAME
      );
    }
    customTokenAuth = getAuth(signerApp);
  }

  let adminDb: AdminFirestore;
  const hasNamedDb = Boolean(databaseId && databaseId !== "(default)");
  if (process.env.VERCEL && !isEmulator) {
    try {
      adminDb = hasNamedDb
        ? initializeFirestore(app, { preferRest: true }, databaseId!)
        : initializeFirestore(app, { preferRest: true });
    } catch {
      adminDb = hasNamedDb ? getFirestore(app, databaseId!) : getFirestore(app);
    }
  } else {
    adminDb = hasNamedDb ? getFirestore(app, databaseId!) : getFirestore(app);
  }

  return { app, adminAuth, customTokenAuth, adminDb };
}

export interface AuthServerDependencies {
  adminAuth: AdminAuth;
  customTokenAuth?: AdminAuth;
  store: AuthCredentialStore;
  rateLimiter: PinRateLimiter;
  getPepper: () => string;
}

export class AuthServerController {
  private readonly adminAuth: AdminAuth;
  private readonly customTokenAuth: AdminAuth;
  private readonly store: AuthCredentialStore;
  private readonly rateLimiter: PinRateLimiter;
  private readonly getPepper: () => string;

  constructor(deps: AuthServerDependencies) {
    this.adminAuth = deps.adminAuth;
    this.customTokenAuth = deps.customTokenAuth || deps.adminAuth;
    this.store = deps.store;
    this.rateLimiter = deps.rateLimiter;
    this.getPepper = deps.getPepper;
  }

  private async ensureLegacyUsersMigrated(): Promise<void> {
    if (!this.store.migrateLegacyUsersIfEmpty) return;
    let pepper: string;
    try {
      pepper = this.getPepper();
    } catch {
      return;
    }
    const migrated = await this.store.migrateLegacyUsersIfEmpty(pepper);
    for (const record of migrated) {
      await this.ensureFirebaseAuthUserAndClaims(record).catch(() => {});
    }
  }

  async listPublicProfiles(): Promise<PublicUserProfile[]> {
    await this.ensureLegacyUsersMigrated();
    const profiles = await this.store.listProfiles();
    const order: Record<UserRole, number> = { operator: 0, supervisor: 1, admin: 2 };
    return profiles.sort((a, b) => order[a.role] - order[b.role]);
  }

  private async ensureFirebaseAuthUserAndClaims(record: AuthCredentialRecord): Promise<void> {
    const uid = record.uid || record.id;
    const displayName = normalizeDisplayName(record.username, record.fullName);
    try {
      await this.adminAuth.getUser(uid);
      await this.adminAuth.updateUser(uid, {
        displayName,
        disabled: Boolean(record.disabled)
      });
    } catch (err: any) {
      if (err?.code === "auth/user-not-found") {
        await this.adminAuth.createUser({
          uid,
          displayName,
          disabled: Boolean(record.disabled)
        });
      } else {
        throw err;
      }
    }

    await this.adminAuth.setCustomUserClaims(uid, {
      role: record.role,
      username: record.username,
      fullName: displayName,
      appUserId: record.id
    });
  }

  async loginWithPin(params: {
    userId?: string;
    username?: string;
    pin: unknown;
    clientIp: string;
  }): Promise<{ customToken: string; profile: PublicUserProfile }> {
    const cleanPin = validatePinFormat(params.pin);
    const lookupKey = params.userId
      ? validateUserId(params.userId)
      : params.username
      ? validateUsername(params.username)
      : (() => {
          throw new AuthServiceError(400, "MISSING_USER_IDENTIFIER", "userId or username is required.");
        })();

    this.rateLimiter.assertAllowed(params.clientIp, lookupKey);
    await this.ensureLegacyUsersMigrated();

    const record = params.userId
      ? await this.store.getCredentialById(lookupKey)
      : await this.store.getCredentialByUsername(lookupKey);

    const pepper = this.getPepper();
    const isMatch = verifyPinWithScrypt(cleanPin, record, pepper);

    if (!record || record.disabled || !isMatch) {
      this.rateLimiter.recordFailure(params.clientIp, lookupKey);
      throw new AuthServiceError(401, "INVALID_CREDENTIALS", "Invalid credentials.");
    }

    this.rateLimiter.recordSuccess(params.clientIp, lookupKey);
    await this.ensureFirebaseAuthUserAndClaims(record);

    const uid = record.uid || record.id;
    const profile = sanitizePublicProfile(record);
    const customToken = await this.customTokenAuth.createCustomToken(uid, {
      role: profile.role,
      username: profile.username,
      fullName: profile.fullName,
      appUserId: profile.id
    });

    return { customToken, profile };
  }

  async verifyBearerToken(authHeader: string | undefined): Promise<VerifiedAuthSession> {
    if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      throw new AuthServiceError(401, "MISSING_TOKEN", "Missing or malformed Authorization Bearer token.");
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token || token.length > 8192) {
      throw new AuthServiceError(401, "INVALID_TOKEN", "Invalid authentication token.");
    }

    let decoded: any;
    try {
      decoded = await this.adminAuth.verifyIdToken(token, true);
    } catch (err: any) {
      const code = err?.code === "auth/id-token-revoked" ? "TOKEN_REVOKED" : "INVALID_TOKEN";
      throw new AuthServiceError(401, code, "Authentication token is invalid, expired, or revoked.");
    }

    if (!isValidUserRole(decoded.role)) {
      throw new AuthServiceError(403, "MISSING_ROLE_CLAIM", "Authenticated token lacks a valid role claim.");
    }

    const userId = typeof decoded.appUserId === "string" && decoded.appUserId ? decoded.appUserId : decoded.uid;
    const username = typeof decoded.username === "string" && decoded.username ? decoded.username : userId;
    const fullName =
      typeof decoded.fullName === "string" && decoded.fullName
        ? decoded.fullName
        : normalizeDisplayName(username, username);

    return {
      uid: decoded.uid,
      userId,
      username,
      fullName,
      role: decoded.role,
      issuedAt: Number(decoded.iat || 0),
      expiresAt: Number(decoded.exp || 0)
    };
  }

  async logoutSession(authHeader: string | undefined): Promise<{ loggedOut: true; uid: string }> {
    const session = await this.verifyBearerToken(authHeader);
    await this.adminAuth.revokeRefreshTokens(session.uid);
    return { loggedOut: true, uid: session.uid };
  }

  private assertAdminActor(actor: VerifiedAuthSession): void {
    if (actor.role !== "admin") {
      throw new AuthServiceError(403, "ADMIN_REQUIRED", "Only an authenticated Manager (admin) can manage user accounts.");
    }
  }

  async createUser(
    actor: VerifiedAuthSession,
    input: {
      id?: string;
      username: unknown;
      fullName: unknown;
      role: unknown;
      pin: unknown;
    }
  ): Promise<PublicUserProfile> {
    this.assertAdminActor(actor);

    const username = validateUsername(input.username);
    const fullName = validateFullName(input.fullName);
    if (!isValidUserRole(input.role)) {
      throw new AuthServiceError(400, "INVALID_ROLE", "Role must be admin, supervisor, or operator.");
    }
    const cleanPin = validatePinFormat(input.pin);
    const userId = input.id ? validateUserId(input.id) : `user_${username}_${Date.now()}`;

    const [existingById, existingByUsername] = await Promise.all([
      this.store.getCredentialById(userId),
      this.store.getCredentialByUsername(username)
    ]);
    if (existingById) {
      throw new AuthServiceError(409, "USER_ID_EXISTS", `User ID "${userId}" already exists.`);
    }
    if (existingByUsername) {
      throw new AuthServiceError(409, "USERNAME_EXISTS", `Username "@${username}" is already taken.`);
    }

    const hashed = hashPinWithScrypt(cleanPin, this.getPepper());
    const now = new Date().toISOString();
    const record: AuthCredentialRecord = {
      id: userId,
      uid: userId,
      username,
      fullName,
      role: input.role,
      pinHash: hashed.pinHash,
      pinSalt: hashed.pinSalt,
      hashAlgo: hashed.hashAlgo,
      disabled: false,
      createdAt: now,
      updatedAt: now,
      updatedBy: actor.fullName
    };

    await this.store.saveCredential(record);
    await this.ensureFirebaseAuthUserAndClaims(record);
    return sanitizePublicProfile(record);
  }

  async updateUser(
    actor: VerifiedAuthSession,
    userIdRaw: string,
    updates: {
      username?: unknown;
      fullName?: unknown;
      role?: unknown;
      pin?: unknown;
      disabled?: unknown;
    }
  ): Promise<PublicUserProfile> {
    this.assertAdminActor(actor);
    const userId = validateUserId(userIdRaw);
    const existing = await this.store.getCredentialById(userId);
    if (!existing) {
      throw new AuthServiceError(404, "USER_NOT_FOUND", `User "${userId}" not found.`);
    }

    let nextUsername = existing.username;
    if (updates.username !== undefined) {
      nextUsername = validateUsername(updates.username);
      if (nextUsername !== existing.username) {
        const conflict = await this.store.getCredentialByUsername(nextUsername);
        if (conflict && conflict.id !== userId) {
          throw new AuthServiceError(409, "USERNAME_EXISTS", `Username "@${nextUsername}" is already taken.`);
        }
      }
    }

    const nextFullName = updates.fullName !== undefined ? validateFullName(updates.fullName) : existing.fullName;

    let nextRole = existing.role;
    if (updates.role !== undefined) {
      if (!isValidUserRole(updates.role)) {
        throw new AuthServiceError(400, "INVALID_ROLE", "Role must be admin, supervisor, or operator.");
      }
      if (existing.username === "gonzalo" && updates.role !== "admin") {
        throw new AuthServiceError(400, "PROTECTED_ADMIN", "Primary Manager account role cannot be downgraded.");
      }
      nextRole = updates.role;
    }

    let pinHash = existing.pinHash;
    let pinSalt = existing.pinSalt;
    let pinRotated = false;
    if (updates.pin !== undefined && updates.pin !== null && String(updates.pin).trim() !== "") {
      const hashed = hashPinWithScrypt(validatePinFormat(updates.pin), this.getPepper());
      pinHash = hashed.pinHash;
      pinSalt = hashed.pinSalt;
      pinRotated = true;
    }

    const nextDisabled = typeof updates.disabled === "boolean" ? updates.disabled : Boolean(existing.disabled);
    if (existing.username === "gonzalo" && nextDisabled) {
      throw new AuthServiceError(400, "PROTECTED_ADMIN", "Primary Manager account cannot be disabled.");
    }

    const updated: AuthCredentialRecord = {
      ...existing,
      username: nextUsername,
      fullName: nextFullName,
      role: nextRole,
      pinHash,
      pinSalt,
      hashAlgo: "scrypt-v1",
      disabled: nextDisabled,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.fullName
    };

    await this.store.saveCredential(updated);
    await this.ensureFirebaseAuthUserAndClaims(updated);

    if (pinRotated || nextRole !== existing.role || nextDisabled) {
      await this.adminAuth.revokeRefreshTokens(updated.uid || updated.id).catch(() => {});
    }

    return sanitizePublicProfile(updated);
  }

  async deleteUser(actor: VerifiedAuthSession, userIdRaw: string): Promise<{ deleted: true; userId: string }> {
    this.assertAdminActor(actor);
    const userId = validateUserId(userIdRaw);
    const existing = await this.store.getCredentialById(userId);
    if (!existing) {
      throw new AuthServiceError(404, "USER_NOT_FOUND", `User "${userId}" not found.`);
    }
    if (existing.username === "gonzalo" || existing.id === "user_gonzalo" || existing.id === actor.userId) {
      throw new AuthServiceError(400, "PROTECTED_ADMIN", "Primary Manager account or active session cannot be deleted.");
    }

    await this.store.deleteCredential(userId);
    await this.adminAuth.revokeRefreshTokens(existing.uid || existing.id).catch(() => {});
    await this.adminAuth.deleteUser(existing.uid || existing.id).catch(() => {});
    return { deleted: true, userId };
  }
}

export function createDefaultAuthController(): AuthServerController {
  const { adminAuth, customTokenAuth, adminDb } = getOrInitFirebaseAdmin();
  return new AuthServerController({
    adminAuth,
    customTokenAuth,
    store: new FirestoreAuthCredentialStore(adminDb),
    rateLimiter: new PinRateLimiter(),
    getPepper: () => resolveAuthPinPepper(process.env)
  });
}
