import { createApiApp } from "../src/server/createApiApp.js";

// Cached Express app instance reused across warm Vercel Node.js serverless invocations
const app = createApiApp();

export default app;
