/**
 * `seal --phase <ID> --dry-run` pre-flight.
 *
 * Sealing used to be the only way to discover structural dead ends: an entry baseline
 * inherited from before a contract amendment, a declared environment key that probes as
 * null, or a workspace-root state file shared by forked test workers. Each discovery cost
 * a full gate batch. The pre-flight reports them read-only, and must not overstate them —
 * a shared state file is a flake risk, not a gate failure, so it warns rather than blocks.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../scripts/plan.js';
import { findSharedRootState, preflightSeal } from '../../scripts/lib/plan-execution.js';

const tempDirs: string[] = [];
const SUITE = 'docs/plans/preflight-suite';

function writeRel(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function contract(title: string, unitId: string, target: string): string {
  return `---
type: plan
title: ${title}
status: planned
timestamp: 2026-12-10T00:00:00.000Z
---

# ${title}

### Unit ${unitId} — Update ${target}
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

function createStartedRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-preflight-'));
  tempDirs.push(root);
  writeRel(root, 'docs/intro.md', '# Intro\n');
  writeRel(root, 'docs/outro.md', '# Outro\n');
  writeRel(root, `${SUITE}/README.md`, '# Preflight Suite\n');
  writeRel(root, `${SUITE}/phase-1-intro.md`, contract('Phase 1 — Intro', 'U1', 'intro'));
  expect(runCli(['node', 'plan.js', 'scaffold-manifest', SUITE, '--write'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
  return root;
}

function handoffAttempts(root: string): string[] {
  const dir = path.join(root, SUITE, 'output', 'handoffs', 'P1');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('preflightSeal', () => {
  it('TS-U9-01 reports a sealable phase and writes nothing', () => {
    const root = createStartedRoot();
    const before = handoffAttempts(root);

    const pre = preflightSeal(root, SUITE, 'P1');

    expect(pre.success).toBe(true);
    expect(pre.canSeal).toBe(true);
    expect(pre.blockers).toEqual([]);
    expect(pre.acceptance).toBe('complete');
    expect(pre.wouldWrite).toContain('attempt-0');
    // A dry run must leave the handoff directory exactly as it found it.
    expect(handoffAttempts(root)).toEqual(before);
  });

  it('TS-U9-02 blocks on an entry baseline that predates a contract amendment', () => {
    const root = createStartedRoot();
    const manifestPath = path.join(root, SUITE, 'plan-manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const p1 = manifest.phases.find((p: { phaseId: string }) => p.phaseId === 'P1');
    p1.sourcePaths = [...new Set([...(p1.sourcePaths || []), 'docs/outro.md'])];
    writeRel(root, SUITE + '/plan-manifest.json', JSON.stringify(manifest, null, 2) + '\n');

    const pre = preflightSeal(root, SUITE, 'P1');

    expect(pre.canSeal).toBe(false);
    expect(pre.exitCode).toBe(2);
    const drift = pre.blockers.find((b: { code: string }) => b.code === 'SNAPSHOT_LINEAGE_DRIFT');
    expect(drift).toBeTruthy();
    expect(drift?.remediation).toContain('--rebase');

    // The same phase becomes sealable once the amendment is rebased onto.
    const rebased = preflightSeal(root, SUITE, 'P1', {
      rebase: true,
      reason: 'P1 scope widened to docs/outro.md',
    });
    expect(rebased.blockers.filter((b: { code: string }) => b.code === 'SNAPSHOT_LINEAGE_DRIFT')).toEqual([]);
  });

  it('TS-U9-03 warns instead of blocking when test files share a root state file', () => {
    const root = createStartedRoot();
    writeRel(
      root,
      '.shiftstone/tests/scripts/alpha.test.ts',
      "const receipt = path.join(root, '.shared-receipt.json');\n"
    );
    writeRel(
      root,
      '.shiftstone/tests/scripts/beta.test.ts',
      "const receipt = path.join(root, '.shared-receipt.json');\n"
    );

    const shared = findSharedRootState(root);
    expect(shared.map((c) => c.path)).toContain('.shared-receipt.json');
    expect(shared[0].refs).toHaveLength(2);

    const pre = preflightSeal(root, SUITE, 'P1');
    expect(pre.warnings.some((w: { code: string }) => w.code === 'ROOT_STATE_SHARED')).toBe(true);
    // A shared state file is a flake risk, not a gate failure — sealing still reports ready.
    expect(pre.blockers).toEqual([]);
    expect(pre.canSeal).toBe(true);
  });
});
