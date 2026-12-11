/**
 * Production-grade, zero-dependency Dual-Gateway Circuit Breaker for
 * OpenAI-compatible and Anthropic-compatible LLM APIs.
 *
 * Features:
 * - Detects HTTP 429, 529, 502/503/504 and capacity errors such as
 *   "Selected model is at capacity", "overloaded_error", and "rate_limit_exceeded".
 * - CLOSED -> OPEN -> HALF_OPEN -> CLOSED finite-state transitions with exponential backoff.
 * - Strict header and body redaction so Authorization / x-api-key secrets never leak to logs.
 */

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "proxy-authorization",
  "cookie",
  "set-cookie"
]);

const CAPACITY_PATTERNS = [
  /selected model is at capacity/i,
  /model is currently overloaded/i,
  /overloaded_error/i,
  /rate_limit_exceeded/i,
  /too many requests/i,
  /temporarily at capacity/i
];

export const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504, 529]);

/**
 * Redact secret tokens from arbitrary strings before logging or telemetry emission.
 */
export function redactSecrets(input) {
  return String(input ?? "")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[REDACTED_KEY]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{12,})\b/g, "[REDACTED_TOKEN]");
}

/**
 * Clone a headers map/object with all sensitive auth headers strictly masked.
 */
export function sanitizeHeaders(headers = {}) {
  const clean = {};
  const entries =
    headers instanceof Headers ? Array.from(headers.entries()) : Object.entries(headers || {});
  for (const [key, val] of entries) {
    if (SENSITIVE_HEADER_KEYS.has(String(key).toLowerCase())) {
      clean[key] = "[REDACTED]";
    } else {
      clean[key] = redactSecrets(val);
    }
  }
  return clean;
}

/**
 * Determine whether an HTTP response signals upstream rate-limit or capacity saturation.
 */
export function isCapacityOrRateLimitSignal(status, bodyText = "") {
  if (RETRYABLE_STATUS_CODES.has(status)) {
    return true;
  }
  const text = String(bodyText ?? "");
  return CAPACITY_PATTERNS.some((re) => re.test(text));
}

export class DualGatewayCircuitBreaker {
  /**
   * @param {object} config
   * @param {{ name: string, baseUrl: string, headers?: Record<string,string> }} config.primary
   * @param {{ name: string, baseUrl: string, headers?: Record<string,string> }} config.fallback
   * @param {number} [config.failureThreshold=2] Consecutive primary failures before tripping OPEN
   * @param {number} [config.cooldownMs=30000] Cooldown before HALF_OPEN probe
   * @param {number} [config.halfOpenSuccessThreshold=1] Probe successes to close circuit
   * @param {number} [config.baseBackoffMs=250] Initial exponential backoff delay before failover
   * @param {number} [config.maxBackoffMs=4000] Cap on exponential backoff delay
   * @param {typeof fetch} [config.fetchImpl=globalThis.fetch]
   * @param {() => number} [config.nowFn=Date.now]
   * @param {(ms: number) => Promise<void>} [config.sleepFn]
   */
  constructor(config) {
    if (!config?.primary?.baseUrl || !config?.fallback?.baseUrl) {
      throw new Error("Both primary and fallback gateways with baseUrl are required.");
    }
    this.primary = config.primary;
    this.fallback = config.fallback;
    this.failureThreshold = config.failureThreshold ?? 2;
    this.cooldownMs = config.cooldownMs ?? 30_000;
    this.halfOpenSuccessThreshold = config.halfOpenSuccessThreshold ?? 1;
    this.baseBackoffMs = config.baseBackoffMs ?? 250;
    this.maxBackoffMs = config.maxBackoffMs ?? 4_000;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.sleepFn =
      config.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    this.state = "CLOSED"; // CLOSED | OPEN | HALF_OPEN
    this.consecutiveFailures = 0;
    this.halfOpenSuccesses = 0;
    this.openedAt = 0;
    this.auditLog = [];
  }

  getState() {
    if (this.state === "OPEN" && this.nowFn() - this.openedAt >= this.cooldownMs) {
      this.state = "HALF_OPEN";
      this.halfOpenSuccesses = 0;
      this._recordEvent("STATE_TRANSITION", { from: "OPEN", to: "HALF_OPEN" });
    }
    return this.state;
  }

  computeBackoffMs(attemptIndex) {
    const exp = this.baseBackoffMs * 2 ** Math.max(0, attemptIndex);
    return Math.min(this.maxBackoffMs, exp);
  }

  _recordEvent(type, details = {}) {
    this.auditLog.push({
      ts: this.nowFn(),
      type,
      state: this.state,
      ...details
    });
  }

