import { Hono } from "hono";
import type { ILangfuseClient } from "../langfuse/client.js";
import type { CacheStore } from "../cache/store.js";
import { serveOrStale, isForceRefresh } from "../cache/with-stale-fallback.js";
import { dateRangeSchema } from "@langfuse-board/shared";
import type { UserDetail, UsersDetailResponse, TimeseriesPoint } from "@langfuse-board/shared";

/**
 * Deep profile per user. For each user (top 50 by total cost) we expose the
 * features they used, the personas they triggered, and a daily cost trend.
 * Powers the Users page drill-down.
 */
export function createUsersDetailRoutes(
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
    const cacheKey = `users-detail:${from}:${to}`;
    const ttl = isHistorical(to) ? 86_400_000 : 7_200_000;

    const response = await serveOrStale(c, cache, cacheKey, ttl, async () => {
      const totals = await langfuse.queryMetrics({
        view: "traces",
        dimensions: [{ field: "userId" }],
        metrics: [{ measure: "count", aggregation: "count" }, { measure: "totalCost", aggregation: "sum" }],
        filters: [{ field: "userId", operator: "is not empty", value: "" }],
        orderBy: [{ field: "sum_totalCost", direction: "desc" }],
        fromTimestamp: from, toTimestamp: to,
      });
      const ranked = totals.data
        .filter(row => typeof row.userId === "string" && row.userId.trim() !== "")
        .sort((a, b) => (Number(b.sum_totalCost) || 0) - (Number(a.sum_totalCost) || 0)
          || (Number(b.count_count ?? b.count) || 0) - (Number(a.count_count ?? a.count) || 0))
        .slice(0, 50);
      const items: UserDetail[] = await Promise.all(ranked.map(async row => {
        const userId = String(row.userId);
        const [recent, features] = await Promise.all([
          // Query this user's recent traces, not a global sample dominated by system spans.
          langfuse.listTraces(100, { from, to, userId }),
          langfuse.queryMetrics({
            view: "traces", dimensions: [{ field: "name" }],
            metrics: [{ measure: "count", aggregation: "count" }, { measure: "totalCost", aggregation: "sum" }],
            filters: [{ field: "userId", operator: "=", value: userId }],
            fromTimestamp: from, toTimestamp: to,
          }),
        ]);
        const sample = recent.data.filter(t => t.userId === userId || t.metadata?.user_id === userId)
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        const latest = sample[0];
        const personaCosts = new Map<string, number>();
        const dailyCost = new Map<string, number>();
        for (const trace of sample) {
          const persona = trace.metadata?.persona_id;
          if (persona != null && String(persona) !== "") personaCosts.set(String(persona), (personaCosts.get(String(persona)) ?? 0) + trace.totalCost);
          const day = trace.timestamp.slice(0, 10);
          dailyCost.set(day, (dailyCost.get(day) ?? 0) + trace.totalCost);
        }
        return {
          userId, userName: String(latest?.metadata?.user_name ?? userId),
          accountName: String(latest?.metadata?.account_name ?? ""),
          totalCost: Number(row.sum_totalCost) || 0,
          totalTraces: Number(row.count_count ?? row.count) || 0,
          lastSeen: latest?.timestamp ?? "",
          topFeatures: features.data
            .filter(f => typeof f.name === "string" && f.name !== "")
            .map(f => ({ name: String(f.name), cost: Number(f.sum_totalCost) || 0, count: Number(f.count_count ?? f.count) || 0 }))
            .sort((a, b) => b.cost - a.cost || b.count - a.count).slice(0, 5),
          topPersonas: topN(personaCosts, 3).map(([persona, cost]) => ({ persona, cost })),
          costTrend7d: trendFromMap(dailyCost),
        };
      }));
      const fresh: UsersDetailResponse = { items };
      return fresh;
    }, { force: isForceRefresh(c) });

    return c.json(response);
  });

  return app;
}

function topN<V>(m: Map<string, V>, n: number): [string, V][] {
  // We need to know how to compare — assume V is a number or { cost: number }
  return Array.from(m.entries())
    .sort((a, b) => {
      const va = typeof a[1] === "number" ? a[1] : ((a[1] as unknown) as { cost: number }).cost;
      const vb = typeof b[1] === "number" ? b[1] : ((b[1] as unknown) as { cost: number }).cost;
      return vb - va;
    })
    .slice(0, n);
}

function trendFromMap(m: Map<string, number>): TimeseriesPoint[] {
  return Array.from(m.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([timestamp, value]) => ({ timestamp, value }));
}

function isHistorical(to: string): boolean {
  const toDate = new Date(to);
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return toDate < yesterday;
}
