import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoPath } from './plan-schema.js';
import { validatePlan } from './plan-graph.js';
import { projectPhase, dependencyReady, renderStatusTable } from './plan-state.js';
import { readEvidence, digest, sha256 } from './plan-source.js';

/**
 * Shared diagnostic record produced by the plan graph validator and re-emitted by
 * the resumption engine.
 * @typedef {import('./plan-graph.js').PlanDiagnostic} PlanDiagnostic
 */

/**
 * Budgeted intake packet synthesized for one worker dispatch.
 * @typedef {Object} IntakeBudget
 * @property {string[]} targets                     Repo-relative refs (oversized files carry a `#Lstart-Lend` suffix).
 * @property {number} promptWrapperTokens           Tokens consumed by the fixed prompt wrapper.
 * @property {number} readTargetDiskTokens          Tokens consumed by the budgeted targets on disk.
 * @property {number} totalIntakeTokens             Wrapper plus target tokens; compared against `maxTotal`.
 * @property {number} maxTotal                      Ceiling applied to this packet.
 * @property {{ wrapper: number, contract: number, handoff: number, source: number }} subBudgets
 * @property {boolean} exceeded                     True when `totalIntakeTokens` overflows `maxTotal`.
 * @property {string[]} blockedHoldouts             Holdout paths withheld from the packet.
 * @property {PlanDiagnostic[]} diagnostics
 * @property {Array<{ path: string, ref: string, category: string, mandatory: boolean, rawDiskTokens: number, tokens: number, sliced: boolean }>} items
 */

/**
 * The four orthogonal phase axes plus the source-freshness verdict.
 * @typedef {Object} PhaseResumeStatuses
 * @property {string} implementation
 * @property {string} verification
 * @property {string} review
 * @property {string} acceptance
 * @property {'fresh'|'stale'|'unknown'} freshness
 */

/**
 * Outcome of evaluating one phase for resumption.
 * @typedef {Object} PhaseResumeResult
 * @property {?string} suiteId
 * @property {?string} phaseId
 * @property {'implement'|'remediate'} mode
 * @property {boolean} ready
 * @property {PhaseResumeStatuses|null} statuses
 * @property {PlanDiagnostic[]} diagnostics
 * @property {string[]} readTargets                 Budgeted intake refs handed to the worker.
 * @property {Array<{ path: string, category?: string, mandatory?: boolean }>} rawReadTargets Pre-budget targets, retained for audit.
 * @property {string[]} [blockedHoldouts]           Holdout paths withheld; absent when validation failed.
 * @property {number} promptWrapperTokens
 * @property {number} readTargetDiskTokens
 * @property {number} totalIntakeTokens
 * @property {IntakeBudget|null} intakeBudget
 * @property {string[]} regressionCheckIds
 * @property {string} firstAction
 * @property {number} exitCode
 */

export const INTAKE_SUB_BUDGETS = Object.freeze({
  wrapper: 1100,
  contract: 900,
  handoff: 600,
  source: 1900,
  total: 4500,
  maxFileTokens: 800,
  maxProgressTokens: 200,
  maxSummaryTokens: 400,
});

const STATIC_RULE_PREFIXES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'ANTIGRAVITY.md',
  'COMMANDCODE.md',
]);

export function isHoldoutPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return /(?:^|\/)(?:\.shiftstone\/)?harness\/evals\/holdouts(?:\/|$)/i.test(norm);
}

export function filterHoldoutPaths(paths = []) {
  const allowed = [];
  const blocked = [];
  for (const p of paths) {
    const norm = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm) continue;
    if (isHoldoutPath(norm)) blocked.push(norm);
    else allowed.push(norm);
  }
  return { allowed, blocked };
}

function isExcludedWorkerTarget(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return true;
  if (STATIC_RULE_PREFIXES.has(norm)) return true;
  if (norm.startsWith('.shiftstone/static-rules/')) return true;
  if (isHoldoutPath(norm)) return true;
  if (/(?:^|\/)README\.md$/i.test(norm)) return true;
  if (/(?:^|\/)attempt-\d+\.json$/i.test(norm)) return true;
  return false;
}

