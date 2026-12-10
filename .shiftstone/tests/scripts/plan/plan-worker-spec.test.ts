import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { normalizeSuite } from '../../../scripts/lib/plan-schema.js';
import { generateWorkerSpec } from '../../../scripts/lib/plan-worker-spec.js';
import { runOrchestrate } from '../../../scripts/lib/plan-orchestrate.js';

/**
 * These three gates describe engine behaviour (slug resolution, worker-spec bounding,
 * governor halt-on-blocked), so they run against a synthetic suite in a temp workspace.
 * Pointing them at the live `universal-design-system-and-palette-picker` suite made the
 * tests depend on lab-only plan content (absent from a published starter workspace) and
 * made TS-U1-03 execute that suite's real checks, which is why it exceeded 60s.
 */
const SUITE = 'docs/plans/orchestration-demo';
const tempRoots: string[] = [];
let root = '';

function writeRel(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function phaseContract(phaseNo: number, unitId: string, file: string, reqId: string, ac: string): string {
  return `---
type: plan
title: Phase ${phaseNo}
status: planned
timestamp: 2026-12-09T00:00:00.000Z
---

# Phase ${phaseNo}

### Unit ${unitId}: Work
- **Target Files:** \`${file}\`
- **Acceptance Criteria:**
  - \`${ac}\` (\`${reqId}\`): Criteria met.
`;
}

function planUnit(unitId: string, phaseNo: number, file: string, reqId: string, ac: string): string {
  return JSON.stringify(
    {
      schemaVersion: 'plan-unit/v1',
      unitId,
      phaseId: `phase-${phaseNo}`,
      title: `Unit ${unitId}`,
      layer: 'core',
      status: 'planned',
      dependsOn: [],
      requirementIds: [reqId],
      targetFiles: [file],
      acceptanceCriteria: [{ id: ac, requirementId: reqId, criterion: `${ac} behavioral criterion` }],
      testScenarios: [
        { scenarioId: `TS-${unitId}-01`, level: 'L1', description: 'unit scenario', assertion: 'Matches the check verdict' },
      ],
      verificationCommand: 'node --version',
      confidenceScore: 0.95,
    },
    null,
    2,
  );
}

function check(id: string, phaseNo: number, args: string[], sourcePaths: string[]): object {
  return {
    id,
    acceptanceIds: [`AC-U${phaseNo}-01`],
    level: 1,
    kind: 'automated',
    required: true,
    regressionFor: [],
    sourcePaths,
    environmentKeys: ['node-version'],
    runner: { executable: process.execPath, args, cwd: '.' },
  };
}

/** P1 passes (`node --version`); P2 depends on P1 and its check exits non-zero. */
function buildSuite(): void {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-orch-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, '.shiftstone'), { recursive: true });
  writeRel('src/pass.ts', 'export const passed = true;\n');
  writeRel('src/blocked.ts', 'export const blocked = true;\n');
  writeRel(`${SUITE}/README.md`, '# Orchestration Demo\n');
  writeRel(`${SUITE}/phase-1.md`, phaseContract(1, 'U1', 'src/pass.ts', 'REQ-01', 'AC-U1-01'));
  writeRel(`${SUITE}/phase-2.md`, phaseContract(2, 'U2', 'src/blocked.ts', 'REQ-02', 'AC-U2-01'));
  writeRel(`${SUITE}/plan-units/U1.json`, planUnit('U1', 1, 'src/pass.ts', 'REQ-01', 'AC-U1-01'));
  writeRel(`${SUITE}/plan-units/U2.json`, planUnit('U2', 2, 'src/blocked.ts', 'REQ-02', 'AC-U2-01'));
  writeRel(
    `${SUITE}/plan-manifest.json`,
    JSON.stringify(
      {
        schema: 'plan-manifest/v1',
        suiteId: 'orchestration-demo',
        definitionRevision: 1,
        phases: [
          {
            phaseId: 'P1',
            contract: `${SUITE}/phase-1.md`,
            unitIds: ['U1'],
            dependsOn: [],
            riskTier: 'low',
            sourcePaths: ['src/pass.ts'],
            checks: [check('chk-p1', 1, ['--version'], ['src/pass.ts'])],
            requiredReview: false,
            humanApprovalRequired: false,
            recovery: { retry: 'Retry.', rollback: 'Rollback.' },
          },
          {
            phaseId: 'P2',
            contract: `${SUITE}/phase-2.md`,
            unitIds: ['U2'],
            dependsOn: [{ phaseId: 'P1', requires: 'complete', reason: 'P2 consumes the module P1 lands.' }],
            riskTier: 'low',
            sourcePaths: ['src/blocked.ts'],
            checks: [check('chk-p2', 2, ['-e', 'process.exit(1)'], ['src/blocked.ts'])],
            requiredReview: false,
            humanApprovalRequired: false,
            recovery: { retry: 'Retry.', rollback: 'Rollback.' },
          },
        ],
      },
      null,
      2,
    ) + '\n',
  );
}

buildSuite();

afterAll(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 1: Harness Hardening & CLI Ergonomics', () => {
  it('TS-U1-01: normalizeSuite automatically resolves docs/plans/ prefix and cleans slashes', () => {
    const slug = 'orchestration-demo';
    expect(normalizeSuite(root, slug)).toBe(`${SUITE}`);
    expect(normalizeSuite(root, `${slug}/`)).toBe(`${SUITE}`);
    expect(normalizeSuite(root, SUITE)).toBe(`${SUITE}`);
  });

  it('TS-U1-02: generateWorkerSpec emits valid bounded invocation spec under 4,500 tokens', () => {
    const result = generateWorkerSpec(root, SUITE, 'P1');
    expect(result.success, JSON.stringify(result.diagnostics ?? result)).toBe(true);
    expect(result.exitCode).toBe(0);
    expect(result.phaseId).toBe('P1');
    expect(result.tokenEstimate).toBeLessThanOrEqual(4500);

    const spec = result.spec;
    // `success === true` is asserted above; state the spec-presence precondition
    // explicitly so the field accesses below stay non-optional.
    if (!spec) throw new Error('generateWorkerSpec succeeded without an invocation spec');
    expect(spec.TypeName).toBe('self');
    expect(spec.Role).toBe('Ephemeral Plan Worker [P1]');
    expect(spec.Workspace).toBe('inherit');
    expect(spec.Prompt).toContain('Active Assignment: Phase P1');
    expect(spec.Prompt).toContain('Bounded readTargets');
    expect(spec.Prompt).toContain('Required Execution Commands');
  });

  it('TS-U1-03: runOrchestrate halts with exit code 2 when a downstream phase is blocked or incomplete', async () => {
    const res = await runOrchestrate(root, SUITE, { maxRetries: 1 });
    expect(res.exitCode).toBe(2);
    expect(res.status).toBe('blocked');
    // A blocked verdict is only meaningful alongside a per-phase roll-up; assert the
    // precondition rather than optional-chaining past it.
    if (!res.summary) throw new Error('runOrchestrate reported blocked without a governor summary');
    const phaseResults = res.summary.phaseResults;
    expect(phaseResults['P1']?.status, JSON.stringify(phaseResults)).toBe('success');
    const incompletePhase = Object.values(phaseResults).find((p) => p.status !== 'success');
    expect(incompletePhase?.status).toBe('blocked');
  }, 60_000);
});
