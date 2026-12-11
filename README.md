# Awesome Frontier Coding Benchmarks (2026)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Models Benchmarked](https://img.shields.io/badge/Frontier%20Models-7%20Coding%20Tiers-emerald.svg)](benchmarks/token-cost-matrix.json)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-0%20(Node%20Stdlib)-brightgreen.svg)](package.json)
[![Circuit Breaker](https://img.shields.io/badge/Failover-429%20%2F%20529%20%2F%20Capacity-orange.svg)](patterns/dual-gateway-circuit-breaker.mjs)

Practical 2026 engineering benchmarks, reproducible calculators, and production failover primitives for teams running agentic coding workloads at scale:
1. **Multi-Gateway Token Billing Economics** across 7 frontier coding models (`Claude Opus 5.5`, `GPT-6.2-Sol`, `GPT-6.1-Sol`, `GPT-6 Astra`, `Gemini 4 Neon`, `Qwen 3.8 Max`, `GLM-5.4`).
2. **Dual-Gateway Circuit Breaker (`429` / `529` / `"Selected model is at capacity"`)** with exponential backoff, `HALF_OPEN` recovery, and strict `Authorization` / `x-api-key` log redaction.
3. **7B–671B GPU VRAM & Cloud ROI Calculator** modeling exact weights + GQA/MLA KV cache across `FP16`, `FP8`, `INT8`, and `INT4`.

> **Want interactive live comparisons without running Node scripts?**
> Explore the live token cost estimator, gateway latency telemetry, and VRAM planner on **[NorthDipper Live Calculator & Gateway Benchmarks](https://northdipper.ai/?utm_source=github&utm_medium=frontier_benchmarks)**.

---

## 1. 2026 Frontier Coding Token Cost Matrix (USD / 1M Tokens)

Reference pricing snapshot (`2026-12-11`) from [`benchmarks/token-cost-matrix.json`](benchmarks/token-cost-matrix.json). Rates show **Input / Output / Cache Read** per 1M tokens.

| Frontier Model | Context | Official Direct / OpenRouter | [DeRouter CCMAX](https://derouter.ai/?ref=FABLE6) | [Wokey AI](https://wokey.ai/r/API) | [Novita AI](https://novita.ai/?ref=n2i5nde&utm_source=affiliate) | Best Monthly Bill (20M In / 6M Out / 60M Cache) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Claude Opus 5.5** | 200K | `$15.00 / $75.00 / $1.50` | `$9.75 / $48.75 / $0.98` | `$10.50 / $52.50 / $1.05` | `—` | **`$546.30`** vs `$840.00` (**-35.0%**) |
| **GPT-6.2-Sol** | 256K | `$10.00 / $40.00 / $1.00` | `$6.80 / $27.20 / $0.68` | `$7.20 / $28.80 / $0.72` | `—` | **`$340.00`** vs `$500.00` (**-32.0%**) |
| **GPT-6.1-Sol** | 256K | `$5.00 / $20.00 / $0.50` | `$3.50 / $14.00 / $0.35` | `$3.75 / $15.00 / $0.38` | `—` | **`$175.00`** vs `$250.00` (**-30.0%**) |
| **GPT-6 Astra** | 128K | `$2.50 / $10.00 / $0.25` | `$1.80 / $7.20 / $0.18` | `$1.90 / $7.60 / $0.19` | `—` | **`$90.00`** vs `$125.00` (**-28.0%**) |
| **Gemini 4 Neon** | 1M | `$3.50 / $14.00 / $0.35` | `$2.45 / $9.80 / $0.25` | `$2.60 / $10.40 / $0.26` | `—` | **`$122.80`** vs `$175.00` (**-29.8%**) |
| **Qwen 3.8 Max** *(Open)* | 256K | `$1.60 / $6.40 / $0.16` | `$1.15 / $4.60 / $0.12` | `$1.20 / $4.80 / $0.12` | **`$0.95 / $3.80 / $0.10`** | **`$47.80`** vs `$80.00` (**-40.3%**) |
| **GLM-5.4** *(Open)* | 200K | `$1.20 / $4.80 / $0.12` | `$0.85 / $3.40 / $0.09` | `$0.90 / $3.60 / $0.09` | **`$0.72 / $2.88 / $0.07`** | **`$35.88`** vs `$60.00` (**-40.2%**) |

Run custom workloads locally:
```bash
npm run calc:spend -- --model claude-opus-5.5 --input-m 40 --output-m 12 --cache-read-m 180
npm run calc:spend -- --json
```

---

## 2. Dual-Gateway Circuit Breaker (`429` / `529` / Capacity Failover)

Long-running coding agents die silently when a single upstream gateway returns `HTTP 429`, `HTTP 529`, or an HTTP 200/503 JSON payload saying `"Selected model is at capacity"`.

[`patterns/dual-gateway-circuit-breaker.mjs`](patterns/dual-gateway-circuit-breaker.mjs) implements a zero-dependency finite-state failover router compatible with both OpenAI (`/v1/chat/completions`) and Anthropic (`/v1/messages`) payloads:

```mermaid
flowchart LR
    REQ["Agent Request"] --> CHECK{"Circuit State?"}
    CHECK -->|"CLOSED"| PRI["Primary Gateway"]
    CHECK -->|"OPEN (Cooldown Active)"| FB["Fallback Gateway"]
    CHECK -->|"HALF_OPEN (Cooldown Elapsed)"| PROBE["Single Primary Probe"]

    PRI -->|"2xx OK"| OK["Return Response (Reset Failures)"]
    PRI -->|"429 / 529 / Capacity"| BACKOFF["Exponential Backoff + Redact Headers"]
    BACKOFF -->|"Failures >= Threshold"| TRIP["Trip State -> OPEN"]
    TRIP --> FB
    BACKOFF -->|"Below Threshold"| FB

    PROBE -->|"2xx OK"| RECOVER["Recover State -> CLOSED"]
    PROBE -->|"429 / 529 / Capacity"| REOPEN["Re-Open Cooldown -> OPEN"]
    REOPEN --> FB
```

Security & operational guarantees verified in [`tests/run-all.mjs`](tests/run-all.mjs):
- **Zero secret leakage**: `sanitizeHeaders()` and `redactSecrets()` mask `Authorization`, `x-api-key`, `api-key`, `Bearer ...`, and `sk-...` tokens before any event reaches `auditLog`.
- **Non-retryable errors stay transparent**: `400 Bad Request` or `401 Unauthorized` are never silently masked by failover.
- **Deterministic testing**: Supports injected `nowFn`, `sleepFn`, and `fetchImpl` so full state-machine transitions run in `< 5 ms`.

---

## 3. 7B–671B LLM VRAM & Cloud GPU ROI Estimator

Should your team stay on metered APIs or spin up dedicated GPUs? [`scripts/vram-and-gpu-roi.mjs`](scripts/vram-and-gpu-roi.mjs) computes exact weight GiB, GQA/MLA KV cache GiB across context length and batch size, runtime fragmentation headroom, and minimum-cost cloud GPU topology.

Sample output at `32K` context × batch size `4` (`npm run calc:vram`):

| Model | Architecture | Quant | Weights (GiB) | KV Cache (GiB) | Total VRAM (GiB) | Best Cloud Topology | Est. Hourly | Est. Monthly (730h) |
| :--- | :--- | :---: | ---: | ---: | ---: | :--- | ---: | ---: |
| **7B** | Dense GQA | `INT4` | `3.59` | `8.00` | `12.12` | `1x RTX 4090 (24 GB)` | `$0.38` | `$277` |
| **32B** | Dense GQA | `INT4` | `16.65` | `16.00` | `35.14` | `2x RTX 4090 (24 GB)` | `$0.76` | `$555` |
| **70B** | Dense GQA | `INT4` | `36.16` | `20.00` | `61.23` | `1x A100 SXM (80 GB)` | `$1.45` | `$1,059` |
| **70B** | Dense GQA | `FP8` | `65.75` | `20.00` | `94.96` | `2x A100 SXM (80 GB)` | `$2.90` | `$2,117` |
| **405B** | Dense GQA | `INT4` | `207.45` | `31.50` | `263.85` | `4x A100 SXM (80 GB)` | `$5.80` | `$4,234` |
| **671B** | MoE + MLA | `INT4` | `343.70` | `4.29` | `382.36` | `8x A100 SXM (80 GB)` | `$11.60` | `$8,468` |
| **671B** | MoE + MLA | `FP8` | `624.92` | `4.29` | `691.70` | `16x L40S (48 GB)` | `$13.60` | `$9,928` |

Run custom configurations locally:
```bash
npm run calc:vram -- --model 671B --quant INT4 --context 131072 --batch 8
```

---

## 4. Quick Start & Deterministic Test Suite

Requires Node.js `>= 18` (zero npm dependencies).

```bash
git clone https://github.com/n9896027/awesome-frontier-coding-benchmarks.git
cd awesome-frontier-coding-benchmarks
npm test
```

---

## 5. Engineering Case Studies

- [Case Study 01: Single-File Deterministic State Machines & Zero-CDN Architecture](case-studies/single-file-deterministic-state-machine.md)
- [Case Study 02: Static WebGL2 & Rust WASM Bundle Compression](case-studies/zero-cdn-webgl2-wasm-bundle-optimization.md)
- [LLM-Ready Reference Index (`llms.txt`)](llms.txt)

---

## 6. Benchmarked Infrastructure & Developer Stack

- **[NorthDipper Live Calculator & Gateway Benchmarks](https://northdipper.ai/?utm_source=github&utm_medium=frontier_benchmarks)** — Interactive token billing matrix, failover planner, and GPU break-even dashboards.
- **[DeRouter CCMAX](https://derouter.ai/?ref=FABLE6)** — Primary high-concurrency coding relay pool with prompt-cache passthrough.
- **[Wokey AI](https://wokey.ai/r/API)** — Secondary multi-upstream fallback gateway for `429`/`529` resilience.
- **[Novita AI](https://novita.ai/?ref=n2i5nde&utm_source=affiliate)** — Low-cost serverless endpoints for open-weights coding models (`Qwen 3.8 Max`, `GLM-5.4`).
- **[Vast.ai](https://cloud.vast.ai/?ref_id=909075)** — On-demand RTX 4090, L40S, A100, H100, and H200 marketplace for self-hosted `7B–671B` clusters.
- **[Railway](https://railway.com?referralCode=zJiwm0)** — Instant deployment for dual-gateway proxy workers and telemetry collectors.
- **[Spaceship](https://www.spaceship.com)** — Clean DNS & domain management for custom gateway and benchmark endpoints.
- **[CleanNest](https://cleannest.si)** — Native macOS developer utility to safely reclaim tens of gigabytes of local LLM caches, Hugging Face blobs, Xcode DerivedData, and Docker layers.

---

## License

Released under the [MIT License](LICENSE).
