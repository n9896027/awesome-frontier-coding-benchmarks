#!/usr/bin/env node
/**
 * Deterministic test suite for awesome-frontier-coding-benchmarks:
 * 1. Gateway token cost matrix & billing calculator verification.
 * 2. Dual-gateway circuit breaker state transitions (429, 529, capacity text,
 *    OPEN short-circuit, HALF_OPEN probe recovery, and strict secret redaction).
 * 3. 7B-671B VRAM & Cloud GPU ROI mathematical consistency checks.
 */

import assert from "node:assert/strict";
import { loadCostMatrix, calculateGatewaySpend } from "../scripts/calc-gateway-spend.mjs";
import {
  DualGatewayCircuitBreaker,
  isCapacityOrRateLimitSignal,
  redactSecrets,
  sanitizeHeaders
} from "../patterns/dual-gateway-circuit-breaker.mjs";
import {
  MODEL_PROFILES,
  QUANT_SPECS,
  estimateVramAndGpuRoi
} from "../scripts/vram-and-gpu-roi.mjs";

function testTokenCostMatrix() {
  const matrix = loadCostMatrix();
  const requiredIds = [
    "claude-opus-5.5",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gemini-4-neon",
    "qwen-3.8-max",
    "glm-5.4"
  ];

  const actualIds = matrix.models.map((m) => m.id);
  for (const id of requiredIds) {
    assert.ok(actualIds.includes(id), `Missing required model in matrix: ${id}`);
  }

  // Deterministic math check on Claude Opus 5.5 (20M input, 6M output, 60M cache read)
  // Official: 20*15 + 6*75 + 60*1.5 = 300 + 450 + 90 = 840.00
  const opus = calculateGatewaySpend("claude-opus-5.5", { inputM: 20, outputM: 6, cacheReadM: 60 }, matrix);
  assert.equal(opus.baseline_usd, 840);
  const derouter = opus.comparisons.find((c) => c.gateway_id === "derouter_ccmax");
  assert.ok(derouter && derouter.available);
  // DeRouter: 20*9.75 + 6*48.75 + 60*0.98 = 195 + 292.5 + 58.8 = 546.30
  assert.equal(derouter.total_usd, 546.3);
  assert.equal(derouter.savings_usd, 293.7);
  assert.equal(opus.cheapest_gateway.gateway_id, "derouter_ccmax");

  // Open-weights check: Qwen 3.8 Max available on Novita AI and cheapest there
  const qwen = calculateGatewaySpend("qwen-3.8-max", { inputM: 50, outputM: 10, cacheReadM: 100 }, matrix);
  assert.equal(qwen.cheapest_gateway.gateway_id, "novita_ai");

  // Negative volume guard
  assert.throws(
    () => calculateGatewaySpend("gpt-6.2-sol", { inputM: -1, outputM: 1, cacheReadM: 0 }, matrix),
    RangeError
  );

  console.log("[PASS] Token cost matrix & gateway spend calculator verified (7 models x 4 gateways).");
}

