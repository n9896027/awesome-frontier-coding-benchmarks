#!/usr/bin/env node
/**
 * Zero-dependency 7B-671B LLM VRAM & Cloud GPU ROI Estimator.
 * Computes exact weight footprint, KV cache memory across context lengths,
 * minimum GPU cluster topology, and self-hosted vs API monthly break-even.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);

export const MODEL_PROFILES = {
  "7B": {
    paramsB: 7,
    architecture: "Dense GQA",
    layers: 32,
    kvHeads: 8,
    headDim: 128,
    kvCompressionRatio: 1.0,
    runtimeOverheadRatio: 1.15
  },
  "32B": {
    paramsB: 32.5,
    architecture: "Dense GQA",
    layers: 64,
    kvHeads: 8,
    headDim: 128,
    kvCompressionRatio: 1.0,
    runtimeOverheadRatio: 1.15
  },
  "70B": {
    paramsB: 70.6,
    architecture: "Dense GQA",
    layers: 80,
    kvHeads: 8,
    headDim: 128,
    kvCompressionRatio: 1.0,
    runtimeOverheadRatio: 1.14
  },
  "405B": {
    paramsB: 405,
    architecture: "Dense GQA",
    layers: 126,
    kvHeads: 8,
    headDim: 128,
    kvCompressionRatio: 1.0,
    runtimeOverheadRatio: 1.12
  },
  "671B": {
    paramsB: 671,
    architecture: "MoE + MLA (37B Active)",
    layers: 61,
    kvHeads: 1,
    headDim: 576,
    kvCompressionRatio: 0.5, // Multi-Head Latent Attention compressed KV footprint
    runtimeOverheadRatio: 1.10
  }
};

export const QUANT_SPECS = {
  FP16: { weightBytes: 2.0, kvBytes: 2.0 },
  FP8: { weightBytes: 1.0, kvBytes: 1.0 },
  INT8: { weightBytes: 1.0, kvBytes: 1.0 },
  INT4: { weightBytes: 0.55, kvBytes: 1.0 } // Includes group-quantization scales/zeros overhead
};

// Reference spot/on-demand hourly cloud GPU benchmarks (USD/hr per single GPU, Vast.ai / cloud market snapshot)
export const GPU_CATALOG = [
  { id: "rtx-4090-24g", name: "RTX 4090 (24 GB)", vramGb: 24, hourlyUsd: 0.38, maxPerNode: 8 },
  { id: "l40s-48g", name: "L40S (48 GB)", vramGb: 48, hourlyUsd: 0.85, maxPerNode: 8 },
  { id: "a100-80g", name: "A100 SXM (80 GB)", vramGb: 80, hourlyUsd: 1.45, maxPerNode: 8 },
  { id: "h100-80g", name: "H100 SXM (80 GB)", vramGb: 80, hourlyUsd: 2.40, maxPerNode: 8 },
  { id: "h200-141g", name: "H200 SXM (141 GB)", vramGb: 141, hourlyUsd: 3.60, maxPerNode: 8 }
];

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Calculate VRAM requirement (GiB) and optimal cloud GPU cluster for a given model/quant/context.
 */
