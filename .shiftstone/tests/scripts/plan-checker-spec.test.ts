import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateCheckerSpec, selectCrossFamilyReviewer } from '../../scripts/lib/plan-checker-spec.js';
import { validatePlan } from '../../scripts/lib/plan-graph.js';
import { budgetReadTargets, resumePhase } from '../../scripts/lib/plan-resume.js';
import { estimateTokens, generateWorkerSpec } from '../../scripts/lib/plan-worker-spec.js';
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

function writeJsonRel(root: string, rel: string, value: unknown): void {
  writeRel(root, rel, JSON.stringify(value, null, 2) + '\n');
}

/**
 * `validatePlan()` is declared `@returns {object}` in `scripts/lib/plan-graph.js`, so its
 * result reaches these tests untyped. The interfaces below are the structural view of that
 * result for the holdout-sanitization assertions; `checks` is modelled as present because
 * both fixtures under test declare it (that is the field whose sanitization is asserted).
 * `assertValidPlan()` keeps the `status === 'valid'` precondition as a hard check instead of
 * letting the cast read fields that `validatePlan()` only populates on its valid path.
 */
interface ValidatedPlanPhase {
  phaseId: string;
  sourcePaths?: string[];
  newSourcePaths?: string[];
  checks: Array<{ id?: string; sourcePaths?: string[] }>;
}

interface ValidatedPlan {
  suite: string;
  status: string;
  phaseCount: number;
  activeUnits: number;
  diagnostics: Array<{ code: string; path: string; message: string; severity?: string }>;
  units: Array<{ path: string; record: Record<string, unknown> }>;
  manifest: { suiteId?: string; phases: ValidatedPlanPhase[] } | null;
  blockedHoldouts?: string[];
}

interface ValidatedPlanValid extends Omit<ValidatedPlan, 'manifest' | 'blockedHoldouts'> {
  status: 'valid';
  manifest: NonNullable<ValidatedPlan['manifest']>;
  blockedHoldouts: string[];
}

