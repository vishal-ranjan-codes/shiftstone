import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { generateWorkerSpec } from '../../scripts/lib/plan-worker-spec.js';
import {
  loadModelRouting,
  resolveSubagentModel,
  tierToSubagentModel,
} from '../../context/model-routing.ts';

function write(root: string, file: string, content: string) {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function writeJson(root: string, file: string, value: unknown) {
  write(root, file, JSON.stringify(value, null, 2) + '\n');
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeRoutingSuite() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-routing-'));
  const suite = 'docs/plans/routing-sample';
  write(root, 'src/doc.md', '# Documentation\n');
  write(root, 'src/core.ts', 'export const core = true;\n');
  write(root, `${suite}/README.md`, '# Routing Sample\n');

  const phases = [
    {
      phaseId: 'P1',
      contract: `${suite}/phase-1.md`,
      unitIds: ['U1'],
      dependsOn: [],
      riskTier: 'low',
      modelTier: 'fast',
      sourcePaths: ['src/doc.md'],
      checks: [
        {
          id: 'c1',
          acceptanceIds: ['AC-U1-01'],
          level: 1,
          kind: 'automated',
          required: true,
          regressionFor: [],
          sourcePaths: ['src/doc.md'],
          environmentKeys: ['node-version'],
          runner: { executable: 'node', args: ['--version'], cwd: '.' },
        },
      ],
      requiredReview: false,
      humanApprovalRequired: false,
      recovery: { retry: 'Retry.', rollback: 'Rollback.' },
    },
    {
      phaseId: 'P2',
      contract: `${suite}/phase-2.md`,
      unitIds: ['U2'],
      dependsOn: [],
      riskTier: 'high',
      modelTier: 'frontier',
      sourcePaths: ['src/core.ts'],
      checks: [
        {
          id: 'c2',
          acceptanceIds: ['AC-U2-01'],
          level: 1,
          kind: 'automated',
          required: true,
          regressionFor: [],
          sourcePaths: ['src/core.ts'],
          environmentKeys: ['node-version'],
          runner: { executable: 'node', args: ['--version'], cwd: '.' },
        },
      ],
      requiredReview: true,
      humanApprovalRequired: false,
      recovery: { retry: 'Retry.', rollback: 'Rollback.' },
    },
    {
      phaseId: 'P3',
      contract: `${suite}/phase-3.md`,
      unitIds: ['U3'],
      dependsOn: [],
      riskTier: 'low',
      sourcePaths: ['src/core.ts'],
      checks: [
        {
          id: 'c3',
          acceptanceIds: ['AC-U3-01'],
          level: 1,
          kind: 'automated',
          required: true,
          regressionFor: [],
          sourcePaths: ['src/core.ts'],
          environmentKeys: ['node-version'],
          runner: { executable: 'node', args: ['--version'], cwd: '.' },
        },
      ],
      requiredReview: false,
      humanApprovalRequired: false,
      recovery: { retry: 'Retry.', rollback: 'Rollback.' },
    },
  ];

  for (const p of phases) {
    const unitId = p.unitIds[0];
    const reqNum = unitId.slice(1);
    writeJson(root, `${suite}/plan-units/${unitId}.json`, {
      schemaVersion: 'plan-unit/v1',
      unitId,
      phaseId: `phase-${reqNum}`,
      title: `Unit ${unitId}`,
      layer: 'core',
      status: 'planned',
      dependsOn: [],
      requirementIds: [`REQ-${reqNum}`],
      targetFiles: p.sourcePaths,
      acceptanceCriteria: [
        { id: `AC-${unitId}-01`, requirementId: `REQ-${reqNum}`, criterion: 'Pass criteria.' },
      ],
      testScenarios: [
        { scenarioId: `TS-${unitId}-01`, level: 'L1', description: 'Run targeted unit test', assertion: 'Exits with code 0' },
      ],
      verificationCommand: 'pnpm test',
      confidenceScore: 0.95,
    });
    write(
      root,
      p.contract,
      `---
type: "ICM Stage"
title: "Stage ${p.phaseId}"
component: "core"
---
# Inputs
| ID | Path |
|---|---|
| I1 | ${p.sourcePaths[0]} |
# Process
| Unit | Step |
|---|---|
| ${unitId} | Execute unit ${unitId} |
#### Unit ${unitId}: Fixture unit
- **Target Files**: ${p.sourcePaths[0]}
- **Step-by-Step Implementation Mechanics**: Implement bounded routing fixture with deterministic verification.
- \`AC-${unitId}-01\`: Pass.
- \`TS-${unitId}-01\`: Pass.
# Outputs
| ID | Destination | Traces |
|---|---|---|
| O1 | ${p.sourcePaths[0]} | ${unitId} |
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
`
    );
  }

  writeJson(root, `${suite}/plan-manifest.json`, {
    schema: 'plan-manifest/v1',
    suiteId: 'routing-sample',
    definitionRevision: 1,
    phases,
  });

  return { root, suite };
}

describe('Unit U11 — 3-Tier KV-Cache Prefix Ordering & Real Model Routing (REQ-11)', () => {
  it('TS-U11-01 (L1): Tier 1 static prefix produces identical SHA-256 hash across distinct phases and timestamps with zero UUIDs/timestamps', () => {
    const { root, suite } = makeRoutingSuite();
    const res1 = generateWorkerSpec(root, suite, 'P1');
    const res2 = generateWorkerSpec(root, suite, 'P2');

    expect(res1.success, res1.error).toBe(true);
    expect(res2.success, res2.error).toBe(true);
    expect(res1.promptTiers?.tier1).toBeTruthy();
    expect(res2.promptTiers?.tier1).toBeTruthy();

    const tier1A = res1.promptTiers!.tier1;
    const tier1B = res2.promptTiers!.tier1;
    expect(sha256(tier1A)).toBe(sha256(tier1B));
    expect(res1.spec!.Prompt.startsWith(tier1A)).toBe(true);
    expect(res2.spec!.Prompt.startsWith(tier1B)).toBe(true);

    // Zero timestamps or UUIDs in Tier 1 prefix
    expect(tier1A).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(tier1A).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    // cacheHints metadata present
    expect(res1.cacheHints).toEqual(expect.objectContaining({ enableEphemeralCacheControl: true }));
    expect(res1.spec!.cacheHints).toEqual(expect.objectContaining({ enableEphemeralCacheControl: true }));
    const singleTurn = generateWorkerSpec(root, suite, 'P1', { expectedTurns: 1 });
    expect(singleTurn.cacheHints!.enableEphemeralCacheControl).toBe(false);
  });

  it('TS-U11-02 (L1): routes low-risk/doc/review phases to Model "flash" and high-risk/implementation to "inherit", honoring explicit overrides', () => {
    const routing = loadModelRouting();
    expect(routing.task_classes.root_cause_diagnosis).toBe('frontier');
    expect(routing.task_classes.triage_override).toBe('frontier');
    expect(routing.task_classes.handoff_summary).toBe('fast');
    expect(routing.task_classes.garbage_collection).toBe('fast');
    expect(tierToSubagentModel('fast')).toBe('flash');
    expect(tierToSubagentModel('frontier')).toBe('inherit');
    expect(resolveSubagentModel(routing, { task_class: 'documentation' }).model).toBe('flash');
    expect(resolveSubagentModel(routing, { task_class: 'implementation' }).model).toBe('inherit');

    const { root, suite } = makeRoutingSuite();
    const docSpec = generateWorkerSpec(root, suite, 'P1');
    expect(docSpec.spec!.Model).toBe('flash');

    const implSpec = generateWorkerSpec(root, suite, 'P2');
    expect(implSpec.spec!.Model).toBe('inherit');

    const reviewSpec = generateWorkerSpec(root, suite, 'P3', { taskClass: 'review' });
    expect(reviewSpec.spec!.Model).toBe('flash');

    const lowRiskSpec = generateWorkerSpec(root, suite, 'P3');
    expect(lowRiskSpec.spec!.Model).toBe('flash');

    // Explicit override always wins
    const overrideSpec = generateWorkerSpec(root, suite, 'P1', { model: 'pro' });
    expect(overrideSpec.spec!.Model).toBe('pro');
  });
});
