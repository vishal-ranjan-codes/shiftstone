/**
 * Phase 4 exit criteria (blueprint §9.1 old phase 3 + phase file):
 *   1. `--archetype=fastapi-pg` → zero RR8/Supabase/CF tokens on the
 *      composed workspace surface (full surface: docs, steering, rules,
 *      workflows, settings, skills, generated manifest — packs/ excluded
 *      by design: the pack library always ships every archetype's content)
 *   2. `--archetypes=rr8-supabase-cf,fastapi-pg` → polyglot monorepo with
 *      two independent git remotes
 *   3. Default (flagship) init preserves the pre-refactor UX: bible
 *      overlays byte-identical, pack surface overlays (path rules +
 *      workflows) byte-identical, seeded ADRs rendered, every active pack
 *      skill junctioned (counts derived, not pinned)
 *   4. Backlog hygiene follows REQ-13: init purges previously composed phase
 *      folders and ships a `pending-synthesis` MOC for /ss-backlog to fill
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkAll } from '../../governance/index-generator.ts';
import { main } from '../../init.js';
import { composeArchetypes } from '../../init/compose.js';
import { buildVariables } from '../../init/variables.js';
import { listActivePackSkills, listCoreSkills } from '../../context/skill-paths.js';
import { makeWorkspace, TEMPLATE_ROOT, walkFiles } from './workspace-fixture.js';

const STACK_TOKENS = /react[ -]?router|supabase|cloudflare|wrangler|tailwind|shadcn/i;

/**
 * Every test here runs a full `init` composition against a temp workspace (fixture copy of packs,
 * bible, rules and all core skills, then the whole steering/manifest generation). Measured on this
 * host in isolation: 63–72 s per composition, so the previous 60 s ceiling timed out on time alone
 * and masked the assertions behind it. Kept well below the suite's slowest gate so a genuine hang
 * still fails.
 */
const INIT_TIMEOUT_MS = 180_000;

/**
 * Surfaces init composes for the active workspace. Excludes `packs/` (the
 * pack library by design retains every archetype's stack content) and
 * engine-only docs (README, blueprint, backlog) that are never part of a
 * composed workspace's operating surface.
 */
const ACTIVE_SURFACE = [
  'docs',
  '.shiftstone/static-rules',
  '.shiftstone/path-scoped-rules',
  '.shiftstone/workflows',
  '.shiftstone/context/skills-manifest.yaml',
  'AGENTS.md',
  'ANTIGRAVITY.md',
  'CLAUDE.md',
  'COMMANDCODE.md',
  'opencode.json',
  '.commandcode/settings.json',
  'package.json',
  'pnpm-workspace.yaml',
  '.agents',
];

/**
 * Engine skills (`ss-*`) ship byte-identically into every archetype workspace and are the
 * initializer/steering catalogue: they must name all archetypes to do their job (the archetype
 * menu, the path-scoped rule catalogue, the plan templates). Same reasoning as the `packs/`
 * exclusion above, so they are outside the "this workspace was composed for stack X" claim.
 * Pack-composed project skills stay in scope.
 */
const ENGINE_SKILL_PATH = /^\.agents\/skills\/ss-[^/]+\//;

