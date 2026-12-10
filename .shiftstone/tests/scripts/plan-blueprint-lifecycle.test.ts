import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  startPhase,
  verifyPhaseChecks,
  sealPhase,
  nextPhase,
} from '../../scripts/lib/plan-execution.js';
import { runCli } from '../../scripts/plan.js';
import { OrchestrationBrakes } from '../../harness/brakes/orchestration-brakes.js';

const SHIFTSTONE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

function writeJsonRel(root: string, rel: string, data: unknown): void {
  writeRel(root, rel, JSON.stringify(data, null, 2) + '\n');
}

function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

function createAjv() {
  const AjvCtor = ((Ajv2020 as unknown as { default?: typeof Ajv2020 }).default ?? Ajv2020) as unknown as new (
    opts: Record<string, unknown>,
  ) => {
    addFormat: (name: string, fn: (v: string) => boolean) => void;
    compile: (schema: unknown) => { (data: unknown): boolean; errors?: unknown[] | null };
  };
  const ajv = new AjvCtor({ strict: false, allErrors: true });
  ajv.addFormat('date-time', (value: string) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
  });
  return ajv;
}

function makeTier1Context(root: string, suite = 'docs/plans/tier1-demo'): void {
  writeRel(root, 'docs/guide.md', '# Guide\nInitial content.\n');
  writeRel(
    root,
    `${suite}/CONTEXT.md`,
    `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-tier1-demo
planId: tier1-demo
title: Tier 1 Blueprint Demo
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
# Tier 1 Blueprint Demo

### Unit U1: Update Guide
- **Layer:** docs
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`docs/guide.md\`
- **Implementation Mechanics:**
  1. Update \`docs/guide.md\` cleanly.
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): Guide exists and passes deterministic check.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Runs \`node --version\` and exits 0.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`,
  );
}

