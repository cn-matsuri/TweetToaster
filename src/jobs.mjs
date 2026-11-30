import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export class MemoryJobQueue {
  constructor({ maxJobs = 500, maxActive = 50, maxPerOwner = 0, ttlMs = 60 * 60 * 1000, jobTimeoutMs = 45_000 } = {}) {
    for (const [name, value] of Object.entries({ maxJobs, maxActive, ttlMs, jobTimeoutMs })) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new RangeError(`${name} must be a positive 32-bit integer`);
      }
    }
    if (!Number.isSafeInteger(maxPerOwner) || maxPerOwner < 0) {
      throw new RangeError("maxPerOwner must be a non-negative integer");
    }
    this.jobs = new Map();
    // Admission tracks actual unsettled work, independently of public results.
    this.active = new Map();
    // Unsettled work per submitting client, so one client cannot fill the queue.
    this.owners = new Map();
    this.maxJobs = maxJobs;
    this.maxActive = maxActive;
    this.maxPerOwner = maxPerOwner;
    this.ttlMs = ttlMs;
    this.jobTimeoutMs = jobTimeoutMs;
    this.closed = false;
  }

  /**
   * `owner` identifies the submitting client for the per-client limit.
   * `onSettle` runs exactly once when the admitted work has really finished,
   * whether or not the worker was ever started; it does not run if admission
   * itself is refused.
   */
  add(worker, { owner = null, onSettle } = {}) {
    if (this.closed) throw jobError("服务器正在关闭，请稍后重试", "QUEUE_CLOSED");
    if (typeof worker !== "function") throw new TypeError("worker must be a function");
    if (this.active.size >= Math.min(this.maxActive, this.maxJobs)) {
      throw jobError("任务队列已满，请稍后重试", "QUEUE_FULL");
    }
    if (owner !== null && this.maxPerOwner > 0 && (this.owners.get(owner) || 0) >= this.maxPerOwner) {
      throw jobError("你还有任务正在处理，请等它们完成后再提交", "TOO_MANY_JOBS", 429);
    }
    this.prune(this.maxJobs - 1);
    const id = randomUUID();
    const job = { id, state: "PENDING", result: null, error: null, createdAt: Date.now() };
    const deadlineAt = performance.now() + this.jobTimeoutMs;
    const controller = new AbortController();
    let settled;
    const done = new Promise((resolve) => { settled = resolve; });
    let announce;
    const terminal = new Promise((resolve) => { announce = resolve; });
    const cancel = (error) => {
      this.fail(job, error);
      controller.abort(error);
    };
    const checkDeadline = () => {
      if (!controller.signal.aborted && performance.now() >= deadlineAt) {
        cancel(jobError("任务处理超时，请稍后重试", "JOB_TIMEOUT"));
      }
      controller.signal.throwIfAborted();
    };
    const timer = setTimeout(() => cancel(jobError("任务处理超时，请稍后重试", "JOB_TIMEOUT")), this.jobTimeoutMs);
    timer.unref?.();
    this.active.set(id, { cancel, done, terminal, announce });
    if (owner !== null) this.owners.set(owner, (this.owners.get(owner) || 0) + 1);
    this.jobs.set(id, job);
    queueMicrotask(async () => {
      try {
        checkDeadline();
        job.state = "STARTED";
        const result = await worker({ signal: controller.signal });
        checkDeadline();
        job.result = result;
        job.state = "SUCCESS";
        job.finishedAt = Date.now();
        announce();
      } catch (error) {
        this.fail(job, error);
      } finally {
        clearTimeout(timer);
        // A timeout is NOT completion: only the worker's resource cleanup can
        // release this slot. An uncooperative worker therefore fails closed.
        this.active.delete(id);
        if (owner !== null) {
          const remaining = (this.owners.get(owner) || 1) - 1;
          if (remaining > 0) this.owners.set(owner, remaining);
          else this.owners.delete(owner);
        }
        try {
          onSettle?.();
        } catch (error) {
          console.error(error);
        }
        this.prune();
        settled();
      }
    });
    return id;
  }

  fail(job, error) {
    if (job.state === "SUCCESS" || job.state === "FAILURE") return;
    job.error = error?.message || "任务失败";
    job.code = error?.code || "JOB_FAILED";
    job.result = job.error;
    job.state = "FAILURE";
    job.finishedAt = Date.now();
    this.active.get(job.id)?.announce();
  }

  get(id) {
    this.prune();
    const error = "任务不存在或结果已过期，请重新提交";
    return this.jobs.get(id) || { id, state: "FAILURE", result: error, error, code: "JOB_NOT_FOUND" };
  }

  /**
   * Resolves as soon as the job has a public result, or after `timeoutMs`.
   * Unknown and finished jobs resolve at once, so a poller can always follow
   * this with get().
   */
  wait(id, timeoutMs, { signal } = {}) {
    const entry = this.active.get(id);
    const state = this.jobs.get(id)?.state;
    if (!entry || state === "SUCCESS" || state === "FAILURE" || !(timeoutMs > 0) || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", finish, { once: true });
      entry.terminal.then(finish);
    });
  }

  prune(limit = this.maxJobs) {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, job] of this.jobs) {
      if (!this.active.has(id) && (job.finishedAt <= cutoff || this.jobs.size > limit)) this.jobs.delete(id);
    }
  }

  close() {
    this.closed = true;
    const active = [...this.active.values()];
    for (const entry of active) entry.cancel(jobError("服务器正在关闭，请重新提交任务", "QUEUE_CLOSED"));
    return Promise.all(active.map((entry) => entry.done));
  }
}

function jobError(message, code, status = 503) {
  return Object.assign(new Error(message), { status, code });
}
