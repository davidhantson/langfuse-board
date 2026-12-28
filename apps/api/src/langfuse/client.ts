import type {
  LangfuseMetricsQuery,
  LangfuseMetricsResponse,
} from "@langfuse-board/shared";
import { recordLangfuseCall } from "../quota/tracker.js";

/** Thrown when Langfuse returns 429. Carries the retry-after value (in seconds)
 * from the response header so the frontend can show a precise countdown to the
 * user instead of a vague "rate limit reached" wall. */
export class LangfuseRateLimitError extends Error {
  retryAfterSeconds: number | null;
  constructor(retryAfterSeconds: number | null = null) {
    super("Rate limited by Langfuse API");
    this.name = "LangfuseRateLimitError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function parseRetryAfter(response: Response): number | null {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;
  const asInt = parseInt(raw, 10);
  if (Number.isFinite(asInt) && asInt >= 0) return asInt;
  // RFC also allows HTTP-date format; parse as date diff if so
  const asDate = Date.parse(raw);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, Math.round((asDate - Date.now()) / 1000));
  }
  return null;
}

export interface LangfuseTrace {
  id: string;
  timestamp: string;
  name: string | null;
  userId: string | null;
  sessionId: string | null;
  latency: number | null;
  totalCost: number;
  totalTokens?: number;
  metadata: Record<string, unknown> | null;
  observations: (string | { model: string | null; level: string })[];
}

export interface LangfuseTracesResponse {
  data: LangfuseTrace[];
}

export interface LangfuseDailyUsage {
  model: string;
  inputUsage: number;
  outputUsage: number;
  totalUsage: number;
  countTraces: number;
  countObservations: number;
  totalCost: number;
}

export interface LangfuseDailyRow {
  date: string;
  countTraces: number;
  countObservations: number;
  totalCost: number;
  usage: LangfuseDailyUsage[];
}

export interface LangfuseDailyResponse {
  data: LangfuseDailyRow[];
}

export interface ILangfuseClient {
  queryMetrics(query: LangfuseMetricsQuery): Promise<LangfuseMetricsResponse>;
  getDailyMetrics(params?: { from?: string; to?: string; traceName?: string }): Promise<LangfuseDailyResponse>;
  listTraces(limit?: number, range?: { from: string; to: string; userId?: string }): Promise<LangfuseTracesResponse>;
  healthCheck(): Promise<boolean>;
}

export interface LangfuseClientConfig {
  host: string;
  publicKey: string;
  secretKey: string;
}

type V2Metric = { measure: string; aggregation: string };
type V2Filter = { column: string; operator: string; type: string; value: unknown };
type V2Query = {
  view: string;
  metrics: V2Metric[];
  fromTimestamp: string;
  toTimestamp: string;
  dimensions?: { field: string }[];
  filters?: V2Filter[];
  timeDimension?: LangfuseMetricsQuery["timeDimension"];
  orderBy?: LangfuseMetricsQuery["orderBy"];
  config?: { row_limit: number };
};

interface V2Observation {
  id: string;
  traceId: string;
  startTime: string;
  endTime?: string | null;
  name?: string | null;
  traceName?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  model?: string | null;
  providedModelName?: string | null;
  usageDetails?: Record<string, number> | null;
  level?: string;
  totalCost?: number | null;
  metadata?: Record<string, unknown> | string | null;
}

interface V2ObservationPage {
  data: V2Observation[];
  meta?: { cursor?: string | null };
}

const dayMs = 86_400_000;
const metricKey = (m: V2Metric) => `${m.aggregation}_${m.measure}`;
const asNumber = (value: unknown) => Number(value) || 0;

export class LangfuseClient implements ILangfuseClient {
  private baseUrl: string;
  private authHeader: string;

  constructor(config: LangfuseClientConfig) {
    this.baseUrl = config.host.replace(/\/$/, "");
    this.authHeader = `Basic ${btoa(`${config.publicKey}:${config.secretKey}`)}`;
  }

