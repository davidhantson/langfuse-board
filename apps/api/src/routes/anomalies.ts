import { Hono } from "hono";
import { z } from "zod";
import type { ILangfuseClient } from "../langfuse/client.js";
import type { CacheStore } from "../cache/store.js";
import { serveOrStale, isForceRefresh } from "../cache/with-stale-fallback.js";
import { detectAnomalies } from "@langfuse-board/shared";
import type { AnomaliesResponse } from "@langfuse-board/shared";
import { nativeDailySeries } from "../langfuse/native-series.js";

const querySchema = z.object({
  lookbackDays: z.coerce.number().min(7).max(60).default(14),
  zThreshold: z.coerce.number().min(0.5).max(10).default(2.0),
});

/**
 * Surfaces unusual data points in the recent history:
 *  - daily total cost spike
 *  - per-feature cost spike (top 5 features)
 *
 * Uses a z-score over a leave-one-out window so a single spike doesn't poison
 * its own baseline. Returns the union of anomalies found in each series so the
 * Overview can show "watch out — carousel_signature blew up on the 18th".
 */
export function createAnomaliesRoutes(
  langfuse: ILangfuseClient,
  cache: CacheStore,
) {
  const app = new Hono();

  app.get("/", async (c) => {
    const parsed = querySchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json({ error: "Invalid query params", details: parsed.error.issues }, 400);
    }
    const { lookbackDays, zThreshold } = parsed.data;
    const cacheKey = `anomalies:${lookbackDays}:${zThreshold}`;
    const ttl = 7_200_000;

    const response = await serveOrStale(c, cache, cacheKey, ttl, async () => {
      const to = new Date().toISOString();
      const from = new Date(Date.parse(to) - lookbackDays * 86_400_000).toISOString();
      const [total, features] = await Promise.all([
        nativeDailySeries(langfuse, { from, to, metric: "cost" }),
        nativeDailySeries(langfuse, { from, to, metric: "cost", field: "name", limit: 5 }),
      ]);
      const allAnomalies = [
        ...detectAnomalies(total[0]?.points ?? [], "total:cost", zThreshold),
        ...features.flatMap(feature => detectAnomalies(feature.points, `feature:${feature.label}`, zThreshold)),
      ];
      const fresh: AnomaliesResponse = {
        items: allAnomalies.sort((a, b) => b.date.localeCompare(a.date)),
      };
      return fresh;
    }, { force: isForceRefresh(c) });

    return c.json(response);
  });

  return app;
}

