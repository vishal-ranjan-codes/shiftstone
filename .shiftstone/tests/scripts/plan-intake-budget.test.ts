import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { budgetReadTargets, resumePhase } from '../../scripts/lib/plan-resume.js';
import { generateWorkerSpec } from '../../scripts/lib/plan-worker-spec.js';
import { savePhaseState } from '../../scripts/lib/plan-storage.js';
import { validatePlan } from '../../scripts/lib/plan-graph.js';
import { snapshot, sha256 } from '../../scripts/lib/plan-source.js';
import { computeDefinitionSha256, phaseScopes, phaseEnvironmentKeys, policyInputs } from '../../scripts/lib/plan-state.js';

function write(root: string, file: string, content: string) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function writeJson(root: string, file: string, value: unknown) {
  write(root, file, JSON.stringify(value, null, 2) + '\n');
}

function makeContract(ids: string[], extraBody = '') {
  return `---
type: "ICM Stage"
title: "Intake budget fixture"
component: "workspace"
---
# Inputs
| ID | Path |
|---|---|
| I1 | src/feature.ts |
# Process
| Unit | Step |
|---|---|
${ids.map((id) => `| ${id} | Implement fixture unit |`).join('\n')}
${ids
  .map(
    (id) => `#### Unit ${id}: Fixture contract
- **Target Files**: src/feature.ts
- **Step-by-Step Implementation Mechanics**: Implement bounded fixture with deterministic behavior.
- \`AC-${id}-01\`: Fixture satisfies intake budget.
- \`TS-${id}-01\`: Runs targeted vitest check.`
  )
  .join('\n')}
${extraBody}
# Outputs
| ID | Destination | Traces |
|---|---|---|
| O1 | src/feature.ts | ${ids[0]} |
# Verification
Level 1: \`pnpm test\`
# Durable Memory
output/log.md
# Human Checkpoint
Retain gates.
# Blocked Conditions
Missing input.
# Failure Conditions
Invalid evidence.
# Bounded Loading & Terminal State
Only declared source. success | no-op | blocked | stalled | exhausted
`;
}

