import type { IncomingMessage, ServerResponse } from "node:http";
import { createApiApp } from "./createApiApp.js";

let cachedApp: ReturnType<typeof createApiApp> | null = null;

function getApp() {
  if (!cachedApp) {
    cachedApp = createApiApp();
  }
  return cachedApp;
}

export default function handler(req: IncomingMessage, res: ServerResponse) {
  try {
    const app = getApp();
    return app(req as any, res as any);
  } catch (err: any) {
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
