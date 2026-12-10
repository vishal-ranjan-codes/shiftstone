/**
 * Guard for workspace-root state isolation.
 *
 * A test that writes `.foo.json` to a shared workspace root races every other forked test
 * writing the same file, and one that writes it into the live tree pollutes the tree under
 * test. `findSharedRootState` is what the seal pre-flight uses to warn about that, and it
 * used to flag filename *mentions* — four correctly-isolated tests, all joining the name
 * on a `mkdtemp` root. This suite pins the real contract: scoped writes stay silent,
 * unscoped writes are reported, and the live tree is clean.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { findSharedRootState } from '../../scripts/lib/plan-execution.js';

const tempDirs: string[] = [];

function makeEngineRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'root-state-'));
  tempDirs.push(root);
  fs.mkdirSync(path.join(root, '.shiftstone', 'tests', 'scripts'), { recursive: true });
  return root;
}

function writeTest(root: string, name: string, body: string): void {
  fs.writeFileSync(path.join(root, '.shiftstone', 'tests', 'scripts', name), body, 'utf8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('findSharedRootState', () => {
  it('TS-U10-01 stays silent when every write is scoped to a private temp root', () => {
    const root = makeEngineRoot();
    writeTest(
      root,
      'a.test.ts',
      [
        "import path from 'node:path';",
        "import { mkdtempSync } from 'node:fs';",
        'function run() {',
        "  const root = mkdtempSync(path.join('/tmp', 'a-'));",
        "  return path.join(root, '.workspace-git.json');",
        '}',
      ].join('\n'),
    );
    writeTest(
      root,
      'b.test.ts',
      [
        "import path from 'node:path';",
        'function run() {',
        "  const root = makeWorkspace();",
        "  return path.join(root, '.workspace-git.json');",
        '}',
      ].join('\n'),
    );

    expect(findSharedRootState(root)).toEqual([]);
  });

  it('TS-U10-02 reports a filesystem write that never joins a root', () => {
    const root = makeEngineRoot();
    writeTest(
      root,
      'sloppy.test.ts',
      [
        "import { writeFileSync } from 'node:fs';",
        'function run() {',
        "  writeFileSync('.agent-preflight-receipt.json', '{}');",
        '}',
      ].join('\n'),
    );

    const found = findSharedRootState(root);
    expect(found).toHaveLength(1);
    expect(found[0].path).toBe('.agent-preflight-receipt.json');
    expect(found[0].refs).toEqual(['.shiftstone/tests/scripts/sloppy.test.ts']);
  });

  it('TS-U10-03 the live tree writes no state file outside a private temp root', () => {
    const liveRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    expect(findSharedRootState(liveRoot)).toEqual([]);
  });
});
