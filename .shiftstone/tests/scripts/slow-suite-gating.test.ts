import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SLOW_TEST_PATHS } from '../../vitest.config.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

async function loadExclude(signoff: string | undefined): Promise<string[]> {
  const previous = process.env.SIGNOFF;
  if (signoff === undefined) delete process.env.SIGNOFF;
  else process.env.SIGNOFF = signoff;
  try {
    const mod: any = await import(/* @vite-ignore */ `../../vitest.config.ts?gate=${signoff ?? 'off'}`);
    return mod.default.test.exclude as string[];
  } finally {
    if (previous === undefined) delete process.env.SIGNOFF;
    else process.env.SIGNOFF = previous;
  }
}

describe('Unit 22 — slow sign-off suites are opt-in for the dev run, never for gates', () => {
  it('TS-U22-01 (L1): every slow suite is a real test file kept out of the default exclude-free run', () => {
    expect(SLOW_TEST_PATHS.length).toBeGreaterThanOrEqual(3);
    for (const rel of SLOW_TEST_PATHS) {
      expect(rel).toMatch(/\.test\.ts$/);
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
    }

    const config = fs.readFileSync(path.join(ROOT, 'vitest.config.ts'), 'utf8');
    expect(config).toContain(`...(process.env.SIGNOFF === '1' ? [] : SLOW_TEST_PATHS),`);
  });

  it('TS-U22-02 (L2): the default run excludes the slow suites and SIGNOFF=1 keeps every one of them', async () => {
    const devRun = await loadExclude(undefined);
    for (const rel of SLOW_TEST_PATHS) expect(devRun).toContain(rel);

    const signoffRun = await loadExclude('1');
    for (const rel of SLOW_TEST_PATHS) expect(signoffRun).not.toContain(rel);

    // The holdout corpus stays excluded in both modes.
    expect(devRun).toContain('harness/evals/holdouts/**');
    expect(signoffRun).toContain('harness/evals/holdouts/**');
  });
});
