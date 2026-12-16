import type { Env } from "../../src/types";
const JOBS = [{ cron: "*/5 * * * *", offset: 0 }, { cron: "2-59/5 * * * *", offset: 2 * 60_000 }] as const;
const PERIOD = 5 * 60_000;
interface Worker { scheduled(event: ScheduledController, env: Env, context: ExecutionContext): Promise<void> }

/** Uses scheduled slots, does not overlap a job or replay expired reminder slots. */
export class Scheduler {
  private timer?: ReturnType<typeof setInterval>;
  private readonly running = new Map<string, Promise<void>>();
  private readonly completed = new Map<string, number>();
  constructor(private readonly worker: Worker, private readonly env: Env, private readonly onError: (kind: string) => void, private readonly clock = Date.now) {}
  async tick(): Promise<void> {
    const now = this.clock();
    for (const job of JOBS) {
      const slot = Math.floor((now - job.offset) / PERIOD) * PERIOD + job.offset;
      if (this.running.has(job.cron) || (this.completed.get(job.cron) ?? 0) >= slot) continue;
      // Mark before launch so failures do not spin every second; next slot retries naturally.
      this.completed.set(job.cron, slot);
      const task = (async () => {
        const pending: Promise<unknown>[] = [];
        const context = { waitUntil(promise: Promise<unknown>) { pending.push(Promise.resolve(promise)); }, passThroughOnException() {} } as ExecutionContext;
        try { await this.worker.scheduled({ cron: job.cron, scheduledTime: slot, noRetry() {} } as ScheduledController, this.env, context); await Promise.all(pending); }
        catch { this.onError(job.cron); }
      })();
      this.running.set(job.cron, task);
      void task.finally(() => this.running.delete(job.cron));
    }
  }
  start(): void { if (this.timer) return; void this.tick(); this.timer = setInterval(() => { void this.tick(); }, 1000); this.timer.unref(); }
  async stop(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = undefined; await Promise.all(this.running.values()); }
}