function makeSuiteFixture(opts: { sourceLines?: number; contractExtra?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-intake-'));
  const suite = 'docs/plans/intake-sample';

  // Seed Layer-0 static rules to verify they are excluded from worker readTargets
  write(root, 'AGENTS.md', '# Root orientation\n'.repeat(20));
  write(root, '.shiftstone/static-rules/global.md', '# Global static rule\n'.repeat(20));
  write(root, '.shiftstone/static-rules/governance.md', '# Governance static rule\n'.repeat(20));

  const lineCount = opts.sourceLines ?? 10;
  const srcLines = Array.from({ length: lineCount }, (_, idx) => `export const line${idx + 1} = ${idx + 1}; // deterministic source fixture line padding`).join('\n');
  write(root, 'src/feature.ts', srcLines + '\n');
  write(root, `${suite}/README.md`, '# Sample README\n'.repeat(30));

  const phases = [1, 2].map((i) => {
    const unitId = `U${i}`;
    const stageFile = `${suite}/phase-${i}.md`;
    const unitRecord = {
      schemaVersion: 'plan-unit/v1',
      unitId,
      phaseId: `phase-${i}`,
      title: `Unit ${unitId}`,
      layer: 'core',
      status: 'planned',
      dependsOn: i > 1 ? [`U${i - 1}`] : [],
      requirementIds: [`REQ-${i}`],
      targetFiles: ['src/feature.ts'],
      acceptanceCriteria: [
        {
          id: `AC-${unitId}-01`,
          requirementId: `REQ-${i}`,
          criterion: 'Observable intake budget compliance.',
        },
      ],
      testScenarios: [
        {
          scenarioId: `TS-${unitId}-01`,
          level: 'L1',
          description: 'Runs vitest check',
          assertion: 'Passes',
        },
      ],
      verificationCommand: 'pnpm test',
      confidenceScore: 0.95,
    };
    writeJson(root, `${suite}/plan-units/${unitId}.json`, unitRecord);
    write(root, stageFile, makeContract([unitId], i === 2 ? opts.contractExtra || '' : ''));

    return {
      phaseId: `P${i}`,
      contract: stageFile,
      unitIds: [unitId],
      dependsOn:
        i > 1
          ? [{ phaseId: 'P1', requires: 'complete', reason: 'Needs P1 sealed' }]
          : [],
      sourcePaths: ['src/feature.ts'],
      checks: [
        {
          id: `check-${i}`,
          acceptanceIds: [`AC-${unitId}-01`],
          level: 1,
          kind: 'automated',
          required: true,
          regressionFor: i > 1 ? ['P1'] : [],
          sourcePaths: ['src/feature.ts'],
          environmentKeys: ['node-version'],
          runner: { executable: 'node', args: ['--version'], cwd: '.' },
        },
      ],
      requiredReview: false,
      humanApprovalRequired: false,
      recovery: { retry: 'Retry.', rollback: 'Rollback.' },
    };
  });

  writeJson(root, `${suite}/plan-manifest.json`, {
    schema: 'plan-manifest/v1',
    suiteId: 'intake-sample',
    definitionRevision: 1,
    phases,
  });

  const plan = validatePlan(root, suite);
  return { root, suite, plan };
}

function seedCompleteP1(root: string, suite: string, plan: any) {
  const p1 = plan.manifest.phases[0];
  const snap: any = snapshot(root, phaseScopes(p1), phaseEnvironmentKeys(p1));
  const defHash = computeDefinitionSha256(root, suite, p1, plan.units, policyInputs(root));
  const rawPath = `${suite}/output/raw.txt`;
  write(root, rawPath, 'ok\n');
  const rawRef = { path: rawPath, sha256: sha256(fs.readFileSync(path.join(root, rawPath))) };

  // 40 KB bloated attempt-001.json that MUST be excluded from worker readTargets
  const handoff = {
    schema: 'plan-handoff/v1',
    suiteId: plan.manifest.suiteId,
    phaseId: 'P1',
    attempt: 1,
    previousRef: null,
    definitionSha256: defHash,
    recordedAt: '2026-12-08T10:00:00Z',
    actor: { id: 'maker', role: 'maker' },
    event: 'close',
    implementation: 'implemented',
    terminalState: 'success',
    summary: 'P1 complete with padded history: ' + 'x'.repeat(40 * 1024),
    changes: [{ path: 'src/feature.ts', reason: 'Change', unitIds: ['U1'] }],
    deviations: [],
    materialContext: [],
    issues: [],
    entrySnapshot: snap,
    exitSnapshot: structuredClone(snap),
    checks: [
      {
        checkId: 'check-1',
        result: 'passed',
        observedAt: '2026-12-08T10:00:00Z',
        sourceDigest: snap.scopeDigest,
        environmentDigest: snap.environmentDigest,
        exitCode: 0,
        evidenceRefs: [rawRef],
        reason: 'Passed',
      },
    ],
    reviewRefs: [],
    approvalRefs: [],
    reviewRequest: null,
    next: { phaseId: 'P2', entryConditions: [], firstAction: 'Proceed to P2' },
    preservation: [],
  };

  const handoffPath = `${suite}/output/handoffs/P1/attempt-001.json`;
  const handoffContent = JSON.stringify(handoff, null, 2) + '\n';
  const handoffRef = { path: handoffPath, sha256: sha256(Buffer.from(handoffContent)) };
  savePhaseState(root, suite, { handoff, handoffRef });

  // Compact ~200-token P1-summary.md + progress.md
  const summaryText = '# P1 Summary\n- Outcome: complete\n' + 'Summary detail line.\n'.repeat(30);
  write(root, `${suite}/output/handoffs/P1-summary.md`, summaryText);
  write(root, `${suite}/output/progress.md`, '# Progress: intake-sample\n\n## P1 (2026-12-08)\n- Outcome: sealed complete\n');
}

describe('Unit U9 — True Content-Based 4,500-Token Intake Budget (REQ-09)', () => {
  it('TS-U9-01 (L1): resumePhase includes P1-summary.md and progress.md while excluding 40KB attempt-001.json and Layer-0 static rules', () => {
    const { root, suite, plan } = makeSuiteFixture({ sourceLines: 12 });
    seedCompleteP1(root, suite, plan);

    const res = resumePhase(root, suite, 'P2', { mode: 'implement' });
    expect(res.ready).toBe(true);
    expect(res.exitCode).toBe(0);
    expect(res.readTargets.some((t: string) => t.includes('P1-summary.md'))).toBe(true);
    expect(res.readTargets.some((t: string) => t.includes('progress.md'))).toBe(true);
    expect(res.readTargets.some((t: string) => t.includes('attempt-001.json'))).toBe(false);
    expect(res.readTargets.some((t: string) => t.endsWith('README.md'))).toBe(false);
    expect(res.readTargets.some((t: string) => t === 'AGENTS.md' || t.includes('static-rules'))).toBe(false);

    expect(typeof res.totalIntakeTokens).toBe('number');
    expect(typeof res.promptWrapperTokens).toBe('number');
    expect(typeof res.readTargetDiskTokens).toBe('number');
    expect(res.totalIntakeTokens).toBe(res.promptWrapperTokens + res.readTargetDiskTokens);
    expect(res.totalIntakeTokens).toBeLessThanOrEqual(4500);

    const worker = generateWorkerSpec(root, suite, 'P2');
    expect(worker.success).toBe(true);
    expect(worker.totalIntakeTokens).toBe(worker.promptWrapperTokens! + worker.readTargetDiskTokens!);
    expect(worker.totalIntakeTokens).toBeLessThanOrEqual(4500);
  });

  it('TS-U9-02 (L1): oversized source file (>800 tok) auto-downgrades to #Lstart-Lend slice; 6,000-token mandatory contract triggers INTAKE_BUDGET_EXCEEDED', () => {
    // Part A: Oversized source file (>800 tokens -> ~150 lines * ~60 chars = 9000 chars = 2250 tokens)
    const { root, suite, plan } = makeSuiteFixture({ sourceLines: 150 });
    seedCompleteP1(root, suite, plan);

    const slicedResume = resumePhase(root, suite, 'P2', { mode: 'implement' });
    expect(slicedResume.ready).toBe(true);
    expect(slicedResume.exitCode).toBe(0);
    const slicedSrc = slicedResume.readTargets.find((t: string) => t.startsWith('src/feature.ts'));
    expect(slicedSrc).toBeDefined();
    expect(slicedSrc).toMatch(/^src\/feature\.ts#L\d+-L\d+$/);
    expect(slicedResume.totalIntakeTokens).toBeLessThanOrEqual(4500);

    // Direct budgetReadTargets verification
    const direct = budgetReadTargets(root, ['src/feature.ts'], 800);
    expect(direct.exceeded).toBe(false);
    expect(direct.targets[0]).toMatch(/^src\/feature\.ts#L1-L\d+$/);
    expect(direct.readTargetDiskTokens).toBeLessThanOrEqual(800);

    // Part B: Mandatory 6,000-token contract (24,000+ chars) triggers INTAKE_BUDGET_EXCEEDED
    const bloat = '\n' + 'Mandatory acceptance requirement detail line padding.\n'.repeat(480);
    const overflow = makeSuiteFixture({ sourceLines: 10, contractExtra: bloat });
    seedCompleteP1(overflow.root, overflow.suite, overflow.plan);

    const overflowRes = resumePhase(overflow.root, overflow.suite, 'P2', { mode: 'implement' });
    expect(overflowRes.ready).toBe(false);
    expect(overflowRes.exitCode).not.toBe(0);
    expect(overflowRes.diagnostics.some((d: { code: string }) => d.code === 'INTAKE_BUDGET_EXCEEDED')).toBe(true);

    const overflowSpec = generateWorkerSpec(overflow.root, overflow.suite, 'P2');
    expect(overflowSpec.success).toBe(false);
    expect(overflowSpec.error).toContain('INTAKE_BUDGET_EXCEEDED');
  });
});
