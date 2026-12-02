/** Counters reported every minute and mirrored into worker_heartbeat.stats. */
export class Metrics {
  private c = new Map<string, number>();
  inc(key: string, n = 1): void {
    this.c.set(key, (this.c.get(key) ?? 0) + n);
  }
  get(key: string): number {
    return this.c.get(key) ?? 0;
  }
  snapshot(): Record<string, number> {
    return Object.fromEntries([...this.c.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }
}
