/** Per-topic, per-minute message counters (M1-AC3 evidence). */
export class TopicCounters {
  private current = new Map<string, number>();
  private totals = new Map<string, number>();
  private minuteStart: number;
  private readonly topics: readonly string[];

  constructor(topics: readonly string[], now: number) {
    this.topics = topics;
    this.minuteStart = Math.floor(now / 60_000) * 60_000;
  }

  inc(topic: string, n = 1): void {
    this.current.set(topic, (this.current.get(topic) ?? 0) + n);
    this.totals.set(topic, (this.totals.get(topic) ?? 0) + n);
  }

  /** If a minute boundary has passed, return the completed minute's counts (zeros included). */
  roll(now: number): { minute: string; counts: Record<string, number> } | null {
    const m = Math.floor(now / 60_000) * 60_000;
    if (m <= this.minuteStart) return null;
    const counts: Record<string, number> = {};
    for (const t of this.topics) counts[t] = this.current.get(t) ?? 0;
    for (const [t, n] of this.current) if (!(t in counts)) counts[t] = n;
    const minute = new Date(this.minuteStart).toISOString().slice(0, 16) + 'Z';
    this.current.clear();
    this.minuteStart = m;
    return { minute, counts };
  }

  total(): Record<string, number> {
    return Object.fromEntries(this.totals);
  }
}
