import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { deriveState, projectionAxes, dependencyReady, renderStatusTable, projectPhase } from '../../../scripts/lib/plan-state.js';
import { snapshot, sha256, digest, definitionHash } from '../../../scripts/lib/plan-source.js';
import { beginPhase, closePhase } from '../../../scripts/lib/plan-execution.js';
import { validateSchema } from '../../../scripts/lib/plan-schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURES_DIR = path.join(ROOT, 'tests/fixtures/planning');

function loadJson(file: string) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8'));
}

describe('Unit U7 — Deterministic State Projector (plan-state.js) (REQ-07)', () => {
  const manifest = loadJson('manifest-valid.json');
  const handoff = loadJson('handoff-valid.json');

  it('AC-U7-01 / TS-U7-01 (L1): deriveState projects 4 status axes and marks acceptance complete only when all gates pass with 0 blocking issues', () => {
    // 1. Fully compliant case: implemented, all checks passed, disjoint review approved, 0 blocking issues
    const validReport = {
      schemaVersion: 'checker-report/v1',
      reportId: 'RPT-20261027-001',
      timestamp: '2026-10-27T12:00:00.000Z',
      targetId: 'P1',
      makerAgentId: 'synthetic-maker',
      reviewerAgentId: 'synthetic-reviewer',
      contextIsolation: 'disjoint',
      executionMode: 'full',
      autofixPolicy: 'report-only',
      lensesApplied: ['core-lens'],
      dimensions: {
        task_success: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes specs' },
        tool_use_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Clean tools' },
        trajectory_compliance: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Strict ICM' },
        hallucination: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'No hallucinations' },
        response_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Thorough output' },
      },
      scoring: {
        weightedRawScore: 2.0,
        maxRawScore: 2.0,
        normalizedScore: 100,
        thresholdScore: 80,
        gateAPassed: true,
        gateBPassed: true,
      },
      findings: [],
      status: 'APPROVED',
    };

    const stateComplete = deriveState(manifest, [handoff], [validReport]);
    expect(stateComplete.schema).toBe('plan-state/v1');
    expect(stateComplete.suiteId).toBe(manifest.suiteId);

    const schemaErrors = validateSchema(stateComplete, 'plan-state/v1');
    expect(schemaErrors).toEqual([]);

    const p1State = stateComplete.phases.find((p) => p.phaseId === 'P1');
    expect(p1State).toBeDefined();
    expect(p1State?.implementation).toBe('implemented');
    expect(p1State?.verification).toBe('passed');
    expect(p1State?.review).toBe('approved');
    expect(p1State?.acceptance).toBe('complete');
  });

  it('AC-U7-02 (REQ-07): Evaluates verification freshness: failing check -> failed; missing check -> pending; unattempted -> not-run', () => {
    // A: Failing check
    const failingHandoff = structuredClone(handoff);
    failingHandoff.checks[0].result = 'failed';
    failingHandoff.checks[0].exitCode = 1;
    const stateFailed = deriveState(manifest, [failingHandoff], []);
    const p1Failed = stateFailed.phases.find((p) => p.phaseId === 'P1');
    expect(p1Failed?.verification).toBe('failed');
    expect(p1Failed?.acceptance).toBe('open');

    // B: Pending check (e.g. stale digest / fresh === false or pending visual test) -> pending
    const pendingHandoff = structuredClone(handoff);
    pendingHandoff.checks[0].fresh = false; // Stale digest or pending
    const statePending = deriveState(manifest, [pendingHandoff], []);
    const p1Pending = statePending.phases.find((p) => p.phaseId === 'P1');
    expect(p1Pending?.verification).toBe('pending');
    expect(p1Pending?.acceptance).toBe('open');

    // C: Not run
    const notRunHandoff = structuredClone(handoff);
    notRunHandoff.checks = notRunHandoff.checks.map((c: any) => ({ ...c, result: 'not-run' }));
    const stateNotRun = deriveState(manifest, [notRunHandoff], []);
    const p1NotRun = stateNotRun.phases.find((p) => p.phaseId === 'P1');
    expect(p1NotRun?.verification).toBe('not-run');
  });

  it('AC-U7-03 (REQ-07): Evaluates independent review: maps disjoint + distinct reviewer report, rejects same actor or nondisjoint', () => {
    // Same actor (maker === reviewer) -> review pending / invalid
    const invalidActorReport = {
      schemaVersion: 'checker-report/v1',
      reportId: 'RPT-20261027-002',
      targetId: 'P1',
      makerAgentId: 'synthetic-maker',
      reviewerAgentId: 'synthetic-maker', // SAME actor!
      contextIsolation: 'disjoint',
      status: 'APPROVED',
      scoring: { normalizedScore: 90 },
    };
    const stateSameActor = deriveState(manifest, [handoff], [invalidActorReport]);
    const p1SameActor = stateSameActor.phases.find((p) => p.phaseId === 'P1');
    expect(p1SameActor?.review).toBe('pending');
    expect(p1SameActor?.acceptance).toBe('open');

    // Non-disjoint report
    const nonDisjointReport = {
      schemaVersion: 'checker-report/v1',
      reportId: 'RPT-20261027-003',
      targetId: 'P1',
      makerAgentId: 'synthetic-maker',
      reviewerAgentId: 'distinct-reviewer',
      contextIsolation: 'shared', // NOT disjoint!
      status: 'APPROVED',
      scoring: { normalizedScore: 90 },
    };
    const stateNonDisjoint = deriveState(manifest, [handoff], [nonDisjointReport]);
    const p1NonDisjoint = stateNonDisjoint.phases.find((p) => p.phaseId === 'P1');
    expect(p1NonDisjoint?.review).toBe('pending');

    // Rejected report
    const rejectedReport = {
      schemaVersion: 'checker-report/v1',
      reportId: 'RPT-20261027-004',
      targetId: 'P1',
      makerAgentId: 'synthetic-maker',
      reviewerAgentId: 'distinct-reviewer',
      contextIsolation: 'disjoint',
      status: 'REJECTED',
      scoring: { normalizedScore: 50 },
    };
    const stateRejected = deriveState(manifest, [handoff], [rejectedReport]);
    const p1Rejected = stateRejected.phases.find((p) => p.phaseId === 'P1');
    expect(p1Rejected?.review).toBe('rejected');
    expect(p1Rejected?.acceptance).toBe('open');
  });

  it('asserts blocking issues hold acceptance open even when all other gates pass', () => {
    const validReport = {
      targetId: 'P1',
      reviewerAgentId: 'distinct-reviewer',
      contextIsolation: 'disjoint',
      status: 'APPROVED',
      scoring: { normalizedScore: 95 },
    };

    const blockedHandoff = structuredClone(handoff);
    blockedHandoff.issues = [
      {
        id: 'critical-blocking-issue',
        summary: 'Regression found in core',
        owner: 'qa',
        impact: 'blocks release',
        blockingPhaseIds: ['P1'],
        evidenceRefs: [],
      },
    ];

    const stateBlocked = deriveState(manifest, [blockedHandoff], [validReport]);
    const p1 = stateBlocked.phases.find((p) => p.phaseId === 'P1');
    expect(p1?.acceptance).toBe('open');
  });

  it('renders markdown status table correctly', () => {
    const phases = [
      { phaseId: 'P1', implementation: 'implemented', verification: 'passed', review: 'approved', acceptance: 'complete' },
      { phaseId: 'P2', implementation: 'in-progress', verification: 'pending', review: 'not-requested', acceptance: 'open' },
    ];
    const table = renderStatusTable(phases);
    expect(table).toContain('| Phase | Implementation | Verification | Review | Acceptance |');
    expect(table).toContain('| P1 | implemented | passed | approved | complete |');
    expect(table).toContain('| P2 | in-progress | pending | not-requested | open |');
  });

  it('dependencyReady correctly verifies predecessor readiness', () => {
    const completeAxes = { implementation: 'implemented', verification: 'passed', review: 'approved', acceptance: 'complete' };
    const openAxes = { implementation: 'in-progress', verification: 'pending', review: 'not-requested', acceptance: 'open' };

    expect(dependencyReady(completeAxes, { phaseId: 'P1', requires: 'complete', reason: 'Consumes P1' })).toBe(true);
    expect(dependencyReady(openAxes, { phaseId: 'P1', requires: 'complete', reason: 'Consumes P1' })).toBe(false);
    expect(dependencyReady(completeAxes, { phaseId: 'P1', requires: 'complete', reason: 'Consumes P1' }, { blockingIssue: true })).toBe(false);
  });

  it('AC-U7-05: projectionAxes correctly marks open acceptance and captures failed/unapproved states', () => {
    const axes = projectionAxes({
      implementation: 'in-progress',
      checks: [{ id: 'chk-1', required: true, result: 'failed', fresh: true }],
      definitionFresh: true,
      requiredReview: true,
      reviewVerdict: 'REJECTED',
      reviewRequested: true,
      reviewFresh: true,
      disjoint: true,
      distinctActor: true,
      humanApprovalRequired: true,
      humanApprovalValid: false,
      blockingIssue: true,
    });

    expect(axes.acceptance).toBe('open');
    expect(axes.verification).toBe('failed');
    expect(axes.review).toBe('rejected');
    expect(axes.implementation).toBe('in-progress');
  });
});

