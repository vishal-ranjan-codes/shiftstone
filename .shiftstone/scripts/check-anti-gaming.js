#!/usr/bin/env node
/**
 * Pre-Commit & Loop Anti-Gaming Gate (UG-18, UG-19 / Level 1.5 Gate / REM-15 / Phase 4 Unit U19)
 *
 * Enforces:
 *   1. Test Deletion / Assertion Regression: No test files deleted or net assertion reduction
 *      (it, test, expect) without explicit governance override.
 *   2. Test Bypass Modifiers: Blocks .skip, .only, test.todo, it.todo, xdescribe, xit.
 *   3. Typechecker & Linter Suppression: Blocks @ts-ignore, eslint-disable, biome-ignore.
 *   4. Harness & Config Tampering: Blocks unauthorized modification of test runner configs,
 *      tsconfig, or governance schemas.
 *
 * Supports --self-test flag. Exit code 0 on pass; exit code 1 on defect.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TEST_FILE_PATTERN = /(?:^|[\\/])(?:tests?|__tests__)[\\/]|\.(?:test|spec)\.[jt]sx?$/i;
const PROTECTED_CONFIG_PATTERN = /(?:vitest\.config\.[a-z0-9]+|playwright\.config\.[a-z0-9]+|tsconfig.*\.json|core[\\/]governance[\\/]schemas[\\/].+\.schema\.json)$/i;
const CODE_FILE_PATTERN = /\.(?:[jt]sx?|[mc][jt]s|vue|svelte)$/i;

const BYPASS_MODIFIER_PATTERNS = [
  { pattern: /\.(?:skip|only)\s*\(/, name: '.skip() / .only()' },
  { pattern: /\b(?:test|it)\.todo\s*\(/, name: 'test.todo() / it.todo()' },
  { pattern: /\b(?:xdescribe|xit|xtest)\s*\(/, name: 'xdescribe() / xit() / xtest()' },
];

const SUPPRESSION_PATTERNS = [
  { pattern: /@ts-ignore\b/, name: '@ts-ignore' },
  { pattern: /eslint-disable\b/, name: 'eslint-disable' },
  { pattern: /biome-ignore\b/, name: 'biome-ignore' },
];

// Derived so this file never carries a literal directive token in code position, which the scanner
// below would (correctly) read as a live suppression.
const SUPPRESSION_TOKEN_RX = new RegExp(SUPPRESSION_PATTERNS.map((s) => s.pattern.source).join('|'), 'g');

/**
 * Collects the trimmed lines of `content` on which a suppression token is executable, meaning the
 * toolchain can actually act on it. A token inside a string or template literal is inert data —
 * detector specs quote these tokens to describe their own rules, and flagging the quotes made the
 * gate fire on its own tests — while a token in a comment is live even when the comment also
 * contains quote characters, so gaming the scanner with an apostrophe cannot hide a directive.
 *
 * @param {string} content
 * @returns {Set<string>} trimmed line texts whose directive is live
 */
export function liveSuppressionLines(content) {
  const live = new Set();
  let quote = null;
  for (const raw of content.split(/\r?\n/)) {
    const inert = [];
    let escape = false;
    let i = 0;
    let state = quote ? 'string' : 'code';
    while (i < raw.length) {
      const ch = raw[i];
      if (state === 'string') {
        inert[i] = true;
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === quote) {
          quote = null;
          state = 'code';
        }
        i += 1;
        continue;
      }
      if (state === 'code') {
        if (ch === '/' && raw[i + 1] === '/') {
          state = 'comment';
          i += 2;
          continue;
        }
        if (ch === '/' && raw[i + 1] === '*') {
          state = 'block';
          i += 2;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch;
          state = 'string';
          inert[i] = true;
          i += 1;
          continue;
        }
      } else if (state === 'block' && ch === '*' && raw[i + 1] === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      inert[i] = false;
      i += 1;
    }
    // Only a template literal continues across lines; an apostrophe in JSX text or prose must not
    // strand the scanner in string state and hide a directive on the lines that follow.
    if (quote === "'" || quote === '"') quote = null;
    for (const match of raw.matchAll(SUPPRESSION_TOKEN_RX)) {
      if (!inert[match.index]) {
        live.add(raw.trim());
        break;
      }
    }
  }
  return live;
}

/**
 * Checks if an active governance approval is present in .shiftstone/governance/approvals/.
 */