function assertValidPlan(result: object, suite: string): ValidatedPlanValid {
  const plan = result as Partial<ValidatedPlan>;
  if (plan.status !== 'valid' || !plan.manifest || !Array.isArray(plan.blockedHoldouts)) {
    throw new Error(
      `validatePlan(${suite}) returned no valid-suite result: status=${String(plan.status)}; ` +
        (plan.diagnostics ?? []).map((d) => `${d.code}: ${d.message}`).join('; ')
    );
  }
  return plan as ValidatedPlanValid;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeCheckerTestSuite(root: string): string {
  const suite = 'docs/plans/checker-demo';
  writeRel(root, 'docs/guide.md', '# Guide\n');
  writeRel(root, 'app/components/card.tsx', 'export const Card = () => null;\n');
  writeRel(root, 'app/auth/session.ts', 'export const verify = () => true;\n');
  writeRel(root, `${suite}/README.md`, '# Checker Demo\n');

  const phaseDefs = [
    { id: 'P1', unit: 'U1', risk: 'low', file: 'docs/guide.md', ac: 'AC-U1-01' },
    { id: 'P2', unit: 'U2', risk: 'standard', file: 'app/components/card.tsx', ac: 'AC-U2-01' },
    { id: 'P3', unit: 'U3', risk: 'high', file: 'app/auth/session.ts', ac: 'AC-U3-01' },
  ];

  const phases = phaseDefs.map((p) => ({
    phaseId: p.id,
    contract: `${suite}/phase-${p.id.slice(1)}.md`,
    unitIds: [p.unit],
    dependsOn: [],
    riskTier: p.risk,
    sourcePaths: [p.file],
    checks: [
      {
        id: `chk-${p.id.toLowerCase()}`,
        acceptanceIds: [p.ac],
        level: 1,
        kind: 'automated',
        required: true,
        regressionFor: [],
        sourcePaths: [p.file],
        environmentKeys: ['node-version'],
        runner: { executable: 'node', args: ['--version'], cwd: '.' },
      },
    ],
    requiredReview: p.risk !== 'low',
    humanApprovalRequired: false,
    recovery: { retry: 'Retry.', rollback: 'Rollback.' },
  }));

  for (const p of phaseDefs) {
    writeJsonRel(root, `${suite}/plan-units/${p.unit}.json`, {
      schemaVersion: 'plan-unit/v1',
      unitId: p.unit,
      phaseId: `phase-${p.id.slice(1)}`,
      title: `Unit ${p.unit}`,
      layer: 'core',
      status: 'planned',
      dependsOn: [],
      requirementIds: [`REQ-${p.id.slice(1)}`],
      targetFiles: [p.file],
      acceptanceCriteria: [
        { id: p.ac, requirementId: `REQ-${p.id.slice(1)}`, criterion: `${p.ac} behavioral criterion` },
      ],
      testScenarios: [
        { scenarioId: `TS-${p.unit}-01`, level: 'L1', description: 'unit scenario', assertion: 'Exits 0' },
      ],
      verificationCommand: 'node --version',
      confidenceScore: 0.95,
    });

    writeRel(
      root,
      `${suite}/phase-${p.id.slice(1)}.md`,
      `---\ntype: plan\ntitle: Phase ${p.id.slice(1)}\nstatus: planned\ntimestamp: 2026-12-09T00:00:00.000Z\n---\n\n# Phase ${p.id.slice(1)}\n\n### Unit ${p.unit}: Work\n- **Target Files:** \`${p.file}\`\n- **Acceptance Criteria:**\n  - \`${p.ac}\` (\`REQ-${p.id.slice(1)}\`): Criteria met.\n`,
    );
  }

  writeJsonRel(root, `${suite}/plan-manifest.json`, {
    schema: 'plan-manifest/v1',
    suiteId: 'checker-demo',
    definitionRevision: 1,
    phases,
  });

  return suite;
}

describe('Unit U14 — Cross-Family plan.js checker-spec & Hidden L3 Holdout Exclusion (REQ-14)', () => {
  describe('TS-U14-01 (L1): risk-adaptive L4 routing, token ceiling & cross-family invariants', () => {
    it('returns deterministic-only skip descriptor for low-risk phases <= 150 LOC', () => {
      const root = makeTempDir('shiftstone-chk-low-');
      const suite = makeCheckerTestSuite(root);

      const res = generateCheckerSpec(root, suite, 'P1', {
        diffLoc: 30,
        diffText: '+ updated guide line\n',
        makerModelFamily: 'anthropic',
      });

      expect(res.success).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.mode).toBe('deterministic-only');
      expect(res.skipPerPhaseL4).toBe(true);
      expect(res.deferToSuiteRollup).toBe(true);
    });

    it('routes standard 80-LOC phase to fast-diff <= 3,500 tokens with cross-family judge and escalation rule', () => {
      const root = makeTempDir('shiftstone-chk-std-');
      const suite = makeCheckerTestSuite(root);

      const smallDiff = Array.from({ length: 80 }, (_, i) => `+ const line${i} = ${i};`).join('\n');
      const res = generateCheckerSpec(root, suite, 'P2', {
        diffLoc: 80,
        diffText: smallDiff,
        makerModelFamily: 'anthropic',
        deterministicReceipts: { l1: { exitCode: 0 }, l1_5: { ok: true }, l2: { exitCode: 0 } },
      });

      expect(res.success).toBe(true);
      expect(res.mode).toBe('fast-diff');
      expect(res.routing!.makerModelFamily).toBe('anthropic');
      expect(res.routing!.reviewerModelFamily).not.toBe('anthropic');
      expect(res.routing!.enforcedCrossFamily).toBe(true);
      expect(res.routing!.modelTier).toBe('fast');
      expect(res.tokenEstimate).toBeLessThanOrEqual(3500);
      expect(estimateTokens(res.spec!.Prompt)).toBeLessThanOrEqual(3500);
      expect(res.spec!.Prompt).toContain('AC-U2-01');
      expect(res.spec!.Prompt).toContain('0.70');
      expect(res.spec!.Prompt).toMatch(/high|critical/i);
    });

    it('auto-escalates standard 180-LOC diff (> 150 LOC cliff) to frontier-disjoint Two-Gate spec', () => {
      const root = makeTempDir('shiftstone-chk-esc-');
      const suite = makeCheckerTestSuite(root);

      const bigDiff = Array.from({ length: 180 }, (_, i) => `+ export const item${i} = ${i};`).join('\n');
      const res = generateCheckerSpec(root, suite, 'P2', {
        diffLoc: 180,
        diffText: bigDiff,
        makerModelFamily: 'google',
      });

      expect(res.success).toBe(true);
      expect(res.mode).toBe('frontier-disjoint');
      expect(res.escalatedByDiffLoc).toBe(true);
      expect(res.routing!.makerModelFamily).toBe('google');
      expect(res.routing!.reviewerModelFamily).not.toBe('google');
      expect(res.routing!.modelTier).toBe('frontier');
      expect(res.spec!.Prompt).toContain('Gate A');
      expect(res.spec!.Prompt).toContain('Gate B');
      expect(res.spec!.Prompt).toContain('80');
    });

    it('routes high-risk phase to frontier-disjoint Two-Gate spec and works via plan.js CLI', () => {
      const root = makeTempDir('shiftstone-chk-high-');
      const suite = makeCheckerTestSuite(root);

      const res = generateCheckerSpec(root, suite, 'P3', {
        diffLoc: 45,
        diffText: '+ export function checkJwt() { return true; }\n',
        makerModelFamily: 'openai',
      });

      expect(res.success).toBe(true);
      expect(res.mode).toBe('frontier-disjoint');
      expect(res.routing!.makerModelFamily).toBe('openai');
      expect(res.routing!.reviewerModelFamily).not.toBe('openai');
      expect(res.spec!.Prompt).toContain('Gate A');
      expect(res.spec!.Prompt).toContain('Gate B');

      for (const fam of ['anthropic', 'google', 'openai']) {
        for (const policy of ['fast-diff', 'frontier-disjoint'] as const) {
          const r = selectCrossFamilyReviewer(fam, policy);
          expect(r.reviewerModelFamily).not.toBe(fam);
          expect(r.enforcedCrossFamily).toBe(true);
        }
      }

      const cliExit = runCli(
        ['node', 'plan.js', 'checker-spec', suite, '--phase', 'P2', '--maker-family', 'anthropic', '--json'],
        root,
      );
      expect(cliExit).toBe(0);
    });

    it('keeps fast-diff prompt <= 3,500 tokens even when deterministicReceipts and criteria are oversized', () => {
      const root = makeTempDir('shiftstone-chk-bigreceipt-');
      const suite = makeCheckerTestSuite(root);

      const largeReceipts: Record<string, unknown> = {};
      for (let i = 0; i < 60; i++) {
        largeReceipts[`check-${i}`] = {
          result: 'passed',
          exitCode: 0,
          stdout: 'x'.repeat(400),
        };
      }
      const res = generateCheckerSpec(root, suite, 'P2', {
        diffLoc: 20,
        diffText: '+ const ok = true;\n',
        makerModelFamily: 'anthropic',
        deterministicReceipts: largeReceipts,
      });

      expect(res.success).toBe(true);
      expect(res.mode).toBe('fast-diff');
      expect(res.tokenEstimate).toBeLessThanOrEqual(3500);
      expect(estimateTokens(res.spec!.Prompt)).toBeLessThanOrEqual(3500);
    });
  });

  describe('TS-U14-02 (L1): hidden L3 holdout exclusion (HOLDOUT_LEAK_BLOCKED)', () => {
    it('strips and blocks .shiftstone/harness/evals/holdouts/ paths from Worker readTargets and sourcePaths', () => {
      const root = makeTempDir('shiftstone-holdout-');
      const suite = 'docs/plans/holdout-test';
      const holdoutFile = '.shiftstone/harness/evals/holdouts/secret-regression.test.ts';
      writeRel(root, 'src/feature.ts', 'export const ok = true;\n');
      writeRel(root, holdoutFile, 'export const secretHoldout = true;\n');
      writeRel(root, `${suite}/README.md`, '# Holdout Test\n');
      writeRel(
        root,
        `${suite}/phase-1.md`,
        `---\ntype: plan\ntitle: Phase 1\nstatus: planned\ntimestamp: 2026-12-09T00:00:00.000Z\n---\n\n# Phase 1\n\n### Unit U1: Feature\n- **Target Files:** \`src/feature.ts\`\n- **Acceptance Criteria:**\n  - \`AC-U1-01\` (\`REQ-1\`): Feature works.\n`,
      );
      writeJsonRel(root, `${suite}/plan-units/U1.json`, {
        schemaVersion: 'plan-unit/v1',
        unitId: 'U1',
        phaseId: 'phase-1',
        title: 'Feature',
        layer: 'core',
        status: 'planned',
        dependsOn: [],
        requirementIds: ['REQ-1'],
        targetFiles: ['src/feature.ts', holdoutFile],
        acceptanceCriteria: [
          { id: 'AC-U1-01', requirementId: 'REQ-1', criterion: 'Feature works' },
        ],
        testScenarios: [
          { scenarioId: 'TS-U1-01', level: 'L1', description: 'Passes', assertion: 'Exits 0' },
        ],
        verificationCommand: 'node --version',
        confidenceScore: 0.95,
      });
      writeJsonRel(root, `${suite}/plan-manifest.json`, {
        schema: 'plan-manifest/v1',
        suiteId: 'holdout-test',
        definitionRevision: 1,
        phases: [
          {
            phaseId: 'P1',
            contract: `${suite}/phase-1.md`,
            unitIds: ['U1'],
            dependsOn: [],
            sourcePaths: ['src/feature.ts', holdoutFile],
            checks: [
              {
                id: 'chk-1',
                acceptanceIds: ['AC-U1-01'],
                level: 1,
                kind: 'automated',
                required: true,
                regressionFor: [],
                sourcePaths: ['src/feature.ts', holdoutFile],
                environmentKeys: ['node-version'],
                runner: { executable: 'node', args: ['--version'], cwd: '.' },
              },
            ],
            requiredReview: false,
            humanApprovalRequired: false,
            recovery: { retry: 'Retry.', rollback: 'Rollback.' },
          },
        ],
      });

      const validated = assertValidPlan(validatePlan(root, suite), suite);
      expect(validated.status).toBe('valid');
      expect(validated.blockedHoldouts).toContain(holdoutFile);
      expect(validated.diagnostics.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);
      expect(validated.manifest.phases[0].sourcePaths).not.toContain(holdoutFile);
      expect(validated.manifest.phases[0].checks[0].sourcePaths).not.toContain(holdoutFile);

      const resume = resumePhase(root, suite, 'P1');
      expect(resume.readTargets.some((t: string) => t.includes('harness/evals/holdouts'))).toBe(false);
      expect(resume.rawReadTargets.some((t: { path: string }) => t.path.includes('harness/evals/holdouts'))).toBe(false);
      expect(resume.diagnostics.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);
      expect(resume.blockedHoldouts).toContain(holdoutFile);

      const workerSpec = generateWorkerSpec(root, suite, 'P1');
      expect(workerSpec.success).toBe(true);
      expect(workerSpec.approvedTargetFiles).not.toContain(holdoutFile);
      expect(workerSpec.blockedHoldouts).toContain(holdoutFile);
      expect(workerSpec.spec!.Prompt).not.toContain(holdoutFile);
      expect(workerSpec.diagnostics!.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);

      const budgeted = budgetReadTargets(root, ['src/feature.ts', holdoutFile], 400);
      expect(budgeted.targets).not.toContain(holdoutFile);
      expect(budgeted.blockedHoldouts).toContain(holdoutFile);
      expect(budgeted.diagnostics.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);
    });

    it('strips holdout paths from Tier 1 CONTEXT.md virtual manifests in validatePlan()', () => {
      const root = makeTempDir('shiftstone-holdout-t1-');
      const suite = 'docs/plans/holdout-t1';
      const holdoutFile = '.shiftstone/harness/evals/holdouts/hidden.test.ts';
      writeRel(root, 'src/ok.ts', 'export const ok = true;\n');
      writeRel(root, holdoutFile, 'export const hidden = true;\n');
      writeRel(
        root,
        `${suite}/CONTEXT.md`,
        `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-holdout-t1
planId: holdout-t1
title: Holdout T1 Test
status: planned
undeclaredInputPolicy: read-only-discovery
inputs:
  - path: src/ok.ts
    role: source-code
    requiredStatus: active
outputs:
  - path: src/ok.ts
    artifactType: code
verificationLevels:
  - L1
exitCriteria:
  - id: EC-01
    level: L1
    command: node --version
    expected: Exit code 0
---
# Holdout T1 Test

### Unit U1 — Update OK
- **Layer:** core
- **Depends On:** []
- **Requirement IDs:** ["REQ-1"]
- **Target Files:**
  - \`src/ok.ts\`
  - \`${holdoutFile}\`
- **Implementation Mechanics:**
  1. Update \`src/ok.ts\`.
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`REQ-1\`): OK works.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Runs \`node --version\`.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`,
      );

      const validated = assertValidPlan(validatePlan(root, suite), suite);
      expect(validated.status).toBe('valid');
      expect(validated.blockedHoldouts).toContain(holdoutFile);
      expect(validated.manifest.phases[0].sourcePaths).not.toContain(holdoutFile);
      expect(validated.manifest.phases[0].newSourcePaths || []).not.toContain(holdoutFile);
    });
  });
});