function classifyTargetCategory(relPath, explicitCategory) {
  if (explicitCategory) return explicitCategory;
  const norm = relPath.replace(/\\/g, '/');
  if (
    /(?:^|\/)(?:phase-\d+[^/]*\.md|CONTEXT\.md|plan-units\/[^/]+\.json)$/i.test(norm)
  ) {
    return 'contract';
  }
  if (
    /(?:^|\/)(?:[^/]+-summary\.md|progress\.md|reviews?\/.*|checker-[^/]+\.json)$/i.test(norm)
  ) {
    return 'handoff';
  }
  return 'source';
}

function sliceFileToTokenCap(fullPath, relPath, capTokens, { fromTail = false } = {}) {
  const content = fs.readFileSync(fullPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;
  if (totalLines === 0) {
    return { ref: `${relPath}#L1-L1`, tokens: 0 };
  }

  const maxChars = Math.max(40, capTokens * 4);
  if (fromTail) {
    let startIdx = totalLines - 1;
    let accChars = lines[startIdx].length;
    while (startIdx > 0) {
      const nextLen = accChars + 1 + lines[startIdx - 1].length;
      if (nextLen > maxChars) break;
      startIdx -= 1;
      accChars = nextLen;
    }
    const sliceText = lines.slice(startIdx).join('\n');
    return {
      ref: `${relPath}#L${startIdx + 1}-L${totalLines}`,
      tokens: Math.ceil(sliceText.length / 4),
    };
  }

  let endIdx = 0;
  let accChars = lines[0].length;
  while (endIdx + 1 < totalLines) {
    const nextLen = accChars + 1 + lines[endIdx + 1].length;
    if (nextLen > maxChars) break;
    endIdx += 1;
    accChars = nextLen;
  }
  const sliceText = lines.slice(0, endIdx + 1).join('\n');
  return {
    ref: `${relPath}#L1-L${endIdx + 1}`,
    tokens: Math.ceil(sliceText.length / 4),
  };
}

/**
 * Computes default implementer wrapper token estimate from disk template + structural overhead.
 */
export function computeDefaultWrapperTokens(root) {
  const templatePath = path.resolve(
    root,
    '.agents/skills/ss-execute-plan/resources/implementer-prompt.md'
  );
  let templateChars = 2200;
  if (fs.existsSync(templatePath)) {
    templateChars = fs.readFileSync(templatePath, 'utf8').length;
  }
  // Base template + ~250 tokens of assignment/command framing
  return Math.min(INTAKE_SUB_BUDGETS.wrapper, Math.ceil(templateChars / 4) + 250);
}

function trimNonMandatoryCategory(entries, category, categoryBudget, maxTotalRemaining) {
  const allInCat = entries.filter((e) => e.category === category);
  const mandatoryInCat = allInCat.filter((e) => e.mandatory).reduce((sum, e) => sum + e.tokens, 0);
  const sliceable = allInCat.filter((e) => !e.mandatory);
  if (sliceable.length === 0) return;

  const allowedForSliceable = Math.max(0, Math.min(categoryBudget - mandatoryInCat, maxTotalRemaining));
  const currentTokens = sliceable.reduce((sum, e) => sum + e.tokens, 0);
  if (currentTokens <= allowedForSliceable) return;

  const perFileCap = Math.max(20, Math.floor(allowedForSliceable / sliceable.length));
  for (const entry of sliceable) {
    if (entry.tokens > perFileCap) {
      const sliced = sliceFileToTokenCap(entry.fullPath, entry.path, perFileCap);
      entry.ref = sliced.ref;
      entry.tokens = sliced.tokens;
      entry.sliced = true;
    }
  }
}

/**
 * Computes true disk content token counts across HR-1 D4 sub-budgets,
 * auto-downgrades oversized sliceable files (> 800 tokens) to path#Lstart-Lend slices,
 * and signals INTAKE_BUDGET_EXCEEDED when mandatory targets overflow the 4,500-token ceiling.
 * @param {string} root
 * @param {Array<string|{ path: string, category?: string, mandatory?: boolean }>} rawTargets
 * @param {number} [wrapperTokens]
 * @param {{ maxTotal?: number, maxFileTokens?: number, maxProgressTokens?: number,
 *   maxSummaryTokens?: number, maxContractBudget?: number, maxHandoffBudget?: number,
 *   maxSourceBudget?: number }} [options]
 * @returns {IntakeBudget}
 */
export function budgetReadTargets(root, rawTargets, wrapperTokens = 0, options = {}) {
  const maxTotal = options.maxTotal ?? INTAKE_SUB_BUDGETS.total;
  const maxFileTokens = options.maxFileTokens ?? INTAKE_SUB_BUDGETS.maxFileTokens;
  const maxProgressTokens = options.maxProgressTokens ?? INTAKE_SUB_BUDGETS.maxProgressTokens;
  const maxSummaryTokens = options.maxSummaryTokens ?? INTAKE_SUB_BUDGETS.maxSummaryTokens;
  const maxContractBudget = options.maxContractBudget ?? INTAKE_SUB_BUDGETS.contract;
  const maxHandoffBudget = options.maxHandoffBudget ?? INTAKE_SUB_BUDGETS.handoff;
  const maxSourceBudget = options.maxSourceBudget ?? INTAKE_SUB_BUDGETS.source;

  const normalized = [];
  const seen = new Set();
  const blockedHoldouts = [];

  for (const rawItem of rawTargets || []) {
    const item = typeof rawItem === 'string' ? { path: rawItem } : rawItem;
    const basePath = String(item.path || '').split('#')[0];
    if (!basePath || seen.has(basePath)) continue;
    if (isHoldoutPath(basePath)) {
      blockedHoldouts.push(basePath.replace(/\\/g, '/').replace(/^\.\//, ''));
      continue;
    }
    if (isExcludedWorkerTarget(basePath)) continue;
    seen.add(basePath);

    let fullPath;
    try {
      fullPath = resolveRepoPath(root, basePath, { mustExist: false });
    } catch (_) {
      continue;
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;

    const category = classifyTargetCategory(basePath, item.category);
    const mandatory = item.mandatory ?? category === 'contract';
    const diskBytes = fs.statSync(fullPath).size;
    const rawDiskTokens = Math.ceil(diskBytes / 4);

    normalized.push({
      path: basePath,
      fullPath,
      category,
      mandatory,
      rawDiskTokens,
      ref: basePath,
      tokens: rawDiskTokens,
      sliced: false,
    });
  }

  // Pass 1: Enforce per-file limits (progress <= 200, summary <= 400, sliceable > 800 -> #Lstart-Lend)
  for (const entry of normalized) {
    if (entry.category === 'handoff' && /(?:^|\/)progress\.md$/i.test(entry.path)) {
      if (entry.rawDiskTokens > maxProgressTokens) {
        const sliced = sliceFileToTokenCap(entry.fullPath, entry.path, maxProgressTokens, { fromTail: true });
        entry.ref = sliced.ref;
        entry.tokens = sliced.tokens;
        entry.sliced = true;
      }
      continue;
    }

    if (entry.category === 'handoff' && /-summary\.md$/i.test(entry.path)) {
      if (entry.rawDiskTokens > maxSummaryTokens) {
        const sliced = sliceFileToTokenCap(entry.fullPath, entry.path, maxSummaryTokens);
        entry.ref = sliced.ref;
        entry.tokens = sliced.tokens;
        entry.sliced = true;
      }
      continue;
    }

    if (!entry.mandatory && entry.rawDiskTokens > maxFileTokens) {
      const sliced = sliceFileToTokenCap(entry.fullPath, entry.path, maxFileTokens);
      entry.ref = sliced.ref;
      entry.tokens = sliced.tokens;
      entry.sliced = true;
    }
  }

  // Pass 2: Enforce HR-1 D4 sub-budgets for non-mandatory contract (<=900), handoff (<=600), and source (<=1,900)
  const mandatoryTotal = normalized.filter((e) => e.mandatory).reduce((sum, e) => sum + e.tokens, 0);
  trimNonMandatoryCategory(
    normalized,
    'contract',
    maxContractBudget,
    Math.max(0, maxTotal - wrapperTokens - mandatoryTotal)
  );

  const nonHandoffTotal = normalized
    .filter((e) => e.category !== 'handoff')
    .reduce((sum, e) => sum + (e.mandatory ? e.tokens : 0), 0);
  trimNonMandatoryCategory(
    normalized,
    'handoff',
    maxHandoffBudget,
    Math.max(0, maxTotal - wrapperTokens - nonHandoffTotal)
  );

  const contractAndHandoffTokens = normalized
    .filter((e) => e.mandatory || e.category !== 'source')
    .reduce((sum, e) => sum + e.tokens, 0);
  trimNonMandatoryCategory(
    normalized,
    'source',
    maxSourceBudget,
    Math.max(0, maxTotal - wrapperTokens - contractAndHandoffTokens)
  );

  const contractTokens = normalized
    .filter((e) => e.category === 'contract')
    .reduce((sum, e) => sum + e.tokens, 0);
  const handoffTokens = normalized
    .filter((e) => e.category === 'handoff')
    .reduce((sum, e) => sum + e.tokens, 0);
  const sourceTokens = normalized
    .filter((e) => e.category === 'source')
    .reduce((sum, e) => sum + e.tokens, 0);

  const readTargetDiskTokens = normalized.reduce((sum, e) => sum + e.tokens, 0);
  const totalIntakeTokens = wrapperTokens + readTargetDiskTokens;
  const exceeded = totalIntakeTokens > maxTotal;

  const diagnostics = [];
  for (const holdoutPath of blockedHoldouts) {
    diagnostics.push({
      code: 'HOLDOUT_LEAK_BLOCKED',
      severity: 'warning',
      path: holdoutPath,
      message: `HOLDOUT_LEAK_BLOCKED: Holdout path "${holdoutPath}" excluded from Worker readTargets/sourcePaths.`,
    });
  }
  if (exceeded) {
    diagnostics.push({
      code: 'INTAKE_BUDGET_EXCEEDED',
      path: normalized.find((e) => e.mandatory)?.path || '',
      message: `INTAKE_BUDGET_EXCEEDED: Total intake (${totalIntakeTokens} tokens: wrapper=${wrapperTokens}, readTargets=${readTargetDiskTokens}) exceeds ceiling of ${maxTotal} tokens.`,
    });
  }

  const sortedEntries = [...normalized].sort((a, b) => a.ref.localeCompare(b.ref));

  return {
    targets: sortedEntries.map((e) => e.ref),
    promptWrapperTokens: wrapperTokens,
    readTargetDiskTokens,
    totalIntakeTokens,
    maxTotal,
    subBudgets: {
      wrapper: wrapperTokens,
      contract: contractTokens,
      handoff: handoffTokens,
      source: sourceTokens,
    },
    exceeded,
    blockedHoldouts,
    diagnostics,
    items: sortedEntries.map(({ path: p, ref, category, mandatory, rawDiskTokens, tokens, sliced }) => ({
      path: p,
      ref,
      category,
      mandatory,
      rawDiskTokens,
      tokens,
      sliced,
    })),
  };
}

/**
 * Loads recorded handoff attempts and references for a plan suite.
 */
export function loadHandoffs(root, plan) {
  const handoffs = new Map();
  const handoffRefs = new Map();
  const statePath = `${plan.suite}/output/state.json`;
  let state = null;

  if (fs.existsSync(resolveRepoPath(root, statePath, { mustExist: false }))) {
    try {
      state = JSON.parse(fs.readFileSync(resolveRepoPath(root, statePath), 'utf8'));
      for (const phase of state.phases || []) {
        if (phase.selectedHandoffRef) {
          try {
            const content = JSON.parse(readEvidence(root, phase.selectedHandoffRef));
            handoffs.set(phase.phaseId, content);
            handoffRefs.set(phase.phaseId, phase.selectedHandoffRef);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  // If state was missing or some phase had no selected handoff in state, check filesystem
  for (const phase of plan.manifest?.phases || []) {
    if (!handoffs.has(phase.phaseId)) {
      const dir = `${plan.suite}/output/handoffs/${phase.phaseId}`;
      if (fs.existsSync(resolveRepoPath(root, dir, { mustExist: false }))) {
        try {
          const files = fs
            .readdirSync(resolveRepoPath(root, dir))
            .filter((f) => /^attempt-\d+\.json$/.test(f))
            .sort();
          if (files.length) {
            const latest = files[files.length - 1];
            const p = `${dir}/${latest}`;
            const bytes = fs.readFileSync(resolveRepoPath(root, p));
            const content = JSON.parse(bytes.toString('utf8'));
            const ref = { path: p, sha256: sha256(bytes) };
            handoffs.set(phase.phaseId, content);
            handoffRefs.set(phase.phaseId, ref);
          }
        } catch (_) {}
      }
    }
  }

  return { state, handoffs, handoffRefs };
}

/**
 * Evaluates phase resumption readiness, checks predecessor acceptance gates,
 * and synthesizes content-budgeted readTargets packet and regression checklist.
 * @param {string} root
 * @param {string} suite
 * @param {string|null} phaseId
 * @param {object} [options]
 * @returns {PhaseResumeResult}
 */
export function resumePhase(root, suite, phaseId, options = {}) {
  const plan = validatePlan(root, suite);
  const mode = options.mode === 'remediate' ? 'remediate' : 'implement';

  if (plan.status !== 'valid') {
    return {
      suiteId: plan.manifest?.suiteId || null,
      phaseId,
      mode,
      ready: false,
      statuses: null,
      diagnostics: plan.diagnostics,
      readTargets: [],
      rawReadTargets: [],
      promptWrapperTokens: 0,
      readTargetDiskTokens: 0,
      totalIntakeTokens: 0,
      intakeBudget: null,
      regressionCheckIds: [],
      firstAction: 'Fix plan validation errors before proceeding.',
      exitCode: 1,
    };
  }

  const normTargetId = (phaseId || '').toLowerCase().replace(/^phase-?/, 'p');
  const phase = plan.manifest.phases.find(
    (p) =>
      p.phaseId === phaseId ||
      p.phaseId.toLowerCase() === normTargetId ||
      p.phaseId.toLowerCase() === (phaseId || '').toLowerCase()
  );
  if (!phase) {
    return {
      suiteId: plan.manifest.suiteId,
      phaseId,
      mode,
      ready: false,
      statuses: null,
      diagnostics: [{ code: 'UNKNOWN_PHASE', path: suite, message: `Phase ${phaseId} not found in manifest` }],
      readTargets: [],
      rawReadTargets: [],
      promptWrapperTokens: 0,
      readTargetDiskTokens: 0,
      totalIntakeTokens: 0,
      intakeBudget: null,
      regressionCheckIds: [],
      firstAction: `Specify a declared phase ID in ${plan.manifest.phases.map((p) => p.phaseId).join(', ')}.`,
      exitCode: 1,
    };
  }

  const { handoffs } = loadHandoffs(root, plan);
  const allIssues = [...handoffs.values()].flatMap((h) => h.issues || []);
  const phaseHandoff = handoffs.get(phase.phaseId) || null;
  const projected = projectPhase(root, plan, phase, phaseHandoff, { ...options, issues: allIssues, suiteHandoffs: handoffs });

  const staleDef = projected.diagnostics.some((d) => d.code === 'STALE_DEFINITION');
  const staleSource = projected.diagnostics.some((d) => d.code === 'STALE_PHASE_SOURCE');
  const freshness = !phaseHandoff ? 'unknown' : staleDef || staleSource ? 'stale' : 'fresh';

  const statuses = {
    implementation: projected.implementation,
    verification: projected.verification,
    review: projected.review,
    acceptance: projected.acceptance,
    freshness,
  };

  const planHoldoutDiags = (plan.diagnostics || []).filter((d) => d.code === 'HOLDOUT_LEAK_BLOCKED');
  const diagnostics = [...planHoldoutDiags, ...projected.diagnostics];
  let prerequisitesMet = true;

  for (const dep of phase.dependsOn || []) {
    const predPhase = plan.manifest.phases.find((p) => p.phaseId === dep.phaseId);
    if (!predPhase) continue;
    const predHandoff = handoffs.get(dep.phaseId) || null;
    const predProjected = projectPhase(root, plan, predPhase, predHandoff, { ...options, issues: allIssues, suiteHandoffs: handoffs });
    const ready = dependencyReady(predProjected, dep, { blockingIssue: predProjected.blockingIssue });
    if (!ready) {
      prerequisitesMet = false;
      diagnostics.push({
        code: 'UNMET_PREDECESSOR',
        path: predPhase.contract,
        message: `Predecessor phase ${dep.phaseId} does not satisfy requires: ${dep.requires} (${dep.reason})`,
      });
    }
  }

  if (projected.blockingIssue) {
    diagnostics.push({
      code: 'BLOCKING_ISSUE',
      path: suite,
      message: `Phase ${phaseId} is blocked by an active issue`,
    });
  }

  // Synthesize compact worker readTargets (excluding raw attempt-*.json, README.md, Layer-0 static rules, L3 holdouts)
  const rawTargetItems = [];
  const addedPaths = new Set();
  const blockedHoldouts = new Set(
    diagnostics.filter((d) => d.code === 'HOLDOUT_LEAK_BLOCKED').map((d) => d.path)
  );
  const addTarget = (relPath, meta = {}) => {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm) return;
    if (isHoldoutPath(norm)) {
      if (!blockedHoldouts.has(norm)) {
        blockedHoldouts.add(norm);
        diagnostics.push({
          code: 'HOLDOUT_LEAK_BLOCKED',
          severity: 'warning',
          path: norm,
          message: `HOLDOUT_LEAK_BLOCKED: Holdout path "${norm}" excluded from Worker readTargets/sourcePaths.`,
        });
      }
      return;
    }
    if (addedPaths.has(norm) || isExcludedWorkerTarget(norm)) return;
    try {
      const full = resolveRepoPath(root, norm, { mustExist: false });
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        addedPaths.add(norm);
        rawTargetItems.push({ path: norm, ...meta });
      }
    } catch (_) {}
  };

  if (phase.contract) {
    addTarget(phase.contract, { category: 'contract', mandatory: true });
  }

  for (const unit of plan.units || []) {
    if (phase.unitIds.includes(unit.record?.unitId)) {
      addTarget(unit.path, { category: 'contract', mandatory: false });
      for (const input of unit.record?.allowedInputs || []) {
        addTarget(input, { category: 'source', mandatory: false });
      }
    }
  }

  for (const dep of phase.dependsOn || []) {
    const primarySummary = `${plan.suite}/output/handoffs/${dep.phaseId}-summary.md`;
    const nestedSummary = `${plan.suite}/output/handoffs/${dep.phaseId}/${dep.phaseId}-summary.md`;
    if (fs.existsSync(resolveRepoPath(root, primarySummary, { mustExist: false }))) {
      addTarget(primarySummary, { category: 'handoff', mandatory: false });
    } else if (fs.existsSync(resolveRepoPath(root, nestedSummary, { mustExist: false }))) {
      addTarget(nestedSummary, { category: 'handoff', mandatory: false });
    }
  }

  const progressPath = `${plan.suite}/output/progress.md`;
  addTarget(progressPath, { category: 'handoff', mandatory: false });

  if (phaseHandoff && mode === 'remediate') {
    for (const r of phaseHandoff.reviewRefs || []) {
      addTarget(r.path, { category: 'handoff', mandatory: false });
    }
  }

  for (const src of phase.sourcePaths || []) {
    addTarget(src, { category: 'source', mandatory: false });
  }

  for (const chk of phase.checks || []) {
    for (const src of chk.sourcePaths || []) {
      addTarget(src, { category: 'source', mandatory: false });
    }
  }

  const wrapperTokens = options.wrapperTokens ?? computeDefaultWrapperTokens(root);
  const intakeBudget = budgetReadTargets(root, rawTargetItems, wrapperTokens, {
    maxTotal: options.maxTokens ?? INTAKE_SUB_BUDGETS.total,
  });

  if (intakeBudget.exceeded) {
    diagnostics.push(...intakeBudget.diagnostics);
  }

  const ready =
    intakeBudget.exceeded
      ? false
      : mode === 'remediate'
        ? true
        : prerequisitesMet && !projected.blockingIssue;
  const exitCode = intakeBudget.exceeded ? 1 : mode === 'remediate' ? 0 : ready ? 0 : 2;

  const readTargets = intakeBudget.targets;
  const regressionCheckIds = (phase.checks || [])
    .filter((c) => c.regressionFor && c.regressionFor.length > 0)
    .map((c) => c.id);

  let firstAction;
  if (intakeBudget.exceeded) {
    firstAction = intakeBudget.diagnostics[0]?.message || `Reduce mandatory intake targets below ${intakeBudget.maxTotal} tokens.`;
  } else if (mode === 'remediate') {
    const failedChecks = (phase.checks || [])
      .filter((c) => {
        const res = phaseHandoff?.checks?.find((ch) => ch.checkId === c.id);
        return res && res.result === 'failed';
      })
      .map((c) => c.id);
    firstAction = failedChecks.length
      ? `Remediate failing check(s) [${failedChecks.join(', ')}] in phase ${phaseId}.`
      : `Inspect declared readTargets and remediate pending gates for ${phaseId}.`;
  } else if (!ready) {
    firstAction = `Resolve unmet prerequisite(s) in predecessor phase(s) or blocking issues before implementing ${phaseId}.`;
  } else {
    firstAction = `Inspect declared readTargets, review predecessor handoff, and begin implementation of ${phaseId}.`;
  }

  return {
    suiteId: plan.manifest.suiteId,
    phaseId: phase.phaseId,
    mode,
    ready,
    statuses,
    diagnostics,
    readTargets,
    rawReadTargets: rawTargetItems,
    blockedHoldouts: Array.from(blockedHoldouts),
    promptWrapperTokens: intakeBudget.promptWrapperTokens,
    readTargetDiskTokens: intakeBudget.readTargetDiskTokens,
    totalIntakeTokens: intakeBudget.totalIntakeTokens,
    intakeBudget,
    regressionCheckIds,
    firstAction,
    exitCode,
  };
}

/**
 * Suite-wide roll-up. `phases` holds `projectPhase` records; `statusTable` and
 * `definitionSha256` are absent when the suite fails validation first.
 * @typedef {Object} SuiteStatusResult
 * @property {string} suite
 * @property {string} status
 * @property {number} exitCode
 * @property {PlanDiagnostic[]} diagnostics
 * @property {any[]} phases
 * @property {string} [suiteId]
 * @property {string} [statusTable]        Markdown axis table rendered from `phases`.
 * @property {string} [definitionSha256]
 */

/**
 * Returns complete suite-wide status, rendered table, and diagnostic issues.
 * @param {string} root
 * @param {string} suite
 * @param {object} [options]
 * @returns {SuiteStatusResult}
 */
export function suiteStatus(root, suite, options = {}) {
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return {
      suite: plan.suite,
      status: plan.status,
      phases: [],
      diagnostics: plan.diagnostics,
      exitCode: 1,
    };
  }

  const { state, handoffs } = loadHandoffs(root, plan);
  const allIssues = [...handoffs.values()].flatMap((h) => h.issues || []);
  const phases = plan.manifest.phases.map((phase) => {
    return projectPhase(root, plan, phase, handoffs.get(phase.phaseId) || null, { ...options, issues: allIssues, suiteHandoffs: handoffs });
  });

  const diagnostics = phases.flatMap((p) => p.diagnostics);
  const statusTable = renderStatusTable(phases);
  const definitionSha256 = digest(
    phases
      .map((p) => ({ phaseId: p.phaseId, definitionSha256: p.definitionSha256 }))
      .sort((a, b) => a.phaseId.localeCompare(b.phaseId))
  );

  const fatal = diagnostics.filter(
    (d) =>
      ![
        'STALE_CHECK',
        'STALE_PHASE_SOURCE',
        'REVIEW_STALE',
        'STALE_DEFINITION',
        'DOWNSTREAM_SUPERSEDED',
        'OVERLAPPING_DIRECTORY_SCOPE',
      ].includes(d.code)
  );

  return {
    suiteId: plan.manifest.suiteId,
    suite,
    status: fatal.length ? 'invalid' : state ? 'valid' : 'planned',
    phases,
    statusTable,
    diagnostics,
    definitionSha256,
    exitCode: 0,
  };
}
