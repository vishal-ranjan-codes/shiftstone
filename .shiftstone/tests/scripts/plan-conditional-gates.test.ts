import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../scripts/plan.js';
import { projectionAxes } from '../../scripts/lib/plan-state.js';

const SUITE = 'docs/plans/conditional-suite';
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

function contract(title: string, unitId: string, target: string, dependsOn: string): string {
  return `---
type: plan
title: ${title}
status: planned
timestamp: 2026-12-10T00:00:00.000Z
---

# ${title}

${dependsOn ? `**Depends On:** ${dependsOn}\n\n` : ''}### Unit ${unitId} — Update ${target}
- **Layer:** docs
- **Depends On:** []
- **Requirement IDs:** ["REQ-${unitId}"]
- **Target Files:**
  - \`docs/${target}.md\`
- **Implementation Mechanics:**
  1. Update \`docs/${target}.md\`.
- **Acceptance Criteria:**
  - \`AC-${unitId}-01\` (\`REQ-${unitId}\`): ${target} updated.
- **Test Scenarios:**
  - \`TS-${unitId}-01\` (\`L1\`): Runs \`node --version\`.
- **Verification Command:** \`node --version\`
`;
}

/**
 * Builds a two-phase suite and returns it ready for the caller to patch the manifest,
 * then run start/verify. `lib/core.js` is the tree a check can watch.
 */
function createRoot(prefix: string): string {
  const root = makeTempDir(prefix);
  writeRel(root, 'docs/intro.md', '# Intro\n');
  writeRel(root, 'docs/outro.md', '# Outro\n');
  writeRel(root, 'lib/core.js', 'export const core = 1;\n');
  writeRel(root, `${SUITE}/README.md`, '# Conditional Suite\n');
  writeRel(root, `${SUITE}/phase-1-intro.md`, contract('Phase 1 — Intro', 'U1', 'intro', ''));
  writeRel(root, `${SUITE}/phase-2-outro.md`, contract('Phase 2 — Outro', 'U2', 'outro', 'P1'));
  expect(runCli(['node', 'plan.js', 'scaffold-manifest', SUITE, '--write'], root)).toBe(0);
  return root;
}

function readManifest(root: string): any {
  return JSON.parse(fs.readFileSync(path.join(root, SUITE, 'plan-manifest.json'), 'utf8'));
}

function writeManifest(root: string, manifest: any): void {
  writeRel(root, `${SUITE}/plan-manifest.json`, JSON.stringify(manifest, null, 2) + '\n');
}

function patchCheck(root: string, phaseIdx: number, mutate: (check: any) => void): void {
  const manifest = readManifest(root);
  for (const check of manifest.phases[phaseIdx].checks) mutate(check);
  writeManifest(root, manifest);
}

function readReceipt(root: string, phaseId: string, checkId: string): any {
  return JSON.parse(
    fs.readFileSync(path.join(root, SUITE, 'output', 'checks', `${phaseId}-${checkId}.json`), 'utf8'),
  );
}

// A runner whose only effect is appending one mark per launch, so both "did it run" and
// "how many times did it run" are observable.
const MARKER_ARGS = ['-e', "require('fs').appendFileSync('ran.txt','x')"];