function makeTier2Suite(
  root: string,
  options: {
    suite?: string;
    phases?: Array<{
      phaseId: string;
      riskTier?: 'low' | 'standard' | 'high';
      reviewPolicy?: 'deterministic-only' | 'fast-diff' | 'frontier-disjoint';
      requiredReview?: boolean;
      sourceFile?: string;
      checks?: Array<{ id: string; args: string[] }>;
      dependsOn?: Array<{ phaseId: string; requires: 'complete'; reason: string }>;
    }>;
  } = {},
): string {
  const suite = options.suite || 'docs/plans/blueprint-demo';
  const phaseConfigs = options.phases || [
    {
      phaseId: 'P1',
      riskTier: 'low',
      reviewPolicy: 'deterministic-only',
      requiredReview: true,
      sourceFile: 'docs/guide.md',
      checks: [{ id: 'check-1', args: ['--version'] }],
    },
  ];

  const readmeLines = [
    '# Blueprint Demo Suite',
    '',
    '<!-- plan-status:start -->',
    '| Phase | Implementation | Verification | Review | Acceptance |',
    '|---|---|---|---|---|',
    ...phaseConfigs.map((p) => `| ${p.phaseId} | planned | not-run | not-requested | open |`),
    '<!-- plan-status:end -->',
    '',
  ];
  writeRel(root, `${suite}/README.md`, readmeLines.join('\n'));

  const manifestPhases = phaseConfigs.map((cfg, idx) => {
    const unitId = `U${idx + 1}`;
    const accId = `AC-${unitId}-01`;
    const sourceFile = cfg.sourceFile || `docs/file-${idx + 1}.md`;
    writeRel(root, sourceFile, `# Initial ${sourceFile}\n`);

    const contractPath = `${suite}/phase-${idx + 1}.md`;
    writeRel(
      root,
      contractPath,
      `---
type: "plan"
title: "Phase ${idx + 1}: ${cfg.phaseId}"
status: "planned"
owner: "core"
---
# Phase ${idx + 1}: ${cfg.phaseId}

### Unit ${unitId}: ${cfg.phaseId} Work
- **Layer:** docs
- **Target Files:**
  - \`${sourceFile}\`
- **Implementation Mechanics:**
  1. Modify \`${sourceFile}\` and verify checks.
- **Acceptance Criteria:**
  - \`${accId}\`: Deterministic check passes cleanly.
- **Test Scenarios:**
  - \`TS-${unitId}-01\` (\`L1\`): Runs automated check command.
`,
    );

    const checks = (cfg.checks || [{ id: `check-${idx + 1}`, args: ['--version'] }]).map((chk) => ({
      id: chk.id,
      acceptanceIds: [accId],
      level: 1,
      kind: 'automated',
      required: true,
      regressionFor: [],
      sourcePaths: [sourceFile],
      environmentKeys: ['node-version'],
      runner: {
        executable: 'node',
        args: chk.args,
        cwd: '.',
      },
    }));

    return {
      phaseId: cfg.phaseId,
      contract: contractPath,
      unitIds: [unitId],
      dependsOn: cfg.dependsOn || [],
      sourcePaths: [sourceFile],
      checks,
      requiredReview: cfg.requiredReview ?? true,
      humanApprovalRequired: false,
      ...(cfg.riskTier ? { riskTier: cfg.riskTier } : {}),
      ...(cfg.reviewPolicy ? { reviewPolicy: cfg.reviewPolicy } : {}),
      recovery: {
        retry: `Inspect failed checks in ${cfg.phaseId} and retry.`,
        rollback: `git checkout -- ${sourceFile}`,
      },
    };
  });

  writeJsonRel(root, `${suite}/plan-manifest.json`, {
    schema: 'plan-manifest/v1',
    suiteId: 'blueprint-demo',
    definitionRevision: 1,
    tier: 2,
    phases: manifestPhases,
  });

  return suite;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unit U5 — Composite plan.js start With Silent In-Process Preflight (REQ-05)', () => {
  it('TS-U5-01 (L1): startPhase() on Tier 1 CONTEXT.md emits preflight receipt, attempt-001.json, and compact brief in one call', () => {
    const root = makeTempDir('bp-u5-01-');
    const suite = 'docs/plans/tier1-demo';
    makeTier1Context(root, suite);

    const res = startPhase(root, suite) as any;
    expect(res.exitCode).toBe(0);
    expect(res.success).toBe(true);
    expect(res.turnMode).toBe('implement');
    expect(res.brief).toBeDefined();
    expect(res.brief.phaseId).toBe('P1');
    expect(res.brief.tier).toBe(1);
    expect(res.brief.riskTier).toBe('low');
    expect(res.brief.tddMode).toBe('verify-after');
    expect(res.brief.reviewPolicy).toBe('deterministic-only');
    expect(res.brief.targetFiles).toContain('docs/guide.md');
    expect(res.brief.acceptanceCriteria.some((a: string) => a.includes('AC-U1-01'))).toBe(true);
    expect(res.brief.testScenarios.some((t: string) => t.includes('TS-U1-01'))).toBe(true);
    expect(res.brief.readTargets.length).toBeGreaterThan(0);
    expect(res.brief.progressBar).toContain('0/1');

    const receiptPath = path.join(root, '.agent-preflight-receipt.json');
    expect(fs.existsSync(receiptPath)).toBe(true);
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    expect(receipt.schemaVersion).toBe('preflight-receipt/v1');
    expect(receipt.targetPhase).toBe('P1');

    const attempt1Path = path.join(root, `${suite}/output/handoffs/P1/attempt-001.json`);
    expect(fs.existsSync(attempt1Path)).toBe(true);
  });

  it('TS-U5-02 (L1): calling startPhase() twice on a phase with a failed check returns turnMode: "remediate" cleanly with exit code 0', async () => {
    const root = makeTempDir('bp-u5-02-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [{ id: 'check-fail', args: ['-e', 'console.error("BOOM"); process.exit(1)'] }],
        },
      ],
    });

    const first = startPhase(root, suite, 'P1') as any;
    expect(first.exitCode).toBe(0);
    expect(first.turnMode).toBe('implement');

    const verifyRes = (await verifyPhaseChecks(root, suite, 'P1')) as any;
    expect(verifyRes.exitCode).toBe(1);

    const second = startPhase(root, suite, 'P1') as any;
    expect(second.exitCode).toBe(0);
    expect(second.success).toBe(true);
    expect(second.turnMode).toBe('remediate');
    expect(second.brief.failedChecks).toContain('check-fail');
  });
});