export function estimateVramAndGpuRoi({
  modelSize = "70B",
  quant = "INT4",
  contextTokens = 32768,
  batchSize = 4,
  monthlyApiCostPerMTokens = 2.5,
  utilizationHoursPerMonth = 730
} = {}) {
  const profile = MODEL_PROFILES[String(modelSize).toUpperCase()];
  if (!profile) {
    throw new Error(`Unsupported modelSize "${modelSize}". Choose from: ${Object.keys(MODEL_PROFILES).join(", ")}`);
  }
  const quantSpec = QUANT_SPECS[String(quant).toUpperCase()];
  if (!quantSpec) {
    throw new Error(`Unsupported quant "${quant}". Choose from: ${Object.keys(QUANT_SPECS).join(", ")}`);
  }
  if (contextTokens <= 0 || batchSize <= 0) {
    throw new RangeError("contextTokens and batchSize must be positive integers.");
  }

  // Convert billion params * bytes to GiB (1e9 / 1024^3 = 0.9313225746)
  const GIB_PER_BILLION_BYTES = 1e9 / 1024 ** 3;
  const weightsGib = profile.paramsB * quantSpec.weightBytes * GIB_PER_BILLION_BYTES;

  // KV Cache bytes = 2 (K & V) * layers * kvHeads * headDim * contextTokens * batchSize * kvBytes * compression
  const kvBytesTotal =
    2 *
    profile.layers *
    profile.kvHeads *
    profile.headDim *
    contextTokens *
    batchSize *
    quantSpec.kvBytes *
    profile.kvCompressionRatio;
  const kvCacheGib = kvBytesTotal / 1024 ** 3;

  // Add runtime overhead (CUDA kernels, activations, paged attention fragmentation)
  const totalVramGib = weightsGib * profile.runtimeOverheadRatio + kvCacheGib;

  // Pick minimum-cost viable power-of-two GPU count (1, 2, 4, 8, 16)
  const validCounts = [1, 2, 4, 8, 16];
  const candidates = [];
  for (const gpu of GPU_CATALOG) {
    // Allow 92% usable VRAM headroom per card
    const usablePerCard = gpu.vramGb * 0.92;
    const count = validCounts.find((n) => n * usablePerCard >= totalVramGib);
    if (!count) continue;
    const hourlyUsd = round2(count * gpu.hourlyUsd);
    const monthlyUsd = round2(hourlyUsd * utilizationHoursPerMonth);
    const breakEvenMTokens = round2(monthlyUsd / monthlyApiCostPerMTokens);
    candidates.push({
      gpu_id: gpu.id,
      topology: `${count}x ${gpu.name}`,
      gpu_count: count,
      total_vram_gb: count * gpu.vramGb,
      hourly_usd: hourlyUsd,
      monthly_usd: monthlyUsd,
      break_even_m_tokens_per_month: breakEvenMTokens
    });
  }

  candidates.sort((a, b) => a.hourly_usd - b.hourly_usd);

  return {
    model: String(modelSize).toUpperCase(),
    architecture: profile.architecture,
    quant: String(quant).toUpperCase(),
    context_tokens: contextTokens,
    batch_size: batchSize,
    weights_gib: round2(weightsGib),
    kv_cache_gib: round2(kvCacheGib),
    total_vram_gib: round2(totalVramGib),
    recommended_cluster: candidates[0] ?? null,
    alternatives: candidates.slice(1, 3)
  };
}

function parseArgs(argv) {
  const opts = { model: null, quant: "INT4", context: 32768, batch: 4, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (a === "--quant" && argv[i + 1]) opts.quant = argv[++i];
    else if (a === "--context" && argv[i + 1]) opts.context = Number(argv[++i]);
    else if (a === "--batch" && argv[i + 1]) opts.batch = Number(argv[++i]);
    else if (a === "--json") opts.json = true;
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  const rows = [];
  if (opts.model) {
    rows.push(
      estimateVramAndGpuRoi({
        modelSize: opts.model,
        quant: opts.quant,
        contextTokens: opts.context,
        batchSize: opts.batch
      })
    );
  } else {
    for (const modelSize of Object.keys(MODEL_PROFILES)) {
      for (const quant of ["FP16", "FP8", "INT4"]) {
        rows.push(
          estimateVramAndGpuRoi({
            modelSize,
            quant,
            contextTokens: opts.context,
            batchSize: opts.batch
          })
        );
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log(
      `Model | Quant | Weights | KV(${opts.context / 1024}k x${opts.batch}) | Total GiB | Best Cloud Topology          | $/hr   | Monthly`
    );
    console.log(
      "------|-------|---------|---------------|----------|------------------------------|--------|----------"
    );
    for (const r of rows) {
      const top = r.recommended_cluster
        ? r.recommended_cluster.topology.padEnd(28)
        : "Exceeds 16x H200            ";
      const hr = r.recommended_cluster ? `$${r.recommended_cluster.hourly_usd.toFixed(2)}`.padStart(6) : "   N/A";
      const mo = r.recommended_cluster ? `$${r.recommended_cluster.monthly_usd.toFixed(0)}`.padStart(8) : "     N/A";
      console.log(
        `${r.model.padEnd(5)} | ${r.quant.padEnd(5)} | ${String(r.weights_gib).padStart(7)} | ${String(r.kv_cache_gib).padStart(13)} | ${String(r.total_vram_gib).padStart(8)} | ${top} | ${hr} | ${mo}`
      );
    }
  }
}
