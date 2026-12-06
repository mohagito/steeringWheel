// src/server/createApiApp.ts
import express from "express";

// src/services/emailRecapService.ts
import nodemailer from "nodemailer";
var DEFAULT_RECAP_RECIPIENT = "soukaina@eppnatur.es";
var RECAP_EMAIL_SUBJECT = "PENDING INVOICE RECAP";
function escapeHtml(value) {
  return String(value || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function buildOpenInvoiceUrl(baseAppUrl, invoiceId) {
  const cleanId = String(invoiceId || "").trim();
  const fallbackBase = "http://localhost:3000";
  let parsedBase;
  try {
    parsedBase = new URL((baseAppUrl || "").trim() || fallbackBase);
    if (parsedBase.protocol !== "http:" && parsedBase.protocol !== "https:") {
      parsedBase = new URL(fallbackBase);
    }
  } catch {
    parsedBase = new URL(fallbackBase);
  }
  parsedBase.pathname = "/";
  parsedBase.search = "";
  parsedBase.hash = "";
  parsedBase.searchParams.set("openMeshInvoice", cleanId);
  return parsedBase.toString();
}
function buildEmailIdempotencyKey(invoiceId, attemptNumber) {
  const safeId = String(invoiceId || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "_").slice(0, 80);
  const safeAttempt = Math.max(1, Math.floor(Number(attemptNumber) || 1));
  return `recap__${safeId}__attempt_${safeAttempt}`;
}
function formatSubmissionTimestamp(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString("en-GB", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
      timeZone: "Africa/Casablanca"
    }) + " (Africa/Casablanca)";
  } catch {
    return iso;
  }
}
function buildRecapEmailContent(params) {
  const safeInv = escapeHtml(params.invoiceNumber);
  const safeSupplier = params.supplier ? escapeHtml(params.supplier) : "";
  const safeDate = escapeHtml(params.invoiceDate);
  const safeOperator = escapeHtml(params.operatorName);
  const formattedTime = formatSubmissionTimestamp(params.submittedAt);
  const safeTime = escapeHtml(formattedTime);
  const safeUrl = escapeHtml(params.openInvoiceUrl);
  const attemptBadge = params.attemptNumber > 1 ? ` (Recount Attempt #${params.attemptNumber})` : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /></head>
<body style="margin:0;padding:24px;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:12px;border:1px solid #e2e8f0;overflow:hidden;">
    <tr>
      <td style="background:#0f172a;padding:20px 24px;color:#ffffff;">
        <div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;color:#94a3b8;font-weight:700;">EPP NATUR &bull; MESH INCOMING</div>
        <h1 style="margin:6px 0 0;font-size:18px;font-weight:700;color:#ffffff;">${RECAP_EMAIL_SUBJECT}${escapeHtml(attemptBadge)}</h1>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;">
        <p style="margin:0 0 16px;font-size:14px;line-height:1.5;color:#334155;">
          Physical barcode scanning for the incoming Mesh invoice below is complete and requires Manager review and approval before Stock 1 is updated.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px 16px;margin-bottom:20px;font-size:13px;">
          <tr>
            <td style="padding:6px 0;color:#64748b;width:42%;font-weight:600;">Invoice Number</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:700;font-family:monospace;">${safeInv}</td>
          </tr>
          ${safeSupplier ? `<tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Supplier</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:600;">${safeSupplier}</td>
          </tr>` : ""}
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Invoice Date</td>
            <td style="padding:6px 0;color:#0f172a;font-family:monospace;">${safeDate}</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Operator</td>
            <td style="padding:6px 0;color:#0f172a;font-weight:600;">${safeOperator}</td>
          </tr>
          <tr>
            <td style="padding:6px 0;color:#64748b;font-weight:600;">Submission Date &amp; Time</td>
            <td style="padding:6px 0;color:#0f172a;font-family:monospace;">${safeTime}</td>
          </tr>
        </table>

        <div style="text-align:center;margin:24px 0 16px;">
          <a href="${safeUrl}" style="display:inline-block;padding:12px 28px;background:#059669;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;letter-spacing:0.6px;border-radius:8px;">
            OPEN INVOICE
          </a>
        </div>

        <p style="margin:16px 0 0;font-size:11px;color:#64748b;text-align:center;">
          Manager authentication is required to view the comparison and approve Stock 1 posting.
        </p>
      </td>
    </tr>
  </table>
</body>
</html>`;
  const textLines = [
    `${RECAP_EMAIL_SUBJECT}${attemptBadge}`,
    "",
    "Physical barcode scanning for the incoming Mesh invoice below is complete and requires Manager review and approval before Stock 1 is updated.",
    "",
    `Invoice Number: ${params.invoiceNumber}`,
    ...params.supplier ? [`Supplier: ${params.supplier}`] : [],
    `Invoice Date: ${params.invoiceDate}`,
    `Operator: ${params.operatorName}`,
    `Submission Date & Time: ${formattedTime}`,
    "",
    `OPEN INVOICE (Manager sign-in required): ${params.openInvoiceUrl}`
  ];
  return {
    subject: RECAP_EMAIL_SUBJECT,
    html,
    text: textLines.join("\n")
  };
}
function resolveEnvEmailTransport(env = process.env) {
  const smtpHost = (env.SMTP_HOST || "").trim();
  const smtpUser = (env.SMTP_USER || "").trim();
  const smtpPass = (env.SMTP_PASS || "").trim();
  const resendKey = (env.RESEND_API_KEY || "").trim();
  if (smtpHost && smtpUser && smtpPass) {
    const port = Number(env.SMTP_PORT || 587);
    const secure = String(env.SMTP_SECURE || "").toLowerCase() === "true" || port === 465;
    const fromAddress = (env.EMAIL_FROM || env.SMTP_FROM || smtpUser).trim();
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure,
      auth: {
        user: smtpUser,
        pass: smtpPass
      }
    });
    return {
      fromAddress,
      transport: {
        providerName: `smtp:${smtpHost}`,
        async send(msg) {
          const info = await transporter.sendMail({
            from: msg.from,
            to: msg.to,
            subject: msg.subject,
            html: msg.html,
            text: msg.text
          });
          if (!info || !info.messageId) {
            throw new Error("SMTP server did not return a delivery confirmation messageId.");
          }
          return { messageId: info.messageId };
        }
      }
    };
  }
  if (resendKey) {
    const fromAddress = (env.EMAIL_FROM || "EPP NATUR Stock <onboarding@resend.dev>").trim();
    return {
      fromAddress,
      transport: {
        providerName: "resend",
        async send(msg) {
          const resp = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${resendKey}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              from: msg.from,
              to: [msg.to],
              subject: msg.subject,
              html: msg.html,
              text: msg.text
            })
          });
          const body = await resp.json().catch(() => ({}));
          if (!resp.ok || !body?.id) {
            throw new Error(body?.message || body?.error || `Resend API error (HTTP ${resp.status})`);
          }
          return { messageId: String(body.id) };
        }
      }
    };
  }
  return null;
}
var RecapEmailDispatcher = class {
  constructor() {
    this.sentCache = /* @__PURE__ */ new Map();
    this.inFlight = /* @__PURE__ */ new Map();
  }
  async dispatch(payload, options) {
    const idempotencyKey = buildEmailIdempotencyKey(payload.invoiceId, payload.attemptNumber);
    const recipient = (options.recipientOverride || options.env?.MESH_RECAP_EMAIL_TO || DEFAULT_RECAP_RECIPIENT).trim();
    const openInvoiceUrl = buildOpenInvoiceUrl(options.baseAppUrl, payload.invoiceId);
    const cached = this.sentCache.get(idempotencyKey);
    if (cached && cached.sent) {
      return { ...cached, deduplicated: true };
    }
    const pending = this.inFlight.get(idempotencyKey);
    if (pending) {
      return pending;
    }
    const work = (async () => {
      const attemptedAt = (/* @__PURE__ */ new Date()).toISOString();
      const resolved = options.transportOverride !== void 0 ? options.transportOverride : resolveEnvEmailTransport(options.env || process.env);
      if (!resolved) {
        return {
          sent: false,
          status: "not_configured",
          idempotencyKey,
          recipient,
          subject: RECAP_EMAIL_SUBJECT,
          attemptedAt,
          error: "Server email provider is not configured. Configure SMTP_HOST, SMTP_USER, SMTP_PASS (or RESEND_API_KEY) in server environment secrets.",
          openInvoiceUrl
        };
      }
      const content = buildRecapEmailContent({
        invoiceNumber: payload.invoiceNumber,
        supplier: payload.supplier,
        invoiceDate: payload.invoiceDate,
        operatorName: payload.operatorName,
        submittedAt: payload.submittedAt,
        attemptNumber: payload.attemptNumber,
        openInvoiceUrl
      });
      try {
        const providerRes = await resolved.transport.send({
          from: resolved.fromAddress,
          to: recipient,
          subject: content.subject,
          html: content.html,
          text: content.text
        });
        const sentAt = (/* @__PURE__ */ new Date()).toISOString();
        const confirmed = {
          sent: true,
          status: "sent",
          idempotencyKey,
          recipient,
          subject: content.subject,
          provider: resolved.transport.providerName,
          messageId: providerRes.messageId,
          attemptedAt,
          sentAt,
          openInvoiceUrl
        };
        this.sentCache.set(idempotencyKey, confirmed);
        return confirmed;
      } catch (err) {
        return {
          sent: false,
          status: "failed",
          idempotencyKey,
          recipient,
          subject: content.subject,
          provider: resolved.transport.providerName,
          attemptedAt,
          error: err?.message || "Email provider rejected the message.",
          openInvoiceUrl
        };
      }
    })();
    this.inFlight.set(idempotencyKey, work);
    try {
      return await work;
    } finally {
      this.inFlight.delete(idempotencyKey);
    }
  }
};
var globalRecapEmailDispatcher = new RecapEmailDispatcher();

// src/services/authServerService.ts
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  initializeApp,
  getApps,
  applicationDefault,
  cert
} from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import {
  getFirestore,
  initializeFirestore
} from "firebase-admin/firestore";
var VALID_ROLES = ["admin", "supervisor", "operator"];
var SCRYPT_KEYLEN = 64;
var SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };
var DUMMY_SALT = "00112233445566778899aabbccddeeff";
var DUMMY_HASH = crypto.scryptSync("0000:dummy-timing-guard-pepper", DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_OPTIONS).toString("hex");
var DEFAULT_RATE_LIMIT_CONFIG = {
  maxAttemptsPerUser: 5,
  maxAttemptsPerIp: 20,
  windowMs: 15 * 60 * 1e3,
  lockoutMs: 15 * 60 * 1e3
};
var AuthServiceError = class extends Error {
  constructor(statusCode, code, message, retryAfterSeconds) {
    super(message);
    this.name = "AuthServiceError";
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
};
function isValidUserRole(value) {
  return typeof value === "string" && VALID_ROLES.includes(value);
}
function normalizeDisplayName(username, fullName) {
  const lower = (username || "").trim().toLowerCase();
  const upper = (fullName || "").trim().toUpperCase();
  if (lower === "gonzalo" || upper === "GONZALO") return "Manager";
  if (upper === "SHIFT A") return "Shift A";
  if (upper === "SHIFT B") return "Shift B";
  return (fullName || username || "User").trim();
}
function sanitizePublicProfile(record) {
  return {
    id: record.id,
    username: record.username.trim().toLowerCase(),
    fullName: normalizeDisplayName(record.username, record.fullName),
    role: record.role
  };
}
function validatePinFormat(pin) {
  if (typeof pin !== "string") {
    throw new AuthServiceError(400, "INVALID_PIN_FORMAT", "PIN must be a 4-digit numeric string.");
  }
  const trimmed = pin.trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new AuthServiceError(400, "INVALID_PIN_FORMAT", "PIN must be exactly 4 numeric digits.");
  }
  return trimmed;
}
function validateUserId(userId) {
  if (typeof userId !== "string") {
    throw new AuthServiceError(400, "INVALID_USER_ID", "Valid userId is required.");
  }
  const trimmed = userId.trim();
  if (trimmed.length < 2 || trimmed.length > 128 || !/^[a-zA-Z0-9_\-:.]+$/.test(trimmed)) {
    throw new AuthServiceError(400, "INVALID_USER_ID", "Invalid userId format.");
  }
  return trimmed;
}
function validateUsername(username) {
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
function validateFullName(fullName) {
  if (typeof fullName !== "string") {
    throw new AuthServiceError(400, "INVALID_FULL_NAME", "Full name is required.");
  }
  const clean = fullName.trim();
  if (clean.length < 1 || clean.length > 100) {
    throw new AuthServiceError(400, "INVALID_FULL_NAME", "Full name must be 1-100 characters.");
  }
  return clean;
}
function resolveAuthPinPepper(env = process.env) {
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
function hashPinWithScrypt(pin, pepper) {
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
function verifyPinWithScrypt(candidatePin, record, pepper) {
  const safePin = typeof candidatePin === "string" ? candidatePin.trim() : "";
  const salt = record?.pinSalt || DUMMY_SALT;
  const expectedHex = record?.pinHash || DUMMY_HASH;
  const derived = crypto.scryptSync(`${safePin}:${pepper}`, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS);
  let expectedBuf;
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
var PinRateLimiter = class {
  constructor(config) {
    this.userBuckets = /* @__PURE__ */ new Map();
    this.ipBuckets = /* @__PURE__ */ new Map();
    this.config = { ...DEFAULT_RATE_LIMIT_CONFIG, ...config };
  }
  pruneMap(map, now) {
    for (const [key, bucket] of map.entries()) {
      const expiredWindow = now - bucket.firstAttemptAt > this.config.windowMs;
      const expiredLock = bucket.lockedUntil <= now;
      if (expiredWindow && expiredLock) {
        map.delete(key);
      }
    }
  }
  checkBucket(bucket, now) {
    if (!bucket) return 0;
    if (bucket.lockedUntil > now) {
      return Math.ceil((bucket.lockedUntil - now) / 1e3);
    }
    return 0;
  }
  assertAllowed(clientIp, userId, now = Date.now()) {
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
  recordFailure(clientIp, userId, now = Date.now()) {
    this.pruneMap(this.userBuckets, now);
    this.pruneMap(this.ipBuckets, now);
    const ipKey = `ip:${clientIp || "unknown"}`;
    const userKey = `user:${clientIp || "unknown"}:${userId}`;
    this.incrementBucket(this.userBuckets, userKey, this.config.maxAttemptsPerUser, now);
    this.incrementBucket(this.ipBuckets, ipKey, this.config.maxAttemptsPerIp, now);
  }
  recordSuccess(clientIp, userId) {
    const userKey = `user:${clientIp || "unknown"}:${userId}`;
    this.userBuckets.delete(userKey);
  }
  incrementBucket(map, key, maxAttempts, now) {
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
};
var FirestoreAuthCredentialStore = class {
  constructor(db) {
    this.legacyMigrationChecked = false;
    this.legacyMigrationInFlight = null;
    this.db = db;
  }
  /**
   * One-time idempotent migration: if `auth_credentials` is empty while legacy `users`
   * documents still carry 4-digit `pin` values, hashes them with scrypt + salt + pepper
   * into `auth_credentials` and strips plaintext `pin` fields from `users`.
   * Becomes a permanent no-op as soon as `auth_credentials` contains any document.
   */
  async migrateLegacyUsersIfEmpty(pepper) {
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
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const migrated = [];
      for (const docSnap of legacySnap.docs) {
        const data = docSnap.data();
        const rawPin = typeof data.pin === "string" ? data.pin.trim() : "";
        const rawUsername = typeof data.username === "string" ? data.username.trim().toLowerCase() : "";
        const rawFullName = typeof data.fullName === "string" ? data.fullName.trim() : rawUsername;
        const rawRole = data.role;
        if (!rawUsername || !isValidUserRole(rawRole) || !/^\d{4}$/.test(rawPin)) {
          continue;
        }
        const hashed = hashPinWithScrypt(rawPin, pepper);
        const record = {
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
  async listProfiles() {
    const snap = await this.db.collection("auth_credentials").get();
    const profiles = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data();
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
  async getCredentialById(userId) {
    const snap = await this.db.collection("auth_credentials").doc(userId).get();
    if (!snap.exists) return null;
    const data = snap.data();
    return { ...data, id: snap.id };
  }
  async getCredentialByUsername(username) {
    const target = username.trim().toLowerCase();
    const snap = await this.db.collection("auth_credentials").where("username", "==", target).limit(1).get();
    if (snap.empty) return null;
    const docSnap = snap.docs[0];
    return { ...docSnap.data(), id: docSnap.id };
  }
  async saveCredential(record) {
    const batch = this.db.batch();
    batch.set(this.db.collection("auth_credentials").doc(record.id), record);
    batch.set(
      this.db.collection("users").doc(record.id),
      sanitizePublicProfile(record),
      { merge: false }
    );
    await batch.commit();
  }
  async deleteCredential(userId) {
    const batch = this.db.batch();
    batch.delete(this.db.collection("auth_credentials").doc(userId));
    batch.delete(this.db.collection("users").doc(userId));
    await batch.commit();
  }
};
function loadFirebaseAppletConfig() {
  const defaults = {
    projectId: process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0551621027",
    firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || "ai-studio-ba55ba55-21de-4acf-b72b-c6e7609e0d10"
  };
  try {
    const cfgPath = path.resolve(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const projectNumber = typeof parsed.messagingSenderId === "string" && /^\d+$/.test(parsed.messagingSenderId.trim()) ? parsed.messagingSenderId.trim() : "";
      return {
        projectId: process.env.FIREBASE_PROJECT_ID || parsed.projectId || defaults.projectId,
        firestoreDatabaseId: process.env.FIREBASE_DATABASE_ID || parsed.firestoreDatabaseId || defaults.firestoreDatabaseId,
        defaultSigningServiceAccount: projectNumber ? `${projectNumber}-compute@developer.gserviceaccount.com` : void 0
      };
    }
  } catch {
  }
  return defaults;
}
function normalizePrivateKey(rawKey) {
  let cleaned = rawKey.trim();
  if (cleaned.startsWith('"') && cleaned.endsWith('"') || cleaned.startsWith("'") && cleaned.endsWith("'")) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.replace(/\\n/g, "\n");
}
function parseServiceAccountObject(rawObj, sourceLabel, fallbackProjectId) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new AuthServiceError(
      503,
      "AUTH_CONFIG_MISSING",
      `Invalid Firebase Admin service account JSON in ${sourceLabel}.`
    );
  }
  const obj = rawObj;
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
    projectId: projectId || void 0,
    clientEmail,
    privateKey: normalizePrivateKey(rawPrivateKey)
  };
}
function resolveFirebaseAdminServiceAccount(env = process.env, fallbackProjectId) {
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
    if (rawJson.startsWith("'") && rawJson.endsWith("'") || rawJson.startsWith('"') && rawJson.endsWith('"') && rawJson.includes('\\"')) {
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
      projectId: (env.FIREBASE_PROJECT_ID || fallbackProjectId || "").trim() || void 0,
      clientEmail,
      privateKey: normalizePrivateKey(privateKey)
    };
  }
  return null;
}
var IMPERSONATED_AUTH_APP_NAME = "firebase-admin-impersonated-auth";
var CUSTOM_TOKEN_SIGNER_APP_NAME = "firebase-admin-custom-token-signer";
function createImpersonatedServiceAccountCredential(targetServiceAccount) {
  const baseAdc = applicationDefault();
  let cachedToken = null;
  return {
    async getAccessToken() {
      const now = Date.now();
      if (cachedToken && cachedToken.expiresAtMs - now > 6e4) {
        return {
          access_token: cachedToken.access_token,
          expires_in: Math.max(60, Math.floor((cachedToken.expiresAtMs - now) / 1e3))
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
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data.accessToken) {
        throw new Error(
          `Service account token impersonation failed (${resp.status}): ${data?.error?.message || "Missing accessToken"}`
        );
      }
      const parsedExpire = data.expireTime ? Date.parse(data.expireTime) : NaN;
      const expiresAtMs = Number.isFinite(parsedExpire) ? parsedExpire : now + 35e5;
      cachedToken = { access_token: data.accessToken, expiresAtMs };
      return {
        access_token: data.accessToken,
        expires_in: Math.max(60, Math.floor((expiresAtMs - now) / 1e3))
      };
    }
  };
}
function getOrInitFirebaseAdmin(options) {
  const cfg = loadFirebaseAppletConfig();
  const projectId = options?.projectId || cfg.projectId;
  const databaseId = options?.databaseId || cfg.firestoreDatabaseId;
  const serviceAccountId = options?.serviceAccountId || (process.env.FIREBASE_SIGNING_SERVICE_ACCOUNT || "").trim() || cfg.defaultSigningServiceAccount || void 0;
  const isEmulator = Boolean(process.env.FIREBASE_AUTH_EMULATOR_HOST || process.env.FIRESTORE_EMULATOR_HOST);
  const explicitServiceAccount = isEmulator ? null : resolveFirebaseAdminServiceAccount(process.env, projectId);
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
        ...serviceAccountId ? { serviceAccountId } : {}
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
  let adminDb;
  const hasNamedDb = Boolean(databaseId && databaseId !== "(default)");
  if (process.env.VERCEL && !isEmulator) {
    try {
      adminDb = hasNamedDb ? initializeFirestore(app, { preferRest: true }, databaseId) : initializeFirestore(app, { preferRest: true });
    } catch {
      adminDb = hasNamedDb ? getFirestore(app, databaseId) : getFirestore(app);
    }
  } else {
    adminDb = hasNamedDb ? getFirestore(app, databaseId) : getFirestore(app);
  }
  return { app, adminAuth, customTokenAuth, adminDb };
}
var AuthServerController = class {
  constructor(deps) {
    this.adminAuth = deps.adminAuth;
    this.customTokenAuth = deps.customTokenAuth || deps.adminAuth;
    this.store = deps.store;
    this.rateLimiter = deps.rateLimiter;
    this.getPepper = deps.getPepper;
  }
  async ensureLegacyUsersMigrated() {
    if (!this.store.migrateLegacyUsersIfEmpty) return;
    let pepper;
    try {
      pepper = this.getPepper();
    } catch {
      return;
    }
    const migrated = await this.store.migrateLegacyUsersIfEmpty(pepper);
    for (const record of migrated) {
      await this.ensureFirebaseAuthUserAndClaims(record).catch(() => {
      });
    }
  }
  async listPublicProfiles() {
    await this.ensureLegacyUsersMigrated();
    const profiles = await this.store.listProfiles();
    const order = { operator: 0, supervisor: 1, admin: 2 };
    return profiles.sort((a, b) => order[a.role] - order[b.role]);
  }
  async ensureFirebaseAuthUserAndClaims(record) {
    const uid = record.uid || record.id;
    const displayName = normalizeDisplayName(record.username, record.fullName);
    try {
      await this.adminAuth.getUser(uid);
      await this.adminAuth.updateUser(uid, {
        displayName,
        disabled: Boolean(record.disabled)
      });
    } catch (err) {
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
  async loginWithPin(params) {
    const cleanPin = validatePinFormat(params.pin);
    const lookupKey = params.userId ? validateUserId(params.userId) : params.username ? validateUsername(params.username) : (() => {
      throw new AuthServiceError(400, "MISSING_USER_IDENTIFIER", "userId or username is required.");
    })();
    this.rateLimiter.assertAllowed(params.clientIp, lookupKey);
    await this.ensureLegacyUsersMigrated();
    const record = params.userId ? await this.store.getCredentialById(lookupKey) : await this.store.getCredentialByUsername(lookupKey);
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
  async verifyBearerToken(authHeader) {
    if (!authHeader || typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
      throw new AuthServiceError(401, "MISSING_TOKEN", "Missing or malformed Authorization Bearer token.");
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token || token.length > 8192) {
      throw new AuthServiceError(401, "INVALID_TOKEN", "Invalid authentication token.");
    }
    let decoded;
    try {
      decoded = await this.adminAuth.verifyIdToken(token, true);
    } catch (err) {
      const code = err?.code === "auth/id-token-revoked" ? "TOKEN_REVOKED" : "INVALID_TOKEN";
      throw new AuthServiceError(401, code, "Authentication token is invalid, expired, or revoked.");
    }
    if (!isValidUserRole(decoded.role)) {
      throw new AuthServiceError(403, "MISSING_ROLE_CLAIM", "Authenticated token lacks a valid role claim.");
    }
    const userId = typeof decoded.appUserId === "string" && decoded.appUserId ? decoded.appUserId : decoded.uid;
    const username = typeof decoded.username === "string" && decoded.username ? decoded.username : userId;
    const fullName = typeof decoded.fullName === "string" && decoded.fullName ? decoded.fullName : normalizeDisplayName(username, username);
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
  async logoutSession(authHeader) {
    const session = await this.verifyBearerToken(authHeader);
    await this.adminAuth.revokeRefreshTokens(session.uid);
    return { loggedOut: true, uid: session.uid };
  }
  assertAdminActor(actor) {
    if (actor.role !== "admin") {
      throw new AuthServiceError(403, "ADMIN_REQUIRED", "Only an authenticated Manager (admin) can manage user accounts.");
    }
  }
  async createUser(actor, input) {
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
    const now = (/* @__PURE__ */ new Date()).toISOString();
    const record = {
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
  async updateUser(actor, userIdRaw, updates) {
    this.assertAdminActor(actor);
    const userId = validateUserId(userIdRaw);
    const existing = await this.store.getCredentialById(userId);
    if (!existing) {
      throw new AuthServiceError(404, "USER_NOT_FOUND", `User "${userId}" not found.`);
    }
    let nextUsername = existing.username;
    if (updates.username !== void 0) {
      nextUsername = validateUsername(updates.username);
      if (nextUsername !== existing.username) {
        const conflict = await this.store.getCredentialByUsername(nextUsername);
        if (conflict && conflict.id !== userId) {
          throw new AuthServiceError(409, "USERNAME_EXISTS", `Username "@${nextUsername}" is already taken.`);
        }
      }
    }
    const nextFullName = updates.fullName !== void 0 ? validateFullName(updates.fullName) : existing.fullName;
    let nextRole = existing.role;
    if (updates.role !== void 0) {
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
    if (updates.pin !== void 0 && updates.pin !== null && String(updates.pin).trim() !== "") {
      const hashed = hashPinWithScrypt(validatePinFormat(updates.pin), this.getPepper());
      pinHash = hashed.pinHash;
      pinSalt = hashed.pinSalt;
      pinRotated = true;
    }
    const nextDisabled = typeof updates.disabled === "boolean" ? updates.disabled : Boolean(existing.disabled);
    if (existing.username === "gonzalo" && nextDisabled) {
      throw new AuthServiceError(400, "PROTECTED_ADMIN", "Primary Manager account cannot be disabled.");
    }
    const updated = {
      ...existing,
      username: nextUsername,
      fullName: nextFullName,
      role: nextRole,
      pinHash,
      pinSalt,
      hashAlgo: "scrypt-v1",
      disabled: nextDisabled,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      updatedBy: actor.fullName
    };
    await this.store.saveCredential(updated);
    await this.ensureFirebaseAuthUserAndClaims(updated);
    if (pinRotated || nextRole !== existing.role || nextDisabled) {
      await this.adminAuth.revokeRefreshTokens(updated.uid || updated.id).catch(() => {
      });
    }
    return sanitizePublicProfile(updated);
  }
  async deleteUser(actor, userIdRaw) {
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
    await this.adminAuth.revokeRefreshTokens(existing.uid || existing.id).catch(() => {
    });
    await this.adminAuth.deleteUser(existing.uid || existing.id).catch(() => {
    });
    return { deleted: true, userId };
  }
};
function createDefaultAuthController() {
  const { adminAuth, customTokenAuth, adminDb } = getOrInitFirebaseAdmin();
  return new AuthServerController({
    adminAuth,
    customTokenAuth,
    store: new FirestoreAuthCredentialStore(adminDb),
    rateLimiter: new PinRateLimiter(),
    getPepper: () => resolveAuthPinPepper(process.env)
  });
}

// src/server/createApiApp.ts
var FORBIDDEN_EMAIL_KEYS = [
  "expectedLines",
  "expectedTotalQuantity",
  "expectedMeshRefCount",
  "expectedReferences",
  "comparison",
  "rawRows"
];
function resolveSafeBaseAppUrl(_req) {
  const isVercelProd = process.env.VERCEL_ENV === "production";
  const vercelProductionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "";
  const vercelPreviewUrl = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "";
  const candidates = isVercelProd ? [
    process.env.APP_URL,
    process.env.SHARED_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    vercelProductionUrl,
    vercelPreviewUrl
  ] : [
    process.env.APP_URL,
    process.env.SHARED_APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    vercelPreviewUrl,
    vercelProductionUrl
  ];
  for (const raw of candidates) {
    const envUrl = (raw || "").trim();
    if (!envUrl || envUrl === "MY_APP_URL") continue;
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
    }
  }
  const safePort = Number(process.env.PORT) || 3e3;
  return `http://localhost:${safePort}`;
}
function getClientIp(req) {
  return String(req.ip || req.socket?.remoteAddress || "unknown").trim() || "unknown";
}
function handleAuthError(res, err) {
  if (err instanceof AuthServiceError) {
    if (err.retryAfterSeconds && err.retryAfterSeconds > 0) {
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
    }
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {}
    });
    return;
  }
  const message = err instanceof Error ? err.message : "Internal authentication service error.";
  res.status(500).json({
    error: message,
    code: "INTERNAL_AUTH_ERROR"
  });
}
function createApiApp(options = {}) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "64kb" }));
  let cachedDefaultController = options.authController || null;
  const getAuthController = () => {
    if (!cachedDefaultController) {
      cachedDefaultController = createDefaultAuthController();
    }
    return cachedDefaultController;
  };
  app.get("/api/auth/profiles", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const profiles = await getAuthController().listPublicProfiles();
      res.status(200).json({ profiles });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.post("/api/auth/pin-login", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid request body.", code: "INVALID_BODY" });
        return;
      }
      const result = await getAuthController().loginWithPin({
        userId: typeof body.userId === "string" ? body.userId : void 0,
        username: typeof body.username === "string" ? body.username : void 0,
        pin: body.pin,
        clientIp: getClientIp(req)
      });
      res.status(200).json({
        customToken: result.customToken,
        profile: result.profile
      });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.get("/api/auth/session", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const session = await getAuthController().verifyBearerToken(req.headers.authorization);
      res.status(200).json({ session });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.post("/api/auth/logout", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await getAuthController().logoutSession(req.headers.authorization);
      res.status(200).json(result);
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.post("/api/auth/users", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const controller = getAuthController();
      const actor = await controller.verifyBearerToken(req.headers.authorization);
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid request body.", code: "INVALID_BODY" });
        return;
      }
      const profile = await controller.createUser(actor, {
        id: typeof body.id === "string" ? body.id : void 0,
        username: body.username,
        fullName: body.fullName,
        role: body.role,
        pin: body.pin
      });
      res.status(201).json({ profile });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.patch("/api/auth/users/:userId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const controller = getAuthController();
      const actor = await controller.verifyBearerToken(req.headers.authorization);
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid request body.", code: "INVALID_BODY" });
        return;
      }
      const profile = await controller.updateUser(actor, req.params.userId, {
        username: body.username,
        fullName: body.fullName,
        role: body.role,
        pin: body.pin,
        disabled: body.disabled
      });
      res.status(200).json({ profile });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.delete("/api/auth/users/:userId", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const controller = getAuthController();
      const actor = await controller.verifyBearerToken(req.headers.authorization);
      const result = await controller.deleteUser(actor, req.params.userId);
      res.status(200).json(result);
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.get("/api/mesh-excel/email-health", async (req, res) => {
    try {
      await getAuthController().verifyBearerToken(req.headers.authorization);
      const resolved = resolveEnvEmailTransport(process.env);
      res.json({
        configured: Boolean(resolved),
        provider: resolved ? resolved.transport.providerName : null,
        recipient: (process.env.MESH_RECAP_EMAIL_TO || DEFAULT_RECAP_RECIPIENT).trim()
      });
    } catch (err) {
      handleAuthError(res, err);
    }
  });
  app.post("/api/mesh-excel/notify-recap", async (req, res) => {
    try {
      await getAuthController().verifyBearerToken(req.headers.authorization);
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ sent: false, status: "failed", error: "Invalid request body." });
        return;
      }
      for (const forbidden of FORBIDDEN_EMAIL_KEYS) {
        if (forbidden in body && body[forbidden] !== void 0) {
          res.status(400).json({
            sent: false,
            status: "failed",
            error: `SECURITY_VIOLATION: Field "${forbidden}" is not permitted in recap email requests.`
          });
          return;
        }
      }
      const invoiceId = typeof body.invoiceId === "string" ? body.invoiceId.trim() : "";
      const invoiceNumber = typeof body.invoiceNumber === "string" ? body.invoiceNumber.trim() : "";
      const supplier = typeof body.supplier === "string" ? body.supplier.trim().slice(0, 120) : "";
      const invoiceDate = typeof body.invoiceDate === "string" ? body.invoiceDate.trim().slice(0, 40) : "";
      const operatorName = typeof body.operatorName === "string" ? body.operatorName.trim().slice(0, 120) : "";
      const submittedAt = typeof body.submittedAt === "string" ? body.submittedAt.trim().slice(0, 64) : "";
      const attemptNumber = Number(body.attemptNumber);
      if (!invoiceId || !/^[a-zA-Z0-9_\-]{3,128}$/.test(invoiceId)) {
        res.status(400).json({ sent: false, status: "failed", error: "Valid invoiceId is required." });
        return;
      }
      if (!invoiceNumber || invoiceNumber.length > 80) {
        res.status(400).json({ sent: false, status: "failed", error: "Valid invoiceNumber is required." });
        return;
      }
      if (!invoiceDate) {
        res.status(400).json({ sent: false, status: "failed", error: "invoiceDate is required." });
        return;
      }
      if (!operatorName) {
        res.status(400).json({ sent: false, status: "failed", error: "operatorName is required." });
        return;
      }
      if (!submittedAt) {
        res.status(400).json({ sent: false, status: "failed", error: "submittedAt is required." });
        return;
      }
      if (!Number.isInteger(attemptNumber) || attemptNumber < 1 || attemptNumber > 100) {
        res.status(400).json({ sent: false, status: "failed", error: "Valid attemptNumber (>= 1) is required." });
        return;
      }
      const baseAppUrl = resolveSafeBaseAppUrl(req);
      const deliveryResult = await globalRecapEmailDispatcher.dispatch(
        {
          invoiceId,
          invoiceNumber,
          supplier: supplier || void 0,
          invoiceDate,
          operatorName,
          submittedAt,
          attemptNumber
        },
        { baseAppUrl }
      );
      if (deliveryResult.sent) {
        res.status(200).json(deliveryResult);
      } else if (deliveryResult.status === "not_configured") {
        res.status(503).json(deliveryResult);
      } else {
        res.status(502).json(deliveryResult);
      }
    } catch (err) {
      if (err instanceof AuthServiceError) {
        handleAuthError(res, err);
        return;
      }
      res.status(500).json({
        sent: false,
        status: "failed",
        error: err?.message || "Internal server error while dispatching email notification."
      });
    }
  });
  return app;
}

// src/server/vercelEntry.ts
var cachedApp = null;
function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}
function handler(req, res) {
  try {
    const app = getApp();
    return app(req, res);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(
      JSON.stringify({
        error: err?.message || "Unexpected authentication server initialization error.",
        code: "SERVER_INIT_ERROR"
      })
    );
  }
}
export {
  handler as default
};
