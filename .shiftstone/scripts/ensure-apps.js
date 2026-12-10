#!/usr/bin/env node
/**
 * Child-app & harness bootstrapper (REQ-09).
 *
 * Reads `.workspace-git.json` (and `.gitmodules` if present) to restore any
 * missing `<appPath>/.git` directories on a fresh workspace clone, ensures the
 * configured branch (`main`) is checked out, and installs `.shiftstone`
 * harness dependencies when `.shiftstone/node_modules/ajv` is absent.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseGitmodules(root) {
  const filePath = path.join(root, '.gitmodules');
  const map = new Map();
  if (!existsSync(filePath)) return map;
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  let currentPath = null;
  let currentUrl = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('[submodule ')) {
      if (currentPath && currentUrl) map.set(currentPath, currentUrl);
      currentPath = null;
      currentUrl = null;
    } else if (line.startsWith('path = ')) {
      currentPath = line.slice('path = '.length).trim();
    } else if (line.startsWith('url = ')) {
      currentUrl = line.slice('url = '.length).trim();
    }
  }
  if (currentPath && currentUrl) map.set(currentPath, currentUrl);
  return map;
}

function checkoutBranch(targetDir, branch) {
  try {
    execFileSync('git', ['checkout', branch], { cwd: targetDir, stdio: 'pipe' });
  } catch {
    try {
      execFileSync('git', ['checkout', '-B', branch], { cwd: targetDir, stdio: 'pipe' });
    } catch {
      // Leave HEAD as-is if repo has no commits yet.
    }
  }
}

/**
 * Restore missing child app repositories and bootstrap `.shiftstone` deps.
 *
 * @param {{ root?: string }} [options]
 * @returns {{ restored: string[], skipped: string[], depsInstalled: boolean }}
 */
export function ensureApps({ root = process.cwd() } = {}) {
  const restored = [];
  const skipped = [];
  let depsInstalled = false;

  const descriptorPath = path.join(root, '.workspace-git.json');
  if (existsSync(descriptorPath)) {
    const metadata = JSON.parse(readFileSync(descriptorPath, 'utf8'));
    const defaultBranch = metadata.workspace?.branch ?? 'main';
    const gitmodules = parseGitmodules(root);
    const hasRootGit = existsSync(path.join(root, '.git'));

    for (const entry of metadata.archetypes ?? []) {
      const appPath = entry.appPath;
      if (!appPath || appPath === '.') continue;
      const targetDir = path.join(root, appPath);
      const appGitDir = path.join(targetDir, '.git');

      if (existsSync(appGitDir)) {
        skipped.push(appPath);
        continue;
      }

      if (hasRootGit && gitmodules.has(appPath)) {
        try {
          execFileSync('git', ['submodule', 'update', '--init', '--recursive', appPath], {
            cwd: root,
            stdio: 'pipe',
          });
        } catch {
          // Fall back to direct clone below if gitlink isn't registered in root index.
        }
      }

      if (!existsSync(appGitDir)) {
        const remote = entry.remote ?? gitmodules.get(appPath) ?? null;
        if (!remote) {
          throw new Error(`Cannot restore ${appPath}: no remote URL found in .workspace-git.json or .gitmodules`);
        }
        mkdirSync(path.dirname(targetDir), { recursive: true });
        execFileSync('git', ['clone', remote, targetDir], { cwd: root, stdio: 'pipe' });
      }

      checkoutBranch(targetDir, defaultBranch);
      restored.push(appPath);
    }
  }

  const shiftstonePkg = path.join(root, '.shiftstone', 'package.json');
  const shiftstoneAjv = path.join(root, '.shiftstone', 'node_modules', 'ajv');
  if (existsSync(shiftstonePkg) && !existsSync(shiftstoneAjv)) {
    execFileSync('pnpm', ['-C', '.shiftstone', 'install', '--ignore-workspace'], {
      cwd: root,
      stdio: 'pipe',
      shell: process.platform === 'win32',
    });
    depsInstalled = true;
  }

  return { restored, skipped, depsInstalled };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const rootArg = process.argv.find((a) => a.startsWith('--root='));
  const root = rootArg ? rootArg.slice('--root='.length) : process.cwd();
  try {
    const result = ensureApps({ root });
    if (result.restored.length > 0) {
      console.log(`✅ Restored child app(s): ${result.restored.join(', ')}`);
    }
    if (result.depsInstalled) {
      console.log('✅ Installed .shiftstone harness dependencies.');
    }
  } catch (error) {
    console.error(`❌ ensure-apps failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
