import assert from "node:assert/strict";

const base = "http://127.0.0.1:3001";
const headers = { authorization: "Basic " + Buffer.from("ci:ci-only").toString("base64") };
const request = (path, override = headers) => fetch(base + path, { headers: override });

let health;
for (let i = 0; i < 30; i++) {
  try { health = await request("/api/health"); if (health.ok) break; } catch {}
  await new Promise(resolve => setTimeout(resolve, 1000));
}
assert(health?.ok && (await health.json()).langfuse, "Board/API failed to start");
assert.equal((await request("/api/health", {})).status, 401, "Authentication challenge missing");

for (const path of ["/", "/costs", "/users", "/workspaces", "/personas", "/features", "/trends", "/quality", "/live", "/settings"]) {
  const response = await request(path);
  const html = await response.text();
  assert.equal(response.status, 200, path);
  assert.match(html, /<html lang="en"/, path + " English document");
  const asset = html.match(/<script[^>]+src="([^"]+)"/)?.[1];
  assert(asset, path + " missing application script");
  assert.equal((await request(asset)).status, 200, path + " application asset");
}
console.log("PASS: all 10 dashboard navigation routes and bundled application");

const from = new Date(Date.now() - 7 * 86400000).toISOString();
const to = new Date().toISOString();
const q = new URLSearchParams({ from, to, granularity: "day", force: "true" }).toString();
async function api(path, keys, nonEmpty) {
  const response = await request("/api/" + path);
  assert.equal(response.status, 200, path + " HTTP status");
  const data = await response.json();
  for (const key of keys) assert(key in data, path + " missing " + key);
  if (nonEmpty) assert(data[nonEmpty].length > 0, path + " expected populated test data");
  return data;
}

assert.equal((await request("/api/config/diagnostic")).status, 204, "Diagnostic cold-cache state");
const diagnostic = await api("config/diagnostic?force=true", ["fields", "tracesScanned"], "fields");
assert(diagnostic.tracesScanned > 0);
await api("config/diagnostic", ["fields", "tracesScanned"], "fields");
await api("config", ["name", "dimensions"], "dimensions");
await api("overview?" + q, ["kpis", "costTrend", "tracesTrend"], "tracesTrend");
await api("costs?" + q, ["total", "projected", "byModel", "trend"], "byModel");
await api("usage?" + q, ["totalTokens", "activeUsers", "topUsers", "topModels"], "topUsers");
await api("quality?" + q, ["avgLatency", "p95Latency", "errorRate", "latencyTrend", "scores"], "scores");
await api("users-detail?" + q, ["items"], "items");
await api("breakdown?key=account_name&" + q, ["dimension", "items"], "items");
await api("breakdown?key=userId&" + q, ["dimension", "items"], "items");
await api("breakdown?key=providedModelName&" + q, ["dimension", "items"], "items");
await api("personas?" + q, ["items"], "items");
await api("features?" + q, ["items", "totalCost"], "items");
await api("feed?limit=30&force=true", ["items"], "items");
await api("anomalies?lookbackDays=14&force=true", ["items"]);
await api("forecast?days=30&force=true", ["current", "projected", "days", "confidence"]);
await api("quota-status", ["usedLast24h"]);

for (const metric of ["cost", "tokens", "traces"]) {
  for (const groupBy of ["none", "model", "user", "feature", "persona"]) {
    const data = await api("timeseries?metric=" + metric + "&groupBy=" + groupBy + "&" + q, ["series", "metric", "groupBy"], "series");
    assert(data.series.some(series => series.points.length > 0), metric + "/" + groupBy + " no series points");
  }
}
console.log("PASS: every dashboard API contract, diagnostic refresh, all 15 trends combinations, and populated test datasets");