  private async getJson<T>(path: string, params: URLSearchParams): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}?${params}`, {
      headers: { Authorization: this.authHeader, "Content-Type": "application/json" },
    });

    if (!response.ok) {
      if (response.status === 429) {
        throw new LangfuseRateLimitError(parseRetryAfter(response));
      }
      throw new Error(`Langfuse API error ${response.status}: ${await response.text()}`);
    }

    recordLangfuseCall();
    return response.json() as Promise<T>;
  }

  private metricsV2(query: V2Query): Promise<LangfuseMetricsResponse> {
    return this.getJson("/api/public/v2/metrics", new URLSearchParams({
      query: JSON.stringify({ ...query, config: query.config ?? { row_limit: 1000 } }),
    }));
  }

  // Preserve the existing board response keys while using the v4 observation
  // model. Count distinct traces, not observations; sum usage/cost over all
  // observations; use logical roots for end-to-end response latency.
  async queryMetrics(query: LangfuseMetricsQuery): Promise<LangfuseMetricsResponse> {
    const traceView = query.view === "traces";
    const field = (name: string) => traceView && name === "name" ? "traceName" : name;
    const metric = (m: V2Metric): V2Metric =>
      traceView && m.measure === "count" && m.aggregation === "count"
        ? { measure: "traceId", aggregation: "uniq" }
        : m;

    const dimensions = query.dimensions?.map(d => ({ field: field(d.field) }));
    const filters = (query.filters ?? []).map(f => ({
      column: field(f.field),
      operator: f.operator,
      type: typeof f.value === "boolean" ? "boolean"
        : typeof f.value === "number" ? "number"
        : Array.isArray(f.value) ? "stringOptions" : "string",
      value: f.value,
    }));
    const highCardinality = dimensions?.some(d =>
      ["id", "traceId", "userId", "sessionId", "parentObservationId"].includes(d.field),
    );

    const run = async (originalMetrics: V2Metric[], rootsOnly: boolean) => {
      const metrics = originalMetrics.map(metric);
      const keyMap = new Map(originalMetrics.map((m, i) => [metricKey(m), metricKey(metrics[i]!)]));
      const orderBy = query.orderBy?.map(o => ({ field: keyMap.get(o.field) ?? field(o.field), direction: o.direction }));
      const result = await this.metricsV2({
        view: traceView ? "observations" : query.view,
        metrics,
        dimensions,
        filters: rootsOnly
          ? [...filters, { column: "isRootObservation", operator: "=", type: "boolean", value: true }]
          : filters,
        timeDimension: query.timeDimension,
        orderBy: orderBy ?? (highCardinality ? [{ field: metricKey(metrics[0]!), direction: "desc" }] : undefined),
        fromTimestamp: query.fromTimestamp,
        toTimestamp: query.toTimestamp,
      });
      return result.data.map(row => {
        const mapped = { ...row };
        for (const [legacy, current] of keyMap) {
          if (current in row) mapped[legacy] = row[current];
        }
        for (const d of query.dimensions ?? []) {
          if (field(d.field) !== d.field) mapped[d.field] = row[field(d.field)];
        }
        return mapped;
      });
    };

    // Mixing a trace total with latency needs separate aggregations because
    // filtering to roots would discard child-model tokens and costs.
    const latency = traceView ? query.metrics.filter(m => m.measure === "latency") : [];
    const others = traceView ? query.metrics.filter(m => m.measure !== "latency") : query.metrics;
    if (!latency.length) return { data: await run(others, false) };
    if (!others.length) return { data: await run(latency, true) };
    const [totals, timings] = await Promise.all([run(others, false), run(latency, true)]);
    const key = (row: Record<string, unknown>) => JSON.stringify([
      ...(query.dimensions ?? []).map(d => row[d.field]), row.time_dimension ?? null,
    ]);
    const timingByKey = new Map(timings.map(row => [key(row), row]));
    return { data: totals.map(row => ({ ...row, ...timingByKey.get(key(row)) })) };
  }

  // The retired /metrics/daily endpoint is reconstructed with two v2
  // aggregate queries. Overall distinct trace counts are queried separately
  // from per-model counts because a single trace can use multiple models.
  async getDailyMetrics(params: {
    from?: string; to?: string; traceName?: string;
  } = {}): Promise<LangfuseDailyResponse> {
    const toTimestamp = params.to ?? new Date().toISOString();
    const fromTimestamp = params.from ?? new Date(Date.parse(toTimestamp) - 30 * dayMs).toISOString();
    const filters: V2Filter[] = params.traceName
      ? [{ column: "traceName", operator: "=", type: "string", value: params.traceName }]
      : [];
    const common = {
      view: "observations",
      fromTimestamp,
      toTimestamp,
      timeDimension: { granularity: "day" as const },
      filters,
    };
    const metrics: V2Metric[] = [
      { measure: "traceId", aggregation: "uniq" },
      { measure: "count", aggregation: "count" },
      { measure: "totalCost", aggregation: "sum" },
    ];
    const [daily, models] = await Promise.all([
      this.metricsV2({ ...common, metrics }),
      this.metricsV2({
        ...common,
        dimensions: [{ field: "providedModelName" }],
        metrics: [
          ...metrics,
          { measure: "inputTokens", aggregation: "sum" },
          { measure: "outputTokens", aggregation: "sum" },
          { measure: "totalTokens", aggregation: "sum" },
        ],
      }),
    ]);
    const byDate = new Map<string, LangfuseDailyRow>();
    for (const row of daily.data) {
      const date = String(row.time_dimension);
      byDate.set(date, {
        date,
        countTraces: asNumber(row.uniq_traceId),
        countObservations: asNumber(row.count_count),
        totalCost: asNumber(row.sum_totalCost),
        usage: [],
      });
    }
    for (const row of models.data) {
      const day = byDate.get(String(row.time_dimension));
      if (!day) continue;
      const model = row.providedModelName == null ? "unknown" : String(row.providedModelName);
      day.usage.push({
        model,
        inputUsage: asNumber(row.sum_inputTokens),
        outputUsage: asNumber(row.sum_outputTokens),
        totalUsage: asNumber(row.sum_totalTokens),
        countTraces: asNumber(row.uniq_traceId),
        countObservations: asNumber(row.count_count),
        totalCost: asNumber(row.sum_totalCost),
      });
    }
    return { data: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  }

  private observations(params: Record<string, string>, cursor?: string): Promise<V2ObservationPage> {
    return this.getJson("/api/public/v2/observations", new URLSearchParams({
      ...params, ...(cursor ? { cursor } : {}),
    }));
  }

  // Select recent logical roots first, then reconstruct their trace data from
  // observations within that short time window. Cursor pagination includes
  // child spans/generations, rather than treating each observation as a trace.
  async listTraces(limit = 30, range?: { from: string; to: string; userId?: string }): Promise<LangfuseTracesResponse> {
    const to = new Date();
    const toStartTime = range?.to ?? to.toISOString();
    const fromStartTime = range?.from ?? new Date(to.getTime() - 30 * dayMs).toISOString();
    const roots = new Map<string, V2Observation>();
    let cursor: string | undefined;
    do {
      const page = await this.observations({
        fromStartTime,
        toStartTime,
        isRootObservation: "true",
        ...(range?.userId ? { userId: range.userId } : {}),
        fields: "core,basic,trace_context",
        limit: String(limit),
      }, cursor);
      for (const obs of page.data) {
        if (obs.traceId && !roots.has(obs.traceId) && roots.size < limit) roots.set(obs.traceId, obs);
      }
      cursor = page.meta?.cursor ?? undefined;
    } while (cursor && roots.size < limit);
    if (!roots.size) return { data: [] };

    const oldest = [...roots.values()].reduce((min, row) =>
      row.startTime < min ? row.startTime : min, toStartTime);
    const grouped = new Map<string, V2Observation[]>();
    cursor = undefined;
    do {
      const page = await this.observations({
        fromStartTime: oldest,
        toStartTime,
        ...(range?.userId ? { userId: range.userId } : {}),
        fields: "core,basic,trace_context,model,usage,metadata",
        limit: "1000",
      }, cursor);
      for (const obs of page.data) {
        if (!roots.has(obs.traceId)) continue;
        const rows = grouped.get(obs.traceId) ?? [];
        rows.push(obs);
        grouped.set(obs.traceId, rows);
      }
      cursor = page.meta?.cursor ?? undefined;
    } while (cursor);

    const data = [...roots.entries()].map(([id, selectedRoot]): LangfuseTrace => {
      const rows = grouped.get(id) ?? [];
      const root = rows.find(row => row.id === selectedRoot.id) ?? selectedRoot;
      const start = Math.min(Date.parse(root.startTime), ...rows.map(row => Date.parse(row.startTime)));
      const ends = [...rows, root].flatMap(row => row.endTime ? [Date.parse(row.endTime)] : []);
      const end = ends.length ? Math.max(...ends) : null;
      let metadata = root.metadata ?? null;
      if (typeof metadata === "string") {
        try { metadata = JSON.parse(metadata) as Record<string, unknown>; }
        catch { metadata = null; }
      }
      const observations = rows.map(row => ({ model: row.providedModelName ?? row.model ?? null, level: row.level ?? "DEFAULT" }));
      // Put an actual model first for the existing feed dimension extractor.
      observations.sort((a, b) => Number(!!b.model) - Number(!!a.model));
      return {
        id,
        timestamp: new Date(start).toISOString(),
        name: root.traceName ?? root.name ?? null,
        userId: root.userId ?? null,
        sessionId: root.sessionId ?? null,
        latency: end != null && Number.isFinite(end) ? (end - start) / 1000 : null,
        totalCost: rows.reduce((sum, row) => sum + asNumber(row.totalCost), 0),
        totalTokens: rows.reduce((sum, row) => sum + asNumber(row.usageDetails?.total), 0),
        metadata,
        observations,
      };
    });
    return { data: data.sort((a, b) => b.timestamp.localeCompare(a.timestamp)) };
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await fetch(
        `${this.baseUrl}/api/public/health`,
        { headers: { Authorization: this.authHeader } },
      );
      return response.ok;
    } catch {
      return false;
    }
  }
}
