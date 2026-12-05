import { createApiApp } from "../src/server/createApiApp";

// Cached Express app instance reused across warm Vercel Node.js serverless invocations
const app = createApiApp();

export default app;
