# Case Study 02: Static WebGL2 & Rust WASM Bundle Compression

Browser-native engineering tools—such as local PDF reconciliation engines, metadata scrubbers, and real-time GPU/token telemetry canvases—need desktop-class throughput while remaining under tight transfer budgets.

## 1. Rust-to-WASM Size Reduction Pipeline

Standard `wasm-pack` debug builds easily exceed 3–5 MB. Applying a four-stage release profile shrinks typical parsing/compute kernels by **65–82%**:

```toml
[profile.release]
opt-level = "z"      # Optimize aggressively for binary size
lto = true           # Whole-program link-time optimization
codegen-units = 1    # Single codegen unit enables full dead-code stripping
panic = "abort"      # Remove unwinding tables from WASM binary
strip = true         # Strip debug symbols
```

Post-compile optimization:
```bash
wasm-opt -Oz --enable-bulk-memory --strip-debug pkg/kernel_bg.wasm -o pkg/kernel_bg.wasm
brotli -q 11 pkg/kernel_bg.wasm
```

## 2. WebGL2 Zero-Allocation Frame Loop

When rendering interactive telemetry graphs or real-time 3D previews in pure static pages:
- **Pre-allocate typed arrays (`Float32Array`, `Uint16Array`) once at init**; never allocate objects or arrays inside `requestAnimationFrame`.
- **Upload via `gl.bufferSubData`** instead of reallocating vertex buffers per frame.
- **Cap `devicePixelRatio` to `Math.min(window.devicePixelRatio, 2)`** on high-DPI laptops and mobile GPUs to keep pixel fill rate within a 16.6 ms frame budget.
- **Isolate heavy WASM parsing inside a Web Worker** using `Transferable` `ArrayBuffer` ownership transfers (`postMessage(buf, [buf])`) so UI interactions maintain sub-50 ms INP even on 50-page documents.

## 3. Verification Checklist Before Shipping Static Bundles

1. Run a cold-cache load with third-party domains blocked—confirm zero console errors and zero external CDN fetches.
2. Measure peak JS heap + WASM linear memory on large inputs to prevent Safari/iOS tab reloads.
3. Verify deterministic SHA-256 outputs between native CLI runs and browser WASM builds on the same test fixtures.
