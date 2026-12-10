import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { normalizeSuite, resolveRepoPath, validateSchema } from './plan-schema.js';
import { validatePlan } from './plan-graph.js';
import {
  projectPhase,
  computeDefinitionSha256,
  phaseScopes,
  phaseEnvironmentKeys,
  checkDigestScopes,
  policyInputs,
  dependencyReady,
  effectiveReviewPolicy,
} from './plan-state.js';
import {
  snapshot,
  sha256,
  computeSliceDigests,
  definitionHash,
  preservationInventory,
  dirtyPaths,
  sourceDigest,
  digest,
  environmentState,
} from './plan-source.js';
import { loadHandoffs, resumePhase } from './plan-resume.js';
import { savePhaseState, loadBrakesState, saveBrakesState } from './plan-storage.js';
import { renderStatus } from './plan-render.js';
import { renderProgressBar, renderPhaseCompletionCard } from './plan-progress.js';
import { inferRiskAndTddPolicy } from './plan-risk-policy.js';
import { extractCriteriaAndTests, generateWorkerSpec, estimateTokens } from './plan-worker-spec.js';
import { emitPreflightReceiptForPhase, PREFLIGHT_RECEIPT_FILENAME } from '../agent-preflight.js';
import { checkAntiGaming } from '../check-anti-gaming.js';
import { recordPlanRunTelemetry } from '../record-telemetry.js';
import { OrchestrationBrakes } from '../../harness/brakes/orchestration-brakes.ts';

// Check evidence must stay complete: test suites gate out their slow sign-off
// files unless SIGNOFF=1 (vitest.config.ts SLOW_TEST_PATHS).
const RUNNER_ENV = { ...process.env, SIGNOFF: '1' };

function resolveApprovals(root, options, facts, phase, approvalPaths) {
  const approvalRefs = [...(facts.approvalRefs || [])];
  const approvalsDir = path.join(root, '.shiftstone', 'governance', 'approvals');
  if (!fs.existsSync(approvalsDir)) return approvalRefs;

  // 1. Explicit --approval <ID>
  if (options.approval) {
    let filename = options.approval;
    if (!filename.endsWith('.json')) filename += '.json';
    const fullPath = path.join(approvalsDir, filename);
    if (fs.existsSync(fullPath)) {
      const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
      const content = fs.readFileSync(fullPath, 'utf8');
      const hash = sha256(Buffer.from(content));
      if (!approvalRefs.some((r) => r.path === relPath)) {
        approvalRefs.push({ path: relPath, sha256: hash });
      }
    }
  }

  // 2. Auto-discovery: If there are paths requiring approval and approvalRefs doesn't cover them
  const pathsToCheck = approvalPaths && approvalPaths.length ? approvalPaths : phase.sourcePaths || [];
  try {
    const files = fs.readdirSync(approvalsDir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      const fullPath = path.join(approvalsDir, f);
      const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
      if (approvalRefs.some((r) => r.path === relPath)) continue;

      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        const approval = JSON.parse(content);
        if (approval.status === 'active' || approval.status === 'approved') {
          const coversAny = pathsToCheck.some((p) => {
            const norm = p.replace(/\\/g, '/').replace(/^\.\//, '');
            return approval.scopePaths?.some((sp) => {
              const cleanSp = sp.replace(/\/\*\*?$/, '').replace(/\/$/, '');
              return (
                norm === sp ||
                norm === cleanSp ||
                norm.startsWith(`${cleanSp}/`) ||
                sp === '**' ||
                sp === '.' ||
                cleanSp === ''
              );
            });
          });
          if (coversAny) {
            const hash = sha256(Buffer.from(content));
            approvalRefs.push({ path: relPath, sha256: hash });
          }
        }
      } catch (_) {}
    }
  } catch (_) {}

  return approvalRefs;
}

export function findPhase(manifest, phaseId) {
  const norm = (phaseId || '').toLowerCase().replace(/^phase-?/, 'p');
  return (manifest?.phases || []).find(
    (p) =>
      p.phaseId === phaseId ||
      p.phaseId.toLowerCase() === norm ||
      p.phaseId.toLowerCase() === (phaseId || '').toLowerCase()
  );
}

/**
 * Initializes phase execution, taking entry snapshot and preservation baseline.
 */
export function beginPhase(root, suite, phaseId, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  // Verify prerequisites using resumePhase
  const resume = resumePhase(root, suite, phaseId, { mode: 'implement', ...options });
  if (!resume.ready) {
    return {
      error: `Phase ${phaseId} cannot begin: prerequisites unmet`,
      diagnostics: resume.diagnostics,
      exitCode: 2,
    };
  }

  const { handoffs } = loadHandoffs(root, plan);
  if (handoffs.has(phaseId)) {
    return { error: `Phase ${phaseId} already has recorded attempts; use checkpoint or resume`, exitCode: 1 };
  }

  const entrySnapshot = snapshot(root, phaseScopes(phase), phaseEnvironmentKeys(phase), options.environment || {}, {
    pendingCreationPaths: phase.newSourcePaths || [],
  });
  const dirty = dirtyPaths(root);
  const preservation = dirty.map((item) => ({
    path: item.path,
    state: item.state,
    origin: 'pre-existing',
    action: 'preserve',
    reason: 'Pre-existing work observed at begin.',
    entrySha256: entrySnapshot.files.find((f) => f.path === item.path)?.worktreeSha256 || null,
    exitSha256: null,
  }));

  const actor = options.actor
    ? { id: options.actor.split(':')[0], role: options.actor.split(':')[1] || 'maker' }
    : { id: 'maker', role: 'maker' };
  const definitionSha256 = computeDefinitionSha256(root, suite, phase, plan.units, policyInputs(root));

  const handoff = {
    schema: 'plan-handoff/v1',
    suiteId: plan.manifest.suiteId,
    phaseId,
    attempt: 1,
    previousRef: null,
    definitionSha256,
    entryGitHead: entrySnapshot.head || null,
    recordedAt: new Date().toISOString(),
    actor,
    event: 'checkpoint',
    implementation: 'in-progress',
    terminalState: 'pending',
    summary: `Begin execution of phase ${phaseId}`,
    changes: [],
    deviations: [],
    materialContext: [],
    issues: [],
    entrySnapshot,
    exitSnapshot: structuredClone(entrySnapshot),
    checks: phase.checks.map((c) => ({
      checkId: c.id,
      result: 'not-run',
      observedAt: null,
      sourceDigest: null,
      environmentDigest: null,
      exitCode: null,
      evidenceRefs: [],
      reason: 'Not run yet.',
    })),
    reviewRefs: [],
    approvalRefs: [],
    reviewRequest: null,
    next: {
      phaseId: null,
      entryConditions: [],
      firstAction: 'Implement active units.',
    },
    preservation,
  };

  const validationErrors = validateSchema(handoff, 'plan-handoff/v1');
  if (validationErrors.length) {
    return { error: `Handoff validation failed: ${validationErrors.join('; ')}`, exitCode: 1 };
  }

  const handoffPath = `${suite}/output/handoffs/${phaseId}/attempt-001.json`;
  const handoffContent = JSON.stringify(handoff, null, 2) + '\n';
  const handoffRef = { path: handoffPath, sha256: sha256(Buffer.from(handoffContent)) };
  const today = new Date().toISOString().slice(0, 10);
  const logEntry = `| ${today} | ${phaseId} begin | Entry snapshot and preservation inventory recorded. | [Handoff](handoffs/${phaseId}/attempt-001.json) |`;

  try {
    savePhaseState(root, suite, {
      handoff,
      handoffRef,
      expectedRevision: options.expectedRevision,
      logEntry,
      options,
    });
    return { success: true, handoff, handoffRef, exitCode: 0 };
  } catch (err) {
    return { error: err.message, exitCode: err.exitCode || 1 };
  }
}

/**
 * Runs a configured automated check from manifest and captures evidence.
 */
