#!/usr/bin/env node
/**
 * ShiftStone Hub-to-Framework Migration Gate (DEC-014 / REQ-02)
 *
 * Verifies outward parity from the Engineering Hub to `frameworks/shiftstone/`,
 * runtime dependency alignment, starter package hooks, `.gitignore` hygiene,
 * child parity/validation gates, and optional `--smoke` fresh-clone init.
 *
 * Safe to sync to child projects: exits 0 with `no_op` when
 * `frameworks/shiftstone/.shiftstone` does not exist.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_PARENT_ROOT, syncEngine } from './sync-engine.js';

function runCommand(cmd, args, cwd, label) {
  const isWin = process.platform === 'win32';
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    shell: isWin && cmd === 'npm',
  });
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split('\n').slice(-10).join('\n');
    return `${label} failed (exit ${res.status ?? 1})${detail ? `: ${detail}` : ''}`;
  }
  return null;
}

function checkChildPackageHooks(childRoot) {
  const pkgPath = path.join(childRoot, 'package.json');
  if (!existsSync(pkgPath)) {
    return ['Missing frameworks/shiftstone/package.json'];
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const scripts = pkg.scripts || {};
    const failures = [];
    if (!String(scripts.prepare || '').includes('ensure-apps.js')) {
      failures.push('frameworks/shiftstone/package.json scripts.prepare must invoke ensure-apps.js');
    }
    if (!String(scripts.postinstall || '').includes('ensure-apps.js')) {
      failures.push('frameworks/shiftstone/package.json scripts.postinstall must invoke ensure-apps.js');
    }
    return failures;
  } catch (err) {
    return [`Invalid frameworks/shiftstone/package.json: ${err.message}`];
  }
}

function checkChildGitignore(childRoot) {
  const giPath = path.join(childRoot, '.gitignore');
  if (!existsSync(giPath)) {
    return ['Missing frameworks/shiftstone/.gitignore'];
  }
  const lines = readFileSync(giPath, 'utf8').split(/\r?\n/);
  const leaked = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    return /(^|\/)apps(\/|$)/.test(trimmed);
  });
  if (leaked.length > 0) {
    return [`frameworks/shiftstone/.gitignore contains project-specific /apps/ rules: ${leaked.join(', ')}`];
  }
  return [];
}

function runSmokeHarness(parentRoot, childRoot) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'shiftstone-smoke-'));
  try {
    cpSync(childRoot, tempRoot, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        if (base === 'node_modules' || base === '.git') return false;
        try {
          if (lstatSync(src).isSymbolicLink()) return false;
        } catch {
          return false;
        }
        return true;
      },
    });

    const sourceNodeModules = existsSync(path.join(childRoot, '.shiftstone', 'node_modules'))
      ? path.join(childRoot, '.shiftstone', 'node_modules')
      : path.join(parentRoot, '.shiftstone', 'node_modules');
    const targetNodeModules = path.join(tempRoot, '.shiftstone', 'node_modules');
    if (existsSync(sourceNodeModules) && !existsSync(targetNodeModules)) {
      symlinkSync(sourceNodeModules, targetNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    }

    const initErr = runCommand(
      process.execPath,
      ['.shiftstone/init.js', '--archetype=rr8-supabase-cf', '--name=smoke-test-app', '-y', '--skip-starter'],
      tempRoot,
      'smoke init.js',
    );
    if (initErr) return initErr;

    const budgetErr = runCommand(
      process.execPath,
      ['.shiftstone/scripts/validate-context-budgets.js'],
      tempRoot,
      'smoke validate-context-budgets.js',
    );
    if (budgetErr) return budgetErr;

    const manifestErr = runCommand(
      process.execPath,
      ['.shiftstone/scripts/validate-manifest.js'],
      tempRoot,
      'smoke validate-manifest.js',
    );
    if (manifestErr) return manifestErr;

    return null;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

export function verifyFrameworkMigration(options = {}) {
  const parentRoot = options.parentRoot ? path.resolve(options.parentRoot) : DEFAULT_PARENT_ROOT;
  const childRoot = options.childRoot ? path.resolve(options.childRoot) : path.join(parentRoot, 'frameworks', 'shiftstone');
  const smoke = Boolean(options.smoke);
  const skipCommands = Boolean(options.skipCommands);

  if (!existsSync(path.join(childRoot, '.shiftstone'))) {
    return {
      ok: true,
      status: 'no_op',
      exitCode: 0,
      failures: [],
      message: 'no_op: frameworks/shiftstone/.shiftstone not found (non-hub workspace).',
    };
  }

  const failures = [];

  // 1. Outward sync parity & runtime dependency check
  const syncRes = syncEngine({ parentRoot, childRoot, direction: 'outward', check: true });
  if (!syncRes.ok) {
    if (syncRes.stats.created > 0) {
      failures.push(`sync-engine --check: ${syncRes.stats.created} uncreated file(s) in child`);
    }
    if (syncRes.stats.updated > 0) {
      failures.push(`sync-engine --check: ${syncRes.stats.updated} drifted file(s) in child`);
    }
    failures.push(...syncRes.diff.dependencyMismatches);
    failures.push(...syncRes.diff.errors);
  }

  // 2. Child starter package.json hooks & .gitignore hygiene
  failures.push(...checkChildPackageHooks(childRoot));
  failures.push(...checkChildGitignore(childRoot));

  // 3. Child parity & workspace validation
  if (!skipCommands) {
    const parityErr = runCommand('npm', ['run', 'parity:engine'], childRoot, 'child parity:engine');
    if (parityErr) failures.push(parityErr);

    const validateErr = runCommand(
      process.execPath,
      ['.shiftstone/scripts/validate-workspace.js'],
      childRoot,
      'child validate-workspace.js',
    );
    if (validateErr) failures.push(validateErr);
  }

  // 4. Optional fresh-clone init.js smoke harness
  if (smoke) {
    const smokeErr = runSmokeHarness(parentRoot, childRoot);
    if (smokeErr) failures.push(smokeErr);
  }

  const ok = failures.length === 0;
  return {
    ok,
    status: ok ? 'passed' : 'failed',
    exitCode: ok ? 0 : 1,
    failures,
    message: ok ? 'PASS: Framework migration parity verified.' : `FAIL: ${failures.length} migration check(s) failed.`,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const smoke = args.includes('--smoke');
  const res = verifyFrameworkMigration({ smoke });
  if (res.status === 'no_op') {
    console.log(res.message);
    process.exit(0);
  }
  if (!res.ok) {
    console.error(res.message);
    for (const f of res.failures) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }
  console.log(res.message);
  process.exit(0);
}
