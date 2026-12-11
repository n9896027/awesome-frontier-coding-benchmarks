# Case Study 01: Single-File Deterministic State Machines & Zero-CDN Engineering

When shipping developer utilities, calculators, interactive benchmarks, or embedded browser simulations, heavy SPA toolchains routinely inflate a 12 KB logic problem into a 1.8 MB multi-chunk network waterfall.

## 1. The Architectural Cost of CDN & Bundler Sprawl

| Metric | Typical SPA + CDN Stack | Single-File Zero-CDN Architecture |
| :--- | :--- | :--- |
| First Meaningful Render (Cold) | 600–1,800 ms (3–12 network waves) | < 80 ms (1 document response) |
| Offline / Air-Gapped Reliability | Fails when third-party CDN blocks or times out | 100% deterministic offline execution |
| State Reproducibility | Scattered React hooks / async race conditions | Pure `(state, event) => nextState` log |
| Audit Surface | 400+ transitive npm packages | Zero runtime dependencies |

## 2. Deterministic State Machine Pattern

Keep every domain transition pure, synchronous, and serializable:

```js
export function stepState(state, event) {
  switch (event.type) {
    case "PRIMARY_SATURATED":
      return {
        ...state,
        failures: state.failures + 1,
        circuit: state.failures + 1 >= state.threshold ? "OPEN" : state.circuit,
        openedAt: state.failures + 1 >= state.threshold ? event.now : state.openedAt
      };
    case "COOLDOWN_ELAPSED":
      return state.circuit === "OPEN" && event.now - state.openedAt >= state.cooldownMs
        ? { ...state, circuit: "HALF_OPEN" }
        : state;
    case "PROBE_SUCCEEDED":
      return { ...state, failures: 0, circuit: "CLOSED" };
    default:
      return state;
  }
}
```

Key properties proven in production:
1. **Injected virtual clocks (`nowFn`)**: Cooldowns, backoff schedules, and timeout watchdogs run in `< 1 ms` inside CI tests without flaky `setTimeout` sleeps.
2. **Replayable bug reports**: Capturing the ordered `event[]` array reproduces any edge-case failure locally with 100% fidelity.
3. **Zero external runtime fonts or scripts**: System monospace/sans stacks plus inline SVG eliminate layout shift (CLS = 0) and third-party tracker leakage.