describe('Unit U6 — Async Parallel plan.js verify With Single Batch Snapshot & Output Discipline (REQ-06)', () => {
  it('TS-U6-01 (L1): executes 3 independent 300ms checks concurrently (beats the same batch run sequentially) with 1 pre/post batch snapshot and 3 receipts', async () => {
    const root = makeTempDir('bp-u6-01-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [
            { id: 'c-1', args: ['-e', 'setTimeout(() => process.exit(0), 300)'] },
            { id: 'c-2', args: ['-e', 'setTimeout(() => process.exit(0), 300)'] },
            { id: 'c-3', args: ['-e', 'setTimeout(() => process.exit(0), 300)'] },
          ],
        },
      ],
    });

    const t0 = Date.now();
    const res = (await verifyPhaseChecks(root, suite, 'P1')) as any;
    const elapsed = Date.now() - t0;

    expect(res.exitCode).toBe(0);
    expect(res.success).toBe(true);
    expect(res.results).toHaveLength(3);
    expect(res.snapshotCalls).toBe(2); // 1 pre-batch + 1 post-batch
    // Concurrency is proven against the same batch run sequentially, not a fixed wall-clock budget.
    // The batch wall clock also carries the two snapshots and the anti-gaming pass, which have
    // nothing to do with the fan-out; under full-suite load that harness overhead alone exceeded the
    // summed child durations (measured 3221ms batch vs 1588ms floor) and failed a correct fan-out.
    // A null batch of three instant checks, timed seconds later on the same host, prices that
    // overhead so the comparison stays machine- and load-independent while still requiring overlap.
    const nullSuite = makeTier2Suite(root, {
      suite: 'docs/plans/blueprint-null',
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [
            { id: 'n-1', args: ['-e', 'process.exit(0)'] },
            { id: 'n-2', args: ['-e', 'process.exit(0)'] },
            { id: 'n-3', args: ['-e', 'process.exit(0)'] },
          ],
        },
      ],
    });
    const nullStart = Date.now();
    const nullRes = (await verifyPhaseChecks(root, nullSuite, 'P1')) as any;
    const overheadMs = Date.now() - nullStart;
    expect(nullRes.success).toBe(true);

    const childMs: number[] = res.results.map((r: any) => Number(r.durationMs));
    expect(childMs).toHaveLength(3);
    const serialFloor = childMs.reduce((a, b) => a + b, 0);
    const checkWindow = elapsed - overheadMs;
    expect(
      checkWindow,
      `parallel check window ${checkWindow}ms (batch ${elapsed}ms less ${overheadMs}ms harness overhead) should beat serial floor ${serialFloor}ms`,
    ).toBeLessThan(serialFloor * 0.8);

    const serialStart = Date.now();
    const serialRes = (await verifyPhaseChecks(root, suite, 'P1', { sequential: true })) as any;
    const serialElapsed = Date.now() - serialStart;
    expect(serialRes.success).toBe(true);
    expect(serialRes.results).toHaveLength(3);
    expect(elapsed, `parallel ${elapsed}ms should beat sequential ${serialElapsed}ms`).toBeLessThan(serialElapsed);

    for (const id of ['c-1', 'c-2', 'c-3']) {
      const rPath = path.join(root, `${suite}/output/checks/P1-${id}.json`);
      expect(fs.existsSync(rPath)).toBe(true);
      const parsed = JSON.parse(fs.readFileSync(rPath, 'utf8'));
      expect(parsed.result).toBe('passed');
      expect(parsed.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(parsed.environmentDigest).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('TS-U6-02 (L1): each check emits 1 concise screen line (0 raw output) while the full 300-line failure lands in the raw evidence file', async () => {
    const root = makeTempDir('bp-u6-02-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [
            {
              id: 'pass-noisy',
              args: ['-e', 'for (let i = 1; i <= 50; i++) console.log("PASS_NOISE_" + i);'],
            },
            {
              id: 'fail-noisy',
              args: ['-e', 'for (let i = 1; i <= 300; i++) console.error("ERR_LINE_" + i); process.exit(1);'],
            },
          ],
        },
      ],
    });

    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    console.error = (...args: unknown[]) => errors.push(args.join(' '));

    let code: number;
    try {
      code = await runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P1', '--parallel'], root);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    expect(code).toBe(1);
    const stdoutText = logs.join('\n');
    const stderrText = errors.join('\n');
    expect(stdoutText).toContain('PASS pass-noisy');
    expect(stdoutText).not.toContain('PASS_NOISE_');
    expect(stdoutText.split('\n').filter((l) => l.includes('pass-noisy'))).toHaveLength(1);

    // The failing check's heavy output must not reach the screen: exactly one line, and
    // none of its raw stderr.
    const screenLines = `${stdoutText}\n${stderrText}`.split(/\r?\n/);
    expect(screenLines.some((l) => l.startsWith('ERR_LINE_'))).toBe(false);
    const failLines = screenLines.filter((l) => l.includes('fail-noisy'));
    expect(failLines).toHaveLength(1);
    expect(failLines[0]).toContain('FAIL fail-noisy');
    expect(failLines[0]).toContain('Verification failed with exit code 1');

    // The heavy output is preserved in full in the raw evidence file the line points at.
    const failReceipt = JSON.parse(
      fs.readFileSync(path.join(root, `${suite}/output/checks/P1-fail-noisy.json`), 'utf8'),
    );
    expect(failLines[0]).toContain(failReceipt.evidenceRefs[0].path);
    const rawLines = fs
      .readFileSync(path.join(root, failReceipt.evidenceRefs[0].path), 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.startsWith('ERR_LINE_'));
    expect(rawLines).toHaveLength(300);
    expect(rawLines[0]).toBe('ERR_LINE_1');
    expect(rawLines[299]).toBe('ERR_LINE_300');
  });
});