function runCount(root: string): number {
  const file = path.join(root, 'ran.txt');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').length : 0;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 21 — conditional heavy gates: reuse unchanged watches, advisory checks never block', () => {
  it('TS-U21-01 (L1): the first run always executes; a rerun over an unchanged declared scope reuses the recorded pass without launching the runner', () => {
    const root = createRoot('shiftstone-cond-skip-');
    patchCheck(root, 0, (check) => {
      check.watches = ['lib/core.js'];
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    // The phase does its work on the file it owns; the watched tree is untouched. There is
    // no verdict to reuse yet, so the runner still launches.
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    expect(runCount(root)).toBe(1);
    const first = readReceipt(root, 'P1', 'p1-verify-1');
    expect(first.result).toBe('passed');
    expect(first.exitCode).toBe(0);
    expect(first.evidenceRefs).toHaveLength(1);
    expect(first.sourceDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(first.environmentDigest).toMatch(/^[a-f0-9]{64}$/);

    // Nothing in sourcePaths ∪ watches moved: the recorded pass stands and nothing runs.
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(1);
    const reused = readReceipt(root, 'P1', 'p1-verify-1');
    expect(reused.result).toBe('passed');
    expect(reused.observedAt).toBe(first.observedAt);

    // A watched input moving invalidates the verdict, so the runner launches again.
    writeRel(root, 'lib/core.js', 'export const core = 2;\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(2);
  });

  it('TS-U21-02 (L1): a check whose watched tree changed does run and produces a real pass', () => {
    const root = createRoot('shiftstone-cond-run-');
    patchCheck(root, 0, (check) => {
      check.watches = ['lib/core.js'];
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'lib/core.js', 'export const core = 2;\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    expect(runCount(root)).toBe(1);
    const receipt = readReceipt(root, 'P1', 'p1-verify-1');
    expect(receipt.result).toBe('passed');
    expect(receipt.exitCode).toBe(0);
    expect(receipt.evidenceRefs).toHaveLength(1);
  });

  it('TS-U21-03 (L1): a check with no declared watches always runs, even when its scope is unchanged', () => {
    const root = createRoot('shiftstone-cond-nowatch-');
    patchCheck(root, 0, (check) => {
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    // Nothing changed since, and no `watches` means the check never gets reused.
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    expect(runCount(root)).toBe(2);
    expect(readReceipt(root, 'P1', 'p1-verify-1').result).toBe('passed');
  });

  it('TS-U21-04 (L1): a failing advisory check (required: false) does not block a passing required gate', () => {
    const root = createRoot('shiftstone-cond-advisory-');
    const manifest = readManifest(root);
    const checks = manifest.phases[0].checks;
    checks[0].runner = { executable: 'node', args: ['-e', 'process.exit(0)'], cwd: '.' };
    checks.push({
      ...checks[0],
      id: 'p1-verify-2',
      required: false,
      runner: { executable: 'node', args: ['-e', 'process.exit(3)'], cwd: '.' },
    });
    writeManifest(root, manifest);

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    expect(readReceipt(root, 'P1', 'p1-verify-1').result).toBe('passed');
    expect(readReceipt(root, 'P1', 'p1-verify-2').result).toBe('failed');
  });

  it('TS-U21-05 (L1): a reused pass still satisfies the phase gate, so sign-off completes without re-running the heavy check', () => {
    const root = createRoot('shiftstone-cond-seal-');
    patchCheck(root, 0, (check) => {
      check.watches = ['lib/core.js'];
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(1);
    expect(readReceipt(root, 'P1', 'p1-verify-1').result).toBe('passed');

    expect(runCli(['node', 'plan.js', 'seal', SUITE, '--phase', 'P1'], root)).toBe(0);
  });

  it('TS-U21-06 (L1): only a fresh real pass reads green; a skipped result reads pending', () => {
    const base = {
      implementation: 'implemented',
      definitionFresh: true,
      requiredReview: false,
      reviewVerdict: null,
      reviewRequested: false,
      reviewFresh: true,
      disjoint: true,
      distinctActor: true,
      blockingIssue: false,
    };

    const passed = projectionAxes({
      ...base,
      checks: [{ id: 'c-1', required: true, result: 'passed', fresh: true }],
    });
    expect(passed.verification).toBe('passed');

    const failed = projectionAxes({
      ...base,
      checks: [{ id: 'c-1', required: true, result: 'failed', fresh: true }],
    });
    expect(failed.verification).toBe('failed');

    const stale = projectionAxes({
      ...base,
      checks: [{ id: 'c-1', required: true, result: 'passed', fresh: false }],
    });
    expect(stale.verification).toBe('pending');

    // A skipped verdict stands for no observation at all, so it never greens the axis.
    const skipped = projectionAxes({
      ...base,
      checks: [{ id: 'c-1', required: true, result: 'skipped', fresh: true }],
    });
    expect(skipped.verification).toBe('pending');

    const notRun = projectionAxes({
      ...base,
      checks: [{ id: 'c-1', required: true, result: 'not-run', fresh: true }],
    });
    expect(notRun.verification).toBe('not-run');
  });

  it('TS-U21-07 (L1): --no-skip supersedes a reused pass and runs the check again', () => {
    const root = createRoot('shiftstone-cond-force-');
    patchCheck(root, 0, (check) => {
      check.watches = ['lib/core.js'];
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(1);
    const first = readReceipt(root, 'P1', 'p1-verify-1');

    // Unchanged scope keeps the prior verdict: the runner is still not launched.
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(1);

    // The escape hatch runs it anyway, and the receipt is rewritten with fresh evidence.
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1', '--no-skip'], root)).toBe(0);
    expect(runCount(root)).toBe(2);
    const receipt = readReceipt(root, 'P1', 'p1-verify-1');
    expect(receipt.result).toBe('passed');
    expect(receipt.exitCode).toBe(0);
    expect(receipt.evidenceRefs).toHaveLength(1);
    expect(receipt.observedAt).not.toBe(first.observedAt);
  });

  it('TS-U21-09 (L1): a watched tree containing a junction and secret-named children still reuses and invalidates', () => {
    const root = createRoot('shiftstone-cond-links-');
    writeRel(root, 'lib/impl/tool.js', 'export const tool = 1;\n');
    writeRel(root, 'lib/impl/.env.example', 'TOKEN=placeholder\n');
    fs.symlinkSync(
      path.join(root, 'lib', 'impl'),
      path.join(root, 'lib', 'alias'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    patchCheck(root, 0, (check) => {
      check.watches = ['lib'];
      check.runner = { executable: 'node', args: MARKER_ARGS, cwd: '.' };
    });

    expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
    writeRel(root, 'docs/intro.md', '# Intro\nImplemented.\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    // Nothing in the watched tree moved, link identity included: the pass is reused.
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(1);

    // A change at the real path behind the junction invalidates the recorded pass.
    writeRel(root, 'lib/impl/tool.js', 'export const tool = 2;\n');
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
    expect(runCount(root)).toBe(2);
  });
});