function findStackTokens(root: string): string[] {
  const hits: string[] = [];
  const scanFile = (file: string) => {
    if (ENGINE_SKILL_PATH.test(file.replace(/\\/g, '/'))) return;
    const content = readFileSync(path.join(root, file), 'utf8');
    content.split(/\r?\n/).forEach((line, index) => {
      if (STACK_TOKENS.test(line)) hits.push(`${file}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  };
  const scan = (rel: string) => {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) return;
    if (!statSync(abs).isDirectory()) {
      scanFile(rel);
      return;
    }
    for (const file of walkFiles(abs)) scanFile(`${rel}/${file}`);
  };
  for (const surface of ACTIVE_SURFACE) scan(surface);
  return hits;
}

describe('exit criterion — --archetype=fastapi-pg produces zero RR8/Supabase/CF tokens', () => {
  it('composes a clean python workspace', async () => {
    const root = await makeWorkspace();
    const code = await main([
      `--root=${root}`,
      '--archetype=fastapi-pg',
      '--name=PyApp',
      '--layout=monorepo',
      '-y',
    ]);
    expect(code).toBe(0);

    // The token-free claim, surface by surface
    expect(findStackTokens(root)).toEqual([]);

    // Pack rule/settings overlays were never composed, and the opencode
    // instructions list was pruned of the missing pack rule file.
    expect(existsSync(path.join(root, '.shiftstone', 'path-scoped-rules', 'stack-rules.md'))).toBe(false);
    const fastOpencode = JSON.parse(readFileSync(path.join(root, 'opencode.json'), 'utf8'));
    expect(fastOpencode.instructions).not.toContain('.shiftstone/path-scoped-rules/stack-rules.md');
    const fastSettings = JSON.parse(readFileSync(path.join(root, '.commandcode', 'settings.json'), 'utf8'));
    expect(fastSettings.permissions.ask.join('\n')).not.toMatch(STACK_TOKENS);

    // Registry + generated manifest reflect only the active pack
    const regPath = existsSync(path.join(root, '.shiftstone', 'packs', '_registry.yaml'))
      ? path.join(root, '.shiftstone', 'packs', '_registry.yaml')
      : path.join(root, 'packs', '_registry.yaml');
    const registry = readFileSync(regPath, 'utf8');
    expect(registry).toContain('fastapi-pg');
    expect(registry).not.toContain('rr8-supabase-cf');
    const manifest = readFileSync(path.join(root, '.shiftstone', 'context', 'skills-manifest.yaml'), 'utf8');
    expect(manifest).toContain('activePacks:\n    - fastapi-pg');
    expect(manifest).not.toContain('react-router-routing');

    // Skills view: only the core skills, every pack junction pruned. Derive the roster from the
    // same source the fixture seeds (`listCoreSkills(TEMPLATE_ROOT)`) instead of a pinned literal:
    // a literal rots on every skill addition (this one silently drifted 33 → 36 when ss-backlog,
    // ss-bible and ss-steering landed), while a composition bug that drops or leaks a skill still
    // fails the comparison.
    const skillsDir = path.join(root, '.agents', 'skills');
    const entries = walkFiles(skillsDir, '').map((f) => f.split('/')[0]);
    const dirs = [...new Set(entries)];
    const core = listCoreSkills(TEMPLATE_ROOT);
    expect(core.length).toBeGreaterThan(30);
    expect(dirs.sort()).toEqual([...core].sort());

    // Bible stays the stack-agnostic template (no rr8 overlays)
    const architecture = readFileSync(
      path.join(root, 'docs', 'bible', '01-architecture', 'architecture-overview.md'),
      'utf8',
    );
    expect(architecture).toContain('Describe the request/data flow');
    expect(architecture).not.toMatch(STACK_TOKENS);

    // 4.5: pack-seeded ADRs apply only when the pack is installed
    const decisions = readFileSync(path.join(root, 'docs', 'bible', 'DECISIONS.md'), 'utf8');
    expect(decisions).toContain('Pack-seeded ADRs are inserted here');
    expect(decisions).not.toMatch(/^## DEC-\d+ /m);

    // Pack-aware opencode: python app path allowed, no Supabase MCP
    const opencode = JSON.parse(readFileSync(path.join(root, 'opencode.json'), 'utf8'));
    expect(opencode.permission.external_directory['apps/api/**']).toBe('allow');
    expect(opencode.permission.external_directory['{{APP_PATH}}/**']).toBeUndefined();
    expect(opencode.mcp.supabase).toBeUndefined();

    // Identity injected from the pack's declared variables
    const product = readFileSync(path.join(root, '.shiftstone', 'static-rules', 'product.md'), 'utf8');
    expect(product).toContain('a FastAPI + PostgreSQL service');
    expect(product).toContain('Python 3.12, FastAPI');

    // Scaffold created the app with resolved (not literal) placeholders
    const mainPy = readFileSync(path.join(root, 'apps', 'api', 'main.py'), 'utf8');
    expect(mainPy).toContain('PyApp');
    expect(mainPy).not.toContain('{{');
  }, INIT_TIMEOUT_MS);
});

describe('exit criterion — default flagship init preserves pre-refactor UX', () => {
  it('composes the rr8 workspace byte-identically where it matters', async () => {
    const root = await makeWorkspace();
    const code = await main([`--root=${root}`, '--name=ParityApp', '--layout=monorepo', '-y']);
    expect(code).toBe(0);

    // 1. All modular stack chapters come from the pack overlays verbatim (v2.2 modular standard)
    //    (composed files additionally carry the substituted placeholders)
    const composition = composeArchetypes({}, { root });
    const { map } = buildVariables({
      answers: { projectName: 'ParityApp', layout: 'monorepo', packageManager: 'pnpm' },
      composition,
    });
    const overlayRel = existsSync(path.join(root, '.shiftstone', 'packs'))
      ? path.join('.shiftstone', 'packs', 'rr8-supabase-cf', 'bible-overlays')
      : path.join('packs', 'rr8-supabase-cf', 'bible-overlays');
    const overlayFiles = walkFiles(path.join(root, overlayRel));
    expect(overlayFiles.length).toBe(29);
    for (const rel of overlayFiles) {
      const composed = readFileSync(path.join(root, 'docs', 'bible', rel), 'utf8');
      let expected = readFileSync(path.join(root, overlayRel, rel), 'utf8');
      for (const [key, value] of Object.entries(map)) expected = expected.split(key).join(value);
      expect(composed, `bible chapter ${rel}`).toBe(expected);
    }

    // 1b. Pack surface overlays (path rules + workflows) byte-match the pack
    //     sources after the same substitution — stack content restored verbatim.
    const overlayTargets: Record<string, string> = {
      'path-rules': 'path-scoped-rules',
      workflows: 'workflows',
    };
    for (const [packRel, coreRel] of Object.entries(overlayTargets)) {
      const packDir = existsSync(path.join(root, '.shiftstone', 'packs'))
        ? path.join(root, '.shiftstone', 'packs', 'rr8-supabase-cf', packRel)
        : path.join(root, 'packs', 'rr8-supabase-cf', packRel);
      const targetDir = path.join(root, '.shiftstone', coreRel);
      const files = walkFiles(packDir);
      expect(files.length).toBeGreaterThan(0);
      for (const rel of files) {
        let expected = readFileSync(path.join(packDir, rel), 'utf8');
        for (const [key, value] of Object.entries(map)) expected = expected.split(key).join(value);
        expect(readFileSync(path.join(targetDir, rel), 'utf8'), `${packRel}/${rel}`).toBe(expected);
      }
    }

    // 1c. Inverse of the zero-token gate: the flagship surface carries its stack content.
    const stackRules = readFileSync(path.join(root, '.shiftstone', 'path-scoped-rules', 'stack-rules.md'), 'utf8');
    expect(stackRules).toContain('Supabase');
    expect(stackRules).toContain('wrangler');
    expect(readFileSync(path.join(root, '.shiftstone', 'workflows', 'deploy.md'), 'utf8')).toContain('wrangler');
    const ccSettings = JSON.parse(readFileSync(path.join(root, '.commandcode', 'settings.json'), 'utf8'));
    expect(ccSettings.permissions.ask).toContain('Shell(wrangler deploy:*)');
    const flagshipOpencode = JSON.parse(readFileSync(path.join(root, 'opencode.json'), 'utf8'));
    expect(flagshipOpencode.instructions).toContain('.shiftstone/path-scoped-rules/stack-rules.md');

    // 2. All 9 seeded ADRs rendered, marker consumed, DEC-001 byte-stable
    const decisions = readFileSync(path.join(root, 'docs', 'bible', 'DECISIONS.md'), 'utf8');
    expect(decisions).not.toContain('Pack-seeded ADRs are inserted');
    expect(decisions.match(/^## DEC-\d+ /gm)).toHaveLength(9);
    const dec001 = decisions.split('## DEC-001')[1].split('\n\n---')[0];
    expect(`## DEC-001${dec001}`).toBe(
      '## DEC-001 — React Router 8 (Framework Mode) Architecture\n\n' +
        '- **Date**: 2026-09-05\n' +
        '- **Status**: Accepted\n' +
        '- **Context**: Needed a modern, full-stack React framework with first-class server-side rendering, streaming, data loading, route-level middleware, and native Edge runtime compatibility.\n' +
        '- **Decision**: Adopt React Router 8 in framework mode (`@react-router/dev`), taking advantage of native `MiddlewareFunction` support, type-safe Context API, and automatic route type generation (`+types/`).\n' +
        '- **Consequences**: Avoids complex server/client component boundaries from RSC; provides unified loaders, actions, and middleware per route module.',
    );

    // 3. Every active-pack skill surfaces as a junction alongside every core skill. Both counts are
    //    derived from the sources init itself reads (the composed registry and the engine skill
    //    tree) instead of pinned literals, which rotted here: the roster assumed 32 core skills /
    //    70 total and silently broke when ss-backlog, ss-bible and ss-steering landed.
    const skillsDir = path.join(root, '.agents', 'skills');
    const entries = readdirSync(skillsDir, { withFileTypes: true });
    const isLinkEntry = (name: string) => lstatSync(path.join(skillsDir, name)).isSymbolicLink();
    const junctions = entries.filter((e) => isLinkEntry(e.name)).length;
    const realDirs = entries.filter((e) => e.isDirectory() && !isLinkEntry(e.name)).length;
    expect(junctions).toBeGreaterThan(30);
    expect(junctions).toBe(listActivePackSkills(root).length);
    expect(realDirs).toBe(listCoreSkills(TEMPLATE_ROOT).length);
    expect(entries.length).toBe(junctions + realDirs);

    // 4. Generated manifest: same skill count, flagship active, INDEX refreshed
    const manifest = readFileSync(path.join(root, '.shiftstone', 'context', 'skills-manifest.yaml'), 'utf8');
    expect(manifest).toContain('- rr8-supabase-cf');
    expect((manifest.match(/^ {4}- name: /gm) ?? []).length).toBe(entries.length);
    const agents = readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    // Layer-0 diet (AC-U16-01): AGENTS.md ships the slim SKILL-INDEX pointer block (category counts
    // + registry path), never a per-skill listing — 70 names cannot fit the <= 650-token ceiling.
    // The names live in skills-manifest.yaml, so that is where they must be asserted.
    expect(agents).toContain('<!-- SKILL-INDEX:BEGIN -->');
    expect(agents).toMatch(/- \d+ skills .*skills-manifest\.yaml/s);
    expect(manifest).toContain('react-router-routing');
    expect(manifest).toContain('loop-author');

    // 5. Workspace files from the pack's spec (pre-refactor shape)
    expect(readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(
      "packages:\n  - 'apps/*'\n  - 'packages/*'\n",
    );
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('parityapp-workspace');
    expect(pkg.scripts.dev).toBe('pnpm -C apps/web dev');
    expect(pkg.scripts['supabase:types']).toBe('pnpm -C apps/web supabase:types');
    expect(pkg.pnpm.onlyBuiltDependencies).toEqual(['esbuild', 'workerd']);

    // 6. Identity placeholders resolved to the flagship stack
    const product = readFileSync(path.join(root, '.shiftstone', 'static-rules', 'product.md'), 'utf8');
    expect(product).toContain('ParityApp — a full-stack React Router 8 + Supabase + Cloudflare application');
    expect(product).toContain('pnpm monorepo (apps/web)');
    expect(product).not.toContain('{{');

    // 7. Pack-aware opencode merged the supabase MCP fragment
    const opencode = JSON.parse(readFileSync(path.join(root, 'opencode.json'), 'utf8'));
    expect(opencode.permission.external_directory['apps/web/**']).toBe('allow');
    expect(opencode.mcp.supabase).toBeDefined();

    // 8. Workspace descriptor written
    const metadata = JSON.parse(readFileSync(path.join(root, '.workspace-git.json'), 'utf8'));
    expect(metadata.version).toBe(2);
    expect(metadata.archetypes[0].name).toBe('rr8-supabase-cf');
  }, INIT_TIMEOUT_MS);
});

describe('exit criterion — polyglot monorepo with two independent git remotes', () => {
  it('composes rr8 + fastapi with independent app repos', async () => {
    const root = await makeWorkspace();
    const code = await main([
      `--root=${root}`,
      '--archetypes=rr8-supabase-cf,fastapi-pg',
      '--name=Polyglot',
      '--layout=monorepo',
      '--gh-user=octocat',
      '-y',
    ]);
    expect(code).toBe(0);

    expect(existsSync(path.join(root, 'apps', 'web', '.git'))).toBe(true);
    expect(existsSync(path.join(root, 'apps', 'api', '.git'))).toBe(true);
    const webConfig = readFileSync(path.join(root, 'apps', 'web', '.git', 'config'), 'utf8');
    const apiConfig = readFileSync(path.join(root, 'apps', 'api', '.git', 'config'), 'utf8');
    expect(webConfig).toContain('https://github.com/octocat/polyglot-app.git');
    expect(apiConfig).toContain('https://github.com/octocat/polyglot-fastapi-pg-app.git');

    // Root ignores carry loop state only — child app directories must stay visible to the outer
    // repo (asserted the same way in dual-repo.test.ts:58), so this used-to-expect-`/apps/*`
    // assertion encoded the superseded contract and could never pass.
    const gitignore = readFileSync(path.join(root, '.gitignore'), 'utf8');
    expect(gitignore).toContain('.loops/*/state.json');
    expect(gitignore).not.toContain('/apps/web/');
    expect(gitignore).not.toContain('/apps/api/');

    const metadata = JSON.parse(readFileSync(path.join(root, '.workspace-git.json'), 'utf8'));
    expect(metadata.archetypes).toHaveLength(2);
    expect(new Set(metadata.archetypes.map((a: { remote: string }) => a.remote)).size).toBe(2);

    // Both stacks coexist: rr8 bible overlays + fastapi scaffold
    const topology = readFileSync(
      path.join(root, 'docs', 'bible', '01-architecture', 'topology.md'),
      'utf8',
    );
    expect(topology).toContain('Cloudflare'); // rr8 overlay applied
    expect(existsSync(path.join(root, 'apps', 'api', 'main.py'))).toBe(true);

    // Primary archetype owns the active skills + identity
    expect(existsSync(path.join(root, '.agents', 'skills', 'react-router-routing'))).toBe(true);
    const product = readFileSync(path.join(root, '.shiftstone', 'static-rules', 'product.md'), 'utf8');
    expect(product).toContain('a full-stack React Router 8 + Supabase + Cloudflare application');
  }, INIT_TIMEOUT_MS);
});

describe('composition rewrites path scopes when --app-path relocates the app folder', () => {
  it('rewrites pack path-rule scopes and generated manifest paths to the effective app path', async () => {
    const root = await makeWorkspace();
    const code = await main([
      `--root=${root}`,
      '--archetype=rr8-supabase-cf',
      '--name=ReloApp',
      '--layout=monorepo',
      '--app-path=apps/console',
      '-y',
    ]);
    expect(code).toBe(0);

    // Pack path-rule overlays: frontmatter globs + in-body literals rewritten
    const stackRules = readFileSync(path.join(root, '.shiftstone', 'path-scoped-rules', 'stack-rules.md'), 'utf8');
    expect(stackRules).toContain('"apps/console/**/*"');
    expect(stackRules).not.toContain('"apps/web/**/*"');
    expect(stackRules).not.toContain('apps/web/');

    // Generated skills manifest: every apps/<default> scope relocated
    const manifest = readFileSync(path.join(root, '.shiftstone', 'context', 'skills-manifest.yaml'), 'utf8');
    expect(manifest).toContain('apps/console/');
    expect(manifest).not.toContain('apps/web/');
  }, INIT_TIMEOUT_MS);
});

describe('project-skill template parameterization (pack variables over core defaults)', () => {
  it('flagship composition restores the stack-specific template values', async () => {
    const root = await makeWorkspace();
    const code = await main([
      `--root=${root}`,
      '--archetype=rr8-supabase-cf',
      '--name=SkillApp',
      '--layout=monorepo',
      '--skills=payments',
      '-y',
    ]);
    expect(code).toBe(0);
    const instructions = readFileSync(
      path.join(root, '.agents', 'skills', 'payments', 'instructions.md'),
      'utf8',
    );
    expect(instructions).toContain('`npx wrangler secret put <KEY>`');
    expect(instructions).toContain('`.dev.vars`');
    expect(instructions).toContain('**Zod**');
    expect(instructions).toContain('`ActionResult<T>`');
    // 3-tier compliant: the manifest generator must accept the synthesized skill
    const manifest = readFileSync(path.join(root, '.shiftstone', 'context', 'skills-manifest.yaml'), 'utf8');
    expect(manifest).toContain('- name: payments');
  }, INIT_TIMEOUT_MS);

  it('a non-flagship composition keeps the template token-free via core defaults', async () => {
    const root = await makeWorkspace();
    const code = await main([
      `--root=${root}`,
      '--archetype=fastapi-pg',
      '--name=SkillApp',
      '--layout=monorepo',
      '--skills=payments',
      '-y',
    ]);
    expect(code).toBe(0);
    const instructions = readFileSync(
      path.join(root, '.agents', 'skills', 'payments', 'instructions.md'),
      'utf8',
    );
    expect(instructions).toContain('`.env`');
    expect(instructions).toContain('platform secret manager');
    expect(instructions).toContain('a schema validator');
    expect(instructions).not.toMatch(STACK_TOKENS);
    const manifest = readFileSync(path.join(root, '.shiftstone', 'context', 'skills-manifest.yaml'), 'utf8');
    expect(manifest).toContain('- name: payments');
  }, INIT_TIMEOUT_MS);
});

describe('exit criterion — archetype-aware backlog hygiene (LOCK-B3 as superseded by REQ-13)', () => {
  const backlogSeedDir = (root: string) => {
    const namespaced = path.join(root, '.shiftstone', 'packs', 'rr8-supabase-cf', 'backlog-seed');
    return existsSync(namespaced)
      ? namespaced
      : path.join(root, 'packs', 'rr8-supabase-cf', 'backlog-seed');
  };
  const composedPhases = (files: string[]) => files.filter((f) => /^Phase \d+ - [^/]+\//.test(f));

  it('flagship init ships a pending-synthesis backlog instead of copying the static seed', async () => {
    const root = await makeWorkspace();
    // The seed is present in this workspace and untouched by init, so the absence below proves
    // the seeding contract changed — not that the fixture lost its packs.
    const seedDir = backlogSeedDir(root);
    expect(walkFiles(seedDir).length).toBeGreaterThan(0);

    const code = await main([`--root=${root}`, '--name=BacklogApp', '--layout=monorepo', '-y']);
    expect(code).toBe(0);

    const backlog = path.join(root, 'docs', 'backlog');
    const files = walkFiles(backlog);
    // REQ-13 / AC-U13-01: static SaaS seed phase folders are never composed at init; Step 9
    // Phase 4 (/ss-backlog) synthesizes PRD-traced task cards into this directory.
    expect(composedPhases(files)).toEqual([]);
    expect(files).toContain('MOC.md');

    const moc = readFileSync(path.join(backlog, 'MOC.md'), 'utf8');
    expect(moc).toContain('pending-synthesis');
    expect(moc).toContain('BacklogApp'); // substituted from {{PROJECT_NAME}} by the variable pass
    expect(moc).toContain('/ss-backlog');
    expect(moc).not.toContain('Foundation & Auth Setup');
    expect(moc).not.toMatch(STACK_TOKENS);

    const check = await checkAll(backlog);
    expect([...check.missing, ...check.stale]).toEqual([]);
  }, INIT_TIMEOUT_MS);

  it('composing fastapi-pg over a flagship-seeded backlog purges every previously composed entry', async () => {
    const root = await makeWorkspace();
    // Simulate a workspace previously composed from the flagship seed.
    const backlog = path.join(root, 'docs', 'backlog');
    mkdirSync(backlog, { recursive: true });
    cpSync(backlogSeedDir(root), backlog, { recursive: true });
    expect(existsSync(path.join(backlog, 'Phase 1 - Foundation & Auth Setup', '1.2-supabase-database.md'))).toBe(true);

    const code = await main([`--root=${root}`, '--archetype=fastapi-pg', '--name=PyApp', '--layout=monorepo', '-y']);
    expect(code).toBe(0);

    const files = walkFiles(backlog);
    // The purge is archetype-independent: no previously composed phase survives, and nothing in
    // the backlog carries the old stack's vocabulary.
    expect(composedPhases(files)).toEqual([]);
    for (const rel of files) {
      expect(rel, `purged file resurfaced: ${rel}`).not.toMatch(STACK_TOKENS);
      expect(readFileSync(path.join(backlog, rel), 'utf8'), `stack token in ${rel}`).not.toMatch(STACK_TOKENS);
    }

    const moc = readFileSync(path.join(backlog, 'MOC.md'), 'utf8');
    expect(moc).toContain('PyApp');
    expect(moc).toContain('pending-synthesis');
    expect(moc).not.toContain('Foundation & Auth Setup');

    const check = await checkAll(backlog);
    expect([...check.missing, ...check.stale]).toEqual([]);
  }, INIT_TIMEOUT_MS);
});
