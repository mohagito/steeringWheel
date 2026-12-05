import express from "express";
import {
  DEFAULT_RECAP_RECIPIENT,
  globalRecapEmailDispatcher,
  resolveEnvEmailTransport
} from "../services/emailRecapService.js";
import {
  AuthServerController,
  AuthServiceError,
  createDefaultAuthController
} from "../services/authServerService.js";

const FORBIDDEN_EMAIL_KEYS = [
  "expectedLines",
  "expectedTotalQuantity",
  "expectedMeshRefCount",
  "expectedReferences",
  "comparison",
  "rawRows"
];

function resolveSafeBaseAppUrl(_req: express.Request): string {
  const isVercelProd = process.env.VERCEL_ENV === "production";
  const vercelProductionUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : "";
  const vercelPreviewUrl = process.env.VERCEL_URL
    ? `https://${process.env.VERCEL_URL}`
    : "";

  const candidates = isVercelProd
    ? [
        process.env.APP_URL,
        process.env.SHARED_APP_URL,
        process.env.RENDER_EXTERNAL_URL,
        vercelProductionUrl,
        vercelPreviewUrl
      ]
    : [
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
      // Ignore malformed candidate
    }
  }

  const safePort = Number(process.env.PORT) || 3000;
  return `http://localhost:${safePort}`;
}

function getClientIp(req: express.Request): string {
  return String(req.ip || req.socket?.remoteAddress || "unknown").trim() || "unknown";
}

function handleAuthError(res: express.Response, err: unknown): void {
  if (err instanceof AuthServiceError) {
    if (err.retryAfterSeconds && err.retryAfterSeconds > 0) {
      res.setHeader("Retry-After", String(err.retryAfterSeconds));
    }
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {})
    });
    return;
  }
  const message = err instanceof Error ? err.message : "Internal authentication service error.";
  res.status(500).json({
    error: message,
    code: "INTERNAL_AUTH_ERROR"
  });
}

export interface CreateApiAppOptions {
  authController?: AuthServerController;
}

export function createApiApp(options: CreateApiAppOptions = {}) {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "64kb" }));

  let cachedDefaultController: AuthServerController | null = options.authController || null;
  const getAuthController = (): AuthServerController => {
    if (!cachedDefaultController) {
      cachedDefaultController = createDefaultAuthController();
    }
    return cachedDefaultController;
  };

  // =========================================================================
  // SERVER-VERIFIED AUTHENTICATION & USER MANAGEMENT API (MISSION 2)
  // =========================================================================

  // Public non-secret profile directory for PIN pad selection (never returns PINs or hashes)
  app.get("/api/auth/profiles", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const profiles = await getAuthController().listPublicProfiles();
      res.status(200).json({ profiles });
    } catch (err) {
      handleAuthError(res, err);
    }
  });

  // Server-side 4-digit PIN verification -> issues signed Firebase Custom Token with trusted role claims
  app.post("/api/auth/pin-login", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ error: "Invalid request body.", code: "INVALID_BODY" });
        return;
      }

      const result = await getAuthController().loginWithPin({
        userId: typeof body.userId === "string" ? body.userId : undefined,
        username: typeof body.username === "string" ? body.username : undefined,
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

  // Server-side session & revocation verification for active Firebase ID token
  app.get("/api/auth/session", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const session = await getAuthController().verifyBearerToken(req.headers.authorization);
      res.status(200).json({ session });
    } catch (err) {
      handleAuthError(res, err);
    }
  });

  // Server-side logout & refresh token revocation
  app.post("/api/auth/logout", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const result = await getAuthController().logoutSession(req.headers.authorization);
      res.status(200).json(result);
    } catch (err) {
      handleAuthError(res, err);
    }
  });

  // Admin-only user creation (hashes PIN with scrypt + salt + pepper, syncs Firebase Auth claims)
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
        id: typeof body.id === "string" ? body.id : undefined,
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

  // Admin-only user update (metadata, role, optional PIN rotation, revokes tokens on role/PIN change)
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

  // Admin-only user deletion (protects primary admin account & active session)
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

  // =========================================================================
  // AUTHENTICATED MESH EXCEL EMAIL NOTIFICATION ROUTES
  // =========================================================================

  // Health check for email configuration (requires authenticated Bearer token; never exposes credentials)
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

  // Server-side automatic email recap notification after Operator submission (requires authenticated Bearer token)
  app.post("/api/mesh-excel/notify-recap", async (req, res) => {
    try {
      await getAuthController().verifyBearerToken(req.headers.authorization);

      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        res.status(400).json({ sent: false, status: "failed", error: "Invalid request body." });
        return;
      }

      // Reject any payload trying to leak expected Excel lines or quantities into email
      for (const forbidden of FORBIDDEN_EMAIL_KEYS) {
        if (forbidden in body && body[forbidden] !== undefined) {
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
          supplier: supplier || undefined,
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
    } catch (err: any) {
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