function writeTempFile(root: string, rel: string, content: string) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function makeSuiteFixture(root: string, options: { withGit?: boolean } = {}) {
  const suite = 'docs/plans/sample';
  writeTempFile(root, 'src/a.ts', 'export const a = 1;\n');
  writeTempFile(
    root,
    `${suite}/README.md`,
    '---\ntype: plan\ntitle: Sample\n---\n<!-- plan-status:start -->\n<!-- plan-status:end -->\n'
  );
  writeTempFile(root, `${suite}/phase-1.md`, '---\ntype: plan\ntitle: Phase 1\n---\n# Phase 1\n');
  writeTempFile(root, `${suite}/phase-2.md`, '---\ntype: plan\ntitle: Phase 2\n---\n# Phase 2\n');
  writeTempFile(root, `${suite}/phase-3.md`, '---\ntype: plan\ntitle: Phase 3\n---\n# Phase 3\n');

  const manifest = {
    schema: 'plan-manifest/v1',
    suiteId: 'sample',
    definitionRevision: 1,
    phases: [
      {
        phaseId: 'P1',
        contract: `${suite}/phase-1.md`,
        unitIds: ['U1'],
        dependsOn: [],
        sourcePaths: ['src'],
        checks: [
          {
            id: 'chk-p1',
            kind: 'manual',
            required: true,
            level: 1,
            acceptanceIds: ['AC-U1-01'],
            regressionFor: [],
            sourcePaths: ['src'],
            environmentKeys: [],
            procedure: 'Verify P1',
          },
        ],
        requiredReview: true,
        humanApprovalRequired: false,
        recovery: { retry: 'Re-run check', rollback: 'Revert src' },
      },
      {
        phaseId: 'P2',
        contract: `${suite}/phase-2.md`,
        unitIds: ['U2'],
        dependsOn: [{ phaseId: 'P1', requires: 'complete', reason: 'After P1' }],
        sourcePaths: ['src'],
        checks: [
          {
            id: 'chk-p2',
            kind: 'manual',
            required: true,
            level: 1,
            acceptanceIds: ['AC-U2-01'],
            regressionFor: [],
            sourcePaths: ['src'],
            environmentKeys: [],
            procedure: 'Verify P2',
          },
        ],
        requiredReview: false,
        humanApprovalRequired: false,
        recovery: { retry: 'Re-run check', rollback: 'Revert src' },
      },
      {
        phaseId: 'P3',
        contract: `${suite}/phase-3.md`,
        unitIds: ['U3'],
        dependsOn: [{ phaseId: 'P2', requires: 'complete', reason: 'After P2' }],
        sourcePaths: ['src'],
        checks: [
          {
            id: 'chk-p3',
            kind: 'manual',
            required: true,
            level: 1,
            acceptanceIds: ['AC-U3-01'],
            regressionFor: [],
            sourcePaths: ['src'],
            environmentKeys: [],
            procedure: 'Verify P3',
          },
        ],
        requiredReview: false,
        humanApprovalRequired: false,
        recovery: { retry: 'Re-run check', rollback: 'Revert src' },
      },
    ],
  };

  writeTempFile(root, `${suite}/plan-manifest.json`, JSON.stringify(manifest, null, 2));
  const plan = { suite, manifest, units: [] };

  if (options.withGit) {
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: root, stdio: 'ignore' });
  }

  return { suite, manifest, plan };
}

