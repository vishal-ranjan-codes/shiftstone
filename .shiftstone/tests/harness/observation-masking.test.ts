import { describe, expect, it } from 'vitest';
import {
  maskOldObservations,
  type ObservationTurn,
} from '../../harness/loop-runner/context-synthesizer.js';

function makeTurn(turn: number, opts: Partial<ObservationTurn> = {}): ObservationTurn {
  const repeats = turn <= 8 ? 220 : 80;
  const payload = `Turn ${turn} verbose tool output payload: ` + 'abcdef0123456789 '.repeat(repeats);
  return {
    turn,
    tool: opts.tool ?? 'run_command',
    status: opts.status ?? 'passed',
    observation: opts.observation ?? payload,
    checkId: opts.checkId,
    ref: opts.ref ?? `logs/turn-${turn}.txt`,
  };
}

describe('Unit U10 — Hybrid Epoch-Boundary Observation Masking (REQ-10)', () => {
  it('TS-U10-01 (L1): mid-epoch turns 1-7 stay byte-identical; epoch boundary masks older turns with >=50% token reduction and structured placeholders', () => {
    const history: ObservationTurn[] = [];

    // Turns 1..7: strictly append-only (KV-cache safe)
    for (let t = 1; t <= 7; t++) {
      history.push(makeTurn(t));
      const beforeSnapshot = history.map((item) => item.observation);
      const res = maskOldObservations(history, { turnNumber: t });
      expect(res.triggered).toBe(false);
      expect(res.reason).toBe('mid_epoch_append_only');
      expect(res.maskedCount).toBe(0);
      expect(res.turns.map((item) => item.observation)).toEqual(beforeSnapshot);
    }

    // Turn 8 with keepLastN=6 masks turns 1..2 at epoch boundary
    history.push(makeTurn(8));
    const turn8Res = maskOldObservations(history, { turnNumber: 8, keepLastN: 6 });
    expect(turn8Res.triggered).toBe(true);
    expect(turn8Res.reason).toBe('epoch_boundary');
    expect(turn8Res.maskedCount).toBe(2);
    expect(turn8Res.turns[0].observation).toMatch(
      /^\[Observation omitted — turn 1 \| tool=run_command \| status=passed \| raw_chars=\d+ \| ref=logs\/turn-1\.txt\]$/
    );
    expect(turn8Res.turns[2].observation).toBe(history[2].observation);

    // Continue through turn 16 with default keepLastN=8 (masks turns 1..8 -> >=50% reduction)
    for (let t = 9; t <= 16; t++) {
      history.push(makeTurn(t));
    }
    const turn16Res = maskOldObservations(history, { turnNumber: 16 });
    expect(turn16Res.triggered).toBe(true);
    expect(turn16Res.keepLastN).toBe(8);
    expect(turn16Res.maskedCount).toBe(8);
    expect(turn16Res.reductionRatio).toBeGreaterThanOrEqual(0.5);

    for (let i = 0; i < 8; i++) {
      expect(turn16Res.turns[i].masked).toBe(true);
      expect(turn16Res.turns[i].observation).toContain(`[Observation omitted — turn ${i + 1} |`);
    }
    for (let i = 8; i < 16; i++) {
      expect(turn16Res.turns[i].masked).toBe(false);
      expect(turn16Res.turns[i].observation).toBe(history[i].observation);
    }
  });

  it('TS-U10-02 (L1): failing check at turn 2 stays pinned inline at turn 16 until a turn-14 passing check with same checkId clears it', () => {
    const unresolvedTrace: ObservationTurn[] = [];
    for (let t = 1; t <= 16; t++) {
      if (t === 2) {
        unresolvedTrace.push(
          makeTurn(t, {
            tool: 'vitest',
            status: 'failed',
            checkId: 'p3-unit-check',
            observation: 'FAIL: AssertionError expected true to be false\n' + 'stack frame\n'.repeat(20),
          })
        );
      } else {
        unresolvedTrace.push(makeTurn(t));
      }
    }

    const pinnedRes = maskOldObservations(unresolvedTrace, { turnNumber: 16 });
    expect(pinnedRes.triggered).toBe(true);
    expect(pinnedRes.pinnedCount).toBe(1);
    // Turn 2 (index 1) must stay unmasked inline
    expect(pinnedRes.turns[1].masked).toBe(false);
    expect(pinnedRes.turns[1].observation).toContain('FAIL: AssertionError');
    // Passing older turns (e.g. turn 1, turn 3) ARE masked
    expect(pinnedRes.turns[0].masked).toBe(true);
    expect(pinnedRes.turns[2].masked).toBe(true);

    // Now add a turn-14 passing check for the same checkId and re-evaluate at turn 16
    const resolvedTrace = unresolvedTrace.map((item) =>
      item.turn === 14
        ? makeTurn(14, {
            tool: 'vitest',
            status: 'passed',
            checkId: 'p3-unit-check',
            observation: 'PASS: p3-unit-check passed cleanly.',
          })
        : item
    );

    const clearedRes = maskOldObservations(resolvedTrace, { turnNumber: 16 });
    expect(clearedRes.pinnedCount).toBe(0);
    expect(clearedRes.turns[1].masked).toBe(true);
    expect(clearedRes.turns[1].observation).toMatch(
      /^\[Observation omitted — turn 2 \| tool=vitest \| status=failed \| raw_chars=\d+ \| ref=logs\/turn-2\.txt\]$/
    );
  });
});