export function verifyCheck(root, suite, phaseId, checkId, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }
  const check = phase.checks.find((c) => c.id === checkId);
  if (!check) {
    return { error: `Check ${checkId} not found in phase ${phaseId}`, exitCode: 1 };
  }
  if (check.kind !== 'automated') {
    return {
      error: `Check ${checkId} is manual (${check.procedure ? 'procedure' : 'review'}) and cannot be verified via runner`,
      exitCode: 1,
    };
  }
  if (!check.runner) {
    return { error: `Check ${checkId} has no runner configuration`, exitCode: 1 };
  }

  const before = snapshot(root, check.sourcePaths, check.environmentKeys, options.environment || {}, {
    pendingCreationPaths: phase.newSourcePaths || [],
  });

  let executable = check.runner.executable;
  if (process.platform === 'win32') {
    if (executable === 'npm') executable = 'npm.cmd';
    else if (executable === 'pnpm') executable = 'pnpm.cmd';
    else if (executable === 'npx') executable = 'npx.cmd';
  }
  const cwd = resolveRepoPath(root, check.runner.cwd || '.');
  const args = check.runner.args || [];
  const isWindowsCmd = process.platform === 'win32' && (executable.endsWith('.cmd') || executable.endsWith('.bat'));

  const start = Date.now();
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let launchError = null;

  try {
    const res = spawnSync(executable, args, {
      cwd,
      env: RUNNER_ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 10 * 1024 * 1024,
      shell: isWindowsCmd,
    });
    stdout = res.stdout || '';
    stderr = res.stderr || '';
    exitCode = res.status;
    if (res.error) launchError = res.error;
  } catch (err) {
    launchError = err;
  }
  const duration = Date.now() - start;

  const after = snapshot(root, check.sourcePaths, check.environmentKeys, options.environment || {}, {
    pendingCreationPaths: phase.newSourcePaths || [],
  });

  let result;
  let reason;
  if (before.scopeDigest !== after.scopeDigest || before.environmentDigest !== after.environmentDigest) {
    result = 'blocked';
    reason = 'Source or environment modified during verification run';
  } else if (launchError) {
    result = 'blocked';
    exitCode = null;
    reason = `Launch failure: ${launchError.message}`;
  } else if (exitCode === 0) {
    result = 'passed';
    reason = 'Verification passed with exit code 0';
  } else {
    result = 'failed';
    reason = `Verification failed with exit code ${exitCode}`;
  }

  const checksDir = resolveRepoPath(root, `${suite}/output/checks`, { mustExist: false });
  fs.mkdirSync(checksDir, { recursive: true });
  const rawFileName = `${checkId}-${Date.now()}.txt`;
  const rawPath = `${suite}/output/checks/${rawFileName}`;
  const rawFull = resolveRepoPath(root, rawPath, { mustExist: false });
  const rawContent =
    `=== Check: ${checkId} ===\n` +
    `Command: ${executable} ${args.join(' ')}\n` +
    `Exit Code: ${exitCode}\n` +
    `Duration: ${duration}ms\n` +
    `--- STDOUT ---\n${stdout}\n` +
    `--- STDERR ---\n${stderr}\n`;

  fs.writeFileSync(rawFull, rawContent, 'utf8');
  const evidenceRef = { path: rawPath, sha256: sha256(Buffer.from(rawContent)) };

  const checkResult = {
    checkId,
    result,
    observedAt: new Date().toISOString(),
    sourceDigest: after.scopeDigest,
    environmentDigest: after.environmentDigest,
    exitCode,
    // Real command run time, so a seal can sum active machine time instead of calendar time.
    durationMs: duration,
    evidenceRefs: [evidenceRef],
    reason,
  };

  const receiptPath = resolveRepoPath(root, `${suite}/output/checks/${phaseId}-${checkId}.json`, { mustExist: false });
  fs.writeFileSync(receiptPath, JSON.stringify(checkResult, null, 2) + '\n', 'utf8');

  return { success: true, checkResult, receiptPath: `${suite}/output/checks/${phaseId}-${checkId}.json`, exitCode: 0 };
}

/**
 * Truncates raw failure stdout/stderr to <= 100 lines (25 head + 75 tail) and <= 1,200 tokens.
 */
export function truncateFailureTrace(rawOutput, { headLines = 25, tailLines = 75, maxTokens = 1200 } = {}) {
  if (!rawOutput) return '';
  const lines = String(rawOutput).replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return '';

  const maxLines = headLines + tailLines;
  let selected = lines.length > maxLines ? [...lines.slice(0, headLines), ...lines.slice(-tailLines)] : [...lines];

  while (estimateTokens(selected.join('\n')) > maxTokens && selected.length > 1) {
    selected.splice(Math.floor(selected.length / 2), 1);
  }
  return selected.join('\n');
}

/**
 * Formats a check result into one concise HR-1 D2 CLI line. The command's full output
 * already lands in the raw evidence file, so the screen stays readable on a long run.
 */
export function formatCheckOutput(resultEntry) {
  const { checkId, durationMs = 0, receiptPath, checkResult, error, reused } = resultEntry;
  const target = checkResult?.evidenceRefs?.[0]?.path || receiptPath || error || 'no-receipt';
  const result = checkResult?.result || 'error';
  const note = reused ? ', reused' : '';
  if (result === 'passed') {
    return { isError: false, text: `PASS ${checkId} (${durationMs}ms${note}) -> ${target}` };
  }
  if (result === 'skipped') {
    return { isError: false, text: `SKIP ${checkId} (not run${note}) -> ${target}` };
  }
  const reason = checkResult?.reason || error || '';
  return {
    isError: true,
    text: `FAIL ${checkId} (${durationMs}ms${note}, exit=${checkResult?.exitCode ?? 'null'}) -> ${target}${reason ? ` [${reason}]` : ''}`,
  };
}

function normalizeCheckExecutable(executable) {
  let exec = executable;
  if (process.platform === 'win32') {
    if (exec === 'npm') exec = 'npm.cmd';
    else if (exec === 'pnpm') exec = 'pnpm.cmd';
    else if (exec === 'npx') exec = 'npx.cmd';
  }
  const isWindowsCmd = process.platform === 'win32' && (exec.endsWith('.cmd') || exec.endsWith('.bat'));
  return { executable: exec, isWindowsCmd };
}

