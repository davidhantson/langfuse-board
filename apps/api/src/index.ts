import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { resolve } from "node:path";
import { loadConfig } from "./config.js";
import { loadBoardConfig } from "./config/board.js";
import { LangfuseClient } from "./langfuse/client.js";
import { createMockLangfuseClient } from "./langfuse/mock.js";
import { InMemoryCache } from "./cache/memory.js";
import { QuotaTracker, setQuotaTracker } from "./quota/tracker.js";
import { createApp } from "./app.js";

const config = loadConfig();
const boardConfig = loadBoardConfig(resolve(import.meta.dirname, "../../.."));

const langfuse = config.LANGFUSE_MOCK
  ? createMockLangfuseClient()
  : new LangfuseClient({
      host: config.LANGFUSE_HOST,
      publicKey: config.LANGFUSE_PUBLIC_KEY,
      secretKey: config.LANGFUSE_SECRET_KEY,
    });

const cache = new InMemoryCache({
  // Persist to a JSON file at repo root so the cache survives board restarts.
  // Critical when Langfuse free-tier is rate-limited: the dashboard still has
  // the last known snapshot to display via the stale fallback.
  persistTo: process.env.CACHE_FILE ?? resolve(import.meta.dirname, "../../../.langfuse-board-cache.json"),
});

// Track Langfuse API calls in a 24h rolling window so the header can show
// "X/100 appels utilisés" — survives restarts via JSON on disk.
const quotaTracker = new QuotaTracker({
  persistTo: process.env.QUOTA_FILE ?? resolve(import.meta.dirname, "../../../.langfuse-quota-tracker.json"),
});
setQuotaTracker(quotaTracker);

const auth = config.BOARD_USERNAME && config.BOARD_PASSWORD
  ? { username: config.BOARD_USERNAME, password: config.BOARD_PASSWORD }
  : undefined;
const app = createApp({ langfuse, cache, boardConfig, auth });

// The production image contains the Vite build. Serve the existing SPA and
// API from one origin, including direct navigation to dashboard routes.
if (process.env.NODE_ENV === "production") {
  const dashboard = resolve(import.meta.dirname, "../../dashboard/dist");
  app.all("/api/*", c => c.notFound());
  app.use("*", serveStatic({ root: dashboard }));
  app.get("*", serveStatic({ root: dashboard, path: "index.html" }));
}

const mode = config.LANGFUSE_MOCK ? " (mock data)" : "";

serve({ fetch: app.fetch, port: config.API_PORT }, (info) => {
  console.log(`langfuse-board API running on http://localhost:${info.port}${mode}`);
  console.log(`[config] Board: "${boardConfig.name}" with ${boardConfig.dimensions.length} dimensions`);
});
