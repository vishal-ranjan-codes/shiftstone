/**
 * Contract amendment re-baseline (`seal|close --rebase --reason`).
 *
 * The freshness model requires a handoff's snapshots to declare exactly the current union of
 * phase/check scopes and its definition hash to match the live contract. Both are unsatisfiable
 * after an amendment, because `checkpointPhase` inherits the entry baseline forever — so an
 * amended phase could never be re-sealed without editing historical evidence. --rebase re-anchors
 * the baseline and records the amendment; the superseded attempt stays on disk.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../scripts/plan.js';

const tempDirs: string[] = [];
const SUITE = 'docs/plans/rebase-suite';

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shiftstone-rebase-'));
  tempDirs.push(root);
  writeRel(root, 'docs/intro.md', '# Intro\n');
  writeRel(root, 'docs/outro.md', '# Outro\n');
  writeRel(root, `${SUITE}/README.md`, '# Rebase Suite\n');
  writeRel(root, `${SUITE}/phase-1-intro.md`, contract('Phase 1 — Intro', 'U1', 'intro'));
  expect(runCli(['node', 'plan.js', 'scaffold-manifest', SUITE, '--write'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'start', SUITE, '--phase', 'P1'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);
  return root;
}

/** Widen P1's declared scope, which is what an amendment does to a sealed contract. */
function amendP1Scope(root: string): void {
  const manifestPath = path.join(root, SUITE, 'plan-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const p1 = manifest.phases.find((p: any) => p.phaseId === 'P1');
  p1.sourcePaths = [...new Set([...(p1.sourcePaths || []), 'docs/outro.md'])];
  manifest.definitionRevision = (manifest.definitionRevision || 1) + 1;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

function attemptFiles(root: string): string[] {
  return fs.readdirSync(path.join(root, SUITE, 'output', 'handoffs', 'P1')).sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('amended-contract re-baseline (plan.js seal --rebase)', () => {
  it('TS-U8-01 (L2): refuses --rebase without a reason', () => {
    const root = createStartedRoot();
    amendP1Scope(root);
    expect(runCli(['node', 'plan.js', 'seal', SUITE, '--phase', 'P1', '--rebase'], root)).toBe(1);
    expect(attemptFiles(root)).toEqual(['attempt-001.json']);
  });

  it('TS-U8-02 (L2): an amended contract blocks the ordinary seal on snapshot staleness', () => {
    const root = createStartedRoot();
    amendP1Scope(root);
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    const before = attemptFiles(root);
    const exit = runCli(['node', 'plan.js', 'seal', SUITE, '--phase', 'P1'], root);
    expect(exit).not.toBe(0);
    expect(attemptFiles(root)).toEqual(before); // blocked seals write nothing
  });

  it('TS-U8-03 (L2): --rebase --reason re-anchors the baseline, seals, and preserves the superseded attempt', () => {
    const root = createStartedRoot();
    amendP1Scope(root);
    expect(runCli(['node', 'plan.js', 'verify', SUITE, '--phase', 'P1'], root)).toBe(0);

    expect(
      runCli(
        [
          'node', 'plan.js', 'seal', SUITE, '--phase', 'P1',
          '--rebase', '--reason', 'P1 scope widened to cover docs/outro.md (definitionRevision 2)',
        ],
        root,
      ),
    ).toBe(0);

    expect(attemptFiles(root)).toEqual(['attempt-001.json', 'attempt-002.json']);
    const superseded = JSON.parse(
      fs.readFileSync(path.join(root, SUITE, 'output', 'handoffs', 'P1', 'attempt-001.json'), 'utf8'),
    );
    const rebased = JSON.parse(
      fs.readFileSync(path.join(root, SUITE, 'output', 'handoffs', 'P1', 'attempt-002.json'), 'utf8'),
    );

    expect(rebased.entryRebase).toMatchObject({
      reason: 'P1 scope widened to cover docs/outro.md (definitionRevision 2)',
      supersededDefinitionSha256: superseded.definitionSha256,
    });
    expect(rebased.entrySnapshot.scopePaths).toContain('docs/outro.md');

    const status = runCli(['node', 'plan.js', 'status', SUITE, '--json'], root);
    expect(status).toBe(0);
  });

  it('TS-U8-04 (L1): unamended phases keep inheriting their entry baseline', () => {
    const root = createStartedRoot();
    expect(runCli(['node', 'plan.js', 'seal', SUITE, '--phase', 'P1'], root)).toBe(0);

    const sealed = JSON.parse(
      fs.readFileSync(path.join(root, SUITE, 'output', 'handoffs', 'P1', 'attempt-002.json'), 'utf8'),
    );
    const original = JSON.parse(
      fs.readFileSync(path.join(root, SUITE, 'output', 'handoffs', 'P1', 'attempt-001.json'), 'utf8'),
    );
    expect(sealed.entryRebase).toBeNull();
    expect(sealed.entrySnapshot).toEqual(original.entrySnapshot);
  });
});
