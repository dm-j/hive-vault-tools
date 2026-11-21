// Fair scheduling of embedding work across tenants, at the granularity of single inputs.
// One input is embedded at a time (the CPU is the bottleneck); tenants take turns, so a tenant's 64-chunk indexing
// job cannot make another tenant's one-input query wait behind it.
export class SchedulerError extends Error {
  constructor(status, message, retryAfterS) { super(message); this.status = status; this.retryAfterS = retryAfterS; }
}

export class FairScheduler {
  constructor({ embed, maxQueuedPerTenant = 256, now = () => Date.now() }) {
    Object.assign(this, { embed, maxQueuedPerTenant, now });
    this.queues = new Map();   // tenant -> [{ job, index, text }]
    this.last = null;          // tenant served last (round-robin cursor)
    this.running = false;
    this.stats = new Map();    // tenant -> { requests, inputs, rejected, expired, failed }
  }

  #stat(t) { if (!this.stats.has(t)) this.stats.set(t, { requests: 0, inputs: 0, rejected: 0, expired: 0, failed: 0 }); return this.stats.get(t); }
  queued(tenant) { return this.queues.get(tenant)?.length ?? 0; }

  // -> Promise<vectors[]> in input order. Rejects with SchedulerError(429) if the tenant's queue is full, (503) if
  // the deadline passes before the work could be done.
  // `background: true` marks bulk work (the warm cache): within a tenant, inputs of interactive requests are always taken first, so a
  // query waits for at most the one input already being computed, never behind a queue of warm-up groups.
  submit(tenant, inputs, { deadlineMs, background = false } = {}) {
    const s = this.#stat(tenant);
    if (this.queued(tenant) + inputs.length > this.maxQueuedPerTenant) { s.rejected++; return Promise.reject(new SchedulerError(429, "too much queued work for this tenant", 10)); }
    s.requests++; s.inputs += inputs.length;
    return new Promise((resolve, reject) => {
      const job = { remaining: inputs.length, results: new Array(inputs.length), resolve, reject, deadline: deadlineMs ? this.now() + deadlineMs : null, done: false, tenant };
      if (!this.queues.has(tenant)) this.queues.set(tenant, []);
      const q = this.queues.get(tenant);
      inputs.forEach((text, index) => q.push({ job, index, text, background }));
      this.#pump();
    });
  }

  #nextTenant() {
    const tenants = [...this.queues.entries()].filter(([, q]) => q.length).map(([t]) => t);
    if (!tenants.length) return null;
    tenants.sort();
    const i = this.last === null ? -1 : tenants.findIndex((t) => t > this.last);
    return i === -1 ? tenants[0] : tenants[i];
  }

  async #pump() {
    if (this.running) return;
    this.running = true;
    try {
      for (let t = this.#nextTenant(); t !== null; t = this.#nextTenant()) {
        this.last = t;
        const q = this.queues.get(t);
        const at = q.findIndex((x) => !x.background);   // first interactive input, else the oldest background one
        const item = q.splice(at === -1 ? 0 : at, 1)[0];
        const { job } = item;
        if (job.done) continue;
        if (job.deadline && this.now() > job.deadline) { this.#fail(job, new SchedulerError(503, "deadline passed while queued", 5), "expired"); continue; }
        try {
          const [v] = await this.embed([item.text]);
          if (job.done) continue;
          job.results[item.index] = v;
          if (--job.remaining === 0) { job.done = true; job.resolve(job.results); }
        } catch (e) { this.#fail(job, e, "failed"); }
      }
    } finally { this.running = false; }
  }

  #fail(job, err, kind) {
    if (job.done) return;
    job.done = true;
    this.#stat(job.tenant)[kind]++;
    job.reject(err);
  }
}
