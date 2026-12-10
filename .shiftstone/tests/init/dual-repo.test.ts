/**
 * Phase 4 — task 4.10: generalized dual-repo setup (blueprint §8.3).
 * N archetypes → N independent git repositories with their own remotes,
 * plus the version-2 workspace descriptor.
 */

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { setupDualRepo } from '../../init/dual-repo.js';
import { ensureApps } from '../../scripts/ensure-apps.js';

function makeRepoRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'init-dual-'));
  for (const appPath of ['apps/web', 'apps/api']) {
    mkdirSync(path.join(root, appPath), { recursive: true });
    writeFileSync(path.join(root, appPath, 'file.txt'), `${appPath}\n`, 'utf8');
  }
  return root;
}

const composition = {
  archetypes: [
    {
      name: 'rr8-supabase-cf',
      effectiveAppPath: 'apps/web',
      manifest: { metadata: { displayName: 'React Router 8 + Supabase + Cloudflare Workers' }, spec: {} },
    },
    {
      name: 'fastapi-pg',
      effectiveAppPath: 'apps/api',
      manifest: { metadata: { displayName: 'FastAPI + PostgreSQL' }, spec: {} },
    },
  ],
};

describe('4.10 — dual-repo for N archetypes', () => {
  it('creates an independent repo + remote per archetype', () => {
    const root = makeRepoRoot();
    const repos = setupDualRepo({
      root,
      composition,
      answers: { projectName: 'Polyglot', ghUser: 'octocat' },
    });

    expect(repos.map((r) => r.path)).toEqual(['apps/web', 'apps/api']);
    expect(existsSync(path.join(root, 'apps', 'web', '.git'))).toBe(true);
    expect(existsSync(path.join(root, 'apps', 'api', '.git'))).toBe(true);

    const webRemote = readFileSync(path.join(root, 'apps', 'web', '.git', 'config'), 'utf8');
    const apiRemote = readFileSync(path.join(root, 'apps', 'api', '.git', 'config'), 'utf8');
    expect(webRemote).toContain('https://github.com/octocat/polyglot-app.git');
    expect(apiRemote).toContain('https://github.com/octocat/polyglot-fastapi-pg-app.git');
    expect(webRemote).not.toContain('polyglot-fastapi-pg-app');

    // Root .gitignore keeps loop state excluded without hiding child app dirs
    const gitignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore).not.toContain('/apps/web/');
    expect(gitignore).not.toContain('/apps/api/');
    expect(gitignore).toContain('.loops/*/state.json');

    // .gitmodules registers child app paths
    const gitmodules = readFileSync(path.join(root, '.gitmodules'), 'utf8');
    expect(gitmodules).toContain('[submodule "apps/web"]');
    expect(gitmodules).toContain('path = apps/web');
    expect(gitmodules).toContain('url = https://github.com/octocat/polyglot-app.git');
    expect(gitmodules).toContain('[submodule "apps/api"]');
    expect(gitmodules).toContain('path = apps/api');

    // Version-2 descriptor lists both archetypes
    const metadata = JSON.parse(readFileSync(path.join(root, '.workspace-git.json'), 'utf8'));
    expect(metadata.version).toBe(2);
    expect(metadata.projectName).toBe('Polyglot');
    expect(metadata.archetypes).toHaveLength(2);
    expect(metadata.archetypes[0]).toMatchObject({
      name: 'rr8-supabase-cf',
      appPath: 'apps/web',
      remote: 'https://github.com/octocat/polyglot-app.git',
    });
    expect(metadata.archetypes[1].remote).toBe(
      'https://github.com/octocat/polyglot-fastapi-pg-app.git',
    );
    expect(metadata.workspace.remote).toBe('https://github.com/octocat/polyglot-workspace.git');
    expect(metadata.pushed).toBe(false);
  });

  it('is idempotent and never duplicates .gitignore entries', () => {
    const root = makeRepoRoot();
    const answers = { projectName: 'Polyglot', ghUser: null };
    setupDualRepo({ root, composition, answers });
    setupDualRepo({ root, composition, answers });

    const gitignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore).not.toContain('/apps/web/');
    expect(gitignore).not.toContain('/apps/api/');
    expect(gitignore.split('.loops/*/state.json').length - 1).toBe(1);

    // Without a ghUser, remotes fall back to the manifest or stay unset
    const metadata = JSON.parse(readFileSync(path.join(root, '.workspace-git.json'), 'utf8'));
    expect(metadata.archetypes.every((a: { remote: string | null }) => a.remote === null)).toBe(true);
    expect(metadata.workspace.remote).toBeNull();
  });

  it('adds workspace-level ignores only when the root .gitignore is missing', () => {
    const root = makeRepoRoot();
    writeFileSync(path.join(root, '.gitignore'), 'custom-entry\n', 'utf8');
    setupDualRepo({ root, composition, answers: { projectName: 'X', ghUser: null } });
    const gitignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore.startsWith('custom-entry\n')).toBe(true);
    expect(gitignore).not.toContain('/apps/web/');
    expect(gitignore).toContain('.loops/*/state.json');
  });

  it('TS-U9-01: ensureApps restores missing child app from bare remote on main branch', () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'ts-u9-01-'));
    const bareRemote = path.join(tmp, 'app-remote.git');
    const seedDir = path.join(tmp, 'seed');
    execSync(`git init --bare "${bareRemote}"`, { stdio: 'pipe' });
    mkdirSync(seedDir, { recursive: true });
    execSync('git init -b main', { cwd: seedDir, stdio: 'pipe' });
    execSync('git config user.email "test@example.com"', { cwd: seedDir, stdio: 'pipe' });
    execSync('git config user.name "Test"', { cwd: seedDir, stdio: 'pipe' });
    writeFileSync(path.join(seedDir, 'README.md'), '# App\n', 'utf8');
    execSync('git add -A', { cwd: seedDir, stdio: 'pipe' });
    execSync('git commit -m "init"', { cwd: seedDir, stdio: 'pipe' });
    execSync(`git remote add origin "${bareRemote}"`, { cwd: seedDir, stdio: 'pipe' });
    execSync('git push -u origin main', { cwd: seedDir, stdio: 'pipe' });

    const workspace = path.join(tmp, 'workspace');
    mkdirSync(path.join(workspace, '.shiftstone', 'node_modules', 'ajv'), { recursive: true });
    writeFileSync(
      path.join(workspace, '.workspace-git.json'),
      JSON.stringify({
        version: 2,
        workspace: { branch: 'main' },
        archetypes: [{ name: 'rr8-supabase-cf', appPath: 'apps/web', remote: bareRemote }],
      }),
      'utf8',
    );

    const result = ensureApps({ root: workspace });
    expect(result.restored).toEqual(['apps/web']);
    expect(existsSync(path.join(workspace, 'apps', 'web', '.git'))).toBe(true);
    expect(existsSync(path.join(workspace, 'apps', 'web', 'README.md'))).toBe(true);
    const branch = execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: path.join(workspace, 'apps', 'web'),
      encoding: 'utf8',
    }).trim();
    expect(branch).toBe('main');

    rmSync(tmp, { recursive: true, force: true });
  });

  it('TS-U9-02: ensureApps is idempotent and skips cloning when <appPath>/.git exists', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'ts-u9-02-'));
    mkdirSync(path.join(root, 'apps', 'web', '.git'), { recursive: true });
    mkdirSync(path.join(root, '.shiftstone', 'node_modules', 'ajv'), { recursive: true });
    writeFileSync(
      path.join(root, '.workspace-git.json'),
      JSON.stringify({
        version: 2,
        workspace: { branch: 'main' },
        archetypes: [{ name: 'rr8-supabase-cf', appPath: 'apps/web', remote: 'file:///nonexistent.git' }],
      }),
      'utf8',
    );

    const result = ensureApps({ root });
    expect(result.skipped).toEqual(['apps/web']);
    expect(result.restored).toEqual([]);
  });
});
