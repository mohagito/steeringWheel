import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import {
  createApiApp,
  type CreateApiAppOptions
} from "./src/server/createApiApp.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export { createApiApp, type CreateApiAppOptions };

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
    app.use(
      "/assets",
      express.static(path.join(distDir, "assets"), {
        maxAge: "1y",
        immutable: true
      })
    );
    app.use(
      express.static(distDir, {
        maxAge: "1h",
        setHeaders(res, filePath) {
          if (filePath.endsWith(".html")) {
            res.setHeader("Cache-Control", "no-cache");
          }
        }
      })
    );
    app.get("*", (_req, res) => {
      res.setHeader("Cache-Control", "no-cache");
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