describe('Unit U7 — Atomic plan.js seal & plan.js next With Zero-Amnesia Disk Handoffs (REQ-07)', () => {
  it('TS-U7-01 (L1): sealPhase() on deterministic-only low-risk phase closes cleanly, writes <=400 tok summary with 0 SHA-256 dumps and <=80 line progress.md', async () => {
    const root = makeTempDir('bp-u7-01-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          requiredReview: true,
          sourceFile: 'docs/guide.md',
          checks: [{ id: 'check-1', args: ['--version'] }],
        },
      ],
    });

    expect(startPhase(root, suite, 'P1').exitCode).toBe(0);
    writeRel(root, 'docs/guide.md', '# Guide\nUpdated content.\n');
    expect((await verifyPhaseChecks(root, suite, 'P1')).exitCode).toBe(0);

    const sealRes = sealPhase(root, suite, 'P1');
    expect(sealRes.exitCode).toBe(0);
    expect(sealRes.success).toBe(true);

    const summaryPath = path.join(root, `${suite}/output/handoffs/P1-summary.md`);
    expect(fs.existsSync(summaryPath)).toBe(true);
    const summaryText = fs.readFileSync(summaryPath, 'utf8');
    expect(estimateTokens(summaryText)).toBeLessThanOrEqual(400);
    expect(summaryText).not.toMatch(/[a-f0-9]{64}/);

    const progressPath = path.join(root, `${suite}/output/progress.md`);
    expect(fs.existsSync(progressPath)).toBe(true);
    const progressLines = fs.readFileSync(progressPath, 'utf8').split(/\r?\n/);
    expect(progressLines.length).toBeLessThanOrEqual(80);
  });

  it('TS-U7-01b (L1): fast-diff standard-risk phase accepts mode: "fast-diff" receipt with 0 unresolved high/critical findings and blocks unresolved high finding', async () => {
    const root = makeTempDir('bp-u7-01b-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'standard',
          reviewPolicy: 'fast-diff',
          requiredReview: true,
          sourceFile: 'src/app.ts',
          checks: [{ id: 'check-1', args: ['--version'] }],
        },
      ],
    });

    expect(startPhase(root, suite, 'P1').exitCode).toBe(0);
    writeRel(root, 'src/app.ts', 'export const ok = true;\n');
    expect((await verifyPhaseChecks(root, suite, 'P1')).exitCode).toBe(0);

    // Without review receipt, fast-diff halts with exit 2
    expect(sealPhase(root, suite, 'P1').exitCode).toBe(2);

    const baseReport = {
      schemaVersion: 'checker-report/v1',
      reportId: 'CHK-FAST-001',
      timestamp: new Date().toISOString(),
      targetId: 'P1',
      makerAgentId: 'maker',
      reviewerAgentId: 'fast-diff-checker',
      contextIsolation: 'disjoint',
      executionMode: 'lite',
      mode: 'fast-diff',
      autofixPolicy: 'report-only',
      lensesApplied: ['code-quality'],
      dimensions: {
        task_success: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Pass fast diff' },
        tool_use_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Pass fast diff' },
        trajectory_compliance: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Pass fast diff' },
        hallucination: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Pass fast diff' },
        response_quality: { raw: 2, weight: 0.2, weighted: 0.4, rationale: 'Pass fast diff' },
      },
      scoring: {
        weightedRawScore: 2.0,
        maxRawScore: 2.0,
        normalizedScore: 100,
        thresholdScore: 80,
        gateAPassed: true,
        gateBPassed: true,
      },
      findings: [
        {
          findingId: 'FND-001',
          lensId: 'code-quality',
          ruleId: 'FAST-HIGH',
          severity: 'high',
          confidence: 0.6,
          autofixClass: 'manual',
          file: 'src/app.ts',
          message: 'Unresolved high finding blocks fast-diff',
          remediation: 'Fix high finding',
          resolved: false,
        },
      ],
      status: 'APPROVED',
    };

    writeJsonRel(root, `${suite}/output/reviews/P1-review.json`, baseReport);
    expect(sealPhase(root, suite, 'P1').exitCode).toBe(2);

    baseReport.findings[0].resolved = true;
    writeJsonRel(root, `${suite}/output/reviews/P1-review.json`, baseReport);
    expect(sealPhase(root, suite, 'P1').exitCode).toBe(0);
  });

  it('TS-U7-02 (L1): nextPhase() closes P1 and initializes P2 in one call, halting with exit 2 if P1 gate is unmet', async () => {
    const root = makeTempDir('bp-u7-02-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          requiredReview: true,
          sourceFile: 'docs/p1.md',
          checks: [{ id: 'check-p1', args: ['--version'] }],
        },
        {
          phaseId: 'P2',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          requiredReview: true,
          sourceFile: 'docs/p2.md',
          checks: [{ id: 'check-p2', args: ['--version'] }],
          dependsOn: [{ phaseId: 'P1', requires: 'complete', reason: 'P1 must be complete' }],
        },
      ],
    });

    expect(startPhase(root, suite, 'P1').exitCode).toBe(0);
    // Gate unmet before verify -> nextPhase must halt with exit 2
    const blocked = nextPhase(root, suite, { closePhase: 'P1', startPhase: 'P2' });
    expect(blocked.exitCode).toBe(2);
    expect(fs.existsSync(path.join(root, `${suite}/output/handoffs/P2/attempt-001.json`))).toBe(false);

    // Verify P1 and call nextPhase
    writeRel(root, 'docs/p1.md', '# Updated P1\n');
    expect((await verifyPhaseChecks(root, suite, 'P1')).exitCode).toBe(0);

    const nextRes = nextPhase(root, suite, { closePhase: 'P1', startPhase: 'P2' });
    expect(nextRes.exitCode).toBe(0);
    expect(nextRes.success).toBe(true);
    expect(nextRes.sealed).toBe(true);
    expect(nextRes.started).toBe(true);
    expect(nextRes.startResult?.brief?.phaseId).toBe('P2');

    const state = JSON.parse(fs.readFileSync(path.join(root, `${suite}/output/state.json`), 'utf8'));
    const p1State = state.phases.find((p: { phaseId: string }) => p.phaseId === 'P1');
    expect(p1State.acceptance).toBe('complete');
    expect(fs.existsSync(path.join(root, `${suite}/output/handoffs/P2/attempt-001.json`))).toBe(true);
  });

  it('TS-U7-03 (L1): progress.md rolling cap prunes oldest entries to <=80 lines and CLI start/seal/next exit 0', async () => {
    const root = makeTempDir('bp-u7-03-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/p1.md',
          checks: [{ id: 'check-p1', args: ['--version'] }],
        },
        {
          phaseId: 'P2',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/p2.md',
          checks: [{ id: 'check-p2', args: ['--version'] }],
          dependsOn: [{ phaseId: 'P1', requires: 'complete', reason: 'P1 complete' }],
        },
      ],
    });

    const oldBlocks = Array.from({ length: 18 }, (_, i) =>
      `## Old-${i + 1} (2026-01-01)\n- Outcome: sealed\n- Files: docs/a.md\n- Summary: historical\n- Next: Old-${i + 2}`,
    ).join('\n\n');
    writeRel(root, `${suite}/output/progress.md`, `# Progress: blueprint-demo\n\n${oldBlocks}\n`);

    expect(runCli(['node', 'plan.js', 'start', suite], root)).toBe(0);
    writeRel(root, 'docs/p1.md', '# Updated via CLI\n');
    expect(await runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P1', '--parallel'], root)).toBe(0);
    expect(runCli(['node', 'plan.js', 'next', suite, '--close', 'P1', '--start', 'P2'], root)).toBe(0);

    const progressText = fs.readFileSync(path.join(root, `${suite}/output/progress.md`), 'utf8');
    const lines = progressText.split(/\r?\n/);
    expect(lines.length).toBeLessThanOrEqual(80);
    expect(progressText).toContain('## P1 (');

    writeRel(root, 'docs/p2.md', '# Updated P2 via CLI\n');
    expect(await runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P2', '--parallel'], root)).toBe(0);
    expect(runCli(['node', 'plan.js', 'seal', suite, '--phase', 'P2'], root)).toBe(0);
    expect(fs.existsSync(path.join(root, `${suite}/output/handoffs/P2-summary.md`))).toBe(true);
  });
});

