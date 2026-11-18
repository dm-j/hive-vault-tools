// Circuit breaker with exponential backoff. States: closed -> open -> half-open (one probe) -> closed.
export class CircuitBreaker {
  constructor({ failureThreshold = 3, openMs = 30_000, maxOpenMs = 600_000, now = () => Date.now() } = {}) {
    Object.assign(this, { failureThreshold, openMs, maxOpenMs, now });
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.trips = 0;            // consecutive trips without a success (drives backoff)
    this.totalTrips = 0;
    this.openedAt = null;
    this.currentOpenMs = openMs;
    this.probing = false;
    this.lastError = null;
    this.lastSuccessAt = null;
  }

  // May a call to the protected backend be attempted right now?
  allow() {
    if (this.state === "closed") return true;
    if (this.state === "open") {
      if (this.now() - this.openedAt < this.currentOpenMs) return false;
      this.state = "half-open";
    }
    if (this.state === "half-open") {
      if (this.probing) return false; // exactly one probe at a time
      this.probing = true;
      return true;
    }
    return false;
  }

  success() {
    this.state = "closed";
    this.consecutiveFailures = 0;
    this.trips = 0;
    this.currentOpenMs = this.openMs;
    this.probing = false;
    this.openedAt = null;
    this.lastSuccessAt = this.now();
  }

  failure(err) {
    this.lastError = String(err?.message ?? err).slice(0, 200); // never include request/response bodies
    this.probing = false;
    if (this.state === "half-open") return this.#trip();
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= this.failureThreshold) this.#trip();
  }

  // Force open (for example: the remote serves an incompatible model). Stays open for maxOpenMs per trip.
  trip(reason) { this.lastError = reason; this.#trip(this.maxOpenMs); }

  #trip(ms) {
    this.state = "open";
    this.openedAt = this.now();
    this.trips++;
    this.totalTrips++;
    this.currentOpenMs = ms ?? Math.min(this.openMs * 2 ** (this.trips - 1), this.maxOpenMs);
    this.consecutiveFailures = 0;
  }

  retryAfterMs() {
    return this.state === "open" ? Math.max(0, this.currentOpenMs - (this.now() - this.openedAt)) : 0;
  }

  snapshot() {
    return {
      state: this.state, consecutiveFailures: this.consecutiveFailures, totalTrips: this.totalTrips,
      retryAfterMs: this.retryAfterMs(), lastError: this.lastError, lastSuccessAt: this.lastSuccessAt,
    };
  }
}
