import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import {
  DEFAULT_RECAP_RECIPIENT,
  globalRecapEmailDispatcher,
  resolveEnvEmailTransport
} from "./src/services/emailRecapService.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const FORBIDDEN_EMAIL_KEYS = [
  "expectedLines",
  "expectedTotalQuantity",
  "expectedMeshRefCount",
  "expectedReferences",
  "comparison",
  "rawRows"
];

function resolveSafeBaseAppUrl(req: express.Request): string {
  const envUrl = (process.env.APP_URL || "").trim();
  if (envUrl && envUrl !== "MY_APP_URL") {
    try {
      const parsed = new URL(envUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // Fall through to verified request host
    }
  }
  const protoHeader = String(req.headers["x-forwarded-proto"] || req.protocol || "http")
    .split(",")[0]
    .trim();
  const safeProto = protoHeader === "https" ? "https" : "http";
  const hostHeader = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost:3000")
    .split(",")[0]
    .trim();
  // Allowlist safe hostname:port characters only
  const safeHost = /^[a-zA-Z0-9.\-:]+$/.test(hostHeader) ? hostHeader : "localhost:3000";
  return `${safeProto}://${safeHost}`;
}

export function createApiApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "64kb" }));

  // Health check for email configuration (never exposes credentials)
  app.get("/api/mesh-excel/email-health", (_req, res) => {
    const resolved = resolveEnvEmailTransport(process.env);
    res.json({
      configured: Boolean(resolved),
      provider: resolved ? resolved.transport.providerName : null,
      recipient: (process.env.MESH_RECAP_EMAIL_TO || DEFAULT_RECAP_RECIPIENT).trim()
    });
  });

  // Server-side automatic email recap notification after Operator submission
  app.post("/api/mesh-excel/notify-recap", async (req, res) => {
    try {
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
      res.status(500).json({
        sent: false,
        status: "failed",
        error: err?.message || "Internal server error while dispatching email notification."
      });
    }
  });

  return app;
}

async function startServer() {
  const app = createApiApp();
  const PORT = 3000;
  const isProd = process.env.NODE_ENV === "production";

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`EPP NATUR server running on http://0.0.0.0:${PORT}`);
  });
}

// Start server only when executed directly (allows importing createApiApp in tests)
const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectExecution) {
  startServer().catch((err) => {
    console.error("Failed to start EPP NATUR server:", err);
    process.exit(1);
  });
}