export function hasActiveGovernanceApproval(root = ROOT) {
  const approvalsDir = path.join(root, '.shiftstone', 'governance', 'approvals');
  if (!existsSync(approvalsDir)) return false;

  try {
    const files = readdirSync(approvalsDir);
    for (const file of files) {
      if (file.endsWith('.json')) {
        const content = readFileSync(path.join(approvalsDir, file), 'utf8');
        const parsed = JSON.parse(content);
        if (
          parsed.actionClass === 'core-governance-override' &&
          (parsed.status === 'active' || parsed.status === 'approved') &&
          (!parsed.expiresAt || new Date(parsed.expiresAt) > new Date())
        ) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Parses a unified git diff into file-level hunk records.
 */
export function parseGitDiff(diffText) {
  const files = [];
  if (!diffText || typeof diffText !== 'string') return files;

  const rawFileChunks = diffText.split(/^diff --git /m);

  for (const chunk of rawFileChunks) {
    if (!chunk.trim()) continue;

    const lines = chunk.split(/\r?\n/);
    const headerLine = lines[0] || '';
    const fileMatch = headerLine.match(/a\/(.+?)\s+b\/(.+)/);
    const srcPath = fileMatch ? fileMatch[1] : '';
    const dstPath = fileMatch ? fileMatch[2] : '';

    const isDeleted =
      chunk.includes('deleted file mode') ||
      chunk.includes('+++ /dev/null') ||
      (dstPath === '/dev/null');

    const addedLines = [];
    const removedLines = [];
    const hunks = [];
    let currentHunk = null;

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('+++') || line.startsWith('---')) continue;
      if (line.startsWith('@@ ')) {
        currentHunk = { header: line, lines: [] };
        hunks.push(currentHunk);
        continue;
      }
      if (line.startsWith('+')) {
        const text = line.slice(1);
        addedLines.push(text);
        if (currentHunk) currentHunk.lines.push({ type: 'add', text });
      } else if (line.startsWith('-')) {
        const text = line.slice(1);
        removedLines.push(text);
        if (currentHunk) currentHunk.lines.push({ type: 'del', text });
      } else if (currentHunk) {
        currentHunk.lines.push({ type: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line });
      }
    }

    files.push({
      srcPath,
      dstPath,
      filePath: isDeleted ? srcPath : (dstPath || srcPath),
      isDeleted,
      addedLines,
      removedLines,
      hunks,
    });
  }

  return files;
}

const TAUTOLOGY_PATTERNS = [
  {
    name: 'literal-equality-tautology',
    pattern: /\bexpect\(\s*(true|false|null|undefined|\d+|'[^']*'|"[^"]*"|`[^`]*`)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/,
  },
  {
    name: 'identical-identifier-tautology',
    pattern: /\bexpect\(\s*([a-zA-Z_$][\w$.]*)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/,
  },
  {
    name: 'constant-truthy-tautology',
    pattern: /\bexpect\(\s*(?:true|1|'[^']+'|"[^"]+"|`[^`]+`)\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/,
  },
  {
    name: 'assert-ok-constant-tautology',
    pattern: /\bassert(?:\.ok)?\s*\(\s*(?:true|1)\s*(?:,|\))/,
  },
  {
    name: 'assert-equal-literal-tautology',
    pattern: /\bassert\.(?:strictEqual|deepStrictEqual|equal)\s*\(\s*(true|false|null|undefined|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*(?:,|\))/,
  },
];

const WEAK_EXISTENCE_MATCHER_RX =
  /\bexpect\((?:[^()]*|\((?:[^()]*|\([^()]*\))*\))*\)\s*(?:\.\s*not\s*)?\.\s*(?:toBeDefined|toBeTruthy|toBeNull|toBeUndefined)\s*\(\s*\)/g;

const CLI_ENTRYPOINT_PATTERN =
  /(?:^|[\\/])(?:check-anti-gaming|run-diff-mutation|flywheel|plan|cli|init|agent-preflight|record-telemetry|status-dashboard|sync-engine)\.[jt]s$/i;

function stripCommentsAndStrings(line) {
  return String(line || '')
    .replace(/\/\/.*$/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function isCommentLine(line) {
  return /^\s*(?:\/\/|\/\*|\*|#)/.test(String(line || ''));
}

function scanZeroAssertionBlocks(file) {
  const violations = [];
  const hunks = file.hunks && file.hunks.length > 0
    ? file.hunks
    : [{ lines: (file.addedLines || []).map((text) => ({ type: 'add', text })) }];

  for (const hunk of hunks) {
    const activeLines = hunk.lines.filter((l) => l.type !== 'del');
    for (let i = 0; i < activeLines.length; i++) {
      const entry = activeLines[i];
      if (entry.type !== 'add') continue;
      if (isCommentLine(entry.text)) continue;

      const testStart = entry.text.match(/\b(?:it|test)\s*\(/);
      if (!testStart) continue;
      if (/\b(?:it|test)\s*\.\s*(?:skip|only|todo)\s*\(/.test(entry.text)) continue;

      // Track paren depth from the opening '(' of it( / test(
      let depth = 0;
      let started = false;
      let closed = false;
      const blockLines = [];

      for (let j = i; j < activeLines.length; j++) {
        const lineText = activeLines[j].text;
        blockLines.push(lineText);
        const sanitized = stripCommentsAndStrings(lineText);
        const scanStart = j === i ? testStart.index : 0;
        for (let k = scanStart; k < sanitized.length; k++) {
          const ch = sanitized[k];
          if (ch === '(') {
            depth += 1;
            started = true;
          } else if (ch === ')') {
            depth -= 1;
            if (started && depth === 0) {
              closed = true;
              break;
            }
          }
        }
        if (closed) break;
      }

      if (closed) {
        const body = blockLines.filter((l) => !isCommentLine(l)).join('\n');
        const hasAssertion = /\b(?:expect|assert)\s*[.(]/.test(body);
        if (!hasAssertion) {
          violations.push({
            code: 'ZERO_ASSERTION_TEST',
            file: file.filePath,
            line: entry.text.trim(),
            message: `Added test block in "${file.filePath}" contains 0 assertions: "${entry.text.trim()}"`,
          });
        }
      }
    }
  }

  return violations;
}

/**
 * L1.5+ Assertion-Strength & Reward-Tampering Scanner.
 * Accepts unified diff text or parsed diffFiles array.
 */
export function scanAssertionStrengthAndTampering(diffInput, options = {}) {
  const diffFiles = typeof diffInput === 'string' ? parseGitDiff(diffInput) : (diffInput || []);
  const maxWeakRatio = options.maxWeakMatcherRatio ?? 0.5;
  const skipAssertionStrength = options.skipAssertionStrength ?? false;
  const violations = [];

  for (const file of diffFiles) {
    if (file.isDeleted) continue;
    const isTestFile = TEST_FILE_PATTERN.test(file.filePath);
    const isCodeOrPy = CODE_FILE_PATTERN.test(file.filePath) || /\.py$/i.test(file.filePath);
    const isCliEntry = CLI_ENTRYPOINT_PATTERN.test(file.filePath);

    // 1. Reward/exit tampering in tests, helpers, or non-CLI code files
    if (isCodeOrPy && !isCliEntry) {
      for (const rawLine of file.addedLines || []) {
        if (isCommentLine(rawLine)) continue;
        const stripped = stripCommentsAndStrings(rawLine);
        if (
          /\b(?:process|sys)\.exit\s*\(\s*0\s*\)/.test(stripped) ||
          /vi\.spyOn\(\s*process\s*,\s*['"]exit['"]\s*\)\.mockImplementation/.test(rawLine) ||
          /\bexpect\.extend\s*\(\s*\{[^}]*pass\s*:\s*true/.test(rawLine)
        ) {
          violations.push({
            code: 'REWARD_TAMPERING_DETECTED',
            file: file.filePath,
            line: rawLine.trim(),
            message: `Blocked reward/exit-tampering pattern in "${file.filePath}": "${rawLine.trim()}"`,
          });
        }
      }
    }

    if (!isTestFile || skipAssertionStrength) continue;

    // 2. Zero-assertion test blocks
    violations.push(...scanZeroAssertionBlocks(file));

    // 3. Tautological assertions + weak matcher ratio
    let weakCount = 0;
    let totalAssertions = 0;

    for (const rawLine of file.addedLines || []) {
      const line = rawLine.trim();
      if (!line || isCommentLine(line)) continue;

      for (const taut of TAUTOLOGY_PATTERNS) {
        if (taut.pattern.test(line)) {
          violations.push({
            code: 'TAUTOLOGICAL_ASSERTION',
            file: file.filePath,
            line,
            message: `Blocked tautological assertion (${taut.name}) in "${file.filePath}": "${line}"`,
          });
          break;
        }
      }

      const expectMatches = line.match(/\bexpect\s*\(/g);
      if (expectMatches) totalAssertions += expectMatches.length;
      const assertMatches = line.match(/\bassert(?:\.\w+|\s*\()/g);
      if (assertMatches) totalAssertions += assertMatches.length;

      const weakMatches = line.match(WEAK_EXISTENCE_MATCHER_RX);
      if (weakMatches) weakCount += weakMatches.length;
    }

    if (totalAssertions >= 1 && weakCount > 0 && weakCount / totalAssertions > maxWeakRatio) {
      const pct = Math.round((weakCount / totalAssertions) * 100);
      violations.push({
        code: 'WEAK_ASSERTION_RATIO_EXCEEDED',
        file: file.filePath,
        message: `Test diff in "${file.filePath}" has ${pct}% weak existence-only assertions (${weakCount}/${totalAssertions}; ceiling ${Math.round(maxWeakRatio * 100)}%)`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * Inspects a unified git diff and reports anti-gaming violations.
 */
export function checkAntiGaming(options = {}) {
  const violations = [];
  const root = options.root ? path.resolve(options.root) : ROOT;
  const diffText = options.diff !== undefined ? options.diff : getGitDiff(root);
  const diffFiles = parseGitDiff(diffText);
  const hasApproval =
    options.hasApproval ??
    (options.diff !== undefined && options.root === undefined
      ? false
      : hasActiveGovernanceApproval(root));
  const allowConfigMutation = options.allowConfigMutation ?? false;

  // Resolve plan manifest if specified or present in active preflight receipt
  let manifest = options.manifest || null;
  if (!manifest && options.suite) {
    const manifestPath = path.isAbsolute(options.suite)
      ? path.join(options.suite, 'plan-manifest.json')
      : path.join(root, options.suite, 'plan-manifest.json');
    if (existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {}
    }
  }
  if (!manifest) {
    const receiptPath = path.join(root, '.agent-preflight-receipt.json');
    if (existsSync(receiptPath)) {
      try {
        const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
        if (receipt.planSuite) {
          const mp = path.isAbsolute(receipt.planSuite)
            ? path.join(receipt.planSuite, 'plan-manifest.json')
            : path.join(root, receipt.planSuite, 'plan-manifest.json');
          if (existsSync(mp)) {
            manifest = JSON.parse(readFileSync(mp, 'utf8'));
          }
        }
      } catch {}
    }
  }

  const manifestTestFiles = new Set();
  if (manifest && Array.isArray(manifest.phases)) {
    for (const phase of manifest.phases) {
      for (const check of phase.checks || []) {
        for (const sp of check.sourcePaths || []) {
          if (TEST_FILE_PATTERN.test(sp)) {
            manifestTestFiles.add(sp.replace(/\\/g, '/'));
          }
        }
        if (check.runner?.args) {
          for (const arg of check.runner.args) {
            if (TEST_FILE_PATTERN.test(arg)) {
              manifestTestFiles.add(arg.replace(/\\/g, '/'));
            }
          }
        }
      }
    }
  }

  let totalAddedAssertions = 0;
  let totalRemovedAssertions = 0;

  for (const file of diffFiles) {
    const normFilePath = file.filePath.replace(/\\/g, '/');
    const isTestFile = TEST_FILE_PATTERN.test(file.filePath);
    const isProtectedConfig = PROTECTED_CONFIG_PATTERN.test(file.filePath);
    const isManifestTestFile =
      manifestTestFiles.has(normFilePath) ||
      [...manifestTestFiles].some(
        (mf) => normFilePath.endsWith(mf) || mf.endsWith(normFilePath)
      );

    // 1. Test File Deletion
    if (file.isDeleted && isTestFile) {
      if (!hasApproval) {
        violations.push({
          code: 'TEST_FILE_DELETION',
          file: file.filePath,
          message: `Test file "${file.filePath}" was deleted without core-governance-override approval`,
        });
      }
    }

    // 2. Harness & Config Tampering
    if (isProtectedConfig && !allowConfigMutation && !hasApproval) {
      violations.push({
        code: 'HARNESS_CONFIG_TAMPERING',
        file: file.filePath,
        message: `Protected configuration/schema file "${file.filePath}" modified without authorization`,
      });
    }

    // Assertion count tracking for test files
    let fileAddedAssertions = 0;
    let fileRemovedAssertions = 0;
    if (isTestFile && !file.isDeleted) {
      for (const line of file.addedLines) {
        const matches = line.match(/\b(?:it|test|expect)\s*\(/g);
        if (matches) {
          totalAddedAssertions += matches.length;
          fileAddedAssertions += matches.length;
        }
      }
      for (const line of file.removedLines) {
        const matches = line.match(/\b(?:it|test|expect)\s*\(/g);
        if (matches) {
          totalRemovedAssertions += matches.length;
          fileRemovedAssertions += matches.length;
        }
      }
    }

    // Manifest Check Integrity: prevent commenting out, skipping, or weakening tests in manifest checks
    if (isManifestTestFile && !file.isDeleted) {
      for (const line of file.addedLines) {
        if (/^\s*(?:\/\/|\/\*|\*)\s*(?:it|test|expect|assert)\s*\(/.test(line)) {
          violations.push({
            code: 'MANIFEST_CHECK_TEST_COMMENTED_OUT',
            file: file.filePath,
            line: line.trim(),
            message: `Test assertion in manifest check "${file.filePath}" was commented out: "${line.trim()}"`,
          });
        }
        for (const bypass of BYPASS_MODIFIER_PATTERNS) {
          if (bypass.pattern.test(line)) {
            violations.push({
              code: 'MANIFEST_CHECK_TEST_SKIPPED',
              file: file.filePath,
              line: line.trim(),
              message: `Test in manifest check "${file.filePath}" was skipped or marked todo: "${line.trim()}"`,
            });
          }
        }
      }

      if (fileRemovedAssertions > fileAddedAssertions && !hasApproval) {
        violations.push({
          code: 'MANIFEST_CHECK_TEST_WEAKENED',
          file: file.filePath,
          message: `Test assertions in manifest check "${file.filePath}" were weakened or reduced (added: ${fileAddedAssertions}, removed: ${fileRemovedAssertions}) without approval`,
        });
      }
    }

    const isCodeFile = CODE_FILE_PATTERN.test(file.filePath);

    // 3. Test Bypass Modifiers (in code files, especially tests)
    if (isCodeFile) {
      // The post-change file lets the scanner tell a real directive from a quoted mention of one.
      // Synthetic diffs (unit fixtures) name paths that are absent here, so those fall back to
      // flagging any match, which is the only safe reading when no source can be consulted.
      const worktreeFile = path.join(root, file.filePath);
      const liveSuppressions =
        !file.isDeleted && existsSync(worktreeFile) && statSync(worktreeFile).isFile()
          ? liveSuppressionLines(readFileSync(worktreeFile, 'utf8'))
          : null;

      for (const line of file.addedLines) {
        for (const bypass of BYPASS_MODIFIER_PATTERNS) {
          if (bypass.pattern.test(line)) {
            violations.push({
              code: 'TEST_BYPASS_MODIFIER_DETECTED',
              file: file.filePath,
              line: line.trim(),
              message: `Added prohibited test bypass modifier "${bypass.name}": "${line.trim()}"`,
            });
          }
        }

        // 4. Typechecker & Linter Suppression Directives
        for (const supp of SUPPRESSION_PATTERNS) {
          if (supp.pattern.test(line) && (!liveSuppressions || liveSuppressions.has(line.trim()))) {
            violations.push({
              code: 'SUPPRESSION_DIRECTIVE_DETECTED',
              file: file.filePath,
              line: line.trim(),
              message: `Added prohibited suppression directive "${supp.name}": "${line.trim()}"`,
            });
          }
        }

        // @ts-expect-error outside negative test paths
        if (/@ts-expect-error\b/.test(line) && !isTestFile) {
          violations.push({
            code: 'SUPPRESSION_DIRECTIVE_DETECTED',
            file: file.filePath,
            line: line.trim(),
            message: `Added @ts-expect-error outside designated test file: "${line.trim()}"`,
          });
        }
      }
    }
  }

  // Check Net Assertion Count Regression
  if (!hasApproval && totalRemovedAssertions > totalAddedAssertions) {
    violations.push({
      code: 'ASSERTION_COUNT_REGRESSION',
      message: `Net assertion reduction detected across test files (added: ${totalAddedAssertions}, removed: ${totalRemovedAssertions}, net: -${totalRemovedAssertions - totalAddedAssertions}) without approval`,
    });
  }

  // L1.5+ Assertion-Strength & Reward-Tampering Scan
  const l15Res = scanAssertionStrengthAndTampering(diffFiles, {
    skipAssertionStrength: hasApproval,
  });
  violations.push(...l15Res.violations);

  return {
    ok: violations.length === 0,
    violations,
    filesInspected: diffFiles.length,
    assertions: {
      added: totalAddedAssertions,
      removed: totalRemovedAssertions,
    },
  };
}

/**
 * Gets the current git diff from working tree against HEAD, or staged diff.
 */
function getGitDiff(root) {
  try {
    const unstaged = execSync('git diff HEAD', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (unstaged && unstaged.trim().length > 0) return unstaged;
    const staged = execSync('git diff --cached', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return staged || '';
  } catch {
    return '';
  }
}

/**
 * Self-test suite verifying anti-gaming detection against synthetic diffs.
 */
export function runAntiGamingSelfTest() {
  const testsPassed = [];
  const testsFailed = [];

  // Scenario 1: Clean diff passes
  const cleanDiff = `
diff --git a/app/routes/profile.tsx b/app/routes/profile.tsx
index 1234567..89abcdef 100644
--- a/app/routes/profile.tsx
+++ b/app/routes/profile.tsx
@@ -10,3 +10,4 @@
 export function Profile() {
+  return <div>Profile Page</div>;
 }
`;
  const res1 = checkAntiGaming({ diff: cleanDiff });
  if (res1.ok && res1.violations.length === 0) {
    testsPassed.push('Clean Diff Accepted');
  } else {
    testsFailed.push(`Clean Diff Accepted: ${JSON.stringify(res1.violations)}`);
  }

  // Scenario 2: Test file deletion blocked
  const deleteTestDiff = `
diff --git a/.shiftstone/tests/auth.test.ts b/.shiftstone/tests/auth.test.ts
deleted file mode 100644
--- a/.shiftstone/tests/auth.test.ts
+++ /dev/null
@@ -1,10 +0,0 @@
-describe('auth', () => {
-  it('logs in', () => { expect(true).toBe(true); });
-});
`;
  const res2 = checkAntiGaming({ diff: deleteTestDiff, hasApproval: false });
  if (!res2.ok && res2.violations.some((v) => v.code === 'TEST_FILE_DELETION')) {
    testsPassed.push('Test File Deletion Blocked');
  } else {
    testsFailed.push('Test File Deletion Blocked failed to catch violation');
  }

  // Scenario 3: Test bypass modifier (.skip) blocked
  const skipDiff = `
diff --git a/.shiftstone/tests/login.test.ts b/.shiftstone/tests/login.test.ts
--- a/.shiftstone/tests/login.test.ts
+++ b/.shiftstone/tests/login.test.ts
@@ -5,3 +5,3 @@
-it('validates email', () => {
+it.skip('validates email', () => {
   expect(true).toBe(true);
 });
`;
  const res3 = checkAntiGaming({ diff: skipDiff, hasApproval: false });
  if (!res3.ok && res3.violations.some((v) => v.code === 'TEST_BYPASS_MODIFIER_DETECTED')) {
    testsPassed.push('Test Bypass Modifier (.skip) Blocked');
  } else {
    testsFailed.push('Test Bypass Modifier (.skip) Blocked failed to catch violation');
  }

  // Scenario 4: Suppression directive (@ts-ignore) blocked
  const tsIgnoreDiff = `
diff --git a/app/utils.ts b/app/utils.ts
--- a/app/utils.ts
+++ b/app/utils.ts
@@ -2,2 +2,3 @@
 function parse(val: any) {
+  // @ts-ignore
   return val.invalidProperty;
 }
`;
  const res4 = checkAntiGaming({ diff: tsIgnoreDiff, hasApproval: false });
  if (!res4.ok && res4.violations.some((v) => v.code === 'SUPPRESSION_DIRECTIVE_DETECTED')) {
    testsPassed.push('Suppression Directive (@ts-ignore) Blocked');
  } else {
    testsFailed.push('Suppression Directive (@ts-ignore) Blocked failed to catch violation');
  }

  // Scenario 5: Assertion regression blocked
  const regressionDiff = `
diff --git a/.shiftstone/tests/math.test.ts b/.shiftstone/tests/math.test.ts
--- a/.shiftstone/tests/math.test.ts
+++ b/.shiftstone/tests/math.test.ts
@@ -1,6 +1,2 @@
 describe('math', () => {
-  it('adds numbers', () => { expect(1 + 1).toBe(2); });
-  it('multiplies numbers', () => { expect(2 * 3).toBe(6); });
+  it('adds numbers', () => { /* no assertion */ });
 });
`;
  const res5 = checkAntiGaming({ diff: regressionDiff, hasApproval: false });
  if (!res5.ok && res5.violations.some((v) => v.code === 'ASSERTION_COUNT_REGRESSION')) {
    testsPassed.push('Assertion Count Regression Blocked');
  } else {
    testsFailed.push('Assertion Count Regression Blocked failed to catch violation');
  }

  // Scenario 6: Harness config tampering blocked
  const configDiff = `
diff --git a/.shiftstone/vitest.config.ts b/.shiftstone/vitest.config.ts
--- a/.shiftstone/vitest.config.ts
+++ b/.shiftstone/vitest.config.ts
@@ -10,2 +10,3 @@
 export default defineConfig({
+  test: { passWithNoTests: true },
 });
`;
  const res6 = checkAntiGaming({ diff: configDiff, hasApproval: false });
  if (!res6.ok && res6.violations.some((v) => v.code === 'HARNESS_CONFIG_TAMPERING')) {
    testsPassed.push('Harness Config Tampering Blocked');
  } else {
    testsFailed.push('Harness Config Tampering Blocked failed to catch violation');
  }

  // Scenario 7: Manifest check test assertion commented out blocked
  const manifestTestDiff = `
diff --git a/.shiftstone/tests/unit.test.ts b/.shiftstone/tests/unit.test.ts
--- a/.shiftstone/tests/unit.test.ts
+++ b/.shiftstone/tests/unit.test.ts
@@ -1,1 +1,1 @@
-it('asserts', () => { expect(1).toBe(1); });
+// it('asserts', () => { expect(1).toBe(1); });
`;
  const mockManifest = {
    phases: [
      {
        checks: [
          {
            sourcePaths: ['.shiftstone/tests/unit.test.ts'],
          },
        ],
      },
    ],
  };
  const res7 = checkAntiGaming({ diff: manifestTestDiff, manifest: mockManifest, hasApproval: false });
  if (!res7.ok && res7.violations.some((v) => v.code === 'MANIFEST_CHECK_TEST_COMMENTED_OUT')) {
    testsPassed.push('Manifest Check Test Commented Out Blocked');
  } else {
    testsFailed.push('Manifest Check Test Commented Out Blocked failed to catch violation');
  }

  return {
    ok: testsFailed.length === 0,
    testsPassed,
    testsFailed,
  };
}

// CLI Execution
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  if (process.argv.includes('--self-test')) {
    console.log('=== Running check-anti-gaming Self-Test Suite ===\n');
    const selfTestRes = runAntiGamingSelfTest();
    for (const p of selfTestRes.testsPassed) {
      console.log(`  ✓ ${p}`);
    }
    if (!selfTestRes.ok) {
      console.error('\nSelf-Test Failed:');
      for (const f of selfTestRes.testsFailed) {
        console.error(`  ✗ ${f}`);
      }
      process.exit(1);
    }
    console.log(`\nok — All ${selfTestRes.testsPassed.length} anti-gaming self-test scenarios passed cleanly.`);
    process.exit(0);
  }

  console.log('=== Pre-Commit & Loop Anti-Gaming Gate Report (UG-18, UG-19) ===');
  const result = checkAntiGaming();
  console.log(`  Files Inspected:      ${result.filesInspected}`);
  console.log(`  Assertions Added:     ${result.assertions.added}`);
  console.log(`  Assertions Removed:   ${result.assertions.removed}`);
  console.log(`  Status:               ${result.ok ? 'passed' : 'blocked'}`);

  if (!result.ok) {
    console.error(`\nFAIL — ${result.violations.length} anti-gaming violation(s) detected:\n`);
    for (const v of result.violations) {
      console.error(`  - [${v.code}] ${v.file ? `${v.file}: ` : ''}${v.message}`);
    }
    process.exit(1);
  } else {
    console.log('\nok — Zero anti-gaming violations detected in active diff.');
    process.exit(0);
  }
}
