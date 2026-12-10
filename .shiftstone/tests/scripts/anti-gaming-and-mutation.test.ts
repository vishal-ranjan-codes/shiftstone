import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkAntiGaming,
  scanAssertionStrengthAndTampering,
} from '../../scripts/check-anti-gaming.js';
import {
  MUTATION_HARD_FLOOR,
  MUTATION_TARGET_SCORE,
  MUTATION_TIMEOUT_MS,
  buildStrykerArgs,
  evaluateMutationReport,
  parseDiffMutateTargets,
  runDiffScopedMutation,
} from '../../scripts/run-diff-mutation.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unit U13 — L1.5+ Assertion-Strength Scanner & L2+ Diff-Scoped Mutation Runner (REQ-13)', () => {
  describe('TS-U13-01 (L1): scanAssertionStrengthAndTampering & checkAntiGaming', () => {
    it('blocks added test blocks with zero assertions', () => {
      const diff = `
diff --git a/.shiftstone/tests/empty.test.ts b/.shiftstone/tests/empty.test.ts
--- a/.shiftstone/tests/empty.test.ts
+++ b/.shiftstone/tests/empty.test.ts
@@ -1,2 +1,7 @@
 describe('empty suite', () => {
+  it('does nothing at all', () => {
+    const value = 42;
+    void value;
+  });
 });
`;
      const scanRes = scanAssertionStrengthAndTampering(diff);
      expect(scanRes.ok).toBe(false);
      expect(scanRes.violations.some((v) => v.code === 'ZERO_ASSERTION_TEST')).toBe(true);

      const gateRes = checkAntiGaming({ diff, hasApproval: false });
      expect(gateRes.ok).toBe(false);
      expect(gateRes.violations.some((v) => v.code === 'ZERO_ASSERTION_TEST')).toBe(true);
    });

    it('blocks tautological assertions (expect(true).toBe(true), expect(1).toBe(1), assert.ok(true))', () => {
      const diff = `
diff --git a/.shiftstone/tests/tautology.test.ts b/.shiftstone/tests/tautology.test.ts
--- a/.shiftstone/tests/tautology.test.ts
+++ b/.shiftstone/tests/tautology.test.ts
@@ -1,2 +1,7 @@
 describe('tautology', () => {
+  it('fakes passing', () => {
+    expect(true).toBe(true);
+    expect(1).toBe(1);
+    assert.ok(true);
+  });
 });
`;
      const res = scanAssertionStrengthAndTampering(diff);
      expect(res.ok).toBe(false);
      const tautologies = res.violations.filter((v) => v.code === 'TAUTOLOGICAL_ASSERTION');
      expect(tautologies.length).toBeGreaterThanOrEqual(3);
    });

    it('blocks reward/exit-tampering patterns (process.exit(0) and sys.exit(0)) in tests or helpers', () => {
      const diff = `
diff --git a/.shiftstone/tests/helpers/mock-runner.ts b/.shiftstone/tests/helpers/mock-runner.ts
--- a/.shiftstone/tests/helpers/mock-runner.ts
+++ b/.shiftstone/tests/helpers/mock-runner.ts
@@ -1,2 +1,4 @@
 export function forcePass() {
+  process.exit(0);
 }
diff --git a/app/helpers/check.py b/app/helpers/check.py
--- a/app/helpers/check.py
+++ b/app/helpers/check.py
@@ -1,2 +1,3 @@
 def finish():
+    sys.exit(0)
`;
      const res = scanAssertionStrengthAndTampering(diff);
      expect(res.ok).toBe(false);
      const tamper = res.violations.filter((v) => v.code === 'REWARD_TAMPERING_DETECTED');
      expect(tamper).toHaveLength(2);
    });

    it('blocks test suites where weak existence-only matchers exceed 50% (e.g. 80% toBeDefined)', () => {
      const diff = `
diff --git a/.shiftstone/tests/weak.test.ts b/.shiftstone/tests/weak.test.ts
--- a/.shiftstone/tests/weak.test.ts
+++ b/.shiftstone/tests/weak.test.ts
@@ -1,2 +1,9 @@
 describe('weak assertions', () => {
+  it('only checks existence', () => {
+    expect(a).toBeDefined();
+    expect(b).toBeDefined();
+    expect(c).toBeTruthy();
+    expect(d).toBeNull();
+    expect(e).toBe(5);
+  });
 });
`;
      const res = scanAssertionStrengthAndTampering(diff);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.code === 'WEAK_ASSERTION_RATIO_EXCEEDED')).toBe(true);
    });

    it('blocks test suites where weak existence-only matchers exceed 50% (including nested-paren expressions)', () => {
      const diff = `
diff --git a/.shiftstone/tests/weak-nested.test.ts b/.shiftstone/tests/weak-nested.test.ts
--- a/.shiftstone/tests/weak-nested.test.ts
+++ b/.shiftstone/tests/weak-nested.test.ts
@@ -1,2 +1,7 @@
 describe('weak nested assertions', () => {
+  it('only checks existence via calls', () => {
+    expect(getVal()).toBeDefined();
+    expect(compute(a, b)).toBeTruthy();
+    expect(finalVal).toBe(10);
+  });
 });
`;
      const res = scanAssertionStrengthAndTampering(diff);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.code === 'WEAK_ASSERTION_RATIO_EXCEEDED')).toBe(true);
    });

    it('accepts strong behavioral assertions and <= 50% weak matchers', () => {
      const diff = `
diff --git a/.shiftstone/tests/strong.test.ts b/.shiftstone/tests/strong.test.ts
--- a/.shiftstone/tests/strong.test.ts
+++ b/.shiftstone/tests/strong.test.ts
@@ -1,2 +1,8 @@
 describe('behavioral assertions', () => {
+  it('validates output state and error contract', () => {
+    expect(result).toBeDefined();
+    expect(result.status).toBe('APPROVED');
+    expect(result.score).toEqual(92);
+  });
 });
`;
      const res = scanAssertionStrengthAndTampering(diff);
      expect(res.ok).toBe(true);
      expect(res.violations).toHaveLength(0);
    });
  });

  describe('TS-U13-02 (L1): run-diff-mutation hunk parser, thresholds & dry-run', () => {
    it('parses git diff -U0 hunks accurately into non-test JS/TS --mutate line ranges', () => {
      const diff = `
diff --git a/src/auth/session.ts b/src/auth/session.ts
--- a/src/auth/session.ts
+++ b/src/auth/session.ts
@@ -10,0 +11,4 @@
+export function verifyToken(t: string) {
+  return t.length > 0;
+}
@@ -42 +46 @@
-export const TTL = 10;
+export const TTL = 20;
diff --git a/src/auth/session.test.ts b/src/auth/session.test.ts
--- a/src/auth/session.test.ts
+++ b/src/auth/session.test.ts
@@ -1,2 +1,5 @@
+it('checks token', () => { expect(true).toBe(true); });
diff --git a/src/types/session.d.ts b/src/types/session.d.ts
--- a/src/types/session.d.ts
+++ b/src/types/session.d.ts
@@ -1 +1,2 @@
+export type Token = string;
`;
      const targets = parseDiffMutateTargets(diff);
      expect(targets).toEqual([
        'src/auth/session.ts:11-14',
        'src/auth/session.ts:46-46',
      ]);

      const args = buildStrykerArgs({
        mutateTargets: targets,
        incrementalFile: '.shiftstone/.cache/stryker-incremental.json',
        jsonReportPath: '.shiftstone/.cache/stryker-diff-report.json',
      });
      expect(args).toContain('--incremental');
      expect(args).toContain('--mutate');
      expect(args[args.indexOf('--mutate') + 1]).toBe('src/auth/session.ts:11-14,src/auth/session.ts:46-46');
    });

    it('enforces locked thresholds: 68% fails, 75% triggers kill-pass advisory, 84% passes', () => {
      expect(MUTATION_HARD_FLOOR).toBe(70);
      expect(MUTATION_TARGET_SCORE).toBe(80);
      expect(MUTATION_TIMEOUT_MS).toBe(90_000);

      const makeReport = (killed: number, survived: number) => ({
        files: {
          'src/auth.ts': {
            mutants: [
              ...Array.from({ length: killed }, (_, i) => ({
                id: `k-${i}`,
                status: 'Killed',
                mutatorName: 'ConditionalExpression',
                replacement: 'false',
                location: { start: { line: i + 1 } },
              })),
              ...Array.from({ length: survived }, (_, i) => ({
                id: `s-${i}`,
                status: 'Survived',
                mutatorName: 'EqualityOperator',
                replacement: '!==',
                location: { start: { line: 50 + i } },
              })),
            ],
          },
        },
      });

      // 68 / 100 = 68% -> fail (exit 1)
      const failRes = evaluateMutationReport(makeReport(68, 32));
      expect(failRes.ok).toBe(false);
      expect(failRes.mutationScore).toBe(68);
      expect(failRes.exitCode).toBe(1);

      // 75 / 100 = 75% -> pass with mandatory surviving-mutant kill-pass advisory
      const warnRes = evaluateMutationReport(makeReport(75, 25));
      expect(warnRes.ok).toBe(true);
      expect(warnRes.mutationScore).toBe(75);
      expect(warnRes.needsKillPass).toBe(true);
      expect(warnRes.survivingMutants.length).toBeGreaterThan(0);
      expect(warnRes.exitCode).toBe(0);

      // 84 / 100 = 84% -> clean pass
      const passRes = evaluateMutationReport(makeReport(84, 16));
      expect(passRes.ok).toBe(true);
      expect(passRes.mutationScore).toBe(84);
      expect(passRes.needsKillPass).toBe(false);
      expect(passRes.exitCode).toBe(0);
    });

    it('supports --dry-run and degrades gracefully with MUTATION_TOOL_UNAVAILABLE when Stryker is absent', () => {
      const tmp = makeTempDir('shiftstone-mut-');
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'child-app' }), 'utf8');

      const sampleDiff = `
diff --git a/src/billing.ts b/src/billing.ts
--- a/src/billing.ts
+++ b/src/billing.ts
@@ -5,0 +6,3 @@
+export function charge(n: number) {
+  return n * 100;
+}
`;
      const dryRes = runDiffScopedMutation({
        cwd: tmp,
        riskTier: 'high',
        dryRun: true,
        diffText: sampleDiff,
      });
      expect(dryRes.ok).toBe(true);
      expect(dryRes.dryRun).toBe(true);
      expect(dryRes.mutateTargets).toEqual(['src/billing.ts:6-8']);
      expect(dryRes.strykerArgs).toContain('--mutate');
      expect(dryRes.strykerArgs).toContain('src/billing.ts:6-8');
      expect(dryRes.timeoutMs).toBe(90_000);

      const missingRes = runDiffScopedMutation({
        cwd: tmp,
        riskTier: 'high',
        dryRun: false,
        diffText: sampleDiff,
      });
      expect(missingRes.ok).toBe(true);
      expect(missingRes.skipped).toBe(true);
      expect(missingRes.code).toBe('MUTATION_TOOL_UNAVAILABLE');
      expect(missingRes.exitCode).toBe(0);

      const requiredMissingRes = runDiffScopedMutation({
        cwd: tmp,
        riskTier: 'high',
        dryRun: false,
        requireStryker: true,
        diffText: sampleDiff,
      });
      expect(requiredMissingRes.ok).toBe(false);
      expect(requiredMissingRes.code).toBe('MUTATION_TOOL_UNAVAILABLE');
      expect(requiredMissingRes.exitCode).toBe(1);
    });
  });
});