describe('Phase 1 Hardening — Attribution, Git Scope & Doc Exemption', () => {
  it('TS-U1-01 (L1) & TS-U1-02 (L1): downstream closed phase attribution preserves P1 complete, while unattributed edits mark P1 open', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-u1-'));
    try {
      const { suite, manifest, plan } = makeSuiteFixture(root);
      const p1 = manifest.phases[0];
      const p2 = manifest.phases[1];

      // P1 entry & exit snapshots
      const p1Entry = snapshot(root, ['src'], []);
      writeTempFile(root, 'src/a.ts', 'export const a = 2;\n');
      const p1Exit = snapshot(root, ['src'], [], {}, { previousFiles: p1Entry.files });

      const evPath = `${suite}/output/chk-p1.txt`;
      writeTempFile(root, evPath, 'ok\n');
      const evRef = { path: evPath, sha256: sha256(fs.readFileSync(path.join(root, evPath))) };

      const p1DefSha = definitionHash(root, suite, p1, [], []);
      const reviewPath = `${suite}/output/review-p1.json`;
      const reviewReport = {
        schemaVersion: 'checker-report/v1',
        reportId: 'RPT-20261205-001',
        timestamp: '2026-12-05T10:00:00.000Z',
        targetId: 'P1',
        makerAgentId: 'maker',
        reviewerAgentId: 'checker',
        contextIsolation: 'disjoint',
        executionMode: 'full',
        autofixPolicy: 'report-only',
        lensesApplied: ['core-lens'],
        dimensions: {
          task_success: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes checks' },
          tool_use_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes checks' },
          trajectory_compliance: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes checks' },
          hallucination: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes checks' },
          response_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Passes checks' },
        },
        scoring: {
          weightedRawScore: 2.0,
          maxRawScore: 2.0,
          normalizedScore: 100,
          thresholdScore: 80,
          gateAPassed: true,
          gateBPassed: true,
        },
        findings: [],
        status: 'APPROVED',
      };
      writeTempFile(root, reviewPath, JSON.stringify(reviewReport, null, 2));
      const reviewRef = { path: reviewPath, sha256: sha256(fs.readFileSync(path.join(root, reviewPath))) };

      const p1Handoff = {
        schema: 'plan-handoff/v1',
        suiteId: 'sample',
        phaseId: 'P1',
        attempt: 1,
        previousRef: null,
        definitionSha256: p1DefSha,
        recordedAt: '2026-12-05T10:00:00.000Z',
        actor: { id: 'maker', role: 'maker' },
        event: 'close',
        implementation: 'implemented',
        terminalState: 'success',
        summary: 'P1 done',
        changes: [{ path: 'src/a.ts', unitIds: ['U1'], reason: 'Updated a' }],
        deviations: [],
        materialContext: [],
        issues: [],
        entrySnapshot: p1Entry,
        exitSnapshot: p1Exit,
        checks: [
          {
            checkId: 'chk-p1',
            result: 'passed',
            observedAt: '2026-12-05T10:00:00.000Z',
            sourceDigest: p1Exit.scopeDigest,
            environmentDigest: p1Exit.environmentDigest,
            exitCode: null,
            evidenceRefs: [evRef],
            reason: 'Passed',
          },
        ],
        reviewRefs: [reviewRef],
        approvalRefs: [],
        reviewRequest: null,
        next: { phaseId: 'P2', entryConditions: [], firstAction: 'Run P2' },
        preservation: [],
      };

      // Now P2 modifies src/a.ts and adds src/b.ts and closes
      const p2Entry = snapshot(root, ['src'], []);
      writeTempFile(root, 'src/a.ts', 'export const a = 3;\n');
      writeTempFile(root, 'src/b.ts', 'export const b = 1;\n');
      const p2Exit = snapshot(root, ['src'], [], {}, { previousFiles: p2Entry.files });
      const p2DefSha = definitionHash(root, suite, p2, [], []);

      const p2Handoff = {
        schema: 'plan-handoff/v1',
        suiteId: 'sample',
        phaseId: 'P2',
        attempt: 1,
        previousRef: null,
        definitionSha256: p2DefSha,
        recordedAt: '2026-12-05T10:05:00.000Z',
        actor: { id: 'maker', role: 'maker' },
        event: 'close',
        implementation: 'implemented',
        terminalState: 'success',
        summary: 'P2 done',
        changes: [
          { path: 'src/a.ts', unitIds: ['U2'], reason: 'Updated a for P2' },
          { path: 'src/b.ts', unitIds: ['U2'], reason: 'Added b for P2' },
        ],
        deviations: [],
        materialContext: [],
        issues: [],
        entrySnapshot: p2Entry,
        exitSnapshot: p2Exit,
        checks: [
          {
            checkId: 'chk-p2',
            result: 'passed',
            observedAt: '2026-12-05T10:05:00.000Z',
            sourceDigest: p2Exit.scopeDigest,
            environmentDigest: p2Exit.environmentDigest,
            exitCode: null,
            evidenceRefs: [evRef],
            reason: 'Passed',
          },
        ],
        reviewRefs: [],
        approvalRefs: [],
        reviewRequest: null,
        next: { phaseId: 'P3', entryConditions: [], firstAction: 'Run P3' },
        preservation: [],
      };

      const suiteHandoffs = new Map([
        ['P1', p1Handoff],
        ['P2', p2Handoff],
      ]);

      // TS-U1-01: P1 remains complete with DOWNSTREAM_SUPERSEDED and P3 dependencyReady passes
      const p1Proj = projectPhase(root, plan, p1, p1Handoff, { policyPaths: [], suiteHandoffs });
      expect(p1Proj.diagnostics.filter((d) => d.code !== 'DOWNSTREAM_SUPERSEDED')).toEqual([]);
      expect(p1Proj.verification).toBe('passed');
      expect(p1Proj.review).toBe('approved');
      expect(p1Proj.acceptance).toBe('complete');
      expect(p1Proj.diagnostics.some((d) => d.code === 'DOWNSTREAM_SUPERSEDED')).toBe(true);
      expect(p1Proj.diagnostics.some((d) => d.code === 'STALE_PHASE_SOURCE')).toBe(false);

      const p2Proj = projectPhase(root, plan, p2, p2Handoff, { policyPaths: [], suiteHandoffs });
      expect(dependencyReady(p2Proj, manifest.phases[2].dependsOn[0])).toBe(true);

      // TS-U1-02: Unattributed external edit outside P2 causes STALE_PHASE_SOURCE and open acceptance
      writeTempFile(root, 'src/unattributed.ts', 'export const rogue = true;\n');
      const p1Rogue = projectPhase(root, plan, p1, p1Handoff, { policyPaths: [], suiteHandoffs });
      expect(p1Rogue.acceptance).toBe('open');
      expect(p1Rogue.diagnostics.some((d) => d.code === 'STALE_PHASE_SOURCE')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('TS-U2-01 (L2): external git commit while P1 is open does not trigger UNDECLARED_CHANGE on close', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-u2-git-'));
    try {
      const { suite, manifest } = makeSuiteFixture(root, { withGit: true });
      manifest.phases[0].requiredReview = false;
      writeTempFile(root, `${suite}/plan-manifest.json`, JSON.stringify(manifest, null, 2));
      execFileSync('git', ['add', '.'], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'disable review for P1'], { cwd: root, stdio: 'ignore' });

      const beginRes = beginPhase(root, suite, 'P1');
      expect(beginRes.diagnostics).toBeUndefined();
      expect(beginRes.error).toBeUndefined();
      expect(beginRes.exitCode).toBe(0);

      // External commit touches a file inside P1's shared directory src/
      writeTempFile(root, 'src/external.ts', 'export const ext = 1;\n');
      execFileSync('git', ['add', 'src/external.ts'], { cwd: root, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'external bystander commit'], { cwd: root, stdio: 'ignore' });

      const evPath = `${suite}/output/chk-p1.txt`;
      writeTempFile(root, evPath, 'ok\n');
      const evRef = { path: evPath, sha256: sha256(fs.readFileSync(path.join(root, evPath))) };
      const currentSnap = snapshot(root, ['src'], []);

      const closeRes = closePhase(root, suite, 'P1', {
        summary: 'Close P1 cleanly despite external commit',
        changes: [],
        checks: [
          {
            checkId: 'chk-p1',
            result: 'passed',
            observedAt: '2026-12-05T10:10:00.000Z',
            sourceDigest: currentSnap.scopeDigest,
            environmentDigest: currentSnap.environmentDigest,
            exitCode: null,
            evidenceRefs: [evRef],
            reason: 'Passed',
          },
        ],
      });

      expect(closeRes.exitCode).toBe(0);
      expect(closeRes.success).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('TS-U2-02 (L1): exempts plan and Bible doc paths in handoff.changes from CHANGE_SCOPE', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-u2-doc-'));
    try {
      const { suite, manifest, plan } = makeSuiteFixture(root);
      const p1 = manifest.phases[0];
      p1.requiredReview = false;

      writeTempFile(root, 'docs/bible/log.md', '# Bible Log\n');
      const snap = snapshot(root, ['src'], []);
      const evPath = `${suite}/output/chk-p1.txt`;
      writeTempFile(root, evPath, 'ok\n');
      const evRef = { path: evPath, sha256: sha256(fs.readFileSync(path.join(root, evPath))) };

      const handoff = {
        schema: 'plan-handoff/v1',
        suiteId: 'sample',
        phaseId: 'P1',
        attempt: 1,
        previousRef: null,
        definitionSha256: definitionHash(root, suite, p1, [], []),
        recordedAt: '2026-12-05T10:00:00.000Z',
        actor: { id: 'maker', role: 'maker' },
        event: 'close',
        implementation: 'implemented',
        terminalState: 'success',
        summary: 'P1 with doc updates',
        changes: [
          { path: 'docs/plans/sample/phase-1.md', unitIds: ['U1'], reason: 'Update phase doc' },
          { path: 'docs/bible/log.md', unitIds: ['U1'], reason: 'Update Bible log' },
        ],
        deviations: [],
        materialContext: [],
        issues: [],
        entrySnapshot: snap,
        exitSnapshot: snap,
        checks: [
          {
            checkId: 'chk-p1',
            result: 'passed',
            observedAt: '2026-12-05T10:00:00.000Z',
            sourceDigest: snap.scopeDigest,
            environmentDigest: snap.environmentDigest,
            exitCode: null,
            evidenceRefs: [evRef],
            reason: 'Passed',
          },
        ],
        reviewRefs: [],
        approvalRefs: [],
        reviewRequest: null,
        next: { phaseId: 'P2', entryConditions: [], firstAction: 'Run P2' },
        preservation: [],
      };

      const projected = projectPhase(root, plan, p1, handoff, { policyPaths: [] });
      expect(projected.diagnostics.some((d) => d.code === 'CHANGE_SCOPE')).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