function computeDiffHash(root, afterSnapshot) {
  let diffText = '';
  if (fs.existsSync(path.join(root, '.git'))) {
    try {
      const res = spawnSync('git', ['-c', 'core.fsmonitor=false', 'diff', 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      diffText = res.stdout || '';
    } catch (_) {}
  }
  return sha256(Buffer.from(`${afterSnapshot.scopeDigest}\n${diffText}`));
}

function computeErrorSignature(results, antiGaming, requiredIds = null) {
  const parts = [];
  for (const r of results) {
    // Advisory (required: false) checks never gate the phase, so their output must not
    // shape the retry signature: a timestamp-varying advisory failure would otherwise
    // look like a fresh error every attempt and stop the brakes from ever tripping.
    if (requiredIds && !requiredIds.has(r.checkId)) continue;
    if (r.checkResult?.result !== 'passed' && r.checkResult?.result !== 'skipped') {
      const normTrace = String(r.truncatedOutput || r.checkResult?.reason || r.error || '')
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<TS>')
        .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<DUR>')
        .trim();
      parts.push(`${r.checkId}:${r.checkResult?.exitCode ?? 'null'}:${normTrace}`);
    }
  }
  if (antiGaming && !antiGaming.ok) {
    parts.push(`anti-gaming:${(antiGaming.violations || []).map((v) => v.code).join(',')}`);
  }
  return sha256(Buffer.from(parts.join('\n'))).slice(0, 16);
}

/**
 * Reads the recorded receipt for one check, or null when it has never been written.
 */
function readCheckReceipt(root, suite, phaseId, checkId) {
  const receiptFull = resolveRepoPath(root, `${suite}/output/checks/${phaseId}-${checkId}.json`, { mustExist: false });
  if (!fs.existsSync(receiptFull)) return null;
  try {
    return JSON.parse(fs.readFileSync(receiptFull, 'utf8'));
  } catch (_) {
    return null;
  }
}

/**
 * Result entry for a check whose declared scope still digests to the same bytes as its
 * last recorded pass, so the runner is not launched again. The verdict is carried forward
 * unchanged and the entry is marked reused, so the CLI line says the evidence is the old
 * one rather than implying a fresh run.
 */
function reusedCheckResult(root, suite, phase, check) {
  const existing = readCheckReceipt(root, suite, phase.phaseId, check.id);
  return {
    checkId: check.id,
    success: true,
    durationMs: Number(existing.durationMs) || 0,
    checkResult: existing,
    receiptPath: `${suite}/output/checks/${phase.phaseId}-${check.id}.json`,
    truncatedOutput: '',
    error: null,
    reused: true,
  };
}

/**
 * Ids of automated checks whose recorded pass is still exact, so their runners need not be
 * launched again. Reuse needs all three of: the check declares the trees it consumes
 * (`watches`, absent meaning it always runs), a real passing verdict is on disk, and the
 * current slice over sourcePaths ∪ watches digests to the bytes recorded with that pass.
 * A missing verdict always runs — reuse can never stand in for a first observation — and a
 * failed verdict always re-runs, so a fix outside the declared scope cannot wedge the
 * phase. Empty when reuse is disabled (options.skipUnchanged === false).
 */
function reusableCheckIds(root, suite, phase, automatedChecks, batchSnapshot, pendingPaths, options) {
  const reuse = new Set();
  if (options.skipUnchanged === false) return reuse;
  for (const check of automatedChecks) {
    if (!(check.watches || []).length) continue;
    const existing = readCheckReceipt(root, suite, phase.phaseId, check.id);
    if (!existing || existing.result !== 'passed' || !existing.sourceDigest || !existing.environmentDigest) continue;
    const slice = computeSliceDigests(
      root,
      batchSnapshot,
      checkDigestScopes(check),
      check.environmentKeys,
      pendingPaths
    );
    if (slice.scopeDigest === existing.sourceDigest && slice.environmentDigest === existing.environmentDigest) {
      reuse.add(check.id);
    }
  }
  return reuse;
}

function writeCheckReceiptAndLog(root, suite, phaseId, check, runInfo, beforeSlice, afterSlice) {
  const { executable, args, stdout, stderr, duration, launchError } = runInfo;
  let exitCode = runInfo.exitCode;
  let result;
  let reason;

  if (beforeSlice.scopeDigest !== afterSlice.scopeDigest || beforeSlice.environmentDigest !== afterSlice.environmentDigest) {
    result = 'blocked';
    reason = 'Source or environment modified during verification run';
  } else if (launchError) {
    result = 'blocked';
    exitCode = null;
    reason = `Launch failure: ${launchError.message}`;
  } else if (exitCode === 0) {
    result = 'passed';
    reason = 'Verification passed with exit code 0';
  } else {
    result = 'failed';
    reason = `Verification failed with exit code ${exitCode}`;
  }

  const checksDir = resolveRepoPath(root, `${suite}/output/checks`, { mustExist: false });
  fs.mkdirSync(checksDir, { recursive: true });
  const rawFileName = `${check.id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.txt`;
  const rawPath = `${suite}/output/checks/${rawFileName}`;
  const rawFull = resolveRepoPath(root, rawPath, { mustExist: false });
  const rawContent =
    `=== Check: ${check.id} ===\n` +
    `Command: ${executable} ${args.join(' ')}\n` +
    `Exit Code: ${exitCode}\n` +
    `Duration: ${duration}ms\n` +
    `--- STDOUT ---\n${stdout}\n` +
    `--- STDERR ---\n${stderr}\n`;

  fs.writeFileSync(rawFull, rawContent, 'utf8');
  const evidenceRef = { path: rawPath, sha256: sha256(Buffer.from(rawContent)) };

  const checkResult = {
    checkId: check.id,
    result,
    observedAt: new Date().toISOString(),
    sourceDigest: afterSlice.scopeDigest,
    environmentDigest: afterSlice.environmentDigest,
    exitCode,
    // Real command run time, so a seal can sum active machine time instead of calendar time.
    durationMs: duration,
    evidenceRefs: [evidenceRef],
    reason,
  };

  const receiptRel = `${suite}/output/checks/${phaseId}-${check.id}.json`;
  const receiptFull = resolveRepoPath(root, receiptRel, { mustExist: false });
  fs.writeFileSync(receiptFull, JSON.stringify(checkResult, null, 2) + '\n', 'utf8');

  const combinedRaw = [stderr, stdout].filter((s) => s && s.trim()).join('\n');
  const truncatedOutput = result === 'passed' ? '' : truncateFailureTrace(combinedRaw);

  return {
    checkId: check.id,
    success: true,
    durationMs: duration,
    checkResult,
    receiptPath: receiptRel,
    truncatedOutput,
    error: null,
  };
}

function spawnCheckAsync(root, check, env) {
  return new Promise((resolve) => {
    const { executable, isWindowsCmd } = normalizeCheckExecutable(check.runner.executable);
    const cwd = resolveRepoPath(root, check.runner.cwd || '.');
    const args = check.runner.args || [];
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (exitCode, launchError = null) => {
      if (settled) return;
      settled = true;
      resolve({
        executable,
        args,
        stdout,
        stderr,
        exitCode,
        duration: Date.now() - start,
        launchError,
      });
    };

    try {
      const child = spawn(executable, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: isWindowsCmd,
      });
      child.stdout?.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      child.on('error', (err) => finish(null, err));
      child.on('close', (code) => finish(code, null));
    } catch (err) {
      finish(null, err);
    }
  });
}

function finalizeBatchVerification(root, normSuite, plan, phase, results, afterBatch, options) {
  const antiGaming = checkAntiGaming({ root, manifest: plan.manifest });
  const checksDir = resolveRepoPath(root, `${normSuite}/output/checks`, { mustExist: false });
  fs.mkdirSync(checksDir, { recursive: true });
  const antiGamingReceiptPath = `${normSuite}/output/checks/${phase.phaseId}-anti-gaming.json`;
  fs.writeFileSync(
    resolveRepoPath(root, antiGamingReceiptPath, { mustExist: false }),
    JSON.stringify(
      {
        checkId: 'anti-gaming',
        result: antiGaming.ok ? 'passed' : 'blocked',
        observedAt: new Date().toISOString(),
        filesInspected: antiGaming.filesInspected,
        assertions: antiGaming.assertions,
        violations: antiGaming.violations,
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  // Only required checks gate the phase. A skipped check is an engine decision that the
  // scope it guards did not change; an advisory check (required: false) reports its
  // outcome without blocking sign-off.
  const requiredIds = new Set((phase.checks || []).filter((c) => c.required).map((c) => c.id));
  const checksPassed = results.every((r) => {
    const result = r.checkResult?.result;
    if (result === 'passed' || result === 'skipped') return true;
    return !requiredIds.has(r.checkId);
  });
  const allPassed = checksPassed && antiGaming.ok;

  const brakesState = loadBrakesState(root, normSuite);
  const existingHistory = Array.isArray(brakesState[phase.phaseId]?.attemptHistory)
    ? brakesState[phase.phaseId].attemptHistory
    : [];
  const brakes = new OrchestrationBrakes({
    maxRetries: options.maxRetries ?? 2,
    initialAttempts: { [phase.phaseId]: existingHistory },
  });

  if (allPassed) {
    brakes.recordAttempt(phase.phaseId, { exitCode: 0 });
    brakesState[phase.phaseId] = {
      attemptHistory: [],
      lastPassedAt: new Date().toISOString(),
    };
    saveBrakesState(root, normSuite, brakesState);
    return {
      success: true,
      phaseId: phase.phaseId,
      results,
      antiGaming,
      antiGamingReceiptPath,
      snapshotCalls: 2,
      exitCode: 0,
    };
  }

  const diffHash = computeDiffHash(root, afterBatch);
  const errorSignature = computeErrorSignature(results, antiGaming, requiredIds);
  const brakeRes = brakes.recordAttempt(phase.phaseId, {
    exitCode: 1,
    diffHash,
    errorSignature,
  });
  const attemptHistory = brakes.getAttempts(phase.phaseId);
  brakesState[phase.phaseId] = {
    attemptHistory,
    lastFailedAt: new Date().toISOString(),
  };
  saveBrakesState(root, normSuite, brakesState);

  if (!brakeRes.shouldRetry) {
    const rollbackHint =
      phase.recovery?.rollback ||
      `git checkout -- ${(phase.sourcePaths || []).join(' ')}`;
    return {
      success: false,
      phaseId: phase.phaseId,
      results,
      antiGaming,
      antiGamingReceiptPath,
      snapshotCalls: 2,
      terminalState: 'stalled',
      trippedReason: brakeRes.trippedReason,
      brakeError: brakeRes.error,
      rollbackHint,
      attemptHistory,
      exitCode: 2,
    };
  }

  return {
    success: false,
    phaseId: phase.phaseId,
    results,
    antiGaming,
    antiGamingReceiptPath,
    snapshotCalls: 2,
    nextMode: brakeRes.nextMode || 'remediate',
    attemptHistory,
    exitCode: 1,
  };
}

/**
 * Runs all automated checks declared on a phase concurrently (up to 4 workers),
 * with 1 pre-batch and 1 post-batch snapshot, inline L1.5+ anti-gaming, and 2-round brakes.
 */
export async function verifyPhaseChecks(root, suite, phaseId, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  const automatedChecks = (phase.checks || []).filter((c) => c.kind === 'automated');
  const unionScopes = [
    ...new Set([
      ...(phase.sourcePaths || []),
      ...automatedChecks.flatMap((c) => checkDigestScopes(c)),
    ]),
  ].sort();
  const unionEnvKeys = [...new Set(automatedChecks.flatMap((c) => c.environmentKeys || []))].sort();
  const pendingPaths = phase.newSourcePaths || [];

  const beforeBatch = snapshot(root, unionScopes, unionEnvKeys, options.environment || {}, {
    pendingCreationPaths: pendingPaths,
  });

  const reuseSet = reusableCheckIds(root, normSuite, phase, automatedChecks, beforeBatch, pendingPaths, options);

  const maxConcurrency =
    options.sequential || phase.parallelChecks === false
      ? 1
      : Math.max(1, Math.min(4, Number(options.maxConcurrency ?? 4)));

  const runInfos = new Array(automatedChecks.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= automatedChecks.length) return;
      const check = automatedChecks[idx];
      if (reuseSet.has(check.id)) continue;
      if (!check.runner) {
        runInfos[idx] = { missingRunner: true, check };
      } else {
        runInfos[idx] = await spawnCheckAsync(root, check, RUNNER_ENV);
      }
    }
  }

  const workerCount = Math.min(maxConcurrency, Math.max(1, automatedChecks.length - reuseSet.size));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const afterBatch = snapshot(root, unionScopes, unionEnvKeys, options.environment || {}, {
    pendingCreationPaths: pendingPaths,
  });

  const results = automatedChecks.map((check, idx) => {
    if (reuseSet.has(check.id)) {
      return reusedCheckResult(root, normSuite, phase, check);
    }
    const info = runInfos[idx];
    if (info?.missingRunner) {
      return {
        checkId: check.id,
        success: false,
        durationMs: 0,
        checkResult: null,
        receiptPath: null,
        truncatedOutput: '',
        error: `Check ${check.id} has no runner configuration`,
      };
    }
    const beforeSlice = computeSliceDigests(root, beforeBatch, checkDigestScopes(check), check.environmentKeys, pendingPaths);
    const afterSlice = computeSliceDigests(root, afterBatch, checkDigestScopes(check), check.environmentKeys, pendingPaths);
    return writeCheckReceiptAndLog(root, normSuite, phase.phaseId, check, info, beforeSlice, afterSlice);
  });

  return finalizeBatchVerification(root, normSuite, plan, phase, results, afterBatch, options);
}

export const verifyPhaseChecksAsync = verifyPhaseChecks;

/**
 * Synchronous single-batch fallback for legacy synchronous runCli callers without --parallel.
 */
export function verifyPhaseChecksSync(root, suite, phaseId, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  const automatedChecks = (phase.checks || []).filter((c) => c.kind === 'automated');
  const unionScopes = [
    ...new Set([
      ...(phase.sourcePaths || []),
      ...automatedChecks.flatMap((c) => checkDigestScopes(c)),
    ]),
  ].sort();
  const unionEnvKeys = [...new Set(automatedChecks.flatMap((c) => c.environmentKeys || []))].sort();
  const pendingPaths = phase.newSourcePaths || [];

  const beforeBatch = snapshot(root, unionScopes, unionEnvKeys, options.environment || {}, {
    pendingCreationPaths: pendingPaths,
  });

  const reuseSet = reusableCheckIds(root, normSuite, phase, automatedChecks, beforeBatch, pendingPaths, options);

  const runInfos = automatedChecks.map((check) => {
    if (reuseSet.has(check.id)) return null;
    if (!check.runner) return { missingRunner: true, check };
    const { executable, isWindowsCmd } = normalizeCheckExecutable(check.runner.executable);
    const cwd = resolveRepoPath(root, check.runner.cwd || '.');
    const args = check.runner.args || [];
    const start = Date.now();
    let stdout = '';
    let stderr = '';
    let exitCode = null;
    let launchError = null;
    try {
      const res = spawnSync(executable, args, {
        cwd,
        env: RUNNER_ENV,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 10 * 1024 * 1024,
        shell: isWindowsCmd,
      });
      stdout = res.stdout || '';
      stderr = res.stderr || '';
      exitCode = res.status;
      if (res.error) launchError = res.error;
    } catch (err) {
      launchError = err;
    }
    return { executable, args, stdout, stderr, exitCode, duration: Date.now() - start, launchError };
  });

  const afterBatch = snapshot(root, unionScopes, unionEnvKeys, options.environment || {}, {
    pendingCreationPaths: pendingPaths,
  });

  const results = automatedChecks.map((check, idx) => {
    if (reuseSet.has(check.id)) {
      return reusedCheckResult(root, normSuite, phase, check);
    }
    const info = runInfos[idx];
    if (info?.missingRunner) {
      return {
        checkId: check.id,
        success: false,
        durationMs: 0,
        checkResult: null,
        receiptPath: null,
        truncatedOutput: '',
        error: `Check ${check.id} has no runner configuration`,
      };
    }
    const beforeSlice = computeSliceDigests(root, beforeBatch, checkDigestScopes(check), check.environmentKeys, pendingPaths);
    const afterSlice = computeSliceDigests(root, afterBatch, checkDigestScopes(check), check.environmentKeys, pendingPaths);
    return writeCheckReceiptAndLog(root, normSuite, phase.phaseId, check, info, beforeSlice, afterSlice);
  });

  return finalizeBatchVerification(root, normSuite, plan, phase, results, afterBatch, options);
}

/**
 * Scaffolds a schema-valid facts JSON file from recorded check receipts, git/snapshot diffs, reviews, and approvals.
 */
export function scaffoldFacts(root, suite, phaseId, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  const { handoffs } = loadHandoffs(root, plan);
  const previousHandoff = handoffs.get(phaseId) || null;

  // 1. Load recorded check receipts from output/checks/<phaseId>-<checkId>.json
  const checks = [];
  const checksDir = resolveRepoPath(root, `${suite}/output/checks`, { mustExist: false });
  for (const c of phase.checks || []) {
    const receiptFull = path.join(checksDir, `${phaseId}-${c.id}.json`);
    if (fs.existsSync(receiptFull)) {
      try {
        const receipt = JSON.parse(fs.readFileSync(receiptFull, 'utf8'));
        checks.push({
          checkId: receipt.checkId || c.id,
          result: receipt.result || 'not-run',
          observedAt: receipt.observedAt || new Date().toISOString(),
          sourceDigest: receipt.sourceDigest || null,
          environmentDigest: receipt.environmentDigest || null,
          exitCode: receipt.exitCode ?? null,
          evidenceRefs: receipt.evidenceRefs || [],
          reason: receipt.reason || 'Recorded check receipt.',
        });
        continue;
      } catch (_) {}
    }
    const prevCheck = previousHandoff?.checks?.find((pc) => pc.checkId === c.id);
    if (prevCheck) {
      checks.push(prevCheck);
    }
  }

  // 2. Compute changed files from entryGitHead / working tree / snapshot diff
  const changedSet = new Set();
  const entrySnapshot = previousHandoff?.entrySnapshot || null;
  const currentSnapshot = snapshot(root, phaseScopes(phase), phaseEnvironmentKeys(phase), options.environment || {}, {
    previousFiles: entrySnapshot?.files,
    pendingCreationPaths: phase.newSourcePaths || [],
  });

  if (entrySnapshot) {
    const beforeMap = new Map((entrySnapshot.files || []).map((f) => [f.path, f.worktreeSha256 || f.sha256]));
    for (const f of currentSnapshot.files || []) {
      const afterHash = f.worktreeSha256 || f.sha256;
      if (beforeMap.get(f.path) !== afterHash) {
        changedSet.add(f.path);
      }
    }
  }

  const scopeNormalized = [...new Set([...(phase.sourcePaths || []), ...(phase.newSourcePaths || [])])].map((p) =>
    p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
  );
  const inPhaseScope = (filePath) => {
    const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    return scopeNormalized.some((sp) => norm === sp || norm.startsWith(`${sp}/`));
  };

  if (previousHandoff?.entryGitHead) {
    try {
      const diffRes = spawnSync('git', ['diff', '--name-only', previousHandoff.entryGitHead, 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
      });
      if (diffRes.status === 0 && diffRes.stdout) {
        for (const line of diffRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && inPhaseScope(trimmed)) changedSet.add(trimmed);
        }
      }
    } catch (_) {}
  }

  for (const item of dirtyPaths(root)) {
    if (inPhaseScope(item.path)) {
      changedSet.add(item.path);
    }
  }

  const changes = [...changedSet].sort().map((filePath) => {
    const matchedUnits = [];
    for (const uid of phase.unitIds || []) {
      const unit =
        plan.units instanceof Map
          ? plan.units.get(uid)
          : Array.isArray(plan.units)
            ? plan.units.find((u) => u.unitId === uid)
            : plan.units?.[uid];
      const targets = (unit?.targetFiles || []).map((t) => t.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, ''));
      if (targets.some((t) => filePath === t || filePath.startsWith(`${t}/`))) {
        matchedUnits.push(uid);
      }
    }
    return {
      path: filePath,
      reason: `Implemented changes for phase ${phaseId}`,
      unitIds: matchedUnits.length ? matchedUnits : [...(phase.unitIds || [])],
    };
  });

  // 3. Scan output/reviews/ for matching checker reports
  const reviewRefs = [];
  const reviewsDir = resolveRepoPath(root, `${suite}/output/reviews`, { mustExist: false });
  if (fs.existsSync(reviewsDir)) {
    for (const f of fs.readdirSync(reviewsDir).filter((name) => name.endsWith('.json'))) {
      const fullPath = path.join(reviewsDir, f);
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        const parsed = JSON.parse(content);
        if (parsed.targetId === phaseId || f.startsWith(`${phaseId}-`)) {
          const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
          reviewRefs.push({ path: relPath, sha256: sha256(Buffer.from(content)) });
        }
      } catch (_) {}
    }
  }

  // 4. Scan governance approvals
  const approvalPaths = changes.length ? changes.map((c) => c.path) : [...(phase.sourcePaths || [])];
  const approvalRefs = resolveApprovals(root, options, { approvalRefs: [] }, phase, approvalPaths);

  const actor = options.actor
    ? { id: options.actor.split(':')[0], role: options.actor.split(':')[1] || 'maker' }
    : { id: 'maker', role: 'maker' };

  const facts = {
    actor,
    summary: options.summary || `Completed phase ${phaseId} execution and verification`,
    changes,
    checks,
    reviewRefs,
    approvalRefs,
  };

  if (!options.inMemory) {
    const outRel = options.out || `${suite}/output/${phaseId.toLowerCase()}-facts.json`;
    const outFull = resolveRepoPath(root, outRel, { mustExist: false });
    fs.mkdirSync(path.dirname(outFull), { recursive: true });
    fs.writeFileSync(outFull, JSON.stringify(facts, null, 2) + '\n', 'utf8');
    return { success: true, outPath: outRel, facts, exitCode: 0 };
  }

  return { success: true, outPath: null, facts, exitCode: 0 };
}

