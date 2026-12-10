#!/usr/bin/env node
/**
 * Diff-Scoped Incremental Mutation Runner Hook (L2+ / HR-3 Decision D3)
 *
 * Parses changed behavioral JS/TS line hunks from `git diff -U0`,
 * runs StrykerJS with `--incremental` and hunk-scoped `--mutate` (<= 90s timeout),
 * enforces 70% hard floor / 80% healthy pass / 70-79% surviving-mutant advisory,
 * supports `--dry-run`, and degrades gracefully with `MUTATION_TOOL_UNAVAILABLE`
 * when Stryker is absent unless `--require-stryker` is set.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MUTATION_HARD_FLOOR = 70;
export const MUTATION_TARGET_SCORE = 80;
export const MUTATION_TIMEOUT_MS = 90_000;

const EXCLUDED_MUTATE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec|d)\.[cm]?[jt]sx?$/i;
const BEHAVIORAL_JSTS_PATTERN = /\.(?:[cm]?[jt]sx?)$/i;

/**
 * Parses unified `git diff -U0` text into Stryker `--mutate` `<file>:<start>-<end>` specs.
 * Excludes test files, `.d.ts` files, non-JS/TS files, and pure deletions (`count === 0`).
 */
export function parseDiffMutateTargets(diffText) {
  if (!diffText || typeof diffText !== 'string') return [];

  const targets = [];
  let currentFile = null;

  for (const line of diffText.split(/\r?\n/)) {
    const fileMatch = /^\+\+\+ b\/(.+)$/.exec(line);
    if (fileMatch) {
      const candidate = fileMatch[1].replace(/\\/g, '/').replace(/^\.\//, '');
      const include =
        BEHAVIORAL_JSTS_PATTERN.test(candidate) && !EXCLUDED_MUTATE_PATTERN.test(candidate);
      currentFile = include ? candidate : null;
      continue;
    }

    if (!currentFile) continue;

    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!hunkMatch) continue;

    const startLine = Number(hunkMatch[1]);
    const count = hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]);
    if (count === 0) continue;

    const endLine = startLine + count - 1;
    targets.push(`${currentFile}:${startLine}-${endLine}`);
  }

  return targets;
}

/**
 * Extracts changed behavioral JS/TS line ranges from `git diff -U0`.
 */
export function buildDiffMutateTargets(cwd, baseRef = 'HEAD') {
  const diffOut = execFileSync(
    'git',
    ['diff', '-U0', '--diff-filter=AM', baseRef, '--', '*.ts', '*.tsx', '*.js', '*.jsx', '*.mjs', '*.cjs'],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return parseDiffMutateTargets(diffOut);
}

/**
 * Builds deterministic StrykerJS CLI arguments for incremental diff-scoped mutation.
 */
export function buildStrykerArgs({ mutateTargets, incrementalFile, jsonReportPath }) {
  return [
    'stryker',
    'run',
    '--incremental',
    '--incrementalFile',
    incrementalFile,
    '--mutate',
    mutateTargets.join(','),
    '--reporters',
    'json,clear-text',
    '--jsonReporter.fileName',
    jsonReportPath,
  ];
}

/**
 * Checks whether `@stryker-mutator/core` is installed in the target workspace.
 */
export function isStrykerInstalled(cwd) {
  const directBin = path.join(cwd, 'node_modules', '@stryker-mutator', 'core');
  if (existsSync(directBin)) return true;

  const pkgPath = path.join(cwd, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if (deps['@stryker-mutator/core']) return true;
    } catch {}
  }

  return false;
}

/**
 * Evaluates a Stryker JSON mutation report against locked HR-3 thresholds:
 *   < 70%  -> hard fail (exit 1)
 *   70-79% -> pass with mandatory surviving-mutant kill-pass advisory (exit 0)
 *   >= 80% -> clean pass (exit 0)
 */
export function evaluateMutationReport(report, options = {}) {
  const hardFloor = options.hardFloor ?? MUTATION_HARD_FLOOR;
  const targetScore = options.targetScore ?? MUTATION_TARGET_SCORE;

  let killed = 0;
  let detectedTotal = 0;
  const survivingMutants = [];

  for (const [filePath, fileData] of Object.entries(report?.files || {})) {
    for (const mutant of fileData?.mutants || []) {
      if (mutant.status === 'Ignored' || mutant.status === 'CompileError') continue;
      detectedTotal += 1;
      if (mutant.status === 'Killed' || mutant.status === 'Timeout') {
        killed += 1;
      } else if (mutant.status === 'Survived' || mutant.status === 'NoCoverage') {
        survivingMutants.push({
          file: filePath,
          line: mutant.location?.start?.line ?? 0,
          mutatorName: mutant.mutatorName,
          replacement: mutant.replacement,
          status: mutant.status,
        });
      }
    }
  }

  const mutationScore =
    detectedTotal === 0 ? 100 : Number(((killed / detectedTotal) * 100).toFixed(1));
  const ok = mutationScore >= hardFloor;
  const needsKillPass = ok && mutationScore < targetScore;
  const status = !ok ? 'fail' : needsKillPass ? 'warning' : 'pass';
  const advisory = needsKillPass
    ? `Surviving-mutant remediation recommended: mutation score ${mutationScore}% is in the 70%-79% band (target >= ${targetScore}%).`
    : null;

  return {
    ok,
    status,
    mutationScore,
    hardFloor,
    targetScore,
    needsKillPass,
    advisory,
    totalMutants: detectedTotal,
    killedMutants: killed,
    survivingMutants: survivingMutants.slice(0, 15),
    exitCode: ok ? 0 : 1,
  };
}

