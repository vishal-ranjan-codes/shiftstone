import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HEC_CALIBRATION_THRESHOLDS,
  HEC_SAMPLING_POLICY,
  computeHecCalibrationMetrics,
  evaluateFlywheelHecCalibration,
  logHecVerdict,
} from '../../harness/evals/flywheel.js';
import { runCli } from '../../scripts/plan.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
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

describe('Unit U15 — HEC Judge Calibration Flywheel & End-to-End Velocity Suite (REQ-15)', () => {
  describe('TS-U15-01 (L1): HEC calibration metrics & flywheel drift detection', () => {
    it('logs HEC verdicts with 10% standard / 20% high sampling policy metadata', async () => {
      const root = makeTempDir('shiftstone-hec-log-');
      const stdEntry = await logHecVerdict({
        root,
        reportId: 'RPT-100',
        riskTier: 'standard',
        makerModelFamily: 'anthropic',
        reviewerModelFamily: 'google',
        judgeApproved: true,
        humanApproved: true,
        judgeScore: 90,
      });

      const highEntry = await logHecVerdict({
        root,
        reportId: 'RPT-101',
        riskTier: 'high',
        makerModelFamily: 'google',
        reviewerModelFamily: 'anthropic',
        judgeApproved: false,
        humanApproved: false,
        judgeScore: 64,
      });

      expect(HEC_SAMPLING_POLICY.standard).toBe(0.10);
      expect(HEC_SAMPLING_POLICY.high).toBe(0.20);
      expect(stdEntry.samplingPolicy.rate).toBe(0.10);
      expect(highEntry.samplingPolicy.rate).toBe(0.20);

      const logPath = path.join(root, '.shiftstone', 'harness', 'evals', 'hec-calibration.jsonl');
      expect(fs.existsSync(logPath)).toBe(true);
      const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
    });

    it('passes healthy calibrated window (kappa >= 0.70, low FAR, low self-preference delta)', () => {
      // 20-sample window: TP=10, TN=8, FP=1 (FAR = 1/9 = 11.1% overall or keep standard with FP=1/10 -> let's build TP=11, TN=7, FP=0, FN=2 -> kappa=0.80, FAR=0%)
      // Let's also verify exact ~0.82 kappa & ~2% FAR with a 50-sample window:
      // 50 samples: TP=25, TN=21, FP=1 (FAR = 1/22 = 4.5% for standard), FN=3 -> po=46/50=0.92, pe=(26*28+24*22)/2500=0.5024 -> kappa=0.839!
      const calibratedRecords = [
        ...Array.from({ length: 25 }, (_, i) => ({
          reportId: `CAL-TP-${i}`,
          riskTier: 'standard',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: true,
          humanApproved: true,
          judgeScore: 88,
        })),
        ...Array.from({ length: 21 }, (_, i) => ({
          reportId: `CAL-TN-${i}`,
          riskTier: 'standard',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: false,
          humanApproved: false,
          judgeScore: 62,
        })),
        {
          reportId: 'CAL-FP-0',
          riskTier: 'standard',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: true,
          humanApproved: false,
          judgeScore: 81,
        },
        ...Array.from({ length: 3 }, (_, i) => ({
          reportId: `CAL-FN-${i}`,
          riskTier: 'standard',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: false,
          humanApproved: true,
          judgeScore: 76,
        })),
      ];

      const metrics = computeHecCalibrationMetrics(calibratedRecords);
      expect(metrics.sampleCount).toBe(50);
      expect(metrics.kappa).toBeGreaterThanOrEqual(HEC_CALIBRATION_THRESHOLDS.kappaHealthy);
      expect(metrics.far).toBeLessThanOrEqual(0.05);
      expect(metrics.frr).toBeLessThan(0.15);

      const evalRes = evaluateFlywheelHecCalibration(calibratedRecords);
      expect(evalRes.status).toBe('healthy');
      expect(evalRes.healthy).toBe(true);
      expect(evalRes.alerts).toHaveLength(0);
    });

    it('raises judge-calibration-drift when kappa < 0.60, FAR exceeds ceiling, or self-preference delta > 6.0 pts', () => {
      // Drifted window (25 samples): TP=10, TN=6, FP=6 (FAR=50%), FN=3 -> low kappa + high FAR + 9-pt self-preference delta
      const driftedRecords = [
        ...Array.from({ length: 10 }, (_, i) => ({
          reportId: `DRF-TP-${i}`,
          riskTier: 'high',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: true,
          humanApproved: true,
          judgeScore: 84,
          shadowSameFamilyScore: 93,
        })),
        ...Array.from({ length: 6 }, (_, i) => ({
          reportId: `DRF-TN-${i}`,
          riskTier: 'high',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: false,
          humanApproved: false,
          judgeScore: 60,
          shadowSameFamilyScore: 70,
        })),
        ...Array.from({ length: 6 }, (_, i) => ({
          reportId: `DRF-FP-${i}`,
          riskTier: 'high',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: true,
          humanApproved: false,
          judgeScore: 83,
          shadowSameFamilyScore: 92,
        })),
        ...Array.from({ length: 3 }, (_, i) => ({
          reportId: `DRF-FN-${i}`,
          riskTier: 'high',
          makerModelFamily: 'anthropic',
          reviewerModelFamily: 'google',
          judgeApproved: false,
          humanApproved: true,
          judgeScore: 72,
          shadowSameFamilyScore: 82,
        })),
      ];

      const metrics = computeHecCalibrationMetrics(driftedRecords);
      expect(metrics.kappa).toBeLessThan(0.60);
      expect(metrics.far).toBeGreaterThan(0.10);
      expect(metrics.selfPreferenceDelta).toBeGreaterThan(6.0);

      const evalRes = evaluateFlywheelHecCalibration(driftedRecords);
      expect(evalRes.status).toBe('drift-detected');
      expect(evalRes.healthy).toBe(false);
      expect(evalRes.clusters).toContain('judge-calibration-drift');
      expect(evalRes.alerts.some((a: { cluster: string }) => a.cluster === 'judge-calibration-drift')).toBe(true);
    });
  });

  describe('TS-U15-02 (L2): Tier 1 & Tier 2 end-to-end velocity workflows', () => {
    it('executes Tier 1 lifecycle (CONTEXT.md -> start -> verify --parallel -> seal) cleanly', async () => {
      const root = makeTempDir('shiftstone-vel-t1-');
      const suite = 'docs/plans/t1-velocity';
      writeRel(root, 'docs/guide.md', '# Guide\nUpdated guide.\n');
      writeRel(
        root,
        `${suite}/CONTEXT.md`,
        `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-t1-velocity
planId: t1-velocity
title: Tier 1 Velocity Test
status: planned
undeclaredInputPolicy: read-only-discovery
inputs:
  - path: docs/guide.md
    role: source-code
    requiredStatus: active
outputs:
  - path: docs/guide.md
    artifactType: doc
verificationLevels:
  - L1
exitCriteria:
  - id: EC-01
    level: L1
    command: node --version
    expected: Exit code 0
---
# Tier 1 Velocity Test

### Unit U1: Update Guide
- **Layer:** docs
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`docs/guide.md\`
- **Implementation Mechanics:**
  1. Update \`docs/guide.md\` cleanly.
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): Guide exists and passes check.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Runs \`node --version\` and exits 0.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`,
      );

      expect(runCli(['node', 'plan.js', 'start', suite], root)).toBe(0);
      expect(await runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P1', '--parallel'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'seal', suite, '--phase', 'P1'], root)).toBe(0);

      expect(fs.existsSync(path.join(root, suite, 'output', 'handoffs', 'P1-summary.md'))).toBe(true);
      expect(fs.existsSync(path.join(root, suite, 'output', 'progress.md'))).toBe(true);
      expect(fs.existsSync(path.join(root, '.shiftstone', 'observability', 'runs', 'plan-runs.jsonl'))).toBe(true);
    });

    it('executes Tier 2 shift-change lifecycle (scaffold-manifest -> lint -> start P1 -> verify -> next P1 P2 -> seal P2)', () => {
      const root = makeTempDir('shiftstone-vel-t2-');
      const suite = 'docs/plans/t2-velocity';
      writeRel(root, 'docs/intro.md', '# Intro\n');
      writeRel(root, 'docs/outro.md', '# Outro\n');
      writeRel(root, `${suite}/README.md`, '# Tier 2 Velocity Suite\n');

      writeRel(
        root,
        `${suite}/phase-1-intro.md`,
        `---
type: plan
title: Phase 1 — Intro
status: planned
timestamp: 2026-12-09T00:00:00.000Z
---

# Phase 1: Intro

### Unit U1 — Update Intro
- **Layer:** docs
- **Depends On:** []
- **Requirement IDs:** ["REQ-01"]
- **Target Files:**
  - \`docs/intro.md\`
- **Implementation Mechanics:**
  1. Update \`docs/intro.md\`.
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`REQ-01\`): Intro updated.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Runs \`node --version\`.
- **Verification Command:** \`node --version\`
`,
      );

      writeRel(
        root,
        `${suite}/phase-2-outro.md`,
        `---
type: plan
title: Phase 2 — Outro
status: planned
timestamp: 2026-12-09T00:00:00.000Z
---

# Phase 2: Outro

**Depends On:** P1

### Unit U2 — Update Outro
- **Layer:** docs
- **Depends On:** ["U1"]
- **Requirement IDs:** ["REQ-02"]
- **Target Files:**
  - \`docs/outro.md\`
- **Implementation Mechanics:**
  1. Update \`docs/outro.md\`.
- **Acceptance Criteria:**
  - \`AC-U2-01\` (\`REQ-02\`): Outro updated.
- **Test Scenarios:**
  - \`TS-U2-01\` (\`L1\`): Runs \`node --version\`.
- **Verification Command:** \`node --version\`
`,
      );

      expect(runCli(['node', 'plan.js', 'scaffold-manifest', suite, '--write'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'lint', suite], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'start', suite, '--phase', 'P1'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P1'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'next', suite, '--close', 'P1', '--start', 'P2'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P2'], root)).toBe(0);
      expect(runCli(['node', 'plan.js', 'seal', suite, '--phase', 'P2'], root)).toBe(0);

      const progressText = fs.readFileSync(path.join(root, suite, 'output', 'progress.md'), 'utf8');
      expect(progressText).toContain('## P1');
      expect(progressText).toContain('## P2');

      const telemetryLines = fs
        .readFileSync(path.join(root, '.shiftstone', 'observability', 'runs', 'plan-runs.jsonl'), 'utf8')
        .trim()
        .split('\n');
      expect(telemetryLines.length).toBeGreaterThanOrEqual(2);
    });
  });
});
