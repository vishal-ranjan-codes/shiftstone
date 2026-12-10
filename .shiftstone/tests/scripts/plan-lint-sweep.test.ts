import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scaffoldManifest } from '../../scripts/lib/plan-scaffold.js';
import { lintPlanSuite } from '../../scripts/lib/plan-lint.js';
import { runCli } from '../../scripts/plan.js';

/**
 * Locks the workspace-wide lint surface: `plan.js lint` with no suite must sweep every suite
 * discovered under docs/plans (so `npm run plan:lint` is a real gate), and a suite that is merely
 * legacy/unverified must warn rather than fail — legacy Tier 1 authoring is a supported state that
 * `plan.js status` already reports, not a hygiene defect.
 */
const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-lint-sweep-'));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

const CONTRACT = `---
type: plan
title: Phase 1 Sweep
status: planned
---

### Unit U1 — Existing API Route Update
- **Layer:** backend
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`src/api.ts\`
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): API returns structured summary.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Unit test verifies summary shape.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`;

function buildCleanSuite(root: string, slug = 'sweep-suite'): string {
  const suite = `docs/plans/${slug}`;
  writeRel(root, 'src/api.ts', 'export const api = () => "ok";\n');
  writeRel(root, `${suite}/phase-1-sweep.md`, CONTRACT);
  expect(scaffoldManifest(root, suite, { write: true })).toHaveProperty('success', true);
  return suite;
}

function buildLegacySuite(root: string, slug = 'legacy-suite'): string {
  const suite = `docs/plans/${slug}`;
  // Discoverable through plan-units/, but with no plan-manifest.json and no CONTEXT.md.
  writeRel(root, `${suite}/plan-units/U1.json`, JSON.stringify({ schemaVersion: 'plan-unit/v1', unitId: 'U1' }));
  return suite;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 5 — plan.js lint sweep and legacy-suite semantics', () => {
  it('TS-U5-03 (L1): a legacy/unverified suite warns instead of failing lint', () => {
    const root = makeTempRoot();
    const suite = buildLegacySuite(root);

    const result = lintPlanSuite(root, suite);
    expect(result.ok, JSON.stringify(result.violations)).toBe(true);
    expect(result.violations.some((v) => v.code === 'PLAN_NOT_VALID')).toBe(false);
    expect(result.warnings.some((w) => w.code === 'LEGACY_UNVERIFIED')).toBe(true);
  });

  it('TS-U5-04 (L2): `plan.js lint all` sweeps discovered suites and fails only on real violations', () => {
    const root = makeTempRoot();
    const clean = buildCleanSuite(root);
    buildLegacySuite(root);
    const manifestFile = path.join(root, clean, 'plan-manifest.json');

    const quiet = <T>(fn: () => T): T => {
      const out = console.log;
      const err = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        return fn();
      } finally {
        console.log = out;
        console.error = err;
      }
    };

    expect(quiet(() => runCli(['node', 'plan.js', 'lint', 'all'], root) as number)).toBe(0);

    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    manifest.phases[0].sourcePaths.push('src/never-existed.ts');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');

    expect(quiet(() => runCli(['node', 'plan.js', 'lint', 'all'], root) as number)).toBe(1);
    expect(lintPlanSuite(root, clean).violations.some((v) => v.code === 'SOURCE_PATH_MISSING')).toBe(true);
  });
});