/**
 * Writes a schema-valid protected-action-approval/v1 receipt covering the phase's scope paths.
 */
export function createApprovalReceipt(root, suite, phaseId, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  const approvalsDir = path.join(root, '.shiftstone', 'governance', 'approvals');
  fs.mkdirSync(approvalsDir, { recursive: true });

  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  let seq = 1;
  while (fs.existsSync(path.join(approvalsDir, `APR-${dateStr}-${String(seq).padStart(3, '0')}.json`))) {
    seq++;
  }
  const approvalId = `APR-${dateStr}-${String(seq).padStart(3, '0')}`;
  const scopePaths = [...new Set([...(phase.sourcePaths || []), ...(phase.newSourcePaths || [])])];
  if (!scopePaths.length) scopePaths.push('**');

  const now = new Date();
  const expires = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const actor = (options.actor && String(options.actor).trim().length >= 2) ? String(options.actor).trim() : 'human';
  const reason = (options.reason && String(options.reason).trim().length >= 5)
    ? String(options.reason).trim()
    : `Explicit human approval for phase ${phaseId}.`;

  const approval = {
    schemaVersion: 'protected-action-approval/v1',
    approvalId,
    actionClass: options.actionClass || 'core-governance-override',
    scopePaths,
    gitTreeHash: 'workspace-head',
    approver: actor,
    approvedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    justification: reason,
    status: 'active',
  };

  const relPath = `.shiftstone/governance/approvals/${approvalId}.json`;
  const fullPath = path.join(approvalsDir, `${approvalId}.json`);
  fs.writeFileSync(fullPath, JSON.stringify(approval, null, 2) + '\n', 'utf8');

  return { success: true, approvalId, approvalPath: relPath, approval, exitCode: 0 };
}

