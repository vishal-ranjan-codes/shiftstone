import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyTriageSignals, triagePlanSuite } from '../../scripts/lib/plan-triage.js';
import { DIFF_ESCALATION_LOC_THRESHOLD, inferRiskAndTddPolicy } from '../../scripts/lib/plan-risk-policy.js';
import { runCli } from '../../scripts/plan.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileRel(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unit U3 — 5-Signal Tier Triage Engine (REQ-03)', () => {
  describe('TS-U3-01 (L1): 5-signal classifier deterministically routes Tier 1 vs Tier 2', () => {
    it('routes small UI feature cleanly to Tier 1 single-warm-agent', () => {
      const res = classifyTriageSignals({
        units: 2,
        files: 3,
        intakeTokens: 1200,
        layers: 1,
        protectedGates: 0,
        risk: 'standard',
      });
      expect(res.tier).toBe(1);
      expect(res.softCount).toBe(0);
      expect(res.hardTriggers).toEqual([]);
      expect(res.recommendedExecution).toBe('single-warm-agent');
      expect(res.reasons.length).toBeGreaterThan(0);
    });

    it('keeps 6-unit high-risk checkout in Tier 1 with frontier L4 review (1 soft trigger only)', () => {
      const res = classifyTriageSignals({
        units: 6,
        files: 8,
        intakeTokens: 3200,
        layers: 2,
        risk: 'high',
      });
      expect(res.tier).toBe(1);
      expect(res.softCount).toBe(1);
      expect(res.hardTriggers).toEqual([]);
      expect(res.recommendedExecution).toBe('single-warm-agent');
      expect(res.reviewPolicy).toBe('frontier-disjoint');
      expect(res.modelTier).toBe('frontier');
    });

    it('escalates 7-unit + 10-file + 3-layer work to Tier 2 via >= 2 soft triggers', () => {
      const res = classifyTriageSignals({
        units: 7,
        files: 10,
        intakeTokens: 3000,
        layers: 3,
        protectedGates: 0,
      });
      expect(res.tier).toBe(2);
      expect(res.softCount).toBe(3);
      expect(res.hardTriggers).toEqual([]);
      expect(res.recommendedExecution).toBe('sequential-shift-change');
    });

    it('escalates 10-unit work to Tier 2 via hard trigger', () => {
      const res = classifyTriageSignals({
        units: 10,
        files: 6,
        intakeTokens: 2500,
        layers: 2,
        protectedGates: 0,
      });
      expect(res.tier).toBe(2);
      expect(res.hardTriggers.some((t) => /units/i.test(t))).toBe(true);
      expect(res.recommendedExecution).toBe('sequential-shift-change');
    });

    it('escalates 13+ files to Tier 2 via hard trigger', () => {
      const res = classifyTriageSignals({
        units: 4,
        files: 13,
        intakeTokens: 2500,
        layers: 2,
        protectedGates: 0,
      });
      expect(res.tier).toBe(2);
      expect(res.hardTriggers.some((t) => /files/i.test(t))).toBe(true);
    });

    it('escalates intakeTokens > 4500 to Tier 2 via hard trigger', () => {
      const res = classifyTriageSignals({
        units: 3,
        files: 4,
        intakeTokens: 4501,
        layers: 1,
        protectedGates: 0,
      });
      expect(res.tier).toBe(2);
      expect(res.hardTriggers.some((t) => /intake/i.test(t))).toBe(true);
    });

    it('escalates soft intakeTokens (3501..4500) + soft units (7..8) to Tier 2', () => {
      const res = classifyTriageSignals({
        units: 8,
        files: 6,
        intakeTokens: 4000,
        layers: 2,
        protectedGates: 0,
      });
      expect(res.tier).toBe(2);
      expect(res.softCount).toBe(2);
      expect(res.hardTriggers).toEqual([]);
    });

    it('escalates >= 4 layers or parallelWorktrees === true to Tier 2', () => {
      const byLayers = classifyTriageSignals({
        units: 4,
        files: 5,
        intakeTokens: 2000,
        layers: 4,
        protectedGates: 0,
      });
      expect(byLayers.tier).toBe(2);
      expect(byLayers.hardTriggers.some((t) => /layers/i.test(t))).toBe(true);

      const byParallel = classifyTriageSignals({
        units: 3,
        files: 4,
        intakeTokens: 1500,
        layers: 1,
        protectedGates: 0,
        parallelWorktrees: true,
      });
      expect(byParallel.tier).toBe(2);
      expect(byParallel.hardTriggers.some((t) => /parallel/i.test(t))).toBe(true);
    });

    it('escalates protectedGates >= 2 to Tier 2 via hard trigger', () => {
      const res = classifyTriageSignals({
        units: 3,
        files: 4,
        intakeTokens: 1500,
        layers: 1,
        protectedGates: 2,
      });
      expect(res.tier).toBe(2);
      expect(res.hardTriggers.some((t) => /protected/i.test(t))).toBe(true);
    });

    it('respects exact upper boundary of clean Tier 1 (6 units, 8 files, 3500 tokens, 2 layers, 0 gates)', () => {
      const res = classifyTriageSignals({
        units: 6,
        files: 8,
        intakeTokens: 3500,
        layers: 2,
        protectedGates: 0,
      });
      expect(res.tier).toBe(1);
      expect(res.softCount).toBe(0);
      expect(res.hardTriggers).toEqual([]);
    });

    it('supports CLI flag-based triage and suite-inspection mode via plan.js triage', () => {
      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(' '));
      let exitCode = 1;
      try {
        exitCode = runCli(
          ['node', 'plan.js', 'triage', '--units', '7', '--files', '10', '--layers', '3', '--risk', 'standard', '--json'],
          process.cwd(),
        ) as number;
      } finally {
        console.log = origLog;
      }
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(logs.join('\n'));
      expect(parsed.tier).toBe(2);
      expect(parsed.softCount).toBe(3);

      // Suite inspection on a minimal Tier 1 CONTEXT.md suite
      const root = makeTempDir('triage-suite-');
      writeFileRel(root, 'src/Button.tsx', 'export const Button = () => <button />;\n');
      writeFileRel(
        root,
        'docs/plans/ui-tweak/CONTEXT.md',
        `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-ui-tweak
planId: ui-tweak
title: Compact UI Button Polish
status: planned
undeclaredInputPolicy: read-only-discovery
inputs:
  - path: src/Button.tsx
    role: source-code
    requiredStatus: active
outputs:
  - path: src/Button.tsx
    artifactType: code
verificationLevels:
  - L1
exitCriteria:
  - id: EC-01
    level: L1
    command: pnpm test
    expected: All UI tests pass
---
# Compact UI Button Polish

### Unit U1 — Polish Button Spacing
- **Layer:** frontend
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`src/Button.tsx\`
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): Button renders accessible spacing classes.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Unit test verifies Button className.
- **Verification Command:** \`pnpm test\`
- **Confidence Score:** 0.95
`,
      );
      const suiteTriage = triagePlanSuite(root, 'docs/plans/ui-tweak') as any;
      expect(suiteTriage.ok).toBe(true);
      expect(suiteTriage.tier).toBe(1);
    });
  });

  describe('TS-U3-02 (L1): inferRiskAndTddPolicy enforces 150-LOC cliff, high-risk paths, and manifest overrides', () => {
    it('exports DIFF_ESCALATION_LOC_THRESHOLD = 150', () => {
      expect(DIFF_ESCALATION_LOC_THRESHOLD).toBe(150);
    });

    it('auto-escalates a standard phase from fast-diff to frontier-disjoint at diffLoc = 151', () => {
      const standardSmall = inferRiskAndTddPolicy(
        {
          phaseId: 'P1',
          sourcePaths: ['src/components/Dashboard.tsx'],
          riskTier: 'standard',
        },
        150,
      );
      expect(standardSmall.riskTier).toBe('standard');
      expect(standardSmall.tddMode).toBe('strict');
      expect(standardSmall.reviewPolicy).toBe('fast-diff');

      const escalated = inferRiskAndTddPolicy(
        {
          phaseId: 'P1',
          sourcePaths: ['src/components/Dashboard.tsx'],
          riskTier: 'standard',
        },
        151,
      );
      expect(escalated.riskTier).toBe('high');
      expect(escalated.tddMode).toBe('strict');
      expect(escalated.reviewPolicy).toBe('frontier-disjoint');
      expect(escalated.modelTier).toBe('frontier');
      expect(escalated.escalatedByDiffLoc).toBe(true);
    });

    it('resolves CSS/doc-only/token/d.ts/fixture phases <= 150 LOC to verify-after + deterministic-only', () => {
      const cssDoc = inferRiskAndTddPolicy(
        {
          phaseId: 'P1',
          sourcePaths: ['app/styles/theme.css', 'docs/guide.md', 'brand-tokens.json', 'types/env.d.ts'],
        },
        40,
      );
      expect(cssDoc.riskTier).toBe('low');
      expect(cssDoc.tddMode).toBe('verify-after');
      expect(cssDoc.reviewPolicy).toBe('deterministic-only');
    });

    it('detects high-risk paths (migrations, auth, security, rls, .shiftstone, schemas, billing, payments, BUG-*)', () => {
      for (const pathItem of [
        'supabase/migrations/001_init.sql',
        'src/auth/session.ts',
        'src/security/csrf.ts',
        'supabase/rls-policies.sql',
        '.shiftstone/scripts/plan.js',
        'schemas/user.json',
        'src/billing/stripe.ts',
        'src/payments/checkout.ts',
      ]) {
        const res = inferRiskAndTddPolicy({ phaseId: 'P1', sourcePaths: [pathItem] }, 25);
        expect(res.riskTier, `Expected high risk for ${pathItem}`).toBe('high');
        expect(res.tddMode).toBe('strict');
        expect(res.reviewPolicy).toBe('frontier-disjoint');
      }

      const bugRes = inferRiskAndTddPolicy(
        { phaseId: 'P1', sourcePaths: ['src/components/Header.tsx'], requirementIds: ['BUG-104'] },
        15,
      );
      expect(bugRes.riskTier).toBe('high');
      expect(bugRes.reviewPolicy).toBe('frontier-disjoint');
    });

    it('respects explicit manifest overrides cleanly when not violating 150-LOC cliff', () => {
      const overridden = inferRiskAndTddPolicy(
        {
          phaseId: 'P1',
          sourcePaths: ['src/components/Hero.tsx'],
          riskTier: 'high',
          tddMode: 'strict',
          reviewPolicy: 'frontier-disjoint',
          modelTier: 'frontier',
        },
        30,
      );
      expect(overridden.riskTier).toBe('high');
      expect(overridden.tddMode).toBe('strict');
      expect(overridden.reviewPolicy).toBe('frontier-disjoint');
      expect(overridden.modelTier).toBe('frontier');
    });
  });
});
