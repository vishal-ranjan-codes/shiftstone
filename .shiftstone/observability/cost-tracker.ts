/**
 * Cost tracker — appends one JSONL row per run to .loops/<name>/runs.jsonl.
 *
 * Headline metric (paper): cost per accepted change = spend / verified &
 * merged changes. When accepted_changes is 0 the CAC is reported as null —
 * a loop that burns budget without producing accepted work is visibly broken.
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnyTerminalState, LoopState } from '../harness/loop-runner/types.ts';

export interface TokenPricing {
  input_per_million_usd?: number;
  output_per_million_usd?: number;
  cache_read_multiplier?: number;
  cache_write_multiplier?: number;
}

export interface TokenUsageBreakdown {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
}

export const DEFAULT_TOKEN_PRICING: Required<TokenPricing> = {
  input_per_million_usd: 3.0,
  output_per_million_usd: 15.0,
  cache_read_multiplier: 0.1,
  cache_write_multiplier: 1.25,
};

/** Computes cache_read_tokens / (input_tokens + cache_read_tokens + cache_write_tokens). */
export function computeKvCacheHitRate(usage: TokenUsageBreakdown): number | null {
  const input = Number(usage.input_tokens ?? 0);
  const read = Number(usage.cache_read_tokens ?? 0);
  const write = Number(usage.cache_write_tokens ?? 0);
  const total = input + read + write;
  if (total <= 0) return null;
  return Number((read / total).toFixed(4));
}

/** Computes discounted effective USD cost using 0.10x cached-read and 1.25x cached-write defaults. */
export function computeEffectiveUsdCost(
  usage: TokenUsageBreakdown,
  pricing?: TokenPricing,
): number {
  const inputPerM = pricing?.input_per_million_usd ?? DEFAULT_TOKEN_PRICING.input_per_million_usd;
  const outputPerM = pricing?.output_per_million_usd ?? DEFAULT_TOKEN_PRICING.output_per_million_usd;
  const readMult = pricing?.cache_read_multiplier ?? DEFAULT_TOKEN_PRICING.cache_read_multiplier;
  const writeMult = pricing?.cache_write_multiplier ?? DEFAULT_TOKEN_PRICING.cache_write_multiplier;

  const inputCost = (Number(usage.input_tokens ?? 0) / 1_000_000) * inputPerM;
  const readCost = (Number(usage.cache_read_tokens ?? 0) / 1_000_000) * inputPerM * readMult;
  const writeCost = (Number(usage.cache_write_tokens ?? 0) / 1_000_000) * inputPerM * writeMult;
  const outputCost = (Number(usage.output_tokens ?? 0) / 1_000_000) * outputPerM;

  return Number((inputCost + readCost + writeCost + outputCost).toFixed(6));
}

export interface CostRow {
  timestamp: string;
  loop: string;
  run_id: string;
  terminal_state: AnyTerminalState;
  reason: string;
  attempts: number;
  tokens: number;
  dollars_usd: number;
  accepted_changes: number;
  cost_per_accepted_change_usd: number | null;
  /** Pack archetype attribution for the per-archetype CAC breakdown (task 5.2). */
  archetype?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  kv_cache_hit_rate?: number | null;
  effective_dollars_usd?: number;
  turns?: number;
  wall_clock_ms?: number;
}

export interface CostRecordEntry {
  terminal_state: AnyTerminalState;
  reason: string;
  state: LoopState;
  archetype?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  turns?: number;
  wall_clock_ms?: number;
  pricing?: TokenPricing;
}

export interface CostTrackerOpts {
  root?: string;
  loopsDir?: string;
}

export class CostTracker {
  loopName: string;
  file: string;
  root: string;
  private enabledCache?: boolean;

  constructor(loopName: string, opts?: CostTrackerOpts) {
    const root = opts?.root ?? process.cwd();
    const loopsDir = opts?.loopsDir ?? path.join(root, '.loops');
    this.loopName = loopName;
    this.root = root;
    this.file = path.join(loopsDir, loopName, 'runs.jsonl');
  }

  /**
   * Risk mitigation (blueprint §9.3): opt out via
   * `{"cost-tracker": {"enabled": false}}` in .shiftstone/context/cost-tracker.json.
   * Absent/unreadable config ⇒ enabled (tracking is the default).
   */
  async enabled(): Promise<boolean> {
    if (this.enabledCache !== undefined) return this.enabledCache;
    try {
      const raw = JSON.parse(await readFile(path.join(this.root, '.shiftstone', 'context', 'cost-tracker.json'), 'utf8'));
      const scoped = raw?.['cost-tracker'];
      const flag = scoped && typeof scoped === 'object' ? scoped['enabled'] : raw?.['enabled'];
      this.enabledCache = flag !== false;
    } catch {
      this.enabledCache = true;
    }
    return this.enabledCache;
  }

  row(entry: CostRecordEntry): CostRow {
    const { state } = entry;
    const accepted = state.accepted_changes;
    const hasBreakdown =
      entry.input_tokens !== undefined ||
      entry.output_tokens !== undefined ||
      entry.cache_read_tokens !== undefined ||
      entry.cache_write_tokens !== undefined;

    const effectiveDollars = hasBreakdown
      ? computeEffectiveUsdCost(entry, entry.pricing)
      : undefined;
    const hitRate = hasBreakdown ? computeKvCacheHitRate(entry) : undefined;
    const effectiveSpend =
      state.dollars_used > 0 ? state.dollars_used : (effectiveDollars ?? 0);

    const row: CostRow = {
      timestamp: new Date().toISOString(),
      loop: this.loopName,
      run_id: state.run_id,
      terminal_state: entry.terminal_state,
      reason: entry.reason,
      attempts: state.attempt,
      tokens: state.tokens_used,
      dollars_usd: state.dollars_used,
      accepted_changes: accepted,
      cost_per_accepted_change_usd:
        accepted > 0 && effectiveSpend > 0
          ? Number((effectiveSpend / accepted).toFixed(4))
          : null,
      archetype: entry.archetype,
    };

    if (entry.input_tokens !== undefined) row.input_tokens = entry.input_tokens;
    if (entry.output_tokens !== undefined) row.output_tokens = entry.output_tokens;
    if (entry.cache_read_tokens !== undefined) row.cache_read_tokens = entry.cache_read_tokens;
    if (entry.cache_write_tokens !== undefined) row.cache_write_tokens = entry.cache_write_tokens;
    if (hitRate !== undefined) row.kv_cache_hit_rate = hitRate;
    if (effectiveDollars !== undefined) row.effective_dollars_usd = effectiveDollars;
    if (entry.turns !== undefined) row.turns = entry.turns;
    if (entry.wall_clock_ms !== undefined) row.wall_clock_ms = entry.wall_clock_ms;

    return row;
  }

  async record(entry: CostRecordEntry): Promise<CostRow> {
    const row = this.row(entry);
    if (await this.enabled()) {
      await mkdir(path.dirname(this.file), { recursive: true });
      await appendFile(this.file, `${JSON.stringify(row)}\n`, 'utf8');
    }
    return row;
  }
}
