import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scaffoldManifest } from '../../scripts/lib/plan-scaffold.js';
import { lintPlanSuite } from '../../scripts/lib/plan-lint.js';

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-lint-paths-'));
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
title: Phase 1 Paths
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

function scaffoldCleanSuite(): { root: string; suite: string; manifestFile: string } {
  const root = makeTempRoot();
  writeRel(root, 'src/api.ts', 'export const api = () => "ok";\n');
  writeRel(root, 'docs/plans/path-suite/phase-1-paths.md', CONTRACT);
  const scaffolded = scaffoldManifest(root, 'docs/plans/path-suite', { write: true }) as unknown as {
    success: boolean;
  };
  expect(scaffolded.success).toBe(true);
  return {
    root,
    suite: 'docs/plans/path-suite',
    manifestFile: path.join(root, 'docs/plans/path-suite/plan-manifest.json'),
  };
}

function readManifest(manifestFile: string): any {
  return JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
}

function patchManifest(manifestFile: string, mutate: (manifest: any) => void): void {
  const manifest = readManifest(manifestFile);
  mutate(manifest);
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
}

function missingViolations(result: { violations: Array<{ code: string; message: string }> }): string[] {
  return result.violations.filter((v) => v.code === 'SOURCE_PATH_MISSING').map((v) => v.message);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 5 — plan.js lint SOURCE_PATH_MISSING gate', () => {
  it('TS-U5-01 (L1): a scaffolded suite with resolvable sourcePaths reports no missing-path violation', () => {
    const { root, suite } = scaffoldCleanSuite();
    const result = lintPlanSuite(root, suite);
    expect(missingViolations(result)).toEqual([]);
    expect(result.checks.manifestPaths.ok).toBe(true);
    expect(result.checks.manifestPaths.pathsChecked).toBeGreaterThan(0);
  });

  it('TS-U5-02 (L1): phantom phase and check sourcePaths are blocked while declared-new and glob paths are tolerated', () => {
    const { root, suite, manifestFile } = scaffoldCleanSuite();
    patchManifest(manifestFile, (manifest: any) => {
      manifest.phases[0].newSourcePaths ??= [];
      manifest.phases[0].checks ??= [];
      manifest.phases[0].checks[0] ??= { id: 'p1-gate', level: 1, kind: 'automated', required: true, sourcePaths: [] };
      manifest.phases[0].checks[0].sourcePaths ??= [];
      manifest.phases[0].sourcePaths.push('.shiftstone/static-rules/governance.md');
      manifest.phases[0].sourcePaths.push('src/generated/*');
      manifest.phases[0].sourcePaths.push('src/created-by-phase.ts');
      manifest.phases[0].newSourcePaths.push('src/created-by-phase.ts');
      manifest.phases[0].checks[0].sourcePaths.push('docs/reports/never-written.md');
    });

    const result = lintPlanSuite(root, suite);
    const missing = missingViolations(result);
    expect(result.ok).toBe(false);
    expect(result.checks.manifestPaths.ok).toBe(false);
    expect(missing).toHaveLength(2);
    expect(missing.some((m) => m.includes('.shiftstone/static-rules/governance.md'))).toBe(true);
    expect(missing.some((m) => m.includes('docs/reports/never-written.md'))).toBe(true);
    expect(missing.some((m) => m.includes('created-by-phase'))).toBe(false);
    expect(missing.some((m) => m.includes('generated'))).toBe(false);
  });
});
