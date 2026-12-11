#!/usr/bin/env node
/**
 * Zero-dependency CLI & module comparing monthly AI coding spend across
 * Official Direct/OpenRouter, DeRouter CCMAX, Wokey AI, and Novita AI.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MATRIX_PATH = path.resolve(__dirname, "..", "benchmarks", "token-cost-matrix.json");

export function loadCostMatrix(filePath = MATRIX_PATH) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function roundUsd(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Compute spend breakdown for one model across all gateways.
 * Token quantities are specified in millions (e.g. inputM = 20 means 20M tokens).
 */
export function calculateGatewaySpend(
  modelId,
  { inputM = 20, outputM = 6, cacheReadM = 60 } = {},
  matrix = loadCostMatrix()
) {
  if (inputM < 0 || outputM < 0 || cacheReadM < 0) {
    throw new RangeError("Token volumes must be non-negative numbers.");
  }

  const model = matrix.models.find(
    (m) => m.id.toLowerCase() === String(modelId).toLowerCase() || m.name.toLowerCase() === String(modelId).toLowerCase()
  );
  if (!model) {
    throw new Error(`Unknown model "${modelId}". Available: ${matrix.models.map((m) => m.id).join(", ")}`);
  }

  const baselineRate = model.pricing.official_openrouter;
  const baselineTotal = baselineRate
    ? roundUsd(
        inputM * baselineRate.input +
          outputM * baselineRate.output +
          cacheReadM * baselineRate.cache_read
      )
    : null;

  const comparisons = [];
  for (const gw of matrix.gateways) {
    const rate = model.pricing[gw.id];
    if (!rate) {
      comparisons.push({
        gateway_id: gw.id,
        gateway_name: gw.name,
        available: false,
        total_usd: null,
        savings_usd: null,
        savings_pct: null
      });
      continue;
    }

    const inputCost = inputM * rate.input;
    const outputCost = outputM * rate.output;
    const cacheCost = cacheReadM * rate.cache_read;
    const totalUsd = roundUsd(inputCost + outputCost + cacheCost);
    const savingsUsd = baselineTotal !== null ? roundUsd(baselineTotal - totalUsd) : 0;
    const savingsPct =
      baselineTotal && baselineTotal > 0
        ? Math.round(((baselineTotal - totalUsd) / baselineTotal) * 1000) / 10
        : 0;

    comparisons.push({
      gateway_id: gw.id,
      gateway_name: gw.name,
      available: true,
      input_usd: roundUsd(inputCost),
      output_usd: roundUsd(outputCost),
      cache_read_usd: roundUsd(cacheCost),
      total_usd: totalUsd,
      savings_usd: savingsUsd,
      savings_pct: savingsPct
    });
  }

  const availableOnly = comparisons
    .filter((c) => c.available)
    .sort((a, b) => a.total_usd - b.total_usd);

  return {
    model_id: model.id,
    model_name: model.name,
    workload: { inputM, outputM, cacheReadM },
    baseline_usd: baselineTotal,
    cheapest_gateway: availableOnly[0] ?? null,
    comparisons
  };
}

function parseCliArgs(argv) {
  const opts = { model: null, inputM: 20, outputM: 6, cacheReadM: 60, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--model" && argv[i + 1]) opts.model = argv[++i];
    else if (arg === "--input-m" && argv[i + 1]) opts.inputM = Number(argv[++i]);
    else if (arg === "--output-m" && argv[i + 1]) opts.outputM = Number(argv[++i]);
    else if (arg === "--cache-read-m" && argv[i + 1]) opts.cacheReadM = Number(argv[++i]);
    else if (arg === "--json") opts.json = true;
  }
  return opts;
}

function formatTable(results) {
  const lines = [];
  for (const res of results) {
    lines.push(
      `\n=== ${res.model_name} (Input: ${res.workload.inputM}M | Output: ${res.workload.outputM}M | Cache Read: ${res.workload.cacheReadM}M) ===`
    );
    lines.push("Gateway                     | Monthly USD | vs Official | Savings %");
    lines.push("----------------------------|-------------|-------------|----------");
    for (const c of res.comparisons) {
      if (!c.available) {
        lines.push(`${c.gateway_name.padEnd(27)} |         N/A |         N/A |       N/A`);
      } else {
        const total = `$${c.total_usd.toFixed(2)}`.padStart(11);
        const diff = (c.savings_usd >= 0 ? `-$${c.savings_usd.toFixed(2)}` : `+$${Math.abs(c.savings_usd).toFixed(2)}`).padStart(11);
        const pct = `${c.savings_pct.toFixed(1)}%`.padStart(9);
        lines.push(`${c.gateway_name.padEnd(27)} | ${total} | ${diff} | ${pct}`);
      }
    }
  }
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  const matrix = loadCostMatrix();
  const targetModels = opts.model ? [opts.model] : matrix.models.map((m) => m.id);
  const results = targetModels.map((id) =>
    calculateGatewaySpend(
      id,
      { inputM: opts.inputM, outputM: opts.outputM, cacheReadM: opts.cacheReadM },
      matrix
    )
  );

  if (opts.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    console.log(formatTable(results));
  }
}