/**
 * Appends an immutable handoff attempt and atomically refreshes state.
 */
export function checkpointPhase(root, suite, phaseId, factsPathOrObject, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return { error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  let facts;
  if (typeof factsPathOrObject === 'string') {
    const fullFacts = resolveRepoPath(root, factsPathOrObject, { mustExist: true });
    try {
      facts = JSON.parse(fs.readFileSync(fullFacts, 'utf8'));
    } catch (err) {
      return { error: `Malformed facts file: ${err.message}`, exitCode: 1 };
    }
  } else if (factsPathOrObject && typeof factsPathOrObject === 'object') {
    facts = factsPathOrObject;
  } else {
    facts = {};
  }

  const { handoffs, handoffRefs } = loadHandoffs(root, plan);
  const previousHandoff = handoffs.get(phaseId) || null;
  const previousRef = handoffRefs.get(phaseId) || null;
  const attempt = previousHandoff ? previousHandoff.attempt + 1 : 1;

  const actor =
    facts.actor ||
    (options.actor
      ? { id: options.actor.split(':')[0], role: options.actor.split(':')[1] || 'maker' }
      : { id: 'maker', role: 'maker' });

  // Self-issued review protection
  for (const ref of facts.reviewRefs || []) {
    try {
      const full = resolveRepoPath(root, ref.path, { mustExist: true });
      const report = JSON.parse(fs.readFileSync(full, 'utf8'));
      const reviewer = report.reviewerAgentId || report.reviewer;
      if (reviewer === actor.id) {
        return {
          error: `Self-issued review forbidden: reviewer "${reviewer}" cannot equal maker "${actor.id}"`,
          exitCode: 1,
        };
      }
    } catch (err) {
      if (err.message?.includes('Self-issued')) return { error: err.message, exitCode: 1 };
    }
  }

  // A contract amendment (new scopes, new checks) makes the inherited entry baseline reference paths
  // the phase no longer declares, which no amount of re-verification can satisfy. --rebase re-anchors
  // the baseline to the amended contract and records the amendment; the superseded attempt stays on disk.
  if (options.rebase && !options.reason) {
    return { error: '--rebase requires --reason describing the contract amendment', exitCode: 1 };
  }
  const entrySnapshot = previousHandoff && !options.rebase
    ? previousHandoff.entrySnapshot
    : snapshot(root, phaseScopes(phase), phaseEnvironmentKeys(phase), options.environment || {}, {
        pendingCreationPaths: phase.newSourcePaths || [],
      });
  const exitSnapshot = snapshot(root, phaseScopes(phase), phaseEnvironmentKeys(phase), options.environment || {}, {
    previousFiles: entrySnapshot.files,
    pendingCreationPaths: phase.newSourcePaths || [],
  });

  const preservation = preservationInventory(root, entrySnapshot, exitSnapshot);
  if (facts.preservation && Array.isArray(facts.preservation)) {
    for (const item of facts.preservation) {
      const idx = preservation.findIndex((p) => p.path === item.path);
      if (idx !== -1) preservation[idx] = Object.assign(preservation[idx], item);
      else preservation.push(item);
    }
  }

  const definitionSha256 = computeDefinitionSha256(root, suite, phase, plan.units, policyInputs(root));

  // Build checks array
  const checksMap = new Map();
  for (const c of phase.checks) {
    checksMap.set(c.id, {
      checkId: c.id,
      result: 'not-run',
      observedAt: null,
      sourceDigest: null,
      environmentDigest: null,
      exitCode: null,
      evidenceRefs: [],
      reason: 'Not run yet.',
    });
  }
  if (previousHandoff) {
    for (const c of previousHandoff.checks || []) checksMap.set(c.checkId, c);
  }
  if (facts.checks && Array.isArray(facts.checks)) {
    for (const c of facts.checks) {
      if (checksMap.has(c.checkId)) {
        checksMap.set(c.checkId, c);
      }
    }
  }

  const observedChanges = new Set();
  if (entrySnapshot && exitSnapshot) {
    const beforeMap = new Map((entrySnapshot.files || []).map((f) => [f.path, f.sha256]));
    const afterMap = new Map((exitSnapshot.files || []).map((f) => [f.path, f.sha256]));
    for (const [p, h] of afterMap.entries()) {
      if (beforeMap.get(p) !== h) observedChanges.add(p);
    }
  }
  const approvalPaths = [...new Set([...(facts.changes || []).map((c) => c.path), ...observedChanges])];
  if (!approvalPaths.length) approvalPaths.push(...phase.sourcePaths);

  const approvalRefs = resolveApprovals(root, options, facts, phase, approvalPaths);

  const event = options.event || facts.event || 'checkpoint';
  const implementation =
    facts.implementation ||
    (event === 'close' ? 'implemented' : previousHandoff ? previousHandoff.implementation : 'in-progress');
  const terminalState =
    facts.terminalState || (event === 'close' ? 'success' : previousHandoff ? previousHandoff.terminalState : 'pending');

  const handoff = {
    schema: 'plan-handoff/v1',
    suiteId: plan.manifest.suiteId,
    phaseId,
    attempt,
    previousRef,
    definitionSha256,
    entryGitHead: previousHandoff?.entryGitHead ?? entrySnapshot.head ?? null,
    recordedAt: new Date().toISOString(),
    actor,
    event,
    implementation,
    terminalState,
    summary: facts.summary || `${event} for phase ${phaseId}`,
    changes: facts.changes || [],
    deviations: facts.deviations || [],
    materialContext: facts.materialContext || [],
    issues: facts.issues || [],
    entrySnapshot,
    exitSnapshot,
    checks: [...checksMap.values()],
    reviewRefs: facts.reviewRefs || [],
    approvalRefs,
    reviewRequest: facts.reviewRequest || null,
    next: facts.next || {
      phaseId: null,
      entryConditions: [],
      firstAction: 'Continue implementation.',
    },
    preservation,
    entryRebase: options.rebase
      ? {
          reason: options.reason,
          at: new Date().toISOString(),
          supersededAttempt: previousRef?.path || null,
          supersededDefinitionSha256: previousHandoff?.definitionSha256 || null,
        }
      : null,
  };

  const validationErrors = validateSchema(handoff, 'plan-handoff/v1');
  if (validationErrors.length) {
    return { error: `Handoff validation failed: ${validationErrors.join('; ')}`, exitCode: 1 };
  }

  // Strict acceptance gate enforcement on close
  let projected = null;
  if (event === 'close') {
    const allIssues = [
      ...[...handoffs.values()].filter((h) => h.phaseId !== phaseId),
      handoff,
    ].flatMap((h) => h.issues || []);
    projected = projectPhase(root, plan, phase, handoff, { ...options, issues: allIssues, suiteHandoffs: handoffs });
    if (projected.acceptance !== 'complete') {
      const diagLines = (projected.diagnostics || [])
        .filter((d) => !['STALE_CHECK', 'STALE_PHASE_SOURCE', 'REVIEW_STALE', 'STALE_DEFINITION', 'DOWNSTREAM_SUPERSEDED', 'OVERLAPPING_DIRECTORY_SCOPE'].includes(d.code))
        .map((d) => `  - [${d.code}] ${d.message}`)
        .join('\n');

      const breakdown = [
        `Close blocked: acceptance is open for phase ${phaseId}.`,
        `Unmet gate checklist:`,
        `  - implementation: ${projected.implementation} (expected: implemented)`,
        `  - verification:   ${projected.verification} (expected: passed)`,
        `  - review:         ${projected.review} (expected: approved or not-requested)`,
        `  - acceptance:     ${projected.acceptance}`,
        diagLines ? `\nDiagnostics:\n${diagLines}` : '',
        `\nRemediation: Satisfy the unmet gates above before closing this phase.`,
      ].filter(Boolean).join('\n');

      return {
        error: breakdown,
        projected,
        exitCode: 2,
      };
    }
    handoff.implementation = 'implemented';
    handoff.terminalState = 'success';
  }

  const attemptStr = String(attempt).padStart(3, '0');
  const handoffPath = `${suite}/output/handoffs/${phaseId}/attempt-${attemptStr}.json`;
  const handoffContent = JSON.stringify(handoff, null, 2) + '\n';
  const handoffRef = { path: handoffPath, sha256: sha256(Buffer.from(handoffContent)) };
  const today = new Date().toISOString().slice(0, 10);
  const logEntry = `| ${today} | ${phaseId} ${event} | ${handoff.summary} | [Handoff](handoffs/${phaseId}/attempt-${attemptStr}.json) |`;

  // Pre-flight: report what a seal would write and whether its acceptance gate is already
  // satisfied, without persisting a handoff or touching state files.
  if (options.dryRun) {
    return {
      success: true,
      dryRun: true,
      phaseId,
      event,
      attempt,
      handoff,
      projected,
      wouldWrite: handoffPath,
      exitCode: 0,
    };
  }

  try {
    savePhaseState(root, suite, {
      handoff,
      handoffRef,
      expectedRevision: options.expectedRevision,
      logEntry,
      options,
    });
    return { success: true, handoff, handoffRef, exitCode: 0 };
  } catch (err) {
    return { error: err.message, exitCode: err.exitCode || 1 };
  }
}

/**
 * Validates strict acceptance gate and closes phase.
 */
export function closePhase(root, suite, phaseId, factsPathOrObject, options = {}) {
  return checkpointPhase(root, suite, phaseId, factsPathOrObject, { ...options, event: 'close' });
}

function topologicalPhases(phases = []) {
  const map = new Map(phases.map((p) => [p.phaseId, p]));
  const inDeg = new Map(phases.map((p) => [p.phaseId, 0]));
  const adj = new Map(phases.map((p) => [p.phaseId, []]));

  for (const p of phases) {
    for (const d of p.dependsOn || []) {
      const depId = typeof d === 'string' ? d : d.phaseId;
      if (adj.has(depId)) {
        adj.get(depId).push(p.phaseId);
        inDeg.set(p.phaseId, (inDeg.get(p.phaseId) || 0) + 1);
      }
    }
  }

  const queue = phases.filter((p) => inDeg.get(p.phaseId) === 0).map((p) => p.phaseId);
  const sorted = [];
  while (queue.length > 0) {
    const curr = queue.shift();
    sorted.push(map.get(curr));
    for (const nxt of adj.get(curr) || []) {
      inDeg.set(nxt, inDeg.get(nxt) - 1);
      if (inDeg.get(nxt) === 0) queue.push(nxt);
    }
  }
  return sorted.length === phases.length ? sorted : phases;
}

function resolveContractCriteriaAndTests(root, plan, phase) {
  let acceptanceCriteria = [];
  let testScenarios = [];

  if (phase.contract) {
    try {
      const full = resolveRepoPath(root, phase.contract, { mustExist: false });
      if (fs.existsSync(full)) {
        const extracted = extractCriteriaAndTests(fs.readFileSync(full, 'utf8'));
        acceptanceCriteria = extracted.criteria;
        testScenarios = extracted.tests;
      }
    } catch (_) {}
  }

  if (acceptanceCriteria.length === 0) {
    acceptanceCriteria = (phase.checks || []).flatMap((c) => c.acceptanceIds || []).map((id) => `\`${id}\``);
  }
  return { acceptanceCriteria, testScenarios };
}

function detectFailedChecksForPhase(root, suite, phase, phaseHandoff) {
  // Advisory checks (required: false) report without gating, so a failing advisory check
  // must not push the next run into remediate mode.
  const requiredIds = new Set((phase.checks || []).filter((c) => c.required).map((c) => c.id));
  const failed = new Set();
  for (const c of phaseHandoff?.checks || []) {
    if (!requiredIds.has(c.checkId)) continue;
    if (c.result === 'failed' || c.result === 'blocked') failed.add(c.checkId);
  }
  const checksDir = resolveRepoPath(root, `${suite}/output/checks`, { mustExist: false });
  for (const c of phase.checks || []) {
    if (!requiredIds.has(c.id)) continue;
    const rPath = path.join(checksDir, `${phase.phaseId}-${c.id}.json`);
    if (fs.existsSync(rPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(rPath, 'utf8'));
        if (parsed.result === 'failed' || parsed.result === 'blocked') failed.add(c.id);
      } catch (_) {}
    }
  }
  return [...failed];
}

