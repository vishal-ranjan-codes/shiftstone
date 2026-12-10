#!/usr/bin/env node
/**
 * L3 holdout corpus runner (.shiftstone/harness/evals/holdouts/*.holdout.json).
 *
 *   node .shiftstone/scripts/run-holdouts.js [--json] [--filter ID] [--root PATH]
 *
 * Each case declares a command and a set of dotted expectations against its JSON payload.
 * The corpus is excluded from worker context, so a failure here is a harness regression
 * rather than something a phase could have written to.
 *
 * A case may declare `requires: ["path/that/must/exist"]`. Cases whose prerequisites are
 * absent (for example a lab plan suite that a published starter workspace does not carry)
 * report `skipped` instead of `error`, so the declared coupling stays visible.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');
const HOLDOUT_DIR = '.shiftstone/harness/evals/holdouts';

/**
 * @typedef {Object} HoldoutCase
 * @property {string} name
 * @property {string[]} command
 * @property {Record<string, string|number|boolean>} expect
 * @property {string[]} [requires] workspace paths that must exist for the case to be applicable
 * @property {string} [note]
 */

/**
 * @typedef {Object} HoldoutFile
 * @property {string} schemaVersion
 * @property {string} id
 * @property {string} level
 * @property {string[]} [guards]
 * @property {string} purpose
 * @property {HoldoutCase[]} cases
 */

/**
 * @typedef {Object} HoldoutFinding
 * @property {string} holdoutId
 * @property {string} caseName
 * @property {string} status
 * @property {string} detail
 */

/**
 * Resolve a dotted path inside a parsed JSON payload.
 * @param {unknown} obj
 * @param {string} dotted
 * @returns {unknown}
 */
function pick(obj, dotted) {
  return dotted.split('.').reduce((/** @type {unknown} */ cur, key) => {
    if (cur && typeof cur === 'object' && key in (/** @type {Record<string, unknown>} */ (cur))) {
      return /** @type {Record<string, unknown>} */ (cur)[key];
    }
    return undefined;
  }, obj);
}

/**
 * Compare one expectation. Supports exact values plus "<=N", ">=N", "nonempty",
 * "defined" and "typeof:<kind>" sentinels. "distinct-from:<dottedPath>" is handled by the caller.
 * @param {unknown} actual
 * @param {string|number|boolean} expected
 * @returns {string|null} null when satisfied, otherwise the failure text
 */