  _recordPrimaryFailure(reason, status, headers) {
    this.consecutiveFailures += 1;
    this._recordEvent("PRIMARY_FAILURE", {
      gateway: this.primary.name,
      status,
      reason: redactSecrets(reason),
      consecutiveFailures: this.consecutiveFailures,
      requestHeaders: sanitizeHeaders(headers)
    });

    if (this.state === "HALF_OPEN" || this.consecutiveFailures >= this.failureThreshold) {
      const prev = this.state;
      this.state = "OPEN";
      this.openedAt = this.nowFn();
      this.halfOpenSuccesses = 0;
      this._recordEvent("CIRCUIT_OPENED", { from: prev, to: "OPEN", cooldownMs: this.cooldownMs });
    }
  }

  _recordPrimarySuccess() {
    if (this.state === "HALF_OPEN") {
      this.halfOpenSuccesses += 1;
      if (this.halfOpenSuccesses >= this.halfOpenSuccessThreshold) {
        this.state = "CLOSED";
        this.consecutiveFailures = 0;
        this.halfOpenSuccesses = 0;
        this._recordEvent("CIRCUIT_RECOVERED", { from: "HALF_OPEN", to: "CLOSED" });
      }
    } else {
      this.consecutiveFailures = 0;
    }
  }

  async _invokeGateway(gateway, endpointPath, init = {}) {
    const url = `${gateway.baseUrl.replace(/\/+$/, "")}/${endpointPath.replace(/^\/+/, "")}`;
    const mergedHeaders = {
      "Content-Type": "application/json",
      ...(gateway.headers || {}),
      ...(init.headers || {})
    };

    const response = await this.fetchImpl(url, {
      ...init,
      headers: mergedHeaders
    });
    const bodyText = await response.text();
    return { response, bodyText, mergedHeaders, url };
  }

  /**
   * Execute an OpenAI (/v1/chat/completions) or Anthropic (/v1/messages) call
   * with automatic failover on 429 / 529 / capacity saturation.
   */
  async request(endpointPath, init = {}) {
    const currentState = this.getState();

    // Fast-path: when circuit is OPEN and still inside cooldown, route directly to fallback.
    if (currentState === "OPEN") {
      this._recordEvent("SHORT_CIRCUIT_FALLBACK", {
        gateway: this.fallback.name,
        endpoint: endpointPath
      });
      const fb = await this._invokeGateway(this.fallback, endpointPath, init);
      return {
        gatewayUsed: this.fallback.name,
        failoverTriggered: true,
        circuitState: this.state,
        status: fb.response.status,
        bodyText: fb.bodyText
      };
    }

    // CLOSED or HALF_OPEN: attempt primary gateway first.
    let primaryResult;
    try {
      primaryResult = await this._invokeGateway(this.primary, endpointPath, init);
    } catch (networkErr) {
      const safeMsg = redactSecrets(networkErr?.message || String(networkErr));
      this._recordPrimaryFailure(`NetworkError: ${safeMsg}`, 0, {
        ...(this.primary.headers || {}),
        ...(init.headers || {})
      });
      const delay = this.computeBackoffMs(this.consecutiveFailures - 1);
      await this.sleepFn(delay);
      const fb = await this._invokeGateway(this.fallback, endpointPath, init);
      return {
        gatewayUsed: this.fallback.name,
        failoverTriggered: true,
        circuitState: this.state,
        status: fb.response.status,
        bodyText: fb.bodyText
      };
    }

    const saturated = isCapacityOrRateLimitSignal(
      primaryResult.response.status,
      primaryResult.bodyText
    );

    if (!saturated && primaryResult.response.status >= 200 && primaryResult.response.status < 300) {
      this._recordPrimarySuccess();
      return {
        gatewayUsed: this.primary.name,
        failoverTriggered: false,
        circuitState: this.state,
        status: primaryResult.response.status,
        bodyText: primaryResult.bodyText
      };
    }

    if (saturated) {
      this._recordPrimaryFailure(
        primaryResult.bodyText.slice(0, 200),
        primaryResult.response.status,
        primaryResult.mergedHeaders
      );
      const delay = this.computeBackoffMs(this.consecutiveFailures - 1);
      await this.sleepFn(delay);

      const fb = await this._invokeGateway(this.fallback, endpointPath, init);
      return {
        gatewayUsed: this.fallback.name,
        failoverTriggered: true,
        circuitState: this.state,
        status: fb.response.status,
        bodyText: fb.bodyText
      };
    }

    // Non-retryable client error (e.g. 400 Bad Request, 401 Invalid Key): do not mask behind failover.
    return {
      gatewayUsed: this.primary.name,
      failoverTriggered: false,
      circuitState: this.state,
      status: primaryResult.response.status,
      bodyText: primaryResult.bodyText
    };
  }
}
