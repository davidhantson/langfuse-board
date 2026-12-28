import { Hono } from "hono";
import type { ILangfuseClient } from "../langfuse/client.js";
import type { CacheStore } from "../cache/store.js";
import { serveOrStale, isForceRefresh } from "../cache/with-stale-fallback.js";
import { dateRangeSchema } from "@langfuse-board/shared";
import type { FeatureRow, FeaturesResponse } from "@langfuse-board/shared";

/**
 * Rolls whole-period metrics up by native trace name (eg. carousel_signature, infographic_generation,
 * chat_pipeline, jordan_suggest_reply…) so the dashboard answers
 * "which feature costs me the most?". For each feature we also surface the top user
 * and top persona — the next drill-down axes in the recent trace sample.
 */
export function createFeaturesRoutes(
  langfuse: ILangfuseClient,
  cache: CacheStore,
) {
  const app = new Hono();

  app.get("/", async (c) => {
    const parsed = dateRangeSchema.safeParse(c.req.query());
    if (!parsed.success) {
      return c.json({ error: "Invalid query params", details: parsed.error.issues }, 400);
    }
    const { from, to } = parsed.data;
    const cacheKey = `features:${from}:${to}`;
    const ttl = isHistorical(to) ? 86_400_000 : 7_200_000;

    const response = await serveOrStale(c, cache, cacheKey, ttl, async () => {
      const base = {
        view: "traces" as const,
        dimensions: [{ field: "name" }],
        metrics: [{ measure: "count", aggregation: "count" as const }, { measure: "totalCost", aggregation: "sum" as const }],
        orderBy: [{ field: "count_count", direction: "desc" as const }],
      };
      const fromMs = Date.parse(from);
      const toMs = Date.parse(to);
      const week = 7 * 86_400_000;
      const recentFrom = new Date(Math.max(fromMs, toMs - week)).toISOString();
      const previousFrom = new Date(Math.max(fromMs, toMs - 2 * week)).toISOString();
      const previousTo = recentFrom;
      const [period, recent, previous, sample] = await Promise.all([
        langfuse.queryMetrics({ ...base, fromTimestamp: from, toTimestamp: to }),
        langfuse.queryMetrics({ ...base, fromTimestamp: recentFrom, toTimestamp: to }),
        toMs - fromMs >= 2 * week
          ? langfuse.queryMetrics({ ...base, fromTimestamp: previousFrom, toTimestamp: previousTo })
          : Promise.resolve({ data: [] }),
        langfuse.listTraces(100, { from, to }),
      ]);
      const costMap = (rows: typeof period.data) => new Map(rows.map(row => [String(row.name ?? ""), Number(row.sum_totalCost) || 0]));
      const recentCosts = costMap(recent.data);
      const previousCosts = costMap(previous.data);
      const usersByFeature = new Map<string, Map<string, number>>();
      const personasByFeature = new Map<string, Map<string, number>>();
      for (const trace of sample.data) {
        const name = trace.name;
        if (!name) continue;
        const user = trace.metadata?.user_name ?? trace.userId;
        const persona = trace.metadata?.persona_id;
        for (const [value, map] of [[user, usersByFeature], [persona, personasByFeature]] as const) {
          if (value == null || String(value) === "") continue;
          const values = map.get(name) ?? new Map<string, number>();
          values.set(String(value), (values.get(String(value)) ?? 0) + trace.totalCost);
          map.set(name, values);
        }
      }
      const items: FeatureRow[] = period.data
        .filter(row => typeof row.name === "string" && row.name.trim() !== "")
        .map(row => {
          const name = String(row.name);
          const prior = previousCosts.get(name) ?? 0;
          const current = recentCosts.get(name) ?? 0;
          return {
            name, purpose: name, cost: Number(row.sum_totalCost) || 0,
            count: Number(row.count_count ?? row.count) || 0,
            trendLastWeek: previous.data.length === 0 || prior === 0 ? null : ((current - prior) / prior) * 100,
            topUser: maxKey(usersByFeature.get(name) ?? new Map()),
            topPersona: maxKey(personasByFeature.get(name) ?? new Map()),
          };
        }).sort((a, b) => b.cost - a.cost || b.count - a.count);
      const totalCost = items.reduce((sum, item) => sum + item.cost, 0);

      const fresh: FeaturesResponse = { items, totalCost };
      return fresh;
    }, { force: isForceRefresh(c) });

    return c.json(response);
  });

  return app;
}

function maxKey(m: Map<string, number>): string | null {
  let best: string | null = null;
  let bestVal = -Infinity;
  for (const [k, v] of m) {
    if (v > bestVal) {
      best = k;
      bestVal = v;
    }
  }
  return best;
}

function isHistorical(to: string): boolean {
  const toDate = new Date(to);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return toDate < yesterday;
}