/**
 * Runs diff-scoped StrykerJS mutation testing strictly on high-risk phases.
 *
 * @param {{
 *   cwd?: string,
 *   baseRef?: string,
 *   riskTier?: string,
 *   hardFloor?: number,
 *   targetScore?: number,
 *   timeoutMs?: number,
 *   dryRun?: boolean,
 *   requireStryker?: boolean,
 *   diffText?: string | null,
 * }} [options]
 */
export function runDiffScopedMutation({
  cwd = process.cwd(),
  baseRef = 'HEAD',
  riskTier = 'high',
  hardFloor = MUTATION_HARD_FLOOR,
  targetScore = MUTATION_TARGET_SCORE,
  timeoutMs = MUTATION_TIMEOUT_MS,
  dryRun = false,
  requireStryker = false,
  diffText = null,
} = {}) {
  if (riskTier && riskTier !== 'high') {
    return {
      ok: true,
      skipped: true,
      reason: `Diff-scoped mutation runs strictly on high-risk phases (got riskTier=${riskTier})`,
      mutationScore: 100,
      survivingMutants: [],
      exitCode: 0,
    };
  }

  const mutateTargets =
    typeof diffText === 'string'
      ? parseDiffMutateTargets(diffText)
      : buildDiffMutateTargets(cwd, baseRef);

  if (mutateTargets.length === 0) {
    return {
      ok: true,
      skipped: true,
      reason: 'No changed behavioral JS/TS hunks to mutate',
      mutateTargets: [],
      mutationScore: 100,
      survivingMutants: [],
      exitCode: 0,
    };
  }

  const cacheDir = path.join(cwd, '.shiftstone', '.cache');
  const incrementalFile = path.join(cacheDir, 'stryker-incremental.json');
  const jsonReportPath = path.join(cacheDir, 'stryker-diff-report.json');
  const strykerArgs = buildStrykerArgs({ mutateTargets, incrementalFile, jsonReportPath });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      skipped: false,
      mutateTargets,
      strykerArgs,
      timeoutMs,
      hardFloor,
      targetScore,
      exitCode: 0,
    };
  }

  if (!isStrykerInstalled(cwd)) {
    const notice =
      'MUTATION_TOOL_UNAVAILABLE: @stryker-mutator/core is not installed in workspace.';
    return {
      ok: !requireStryker,
      skipped: !requireStryker,
      code: 'MUTATION_TOOL_UNAVAILABLE',
      notice,
      mutateTargets,
      strykerArgs,
      exitCode: requireStryker ? 1 : 0,
    };
  }

  mkdirSync(cacheDir, { recursive: true });
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(npxBin, strykerArgs, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: 'pipe',
    shell: process.platform === 'win32',
  });

  if (!existsSync(jsonReportPath)) {
    return {
      ok: false,
      code: 'STRYKER_REPORT_MISSING',
      error: `Stryker report not generated at ${jsonReportPath}`,
      exitCode: 1,
    };
  }

  const report = JSON.parse(readFileSync(jsonReportPath, 'utf8'));
  const evalResult = evaluateMutationReport(report, { hardFloor, targetScore });

  return {
    ...evalResult,
    skipped: false,
    mutateTargets,
    strykerArgs,
    timeoutMs,
  };
}

function parseCliArgs(argv) {
  const opts = {
    cwd: process.cwd(),
    baseRef: 'HEAD',
    riskTier: 'high',
    dryRun: argv.includes('--dry-run'),
    requireStryker: argv.includes('--require-stryker'),
    json: argv.includes('--json'),
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i]);
    else if (argv[i] === '--base' && argv[i + 1]) opts.baseRef = argv[++i];
    else if (argv[i] === '--risk' && argv[i + 1]) opts.riskTier = argv[++i];
    else if (argv[i] === '--timeout' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]);
  }
  return opts;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const opts = parseCliArgs(process.argv);
  const res = runDiffScopedMutation(opts);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.dryRun) {
    console.log(`Dry-run mutation targets (${res.mutateTargets.length}): ${res.mutateTargets.join(', ')}`);
    console.log(`Command: npx ${res.strykerArgs.join(' ')}`);
  } else if (res.code === 'MUTATION_TOOL_UNAVAILABLE') {
    console[res.ok ? 'warn' : 'error'](res.notice);
  } else if (res.skipped) {
    console.log(`Skipped diff mutation: ${res.reason}`);
  } else {
    console.log(
      `Diff-scoped mutation score: ${res.mutationScore}% (${res.killedMutants}/${res.totalMutants} killed, floor=${res.hardFloor}%)`,
    );
    if (res.advisory) console.warn(`ADVISORY: ${res.advisory}`);
  }
  process.exit(res.exitCode);
}