function checkExpectation(actual, expected) {
  if (typeof expected === 'string') {
    const bound = /^(<=|>=)(-?\d+(?:\.\d+)?)$/.exec(expected.trim());
    if (bound) {
      const num = Number(actual);
      if (!Number.isFinite(num)) return `expected ${expected}, got ${JSON.stringify(actual)}`;
      const limit = Number(bound[2]);
      return bound[1] === '<=' ? (num <= limit ? null : `expected <= ${limit}, got ${num}`)
                                : (num >= limit ? null : `expected >= ${limit}, got ${num}`);
    }
    if (expected.trim() === 'nonempty') {
      const ok = Array.isArray(actual) ? actual.length > 0 : Boolean(actual);
      return ok ? null : `expected a non-empty value, got ${JSON.stringify(actual)}`;
    }
    if (expected.trim() === 'defined') {
      return actual === undefined ? 'expected a defined value, got undefined' : null;
    }
    const typed = /^typeof:(.+)$/.exec(expected.trim());
    if (typed) {
      return typeof actual === typed[1] ? null : `expected typeof ${typed[1]}, got ${typeof actual}`;
    }
  }
  return actual === expected ? null : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

/**
 * Execute every case in one holdout file.
 * @param {string} root
 * @param {HoldoutFile} spec
 * @returns {HoldoutFinding[]}
 */
function runHoldoutFile(root, spec) {
  /** @type {HoldoutFinding[]} */
  const findings = [];
  for (const heldCase of spec.cases || []) {
    const missing = (heldCase.requires || []).filter((rel) => !fs.existsSync(path.join(root, rel)));
    if (missing.length > 0) {
      findings.push({
        holdoutId: spec.id,
        caseName: heldCase.name,
        status: 'skipped',
        detail: `declared prerequisites absent: ${missing.join(', ')}`,
      });
      continue;
    }
    let payload = undefined;
    let runError = '';
    try {
      const stdout = execFileSync(heldCase.command[0], heldCase.command.slice(1), {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      payload = JSON.parse(stdout);
    } catch (/** @type {any} */ err) {
      runError = String(err?.stderr || err?.message || err).split('\n')[0];
      if (typeof err?.stdout === 'string' && err.stdout.trim()) {
        try {
          payload = JSON.parse(err.stdout);
        } catch {
          payload = undefined;
        }
      }
    }

    if (payload === undefined) {
      findings.push({
        holdoutId: spec.id,
        caseName: heldCase.name,
        status: 'error',
        detail: `command produced no JSON payload: ${runError || heldCase.command.join(' ')}`,
      });
      continue;
    }

    const failures = [];
    for (const [dotted, expected] of Object.entries(heldCase.expect || {})) {
      const actual = pick(payload, dotted);
      if (typeof expected === 'string' && expected.startsWith('distinct-from:')) {
        const other = pick(payload, expected.slice('distinct-from:'.length));
        if (other !== undefined && other === actual) {
          failures.push(`${dotted}: expected a value distinct from "${expected.slice(12)}", got ${JSON.stringify(actual)}`);
        }
        continue;
      }
      const detail = checkExpectation(actual, expected);
      if (detail) failures.push(`${dotted}: ${detail}`);
    }
    findings.push({
      holdoutId: spec.id,
      caseName: heldCase.name,
      status: failures.length === 0 ? 'pass' : 'fail',
      detail: failures.join(' | '),
    });
  }
  return findings;
}

/**
 * Run the L3 holdout corpus.
 * @param {string} [rootArg]
 * @param {{ json?: boolean, filter?: string }} [options]
 * @returns {{ ok: boolean, exitCode: number, total: number, skipped: number, findings: HoldoutFinding[] }}
 */
export function runHoldouts(rootArg, options = {}) {
  const root = path.resolve(rootArg || DEFAULT_ROOT);
  const dir = path.join(root, HOLDOUT_DIR);
  /** @type {HoldoutFinding[]} */
  const findings = [];

  if (!fs.existsSync(dir)) {
    return { ok: true, exitCode: 0, total: 0, findings };
  }

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.holdout.json'))
    .sort();

  for (const file of files) {
    /** @type {HoldoutFile} */
    const spec = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (options.filter && spec.id !== options.filter && !spec.id.includes(options.filter)) continue;
    findings.push(...runHoldoutFile(root, spec));
  }

  const skipped = findings.filter((f) => f.status === 'skipped');
  const failed = findings.filter((f) => f.status !== 'pass' && f.status !== 'skipped');
  const result = {
    ok: failed.length === 0,
    exitCode: failed.length === 0 ? 0 : 1,
    total: findings.length,
    skipped: skipped.length,
    findings,
  };

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.total === 0) {
    console.log('No holdout cases matched.');
  } else {
    for (const f of result.findings) {
      const mark = f.status === 'pass' ? 'PASS' : f.status.toUpperCase();
      console.log(`${mark} ${f.holdoutId} :: ${f.caseName}${f.detail ? ` — ${f.detail}` : ''}`);
    }
    console.log(
      `\nHoldouts: ${result.total - failed.length - skipped.length}/${result.total} passed` +
        (skipped.length ? `, ${skipped.length} skipped` : ''),
    );
  }
  return result;
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = process.argv.slice(2);
  /** @type {{ json?: boolean, filter?: string, root?: string }} */
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--json') options.json = true;
    else if (args[i] === '--filter' && i + 1 < args.length) options.filter = args[++i];
    else if (args[i] === '--root' && i + 1 < args.length) options.root = args[++i];
    else {
      console.error(`Error: unknown flag "${args[i]}"`);
      process.exit(1);
    }
  }
  process.exit(runHoldouts(options.root, options).exitCode);
}