/**
 * Composite start verb: validates plan once (Tier 1 or Tier 2), auto-selects phase if omitted,
 * runs silent in-process preflight, initializes attempt-001 idempotently, and emits compact brief.
 * @param {string} root
 * @param {string} suite
 * @param {string | null} [phaseId=null]
 * @param {Record<string, any>} [options={}]
 */
export function startPhase(root, suite, phaseId = null, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { success: false, error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }

  const { handoffs, handoffRefs } = loadHandoffs(root, plan);
  const allIssues = [...handoffs.values()].flatMap((h) => h.issues || []);
  const ordered = topologicalPhases(plan.manifest.phases || []);

  const projections = new Map();
  let completedCount = 0;
  for (const p of ordered) {
    const proj = projectPhase(root, plan, p, handoffs.get(p.phaseId) || null, {
      ...options,
      issues: allIssues,
      suiteHandoffs: handoffs,
    });
    projections.set(p.phaseId, proj);
    if (proj.acceptance === 'complete') completedCount += 1;
  }

  let phase = phaseId ? findPhase(plan.manifest, phaseId) : null;
  if (phaseId && !phase) {
    return { success: false, error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  if (!phase) {
    for (const candidate of ordered) {
      const proj = projections.get(candidate.phaseId);
      if (proj?.acceptance === 'complete') continue;
      const depsOk = (candidate.dependsOn || []).every((dep) => {
        const predProj = projections.get(dep.phaseId);
        return predProj && dependencyReady(predProj, dep, { blockingIssue: predProj.blockingIssue });
      });
      if (depsOk && !proj?.blockingIssue) {
        phase = candidate;
        break;
      }
    }
    if (!phase) {
      if (completedCount === ordered.length) {
        return {
          success: true,
          alreadyComplete: true,
          suiteId: plan.manifest.suiteId,
          exitCode: 0,
          message: 'All phases are already complete.',
        };
      }
      return {
        success: false,
        error: 'No ready phase found; predecessor gates or blocking issues are unmet.',
        exitCode: 2,
      };
    }
  }

  const phaseHandoff = handoffs.get(phase.phaseId) || null;
  const failedChecks = detectFailedChecksForPhase(root, normSuite, phase, phaseHandoff);
  const turnMode =
    options.mode === 'remediate' || (phaseHandoff && failedChecks.length > 0)
      ? 'remediate'
      : 'implement';

  const resume = resumePhase(root, normSuite, phase.phaseId, { mode: turnMode, ...options });
  if (!resume.ready && !phaseHandoff) {
    return {
      success: false,
      error: `Phase ${phase.phaseId} cannot start: prerequisites unmet`,
      diagnostics: resume.diagnostics,
      exitCode: 2,
    };
  }

  const preflightRes = emitPreflightReceiptForPhase(root, normSuite, phase, options);
  if (!preflightRes.ok) {
    return {
      success: false,
      error: `Pre-flight gate failed: ${(preflightRes.violations || []).join('; ')}`,
      violations: preflightRes.violations,
      exitCode: 1,
    };
  }

  let handoff = phaseHandoff;
  let handoffRef = handoffRefs.get(phase.phaseId) || null;

  if (!handoff) {
    const entrySnapshot = snapshot(root, phaseScopes(phase), phaseEnvironmentKeys(phase), options.environment || {}, {
      pendingCreationPaths: phase.newSourcePaths || [],
    });
    const dirty = dirtyPaths(root);
    const preservation = dirty.map((item) => ({
      path: item.path,
      state: item.state,
      origin: 'pre-existing',
      action: 'preserve',
      reason: 'Pre-existing work observed at start.',
      entrySha256: entrySnapshot.files.find((f) => f.path === item.path)?.worktreeSha256 || null,
      exitSha256: null,
    }));

    const actor = options.actor
      ? { id: options.actor.split(':')[0], role: options.actor.split(':')[1] || 'maker' }
      : { id: 'maker', role: 'maker' };
    const definitionSha256 = computeDefinitionSha256(root, normSuite, phase, plan.units, policyInputs(root));

    handoff = {
      schema: 'plan-handoff/v1',
      suiteId: plan.manifest.suiteId,
      phaseId: phase.phaseId,
      attempt: 1,
      previousRef: null,
      definitionSha256,
      entryGitHead: entrySnapshot.head || null,
      recordedAt: new Date().toISOString(),
      actor,
      event: 'checkpoint',
      implementation: 'in-progress',
      terminalState: 'pending',
      summary: `Start execution of phase ${phase.phaseId}`,
      changes: [],
      deviations: [],
      materialContext: [],
      issues: [],
      entrySnapshot,
      exitSnapshot: structuredClone(entrySnapshot),
      checks: phase.checks.map((c) => ({
        checkId: c.id,
        result: 'not-run',
        observedAt: null,
        sourceDigest: null,
        environmentDigest: null,
        exitCode: null,
        evidenceRefs: [],
        reason: 'Not run yet.',
      })),
      reviewRefs: [],
      approvalRefs: [],
      reviewRequest: null,
      next: {
        phaseId: null,
        entryConditions: [],
        firstAction: 'Implement active units.',
      },
      preservation,
    };

    const validationErrors = validateSchema(handoff, 'plan-handoff/v1');
    if (validationErrors.length) {
      return { success: false, error: `Handoff validation failed: ${validationErrors.join('; ')}`, exitCode: 1 };
    }

    const attemptPath = `${normSuite}/output/handoffs/${phase.phaseId}/attempt-001.json`;
    const content = JSON.stringify(handoff, null, 2) + '\n';
    handoffRef = { path: attemptPath, sha256: sha256(Buffer.from(content)) };
    const today = new Date().toISOString().slice(0, 10);
    const logEntry = `| ${today} | ${phase.phaseId} start | Entry snapshot and preflight receipt recorded. | [Handoff](handoffs/${phase.phaseId}/attempt-001.json) |`;

    try {
      savePhaseState(root, normSuite, {
        handoff,
        handoffRef,
        expectedRevision: options.expectedRevision,
        logEntry,
        options,
      });
    } catch (err) {
      return { success: false, error: err.message, exitCode: err.exitCode || 1 };
    }
  }

  const policy = inferRiskAndTddPolicy(phase, 0);
  const { acceptanceCriteria, testScenarios } = resolveContractCriteriaAndTests(root, plan, phase);
  const tier = plan.tier ?? plan.manifest.tier ?? (ordered.length > 1 ? 2 : 1);

  const brief = {
    phaseId: phase.phaseId,
    suiteId: plan.manifest.suiteId,
    tier,
    turnMode,
    riskTier: policy.riskTier,
    tddMode: policy.tddMode,
    reviewPolicy: effectiveReviewPolicy(phase),
    modelTier: policy.modelTier,
    targetFiles: [...new Set([...(phase.sourcePaths || []), ...(phase.newSourcePaths || [])])],
    acceptanceCriteria,
    testScenarios,
    failedChecks,
    readTargets: resume.readTargets || [],
    preflightReceiptPath: PREFLIGHT_RECEIPT_FILENAME,
    progressBar: renderProgressBar(completedCount, ordered.length),
  };

  return {
    success: true,
    turnMode,
    brief,
    handoff,
    handoffRef,
    exitCode: 0,
  };
}

function buildPhaseSummaryMarkdown(suiteId, phase, handoff, policy) {
  const cleanText = (val) => String(val || '').replace(/[a-f0-9]{64}/gi, '<digest>');
  const changedFiles = [...new Set((handoff.changes || []).map((c) => c.path))];
  const checkLines = (handoff.checks || []).map((c) => `- \`${c.checkId}\`: ${c.result}`);
  const deviations = (handoff.deviations || []).map((d) => `- ${cleanText(d.decision || d.id)}`);
  const issues = (handoff.issues || []).map((i) => `- ${cleanText(i.summary || i.id)}`);

  const build = (maxFiles) => {
    const shownFiles = changedFiles.slice(0, maxFiles);
    const fileLines = shownFiles.map((f) => `- \`${f}\``);
    if (changedFiles.length > maxFiles) {
      fileLines.push(`- *(+${changedFiles.length - maxFiles} more files)*`);
    }
    return [
      `# ${phase.phaseId} Summary (${suiteId})`,
      '',
      `- **Status:** complete | **Risk:** ${policy.riskTier} | **Review:** ${effectiveReviewPolicy(phase)}`,
      `- **Summary:** ${cleanText(handoff.summary || `Completed phase ${phase.phaseId}`)}`,
      '',
      '## Modified Files',
      ...(fileLines.length > 0 ? fileLines : ['- *(none recorded)*']),
      '',
      '## Verification Checks',
      ...(checkLines.length > 0 ? checkLines : ['- *(none)*']),
      '',
      '## Deviations & Open Issues',
      `- **Deviations:** ${deviations.length ? deviations.join('; ') : 'none'}`,
      `- **Open Issues:** ${issues.length ? issues.join('; ') : 'none'}`,
      '',
    ].join('\n');
  };

  let maxFiles = changedFiles.length;
  let md = build(maxFiles);
  while (estimateTokens(md) > 400 && maxFiles > 1) {
    maxFiles = Math.max(1, Math.floor(maxFiles / 2));
    md = build(maxFiles);
  }
  if (estimateTokens(md) > 400) {
    const lines = md.split('\n');
    while (estimateTokens(lines.join('\n')) > 400 && lines.length > 4) {
      lines.pop();
    }
    md = lines.join('\n') + '\n';
  }
  return md;
}

function appendRollingProgress(root, suite, suiteId, phase, handoff, nextPhaseId) {
  const progressRel = `${suite}/output/progress.md`;
  const progressFull = resolveRepoPath(root, progressRel, { mustExist: false });
  fs.mkdirSync(path.dirname(progressFull), { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  const changed = [...new Set((handoff.changes || []).map((c) => c.path))];
  const filesPreview = changed.slice(0, 4).join(', ') + (changed.length > 4 ? ` (+${changed.length - 4})` : '');
  const passed = (handoff.checks || []).filter((c) => c.result === 'passed').length;
  const total = (handoff.checks || []).length;

  const entryLines = [
    `## ${phase.phaseId} (${today})`,
    `- Outcome: sealed complete (${passed}/${total} checks passed)`,
    `- Files: ${filesPreview || 'none'}`,
    `- Summary: ${String(handoff.summary || 'Phase sealed').replace(/[a-f0-9]{64}/gi, '<digest>').slice(0, 140)}`,
    `- Next: ${nextPhaseId || 'suite complete'}`,
  ];

  const header = `# Progress: ${suiteId}`;
  let existingBlocks = [];
  if (fs.existsSync(progressFull)) {
    const raw = fs.readFileSync(progressFull, 'utf8').replace(/\r\n/g, '\n');
    const body = raw.replace(/^# Progress:[^\n]*\n*/i, '').trim();
    if (body) {
      existingBlocks = body.split(/\n(?=## )/).map((b) => b.trim()).filter(Boolean);
    }
  }

  existingBlocks.push(entryLines.join('\n'));

  let content = `${header}\n\n${existingBlocks.join('\n\n')}\n`;
  while (content.split('\n').length > 80 && existingBlocks.length > 1) {
    existingBlocks.shift();
    content = `${header}\n\n${existingBlocks.join('\n\n')}\n`;
  }

  const temp = `${progressFull}.tmp.${Date.now()}`;
  fs.writeFileSync(temp, content, 'utf8');
  fs.renameSync(temp, progressFull);
  return progressRel;
}

/** Matches workspace-root state artifacts (`.agent-preflight-receipt.json`, `.foo.jsonl`). */
const ROOT_STATE_LITERAL = /["'`](\.[A-Za-z0-9][A-Za-z0-9._-]*\.(?:json|jsonl|log|txt))["'`]/g;

/** A line that actually touches the filesystem, as opposed to asserting or naming a path. */
const FS_CALL = /\b(?:writeFileSync|appendFileSync|readFileSync|existsSync|rmSync|unlinkSync|mkdirSync|createWriteStream|openSync|writeFile|readFile)\s*\(/;

/**
 * Root-level state files a test touches without going through `path.join(<root>, …)`.
 *
 * Vitest forks a process per test file, so two callers hitting one workspace-root artifact
 * race each other and the survivor decides the verdict — a flake in the seal precondition
 * that only shows under load. A single caller writing to the live repo root is the same
 * defect minus the race: it pollutes the tree under test.
 *
 * Every isolated test routes the write through `path.join(<root>, '<name>')` where `<root>`
 * is a private temp directory. So the finding is a filesystem call that names the artifact
 * and never joins a root — a bare relative write. Naming the artifact in a comment or an
 * assertion is not a finding, which is why counting filename mentions flagged four
 * correctly-isolated tests.
 */
export function findSharedRootState(root) {
  const engineDir = path.join(root, '.shiftstone');
  if (!fs.existsSync(engineDir)) return [];
  /** @type {Map<string, string[]>} */
  const refs = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(ts|js|mjs)$/.test(entry.name)) continue;
      let text;
      try {
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (!/(^|\/)(tests?|__tests__)\//.test(rel)) continue;

      for (const raw of text.split('\n')) {
        const line = raw.replace(/\/\/.*$/, '');
        // Fixture strings are not calls. Strip string literals before asking whether the
        // line touches the filesystem, but keep the raw line so the artifact name is found.
        const code = line.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
        if (!FS_CALL.test(code)) continue;
        if (code.includes('path.join(')) continue;
        for (const match of line.matchAll(ROOT_STATE_LITERAL)) {
          const hits = refs.get(match[1]) || [];
          if (!hits.includes(rel)) hits.push(rel);
          refs.set(match[1], hits);
        }
      }
    }
  };
  walk(engineDir);

  return [...refs.entries()]
    .map(([name, files]) => ({ path: name, refs: files.sort() }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Read-only seal pre-flight: runs the real close-path computation without persisting a
 * handoff, then names the structural dead ends that otherwise only surface after a full
 * gate batch — an inherited entry baseline that no longer matches an amended contract,
 * declared environment keys that can never resolve, and workspace-root state files shared
 * across test files.
 */
export function preflightSeal(root, suite, phaseId, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { success: false, error: 'Invalid plan', diagnostics: plan.diagnostics, blockers: [], warnings: [], exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { success: false, error: `Phase ${phaseId} not found in manifest`, blockers: [], warnings: [], exitCode: 1 };
  }

  const blockers = [];
  // Real defects that make a seal flaky or wrong, but that a seal would still accept.
  // Reported separately so "cannot seal" never overstates what the gate actually enforces.
  const warnings = [];
  const { handoffs } = loadHandoffs(root, plan);
  const priorHandoff = handoffs.get(phase.phaseId) || null;
  const declaredScopes = phaseScopes(phase);
  const declaredEnv = phaseEnvironmentKeys(phase);
  const rebaseRemediation =
    'Re-run with `seal --rebase --reason "<contract amendment>"` to re-anchor the entry baseline.';

  if (priorHandoff?.entrySnapshot && !options.rebase) {
    const base = priorHandoff.entrySnapshot;
    const baseScopes = JSON.stringify(base.scopePaths);
    const baseEnv = (base.environment || []).map((item) => item.key);
    if (baseScopes !== JSON.stringify(declaredScopes)) {
      blockers.push({
        code: 'SNAPSHOT_LINEAGE_DRIFT',
        message:
          `entry baseline declares ${base.scopePaths?.length ?? 0} scope path(s), the live contract declares ` +
          `${declaredScopes.length}. An inherited baseline cannot satisfy a contract amendment, so no amount of re-verification can seal it.`,
        remediation: rebaseRemediation,
      });
    }
    if (JSON.stringify(baseEnv) !== JSON.stringify(declaredEnv)) {
      blockers.push({
        code: 'SNAPSHOT_LINEAGE_DRIFT',
        message:
          `entry baseline declares environment keys [${baseEnv.join(', ')}], the contract declares ` +
          `[${declaredEnv.join(', ')}].`,
        remediation: rebaseRemediation,
      });
    }
  }

  const unresolved = environmentState(declaredEnv, options.environment || {})
    .filter((item) => item.valueSha256 === null)
    .map((item) => item.key);
  if (unresolved.length) {
    blockers.push({
      code: 'ENVIRONMENT_UNRESOLVABLE',
      message:
        `declared environment key(s) probe as null: ${unresolved.join(', ')}. Freshness requires every declared ` +
        'key to be observable, so receipts naming them can never project as fresh.',
      remediation:
        'Install the tool so the key resolves, or remove the key from the phase/check `environmentKeys`.',
    });
  }

  for (const collision of findSharedRootState(root)) {
    warnings.push({
      code: 'ROOT_STATE_SHARED',
      message:
        `${collision.path} is written outside a private temp directory by ${collision.refs.length} test file(s) (${collision.refs.join(', ')}). ` +
        'Forked workers sharing one workspace-root state file race each other, and a write into the live tree pollutes it.',
      remediation: 'Make the state path injectable and pin a private path per caller, or scope the write to a mkdtemp root.',
    });
  }

  // Synthesize facts through the same path sealPhase uses, so the verdict is the seal's
  // verdict rather than an approximation built from empty facts.
  let factsInput = options.facts;
  if (!factsInput) {
    const scaffoldRes = scaffoldFacts(root, normSuite, phase.phaseId, { ...options, inMemory: true });
    if (!scaffoldRes.success) {
      return { success: false, error: scaffoldRes.error, blockers, warnings, exitCode: scaffoldRes.exitCode || 1 };
    }
    factsInput = scaffoldRes.facts;
    // Check results are inherited from the previous handoff in checkpointPhase, but review
    // receipts are not. Carry them forward here or every pre-flight reports REVIEW_UNMET.
    if (priorHandoff?.reviewRefs?.length && !factsInput.reviewRefs?.length) {
      factsInput = { ...factsInput, reviewRefs: priorHandoff.reviewRefs };
    }
  }

  const close = closePhase(root, normSuite, phase.phaseId, factsInput, { ...options, dryRun: true });

  const gateMet = Boolean(close.success || close.dryRun);
  return {
    success: true,
    phaseId: phase.phaseId,
    canSeal: blockers.length === 0 && gateMet,
    blockers,
    warnings,
    acceptance: close.projected?.acceptance || (gateMet ? 'complete' : 'open'),
    closeError: close.error || null,
    projected: close.projected || null,
    wouldWrite: close.wouldWrite || null,
    exitCode: blockers.length === 0 && gateMet ? 0 : 2,
  };
}

/**
 * Active machine time for a phase, in ms: the sum of real command run times recorded
 * in each check receipt. Calendar elapsed time is deliberately excluded — it counts
 * breaks and pauses, which is what made the old clock useless for planning.
 */
export function phaseActiveMs(root, suite, phase) {
  const normSuite = normalizeSuite(root, suite);
  const checks = Array.isArray(phase?.checks) ? phase.checks : [];
  let total = 0;
  for (const check of checks) {
    total += checkActiveMs(root, normSuite, phase.phaseId, check.id);
  }
  return total;
}

function checkActiveMs(root, suite, phaseId, checkId) {
  const receiptFull = resolveRepoPath(root, `${suite}/output/checks/${phaseId}-${checkId}.json`, { mustExist: false });
  let receipt = null;
  try {
    if (fs.existsSync(receiptFull)) receipt = JSON.parse(fs.readFileSync(receiptFull, 'utf8'));
  } catch {
    return 0;
  }
  const recorded = Number(receipt?.durationMs);
  if (Number.isFinite(recorded) && recorded >= 0) return recorded;

  // Receipts written before durationMs existed still carry the raw evidence file.
  const rawRel = receipt?.evidenceRefs?.[0]?.path;
  if (!rawRel) return 0;
  const rawFull = resolveRepoPath(root, rawRel, { mustExist: false });
  try {
    if (!fs.existsSync(rawFull)) return 0;
    const match = /Duration:\s*(\d+)ms/.exec(fs.readFileSync(rawFull, 'utf8'));
    return match ? Number(match[1]) : 0;
  } catch {
    return 0;
  }
}

/**
 * Atomic seal verb: synthesizes facts in memory, enforces acceptance gate via closePhase(),
 * writes <=400 tok <phaseId>-summary.md, rolls <=80 line progress.md, refreshes README, and logs CAC telemetry.
 */
export function sealPhase(root, suite, phaseId, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { success: false, error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }
  const phase = findPhase(plan.manifest, phaseId);
  if (!phase) {
    return { success: false, error: `Phase ${phaseId} not found in manifest`, exitCode: 1 };
  }

  let factsInput = options.facts;
  if (!factsInput) {
    const scaffoldRes = scaffoldFacts(root, normSuite, phase.phaseId, { ...options, inMemory: true });
    if (!scaffoldRes.success) {
      return { success: false, error: scaffoldRes.error, exitCode: scaffoldRes.exitCode || 1 };
    }
    factsInput = scaffoldRes.facts;
  }

  const closeRes = closePhase(root, normSuite, phase.phaseId, factsInput, options);
  if (!closeRes.success) {
    return {
      success: false,
      error: closeRes.error,
      projected: closeRes.projected,
      exitCode: closeRes.exitCode || 2,
    };
  }

  const policy = inferRiskAndTddPolicy(phase, 0);
  const summaryMd = buildPhaseSummaryMarkdown(plan.manifest.suiteId, phase, closeRes.handoff, policy);
  const summaryRel = `${normSuite}/output/handoffs/${phase.phaseId}-summary.md`;
  const summaryFull = resolveRepoPath(root, summaryRel, { mustExist: false });
  fs.mkdirSync(path.dirname(summaryFull), { recursive: true });
  fs.writeFileSync(summaryFull, summaryMd, 'utf8');

  const ordered = topologicalPhases(plan.manifest.phases || []);
  const currentIdx = ordered.findIndex((p) => p.phaseId === phase.phaseId);
  const nextPhaseObj = currentIdx >= 0 && currentIdx + 1 < ordered.length ? ordered[currentIdx + 1] : null;
  const progressRel = appendRollingProgress(
    root,
    normSuite,
    plan.manifest.suiteId,
    phase,
    closeRes.handoff,
    nextPhaseObj?.phaseId || null
  );

  const readmePath = resolveRepoPath(root, `${normSuite}/README.md`, { mustExist: false });
  if (fs.existsSync(readmePath)) {
    renderStatus(root, normSuite, { write: true });
  }

  const tier = plan.tier ?? plan.manifest.tier ?? (ordered.length > 1 ? 2 : 1);
  // Active machine time only: sum of real command run times. Calendar elapsed counts the
  // operator's breaks and pauses, which is not what "how long does this phase take" means.
  const activeMs = options.wallClockMs ?? phaseActiveMs(root, normSuite, phase);
  const telemetryRes = recordPlanRunTelemetry(
    {
      suiteId: plan.manifest.suiteId,
      phaseId: phase.phaseId,
      tier,
      riskTier: policy.riskTier,
      accepted_changes: 1,
      durationMs: activeMs,
      // Legacy field name; carries active machine time so every consumer reports one clock.
      wall_clock_ms: activeMs,
      turns: closeRes.handoff.attempt || 1,
      totalTokens: options.totalTokens,
      costUsd: options.costUsd,
      cache_read_tokens: options.cache_read_tokens,
      cache_write_tokens: options.cache_write_tokens,
      kv_cache_hit_rate: options.kv_cache_hit_rate,
    },
    { root }
  );

  const completionCard = renderPhaseCompletionCard(root, normSuite, phase.phaseId, closeRes.handoff);

  return {
    success: true,
    phaseId: phase.phaseId,
    handoff: closeRes.handoff,
    summaryPath: summaryRel,
    progressPath: progressRel,
    telemetryRecord: telemetryRes.line,
    completionCard,
    exitCode: 0,
  };
}

/**
 * Atomic next verb: seals phase N and starts phase N+1 in one conductor turn,
 * halting cleanly with exit code 2 if phase N's acceptance gate is unmet.
 */
export function nextPhase(root, suite, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return { success: false, error: 'Invalid plan', diagnostics: plan.diagnostics, exitCode: 1 };
  }

  let closeId = options.closePhase || options.phase || null;
  if (!closeId) {
    const { handoffs } = loadHandoffs(root, plan);
    const ordered = topologicalPhases(plan.manifest.phases || []);
    for (const p of ordered) {
      const h = handoffs.get(p.phaseId);
      if (h) {
        const proj = projectPhase(root, plan, p, h, { ...options, suiteHandoffs: handoffs });
        if (proj.acceptance !== 'complete') {
          closeId = p.phaseId;
          break;
        }
      }
    }
    if (!closeId && ordered.length > 0) closeId = ordered[0].phaseId;
  }

  const sealResult = sealPhase(root, normSuite, closeId, options);
  if (!sealResult.success) {
    return {
      success: false,
      sealed: false,
      error: sealResult.error,
      sealResult,
      exitCode: sealResult.exitCode || 2,
    };
  }

  const startTarget = options.startPhase || null;
  const startResult = startPhase(root, normSuite, startTarget, options);
  if (startResult.alreadyComplete) {
    return {
      success: true,
      sealed: true,
      sealResult,
      started: false,
      suiteComplete: true,
      exitCode: 0,
    };
  }

  if (!startResult.success) {
    return {
      success: false,
      sealed: true,
      sealResult,
      started: false,
      error: startResult.error,
      exitCode: startResult.exitCode || 1,
    };
  }

  let workerSpec = null;
  try {
    const specRes = generateWorkerSpec(root, normSuite, startResult.brief.phaseId, options);
    if (specRes.success) workerSpec = specRes.spec;
  } catch (_) {}

  return {
    success: true,
    sealed: true,
    sealResult,
    started: true,
    startResult,
    workerSpec,
    exitCode: 0,
  };
}