async function testDualGatewayCircuitBreaker() {
  // 1. Secret redaction & header sanitization
  const dirtyHeaders = {
    Authorization: "Bearer sk-test-super-secret-value-99999",
    "x-api-key": "sk-demo-header-secret-88888",
    "X-Custom-Note": "Bearer sk-inline-leak-12345"
  };
  const cleanHeaders = sanitizeHeaders(dirtyHeaders);
  assert.equal(cleanHeaders.Authorization, "[REDACTED]");
  assert.equal(cleanHeaders["x-api-key"], "[REDACTED]");
  assert.ok(!JSON.stringify(cleanHeaders).includes("super-secret"));
  assert.ok(!JSON.stringify(cleanHeaders).includes("sk-demo-header-secret"));
  assert.ok(!redactSecrets("failed with sk-demo-inline-12345678").includes("12345678"));

  // 2. Signal detection
  assert.equal(isCapacityOrRateLimitSignal(429, "{}"), true);
  assert.equal(isCapacityOrRateLimitSignal(529, "{}"), true);
  assert.equal(
    isCapacityOrRateLimitSignal(503, '{"error":{"message":"Selected model is at capacity"}}'),
    true
  );
  assert.equal(
    isCapacityOrRateLimitSignal(200, '{"error":{"message":"Selected model is at capacity"}}'),
    true
  );
  assert.equal(isCapacityOrRateLimitSignal(400, '{"error":"invalid_json"}'), false);

  // 3. Full state machine lifecycle with virtual clock and mock fetch
  let virtualNow = 1_000_000;
  const sleeps = [];
  const callHistory = [];
  let primaryStep = 0;

  const mockFetch = async (url, init) => {
    callHistory.push({ url, headers: init.headers });
    if (url.startsWith("https://primary.example")) {
      primaryStep += 1;
      if (primaryStep === 1) {
        return { status: 429, text: async () => '{"error":"rate_limit_exceeded"}' };
      }
      if (primaryStep === 2) {
        return {
          status: 529,
          text: async () => '{"error":"Selected model is at capacity for Bearer sk-leak-test123456"}'
        };
      }
      // Step 3 (HALF_OPEN probe) succeeds
      return { status: 200, text: async () => '{"id":"chatcmpl-primary-ok"}' };
    }
    // Fallback always succeeds
    return { status: 200, text: async () => '{"id":"chatcmpl-fallback-ok"}' };
  };

  const breaker = new DualGatewayCircuitBreaker({
    primary: {
      name: "DeRouter-Primary",
      baseUrl: "https://primary.example",
      headers: { Authorization: "Bearer sk-primary-secret-token-99999" }
    },
    fallback: {
      name: "Wokey-Fallback",
      baseUrl: "https://fallback.example",
      headers: { Authorization: "Bearer sk-fallback-secret-token-88888" }
    },
    failureThreshold: 2,
    cooldownMs: 30_000,
    halfOpenSuccessThreshold: 1,
    baseBackoffMs: 200,
    fetchImpl: mockFetch,
    nowFn: () => virtualNow,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    }
  });

  // Request 1: Primary returns 429 -> fails over to fallback, circuit still CLOSED (1/2 failures)
  const r1 = await breaker.request("/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(r1.gatewayUsed, "Wokey-Fallback");
  assert.equal(r1.failoverTriggered, true);
  assert.equal(r1.circuitState, "CLOSED");
  assert.equal(sleeps[0], 200);

  // Request 2: Primary returns 529 capacity -> fails over to fallback, circuit trips OPEN (2/2)
  const r2 = await breaker.request("/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(r2.gatewayUsed, "Wokey-Fallback");
  assert.equal(r2.failoverTriggered, true);
  assert.equal(r2.circuitState, "OPEN");
  assert.equal(sleeps[1], 400);

  // Request 3 (inside cooldown): Short-circuits directly to fallback without touching primary
  virtualNow += 10_000;
  const primaryCallsBeforeShortCircuit = callHistory.filter((c) =>
    c.url.startsWith("https://primary.example")
  ).length;
  const r3 = await breaker.request("/v1/chat/completions", { method: "POST", body: "{}" });
  const primaryCallsAfterShortCircuit = callHistory.filter((c) =>
    c.url.startsWith("https://primary.example")
  ).length;
  assert.equal(r3.gatewayUsed, "Wokey-Fallback");
  assert.equal(r3.circuitState, "OPEN");
  assert.equal(primaryCallsAfterShortCircuit, primaryCallsBeforeShortCircuit);

  // Request 4 (after cooldown): Transitions OPEN -> HALF_OPEN -> probes primary -> recovers CLOSED
  virtualNow += 25_000;
  const r4 = await breaker.request("/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(r4.gatewayUsed, "DeRouter-Primary");
  assert.equal(r4.failoverTriggered, false);
  assert.equal(r4.circuitState, "CLOSED");

  // Audit log must contain ZERO raw secrets
  const serializedAudit = JSON.stringify(breaker.auditLog);
  assert.ok(!serializedAudit.includes("sk-primary-secret"));
  assert.ok(!serializedAudit.includes("sk-fallback-secret"));
  assert.ok(!serializedAudit.includes("sk-leak-test123456"));

  console.log("[PASS] Dual-gateway circuit breaker lifecycle, 429/529/capacity failover, and secret redaction verified.");
}

function testVramAndGpuRoi() {
  const sizes = Object.keys(MODEL_PROFILES);
  assert.deepEqual(sizes, ["7B", "32B", "70B", "405B", "671B"]);

  for (const size of sizes) {
    const fp16 = estimateVramAndGpuRoi({ modelSize: size, quant: "FP16", contextTokens: 32768, batchSize: 4 });
    const fp8 = estimateVramAndGpuRoi({ modelSize: size, quant: "FP8", contextTokens: 32768, batchSize: 4 });
    const int8 = estimateVramAndGpuRoi({ modelSize: size, quant: "INT8", contextTokens: 32768, batchSize: 4 });
    const int4 = estimateVramAndGpuRoi({ modelSize: size, quant: "INT4", contextTokens: 32768, batchSize: 4 });

    // Monotonicity invariants
    assert.ok(fp16.weights_gib > fp8.weights_gib, `${size}: FP16 weights must exceed FP8`);
    assert.equal(fp8.weights_gib, int8.weights_gib, `${size}: FP8 and INT8 weights must match`);
    assert.ok(fp8.weights_gib > int4.weights_gib, `${size}: FP8 weights must exceed INT4`);
    assert.ok(fp16.total_vram_gib > int4.total_vram_gib, `${size}: FP16 total VRAM must exceed INT4`);
    assert.ok(int4.recommended_cluster !== null, `${size} INT4 must resolve a valid GPU cluster`);
  }

  // KV cache scales linearly with context length
  const kv8k = estimateVramAndGpuRoi({ modelSize: "70B", quant: "INT4", contextTokens: 8192, batchSize: 1 });
  const kv32k = estimateVramAndGpuRoi({ modelSize: "70B", quant: "INT4", contextTokens: 32768, batchSize: 1 });
  assert.ok(
    Math.abs(kv32k.kv_cache_gib - kv8k.kv_cache_gib * 4) < 0.05,
    "KV cache must scale 4x from 8k to 32k context"
  );

  // Sanity: 671B FP8 fits on 8x H200 (1128 GB), 7B INT4 fits on 1x RTX 4090 (24 GB)
  const m7b = estimateVramAndGpuRoi({ modelSize: "7B", quant: "INT4", contextTokens: 8192, batchSize: 1 });
  assert.equal(m7b.recommended_cluster.gpu_id, "rtx-4090-24g");
  assert.equal(m7b.recommended_cluster.gpu_count, 1);

  const m671b = estimateVramAndGpuRoi({ modelSize: "671B", quant: "FP8", contextTokens: 32768, batchSize: 4 });
  assert.ok(m671b.recommended_cluster.total_vram_gb >= m671b.total_vram_gib);

  // Guard checks
  assert.equal(Object.keys(QUANT_SPECS).length, 4);
  assert.throws(() => estimateVramAndGpuRoi({ modelSize: "999B" }));
  assert.throws(() => estimateVramAndGpuRoi({ modelSize: "7B", quant: "FP4" }));

  console.log("[PASS] 7B-671B VRAM & GPU ROI formulas verified across FP16/FP8/INT8/INT4.");
}

async function main() {
  testTokenCostMatrix();
  await testDualGatewayCircuitBreaker();
  testVramAndGpuRoi();
  console.log("[PASS] All awesome-frontier-coding-benchmarks test suites succeeded.");
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
