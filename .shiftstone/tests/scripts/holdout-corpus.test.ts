import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { validatePlan } from '../../scripts/lib/plan-graph.js';
import { isHoldoutPath, filterHoldoutPaths, resumePhase } from '../../scripts/lib/plan-resume.js';
import { runHoldouts } from '../../scripts/run-holdouts.js';

const SHIFTSTONE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOLDOUT_DIR = path.join(SHIFTSTONE_ROOT, 'harness', 'evals', 'holdouts');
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

function corpusFiles(): string[] {
  return fs
    .readdirSync(HOLDOUT_DIR)
    .filter((f) => f.endsWith('.holdout.json'))
    .sort()
    .map((f) => `.shiftstone/harness/evals/holdouts/${f}`);
}

function corpusAbs(relPath: string): string {
  return path.join(HOLDOUT_DIR, path.posix.basename(relPath));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 6 — L3 holdout corpus (seeded, shaped, and unreachable)', () => {
  it('TS-U6-01 (L1): the corpus ships a README plus machine-readable cases that all match the holdout path predicate', () => {
    expect(fs.existsSync(path.join(HOLDOUT_DIR, 'README.md'))).toBe(true);
    const files = corpusFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);

    for (const rel of files) {
      expect(isHoldoutPath(rel), rel).toBe(true);
      const spec = JSON.parse(fs.readFileSync(corpusAbs(rel), 'utf8'));
      expect(spec.schemaVersion).toBe('holdout-case/v1');
      expect(typeof spec.id).toBe('string');
      expect(spec.level).toBe('L3');
      expect(Array.isArray(spec.cases)).toBe(true);
      expect(spec.cases.length).toBeGreaterThan(0);
      for (const heldCase of spec.cases) {
        expect(Array.isArray(heldCase.command)).toBe(true);
        expect(heldCase.command.length).toBeGreaterThan(1);
        expect(typeof heldCase.expect).toBe('object');
        expect(Object.keys(heldCase.expect).length).toBeGreaterThan(0);
      }
    }

    const { allowed, blocked } = filterHoldoutPaths([...files, 'src/feature.ts']);
    expect(allowed).toEqual(['src/feature.ts']);
    expect(blocked.sort()).toEqual(files.slice().sort());
  });

  it('TS-U6-02 (L1): a manifest that names real corpus files leaks nothing — graph and resume block them', () => {
    const files = corpusFiles();
    const root = makeTempDir('shiftstone-holdout-corpus-');
    writeRel(root, 'src/feature.ts', 'export const ok = true;\n');
    for (const rel of files) {
      writeRel(root, rel, fs.readFileSync(corpusAbs(rel), 'utf8'));
    }
    const suite = 'docs/plans/corpus-leak-probe';
    writeRel(root, `${suite}/README.md`, '# Corpus Leak Probe\n');
    writeRel(
      root,
      `${suite}/phase-1.md`,
      `---\ntype: plan\ntitle: Phase 1\nstatus: planned\ntimestamp: 2026-12-09T00:00:00.000Z\n---\n\n# Phase 1\n\n### Unit U1: Feature\n- **Target Files:** \`src/feature.ts\`\n- **Acceptance Criteria:**\n  - \`AC-U1-01\` (\`REQ-1\`): Feature works.\n`,
    );
    writeRel(
      root,
      `${suite}/plan-manifest.json`,
      JSON.stringify(
        {
          schema: 'plan-manifest/v1',
          suiteId: 'corpus-leak-probe',
          definitionRevision: 1,
          phases: [
            {
              phaseId: 'P1',
              contract: `${suite}/phase-1.md`,
              unitIds: ['U1'],
              dependsOn: [],
              sourcePaths: ['src/feature.ts', ...files],
              checks: [
                {
                  id: 'chk-1',
                  acceptanceIds: ['AC-U1-01'],
                  level: 1,
                  kind: 'automated',
                  required: true,
                  regressionFor: [],
                  sourcePaths: ['src/feature.ts', ...files],
                  environmentKeys: ['node-version'],
                  runner: { executable: 'node', args: ['--version'], cwd: '.' },
                },
              ],
              requiredReview: false,
              humanApprovalRequired: false,
              recovery: { retry: 'Retry.', rollback: 'Rollback.' },
            },
          ],
        },
        null,
        2,
      ),
    );

    const validated = validatePlan(root, suite) as any;
    expect(validated.status).toBe('valid');
    for (const rel of files) expect(validated.blockedHoldouts).toContain(rel);
    expect(validated.diagnostics.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);
    expect(validated.manifest.phases[0].sourcePaths).toEqual(['src/feature.ts']);

    const resume = resumePhase(root, suite, 'P1') as any;
    expect(resume.readTargets.some((t: string) => t.includes('harness/evals/holdouts'))).toBe(false);
    expect(resume.diagnostics.some((d: { code: string }) => d.code === 'HOLDOUT_LEAK_BLOCKED')).toBe(true);
  });

  it('TS-U6-03 (L1): the vitest config keeps the corpus out of the default worker-facing run', () => {
    const config = fs.readFileSync(path.join(SHIFTSTONE_ROOT, 'vitest.config.ts'), 'utf8');
    expect(config).toContain("harness/evals/holdouts/**");
    const excludeBlock = config.slice(config.indexOf('exclude: ['), config.indexOf(']', config.indexOf('exclude: [')));
    expect(excludeBlock).toContain('**/node_modules/**');
    expect(excludeBlock).toContain('**/dist/**');
  });

  it('TS-U6-04 (L1): a case with absent declared prerequisites reports skipped, never a silent pass', () => {
    const root = makeTempDir('shiftstone-holdout-requires-');
    writeRel(root, 'present.json', '{}\n');
    writeRel(
      root,
      '.shiftstone/harness/evals/holdouts/requires.holdout.json',
      JSON.stringify(
        {
          schemaVersion: 'holdout-case/v1',
          id: 'HOLD-REQUIRES-SEMANTICS',
          level: 'L3',
          purpose: 'Locks the runner contract: requires gates applicability, it does not excuse a failure.',
          cases: [
            {
              name: 'missing-prerequisite-is-skipped',
              requires: ['.shiftstone/harness/evals/holdouts/absent.json'],
              command: [process.execPath, '-e', 'process.exit(3)'],
              expect: { ok: true },
            },
            {
              name: 'present-prerequisite-runs',
              requires: ['present.json'],
              command: [process.execPath, '-e', 'console.log(JSON.stringify({ ok: true }))'],
              expect: { ok: true },
            },
          ],
        },
        null,
        2,
      ),
    );

    const result = runHoldouts(root);
    expect(result.findings.map((f) => f.status)).toEqual(['skipped', 'pass']);
    expect(result.skipped).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.findings[0].detail).toContain('absent.json');
  });
});
