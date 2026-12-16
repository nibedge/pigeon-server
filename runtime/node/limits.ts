/** Exact fixed windows for a single independent runtime. At capacity fail closed. */
export class LocalRateLimiter {
  private readonly counters = new Map<string, { window: number; count: number }>();
  constructor(private readonly maximum: number, private readonly seconds = 60, private readonly clock = Date.now, private readonly capacity = 100_000) {}
  async limit({ key }: { key: string }): Promise<{ success: boolean }> {
    const window = Math.floor(this.clock() / (this.seconds * 1000));
    const prior = this.counters.get(key);
    if (prior?.window === window) {
      if (prior.count >= this.maximum) return { success: false };
      prior.count++; return { success: true };
    }
    if (this.counters.size >= this.capacity) {
      for (const [candidate, entry] of this.counters) if (entry.window < window) this.counters.delete(candidate);
      if (this.counters.size >= this.capacity && !prior) return { success: false };
    }
    this.counters.set(key, { window, count: 1 }); return { success: true };
  }
}
