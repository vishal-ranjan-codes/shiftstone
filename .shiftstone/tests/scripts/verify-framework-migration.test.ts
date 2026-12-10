import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { verifyFrameworkMigration } from '../../scripts/verify-framework-migration.js';

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function writeText(root: string, rel: string, content: string) {
  const abs = path.join(root, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
}

describe('verify-framework-migration.js — Deterministic Hub Migration Gate (REQ-02)', () => {
  it('TS-U2-01 (AC-U2-01): exits 0 with no_op when frameworks/shiftstone/.shiftstone does not exist (child safety)', () => {
    const childOnlyRoot = makeTempDir('verify-mig-child-');
    try {
      mkdirSync(path.join(childOnlyRoot, '.shiftstone'), { recursive: true });
      const res = verifyFrameworkMigration({ parentRoot: childOnlyRoot, skipCommands: true });
      expect(res.ok).toBe(true);
      expect(res.status).toBe('no_op');
      expect(res.exitCode).toBe(0);
    } finally {
      rmSync(childOnlyRoot, { recursive: true, force: true });
    }
  });

  it('TS-U2-01 (AC-U2-02): fails exit 1 when child .gitignore leaks /apps/ rules or omits ensure-apps.js hook', () => {
    const hubRoot = makeTempDir('verify-mig-hub-');
    const childRoot = path.join(hubRoot, 'frameworks', 'shiftstone');
    try {
      // Minimal valid parent & child .shiftstone
      writeText(hubRoot, '.shiftstone/scripts/shared.js', 'export const ok = true;\n');
      writeText(childRoot, '.shiftstone/scripts/shared.js', 'export const ok = true;\n');

      // Case 1: .gitignore leaks /apps/
      writeText(
        childRoot,
        'package.json',
        JSON.stringify({
          name: 'shiftstone',
          scripts: {
            prepare: 'node .shiftstone/scripts/ensure-apps.js',
            postinstall: 'node .shiftstone/scripts/ensure-apps.js && node .shiftstone/scripts/setup-ide-junctions.js',
          },
        }),
      );
      writeText(childRoot, '.gitignore', 'node_modules/\n/apps/web/\n');

      const leakRes = verifyFrameworkMigration({ parentRoot: hubRoot, skipCommands: true });
      expect(leakRes.ok).toBe(false);
      expect(leakRes.exitCode).toBe(1);
      expect(leakRes.failures.some((f: string) => f.includes('.gitignore') && f.includes('/apps/'))).toBe(true);

      // Case 2: .gitignore clean, but prepare/postinstall omits ensure-apps.js
      writeText(childRoot, '.gitignore', 'node_modules/\n.env\n');
      writeText(
        childRoot,
        'package.json',
        JSON.stringify({
          name: 'shiftstone',
          scripts: {
            prepare: 'echo ok',
            postinstall: 'node .shiftstone/scripts/setup-ide-junctions.js',
          },
        }),
      );

      const hookRes = verifyFrameworkMigration({ parentRoot: hubRoot, skipCommands: true });
      expect(hookRes.ok).toBe(false);
      expect(hookRes.exitCode).toBe(1);
      expect(hookRes.failures.some((f: string) => f.includes('ensure-apps.js'))).toBe(true);

      // Case 3: Both clean -> ok true
      writeText(
        childRoot,
        'package.json',
        JSON.stringify({
          name: 'shiftstone',
          scripts: {
            prepare: 'node .shiftstone/scripts/ensure-apps.js',
            postinstall: 'node .shiftstone/scripts/ensure-apps.js && node .shiftstone/scripts/setup-ide-junctions.js',
          },
        }),
      );
      const passRes = verifyFrameworkMigration({ parentRoot: hubRoot, skipCommands: true });
      expect(passRes.ok).toBe(true);
      expect(passRes.exitCode).toBe(0);
    } finally {
      rmSync(hubRoot, { recursive: true, force: true });
    }
  });
});
