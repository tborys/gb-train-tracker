/** Measured numbers for the evidence file: attached to the test and appended to test-results/e2e/timings.jsonl. */
import { appendFileSync, mkdirSync } from 'node:fs';
import { test } from '@playwright/test';

/** the config's outputDir, which Playwright empties at the start of each run */
const DIR = 'test-results/e2e';

export function record(name: string, values: Record<string, number | string>): void {
  const info = test.info();
  info.annotations.push({ type: name, description: JSON.stringify(values) });
  mkdirSync(DIR, { recursive: true });
  appendFileSync(`${DIR}/timings.jsonl`, `${JSON.stringify({ name, project: info.project.name, at: new Date().toISOString(), ...values })}\n`);
}
