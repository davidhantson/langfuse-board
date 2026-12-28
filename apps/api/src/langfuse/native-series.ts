import type { LangfuseMetricsQuery, LangfuseMetricsRow, TimeseriesPoint } from "@langfuse-board/shared";
import type { ILangfuseClient } from "./client.js";

type Metric = "cost" | "tokens" | "traces";
type Field = "name" | "providedModelName" | "userId";
type Series = { label: string; points: TimeseriesPoint[] };

const measures: Record<Metric, LangfuseMetricsQuery["metrics"][number]> = {
  cost: { measure: "totalCost", aggregation: "sum" },
  tokens: { measure: "totalTokens", aggregation: "sum" },
  traces: { measure: "count", aggregation: "count" },
};

function value(row: LangfuseMetricsRow, key: string): number {
  return Number(row[key] ?? (key === "count_count" ? row.count : 0)) || 0;
}

/** Query whole-period aggregates rather than treating a recent trace sample as history.
 * Rank the groups first, then query their daily values individually. This avoids
 * truncating the chart on the Metrics API row limit and supports high-cardinality users.
 */
export async function nativeDailySeries(
  client: ILangfuseClient,
  params: { from: string; to: string; metric: Metric; field?: Field; limit?: number },
): Promise<Series[]> {
  const { from, to, metric, field, limit = 10 } = params;
  const measure = measures[metric];
  const key = `${measure.aggregation}_${measure.measure}`;
  const base: LangfuseMetricsQuery = {
    view: "traces",
    metrics: [measure],
    fromTimestamp: from,
    toTimestamp: to,
  };
  const labels = field
    ? (await client.queryMetrics({
        ...base,
        dimensions: [{ field }],
        orderBy: [{ field: key, direction: "desc" }],
      })).data
        .filter(row => typeof row[field] === "string" && String(row[field]).trim().length > 0)
        .sort((a, b) => value(b, key) - value(a, key))
        .slice(0, limit)
        .map(row => String(row[field]))
    : ["total"];

  return Promise.all(labels.map(async label => {
    const data = (await client.queryMetrics({
      ...base,
      timeDimension: { granularity: "day" },
      ...(field ? { filters: [{ field, operator: "=", value: label }] } : {}),
    })).data;
    const points = data.flatMap(row => {
      const timestamp = row.time_dimension ?? row.time;
      return typeof timestamp === "string" ? [{ timestamp, value: value(row, key) }] : [];
    }).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    return { label, points };
  }));
}
