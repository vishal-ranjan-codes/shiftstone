import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  buildDashboard,
  classifyCacheHealth,
  computeRowKvCacheHitRate,
  readRuns,
  summarize,
  type RunRow,
} from '../../observability/cac-aggregator.ts';
import { computeEffectiveUsdCost, CostTracker } from '../../observability/cost-tracker.ts';

function legacyRow(partial: Partial<RunRow> & { loop: string }): RunRow {
  return {
    timestamp: '2026-12-01T10:00:00.000Z',
    run_id: `${partial.loop}-legacy`,
    terminal_state: 'success',
    reason: 'legacy run',
    attempts: 1,
    tokens: 10_000,
    dollars_usd: 0.5,
    accepted_changes: 1,
    cost_per_accepted_change_usd: 0.5,
    ...partial,
  };
}

describe('Unit U12 — KV-Cache Hit Rate & Velocity Observability (REQ-12)', () => {
  it('TS-U12-01 (L1): computes exact kv_cache_hit_rate, alert bands, discounted effective USD cost, avg turns, and median wall_clock_ms', async () => {
    expect(classifyCacheHealth(0.82)).toBe('healthy');
    expect(classifyCacheHealth(0.8)).toBe('healthy');
    expect(classifyCacheHealth(0.65)).toBe('warning');
    expect(classifyCacheHealth(0.6)).toBe('warning');
    expect(classifyCacheHealth(0.5)).toBe('warning');
    expect(classifyCacheHealth(0.42)).toBe('critical');
    expect(classifyCacheHealth(null)).toBe('unknown');

    // Discounted cost math: 100k input ($3/M), 800k cache read (0.10x = $0.30/M), 100k cache write (1.25x = $3.75/M), 10k output ($15/M)
    const effective = computeEffectiveUsdCost({
      input_tokens: 100_000,
      cache_read_tokens: 800_000,
      cache_write_tokens: 100_000,
      output_tokens: 10_000,
    });
    // 0.30 + 0.24 + 0.375 + 0.15 = 1.065
    expect(effective).toBeCloseTo(1.065, 4);

    // Hit rate: 800k / (100k + 800k + 100k) = 0.80
    expect(computeRowKvCacheHitRate({
      input_tokens: 100_000,
      cache_read_tokens: 800_000,
      cache_write_tokens: 100_000,
    })).toBe(0.8);

    const rows: RunRow[] = [
      legacyRow({ loop: 'plan-loop', timestamp: '2026-12-01T10:00:00.000Z' }),
      legacyRow({
        loop: 'plan-loop',
        run_id: 'r2',
        timestamp: '2026-12-02T10:00:00.000Z',
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 8000,
        cache_write_tokens: 1000,
        turns: 2,
        wall_clock_ms: 1200,
        dollars_usd: 0,
      }),
      legacyRow({
        loop: 'plan-loop',
        run_id: 'r3',
        timestamp: '2026-12-03T10:00:00.000Z',
        input_tokens: 2000,
        output_tokens: 300,
        cache_read_tokens: 7000,
        cache_write_tokens: 1000,
        turns: 4,
        wall_clock_ms: 3600,
        dollars_usd: 0,
      }),
      legacyRow({
        loop: 'plan-loop',
        run_id: 'r4',
        timestamp: '2026-12-04T10:00:00.000Z',
        input_tokens: 1000,
        output_tokens: 100,
        cache_read_tokens: 9000,
        cache_write_tokens: 0,
        turns: 6,
        wall_clock_ms: 2000,
        dollars_usd: 0,
      }),
    ];

    const summary = summarize(rows);
    // Total across cached rows: read = 8000+7000+9000 = 24000; denom = (1000+8000+1000)+(2000+7000+1000)+(1000+9000+0) = 30000 => 0.80
    expect(summary.totals.kv_cache_hit_rate).toBe(0.8);
    expect(summary.totals.cache_health).toBe('healthy');
    expect(summary.totals.avg_turns).toBe(4); // (2 + 4 + 6) / 3
    expect(summary.totals.median_wall_clock_ms).toBe(2000); // median of [1200, 2000, 3600]
    expect(summary.totals.effective_dollars_usd).toBeGreaterThan(0.5);
  });

  it('TS-U12-02 (L1): status-dashboard.js outputs CAC + KV-cache band cleanly on mixed legacy and new telemetry logs', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dash-kv-'));
    await mkdir(path.join(root, '.loops', 'sample-loop'), { recursive: true });
    const lines = [
      JSON.stringify(legacyRow({ loop: 'sample-loop', run_id: 'legacy-1' })),
      JSON.stringify(
        legacyRow({
          loop: 'sample-loop',
          run_id: 'cached-1',
          input_tokens: 4000,
          output_tokens: 500,
          cache_read_tokens: 6000,
          cache_write_tokens: 0,
          turns: 3,
          wall_clock_ms: 1500,
        })
      ),
    ];
    await writeFile(path.join(root, '.loops', 'sample-loop', 'runs.jsonl'), lines.join('\n') + '\n', 'utf8');

    const rows = await readRuns(root);
    expect(rows).toHaveLength(2);
    const dash = await buildDashboard(root);
    expect(dash).toContain('# Loop Health Dashboard');
    expect(dash).toContain('Velocity & KV-Cache');
    expect(dash).toContain('60.0%');
    expect(dash).toContain('warning');
    expect(dash).toContain('1500 ms');

    // Also run status-dashboard.js CLI directly
    const cliOut = execFileSync(process.execPath, ['.shiftstone/scripts/status-dashboard.js', root], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..'),
      encoding: 'utf8',
    });
    expect(cliOut).toContain('Velocity & KV-Cache');
    expect(cliOut).toContain('60.0%');

    // Verify CostTracker records new fields when supplied
    const tracker = new CostTracker('sample-loop', { root });
    const recorded = await tracker.record({
      terminal_state: 'success',
      reason: 'done',
      state: {
        loop: 'sample-loop',
        run_id: 'run-new',
        attempt: 2,
        success_streak: 1,
        tokens_used: 10000,
        dollars_used: 0,
        started_at: '2026-12-08T00:00:00Z',
        updated_at: '2026-12-08T00:00:02Z',
        yardstick: 1,
        last_yardstick_delta: 0,
        barren_turns: 0,
        addressed: [],
        waived: [],
        accepted_changes: 1,
        red_green: { required: false, proven: false, baseline: 'unknown', current: 'unknown' },
        notes: [],
        scratch: {},
      },
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_tokens: 9000,
      cache_write_tokens: 0,
      turns: 2,
      wall_clock_ms: 2000,
    });
    expect(recorded.kv_cache_hit_rate).toBe(0.9);
    expect(recorded.effective_dollars_usd).toBeGreaterThan(0);
    expect(recorded.turns).toBe(2);
    expect(recorded.wall_clock_ms).toBe(2000);
  });
});