describe('Unit U8 — Wire 2-Round OrchestrationBrakes & Live CAC Telemetry Into plan.js (REQ-08)', () => {
  it('TS-U8-01 (L1): OrchestrationBrakes defaults maxRetries=2 and 2 consecutive identical verify failures halt with exit 2 (STAGNATION/OSCILLATION)', async () => {
    const defaultBrakes = new OrchestrationBrakes();
    expect(defaultBrakes.maxRetries).toBe(2);

    const root = makeTempDir('bp-u8-01-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [{ id: 'check-fail', args: ['-e', 'console.error("SAME_FAIL_SIG"); process.exit(1);'] }],
        },
      ],
    });

    expect(startPhase(root, suite, 'P1').exitCode).toBe(0);

    const run1 = (await verifyPhaseChecks(root, suite, 'P1')) as any;
    expect(run1.exitCode).toBe(1);

    const run2 = (await verifyPhaseChecks(root, suite, 'P1')) as any;
    expect(run2.exitCode).toBe(2);
    expect(run2.terminalState).toBe('stalled');
    expect(['STAGNATION_DETECTED', 'OSCILLATION_DETECTED']).toContain(run2.trippedReason);
    expect(run2.rollbackHint).toContain('git checkout');

    // Oscillation test: changing source file (new diffHash) with identical errorSignature trips OSCILLATION_DETECTED
    const rootOsc = makeTempDir('bp-u8-01-osc-');
    const suiteOsc = makeTier2Suite(rootOsc, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [{ id: 'check-fail', args: ['-e', 'console.error("OSC_SIG"); process.exit(1);'] }],
        },
      ],
    });
    expect(startPhase(rootOsc, suiteOsc, 'P1').exitCode).toBe(0);
    expect((await verifyPhaseChecks(rootOsc, suiteOsc, 'P1')).exitCode).toBe(1);
    writeRel(rootOsc, 'docs/guide.md', '# Edited file changes diffHash\n');
    const oscRun2 = (await verifyPhaseChecks(rootOsc, suiteOsc, 'P1')) as any;
    expect(oscRun2.exitCode).toBe(2);
    expect(oscRun2.terminalState).toBe('stalled');
    expect(oscRun2.trippedReason).toBe('OSCILLATION_DETECTED');
  });

  it('TS-U8-02 (L1): sealPhase() appends a telemetry.schema.json-valid record into plan-runs.jsonl without optional token counts', async () => {
    const root = makeTempDir('bp-u8-02-');
    const suite = makeTier2Suite(root, {
      phases: [
        {
          phaseId: 'P1',
          riskTier: 'low',
          reviewPolicy: 'deterministic-only',
          sourceFile: 'docs/guide.md',
          checks: [{ id: 'check-1', args: ['--version'] }],
        },
      ],
    });

    expect(startPhase(root, suite, 'P1').exitCode).toBe(0);
    writeRel(root, 'docs/guide.md', '# Updated for telemetry\n');
    expect((await verifyPhaseChecks(root, suite, 'P1')).exitCode).toBe(0);

    const sealRes = sealPhase(root, suite, 'P1');
    expect(sealRes.exitCode).toBe(0);

    const runsPath = path.join(root, '.shiftstone/observability/runs/plan-runs.jsonl');
    expect(fs.existsSync(runsPath)).toBe(true);
    const lines = fs.readFileSync(runsPath, 'utf8').trim().split(/\r?\n/);
    expect(lines.length).toBeGreaterThanOrEqual(1);

    const record = JSON.parse(lines[lines.length - 1]);
    const schema = JSON.parse(
      fs.readFileSync(path.join(SHIFTSTONE_ROOT, 'governance/schemas/telemetry.schema.json'), 'utf8'),
    );
    const ajv = createAjv();
    const validate = ajv.compile(schema);
    expect(validate(record)).toBe(true);
    expect(record.suiteId).toBe('blueprint-demo');
    expect(record.phaseId).toBe('P1');
    expect(record.accepted_changes).toBe(1);
    expect(typeof record.wall_clock_ms).toBe('number');
    expect(record.turns).toBeGreaterThanOrEqual(1);
  });
});
