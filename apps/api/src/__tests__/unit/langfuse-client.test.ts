import { describe, it, expect, vi, beforeEach } from "vitest";
import { LangfuseClient } from "../../langfuse/client.js";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

describe("LangfuseClient", () => {
  let client: LangfuseClient;

  beforeEach(() => {
    mockFetch.mockReset();
    client = new LangfuseClient({
      host: "https://cloud.langfuse.com",
      publicKey: "pk-test",
      secretKey: "sk-test",
    });
  });

  it("sends Basic Auth header", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [] }),
    });

    await client.queryMetrics({
      view: "traces",
      metrics: [{ measure: "count", aggregation: "count" }],
      fromTimestamp: "2024-01-01T00:00:00Z",
      toTimestamp: "2024-01-31T23:59:59Z",
    });

    const [url, options] = mockFetch.mock.calls[0]!;
    expect(url).toContain("https://cloud.langfuse.com/api/public/v2/metrics");
    expect(options.headers["Authorization"]).toMatch(/^Basic /);

    const decoded = atob(options.headers["Authorization"].replace("Basic ", ""));
    expect(decoded).toBe("pk-test:sk-test");
  });

  it("passes query as URL-encoded JSON parameter", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ data: [{ uniq_traceId: 42 }] }),
    });

    const result = await client.queryMetrics({
      view: "traces",
      metrics: [{ measure: "count", aggregation: "count" }],
      fromTimestamp: "2024-01-01T00:00:00Z",
      toTimestamp: "2024-01-31T23:59:59Z",
    });

    const [url] = mockFetch.mock.calls[0]!;
    expect(url).toContain("query=");
    expect(result.data).toEqual([{ uniq_traceId: 42, count_count: 42 }]);
    const query = JSON.parse(new URL(url).searchParams.get("query")!);
    expect(query.view).toBe("observations");
    expect(query.metrics).toEqual([{ measure: "traceId", aggregation: "uniq" }]);
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: () => Promise.resolve("Invalid API key"),
    });

    await expect(
      client.queryMetrics({
        view: "traces",
        metrics: [{ measure: "count", aggregation: "count" }],
        fromTimestamp: "2024-01-01T00:00:00Z",
        toTimestamp: "2024-01-31T23:59:59Z",
      }),
    ).rejects.toThrow("Langfuse API error 401");
  });

  it("throws on 429 with rate limit info", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      statusText: "Too Many Requests",
      text: () => Promise.resolve("Rate limited"),
      headers: new Headers({ "Retry-After": "60" }),
    });

    await expect(
      client.queryMetrics({
        view: "traces",
        metrics: [{ measure: "count", aggregation: "count" }],
        fromTimestamp: "2024-01-01T00:00:00Z",
        toTimestamp: "2024-01-31T23:59:59Z",
      }),
    ).rejects.toThrow("Rate limited");
  });

  it("health check calls the health endpoint", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ status: "OK" }),
    });

    const result = await client.healthCheck();
    expect(result).toBe(true);

    const [url] = mockFetch.mock.calls[0]!;
    expect(url).toBe("https://cloud.langfuse.com/api/public/health");
  });

  it("health check returns false on failure", async () => {
    mockFetch.mockRejectedValueOnce(new Error("Network error"));

    const result = await client.healthCheck();
    expect(result).toBe(false);
  });

  const ok = (data: unknown, cursor?: string) => ({
    ok: true,
    json: async () => ({ data, ...(cursor ? { meta: { cursor } } : {}) }),
  });

  it("uses logical roots only for trace latency and keeps milliseconds", async () => {
    mockFetch.mockResolvedValueOnce(ok([{ avg_latency: 1200, p95_latency: 3500 }]));
    const data = await client.queryMetrics({
      view: "traces",
      metrics: [{ measure: "latency", aggregation: "avg" }, { measure: "latency", aggregation: "p95" }],
      fromTimestamp: "2024-01-01T00:00:00Z",
      toTimestamp: "2024-01-02T00:00:00Z",
    });
    const query = JSON.parse(new URL(mockFetch.mock.calls[0]![0]).searchParams.get("query")!);
    expect(query.view).toBe("observations");
    expect(query.filters).toContainEqual({ column: "isRootObservation", operator: "=", type: "boolean", value: true });
    expect(data.data[0]?.avg_latency).toBe(1200);
  });

  it("maps trace-name grouping and supplies the required high-cardinality ordering", async () => {
    mockFetch.mockResolvedValueOnce(ok([{ traceName: "chat", uniq_traceId: 4 }]));
    await expect(client.queryMetrics({
      view: "traces", dimensions: [{ field: "name" }],
      metrics: [{ measure: "count", aggregation: "count" }],
      fromTimestamp: "2024-01-01T00:00:00Z", toTimestamp: "2024-01-02T00:00:00Z",
    })).resolves.toMatchObject({ data: [{ name: "chat", count_count: 4 }] });

    mockFetch.mockResolvedValueOnce(ok([{ userId: "user", sum_totalCost: 1, uniq_traceId: 4 }]));
    await client.queryMetrics({
      view: "traces", dimensions: [{ field: "userId" }],
      metrics: [{ measure: "count", aggregation: "count" }, { measure: "totalCost", aggregation: "sum" }],
      fromTimestamp: "2024-01-01T00:00:00Z", toTimestamp: "2024-01-02T00:00:00Z",
    });
    const query = JSON.parse(new URL(mockFetch.mock.calls[1]![0]).searchParams.get("query")!);
    expect(query.config.row_limit).toBe(1000);
    expect(query.orderBy).toEqual([{ field: "uniq_traceId", direction: "desc" }]);
  });

  it("queries distinct daily traces separately from model usage", async () => {
    mockFetch.mockResolvedValueOnce(ok([
      { time_dimension: "2024-01-01", uniq_traceId: 3, count_count: 8, sum_totalCost: 0.3 },
    ])).mockResolvedValueOnce(ok([
      { time_dimension: "2024-01-01", providedModelName: "model-a", uniq_traceId: 2, count_count: 4,
        sum_totalCost: 0.1, sum_totalTokens: 50, sum_inputTokens: 30, sum_outputTokens: 20 },
      { time_dimension: "2024-01-01", providedModelName: "model-b", uniq_traceId: 2, count_count: 4,
        sum_totalCost: 0.2, sum_totalTokens: 100, sum_inputTokens: 70, sum_outputTokens: 30 },
    ]));
    const result = await client.getDailyMetrics({ from: "2024-01-01T00:00:00Z", to: "2024-01-02T00:00:00Z" });
    expect(result.data).toEqual([{
      date: "2024-01-01", countTraces: 3, countObservations: 8, totalCost: 0.3,
      usage: [
        { model: "model-a", countTraces: 2, countObservations: 4, totalCost: 0.1, totalUsage: 50,
          inputUsage: 30, outputUsage: 20 },
        { model: "model-b", countTraces: 2, countObservations: 4, totalCost: 0.2, totalUsage: 100,
          inputUsage: 70, outputUsage: 30 },
      ],
    }]);
    expect(mockFetch.mock.calls.every(([url]) => url.includes("/api/public/v2/metrics?"))).toBe(true);
  });

  it("reconstructs recent traces across cursor pages, counting costs once and exposing child errors", async () => {
    const root = { id: "root", traceId: "trace", startTime: "2024-01-01T00:00:00Z",
      endTime: "2024-01-01T00:00:02Z", name: "root", traceName: "chat", userId: "user", sessionId: "session" };
    mockFetch.mockResolvedValueOnce(ok([root]))
      .mockResolvedValueOnce(ok([{ ...root, totalCost: 0, metadata: { source: "chat" }, level: "DEFAULT" }], "next"))
      .mockResolvedValueOnce(ok([
        { id: "gen", traceId: "trace", providedModelName: "local", level: "ERROR", totalCost: 0.05, usageDetails: { total: 40 },
          startTime: "2024-01-01T00:00:01Z", endTime: "2024-01-01T00:00:03Z" },
        { id: "other", traceId: "ignored", totalCost: 99, startTime: "2024-01-01T00:00:01Z" },
      ]));
    const result = await client.listTraces(1);
    expect(result.data).toEqual([{
      id: "trace", timestamp: new Date(root.startTime).toISOString(), name: "chat", userId: "user", sessionId: "session",
      latency: 3, totalCost: 0.05, totalTokens: 40, metadata: { source: "chat" },
      observations: [{ model: "local", level: "ERROR" }, { model: null, level: "DEFAULT" }],
    }]);
    const [url] = mockFetch.mock.calls[0]!;
    expect(new URL(url).pathname).toBe("/api/public/v2/observations");
    expect(new URL(url).searchParams.get("isRootObservation")).toBe("true");
    expect(new URL(mockFetch.mock.calls[2]![0]).searchParams.get("cursor")).toBe("next");
  });

});
