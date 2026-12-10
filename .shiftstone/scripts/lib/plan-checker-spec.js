/**
 * Disjoint Risk-Adaptive Checker Spec Generator (HR-3 / Decision D1 & D4)
 *
 * Implements `plan.js checker-spec <suite> --phase <ID> [--maker-family <family>] [--json]`:
 *   - deterministic-only (low risk, <= 150 LOC): returns skip/defer-to-rollup descriptor
 *   - fast-diff (standard risk, <= 150 LOC): <= 3,500-token compact diff + AC + exit codes,
 *     cross-family fast reviewer with explicit auto-escalation instructions (high/critical or confidence < 0.70)
 *   - frontier-disjoint (high risk, > 150 LOC, or milestone seal): full Two-Gate Maker-Checker spec
 *     (Gate A zero-tolerance + Gate B >= 80/100) with active pack checker lenses
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { normalizeSuite, resolveRepoPath } from './plan-schema.js';
import { validatePlan } from './plan-graph.js';
import { DIFF_ESCALATION_LOC_THRESHOLD, inferRiskAndTddPolicy } from './plan-risk-policy.js';
import { estimateTokens, extractCriteriaAndTests } from './plan-worker-spec.js';
import { filterHoldoutPaths } from './plan-resume.js';
import { resolveLensesForFiles } from '../validate-checker-lenses.js';

export const FAST_DIFF_TOKEN_CEILING = 3500;
export const FRONTIER_DISJOINT_TOKEN_CEILING = 12000;

const CROSS_FAMILY_MAP = {
  anthropic: {
    fast: { family: 'google', model: 'google/gemini-2.5-flash' },
    frontier: { family: 'openai', model: 'openai/gpt-5.2-codex' },
  },
  google: {
    fast: { family: 'anthropic', model: 'anthropic/claude-haiku-4.5' },
    frontier: { family: 'anthropic', model: 'anthropic/claude-opus-4.6' },
  },
  openai: {
    fast: { family: 'google', model: 'google/gemini-2.5-flash' },
    frontier: { family: 'anthropic', model: 'anthropic/claude-opus-4.6' },
  },
};

/**
 * Selects a reviewer model guaranteed to belong to a different provider family than the Maker.
 */
export function selectCrossFamilyReviewer(makerFamily = 'anthropic', reviewPolicy = 'frontier-disjoint') {
  const normalized = String(makerFamily || 'anthropic').trim().toLowerCase();
  const canonicalMaker = CROSS_FAMILY_MAP[normalized] ? normalized : 'anthropic';
  const entry = CROSS_FAMILY_MAP[canonicalMaker];
  const isFast = reviewPolicy === 'fast-diff';
  const selected = isFast ? entry.fast : entry.frontier;

  return {
    makerModelFamily: canonicalMaker,
    reviewerModelFamily: selected.family,
    reviewerModel: selected.model,
    modelTier: isFast ? 'fast' : 'frontier',
    enforcedCrossFamily: selected.family !== canonicalMaker,
    nativeThinkingEnabled: true,
  };
}

/**
 * Counts added + removed behavioral lines in unified git diff text.
 */
export function countDiffLoc(diffText) {
  if (!diffText || typeof diffText !== 'string') return 0;
  let count = 0;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+') || line.startsWith('-')) count += 1;
  }
  return count;
}

function readPhaseGitDiff(root, sourcePaths = []) {
  if (!sourcePaths.length) return '';
  try {
    return execFileSync('git', ['diff', 'HEAD', '--', ...sourcePaths], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }) || '';
  } catch {
    return '';
  }
}

function readCheckReceipts(root, suite, phase) {
  const receipts = {};
  for (const chk of phase.checks || []) {
    try {
      const p = resolveRepoPath(root, `${suite}/output/checks/${phase.phaseId}-${chk.id}.json`, {
        mustExist: false,
      });
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
        receipts[chk.id] = {
          result: parsed.result,
          exitCode: parsed.exitCode,
        };
      }
    } catch {}
  }
  return receipts;
}

function trimDiffToBudget(buildPromptFn, diffText, maxTokens) {
  let currentDiff = diffText || '';
  let prompt = buildPromptFn(currentDiff);
  if (estimateTokens(prompt) <= maxTokens) {
    return { prompt, trimmed: false };
  }
  const lines = currentDiff.split(/\r?\n/);
  while (lines.length > 0 && estimateTokens(prompt) > maxTokens) {
    lines.splice(Math.max(0, Math.floor(lines.length * 0.75)));
    currentDiff = lines.length > 0 ? `${lines.join('\n')}\n... [diff truncated to stay <= ${maxTokens} tokens]` : '';
    prompt = buildPromptFn(currentDiff);
  }
  return { prompt, trimmed: true };
}

function compactReceiptsForFastDiff(receipts) {
  const entries = Object.entries(receipts || {});
  if (entries.length === 0) return {};
  const compacted = {};
  for (const [id, val] of entries.slice(0, 12)) {
    if (val && typeof val === 'object') {
      compacted[id] = {
        result: val.result ?? 'unknown',
        exitCode: val.exitCode ?? null,
      };
    } else {
      compacted[id] = val;
    }
  }
  if (entries.length > 12) {
    compacted._truncated = `+${entries.length - 12} more checks`;
  }
  return compacted;
}

function trimFastDiffPromptToBudget(makeBuilder, diffText, criteria, receipts, maxTokens) {
  let activeCriteria = [...(criteria || [])];
  let activeReceipts = receipts;

  let res = trimDiffToBudget(makeBuilder(activeCriteria, activeReceipts), diffText, maxTokens);
  if (estimateTokens(res.prompt) <= maxTokens) {
    return res;
  }

  // Step 1: compact deterministic receipts
  activeReceipts = compactReceiptsForFastDiff(receipts);
  res = trimDiffToBudget(makeBuilder(activeCriteria, activeReceipts), diffText, maxTokens);
  if (estimateTokens(res.prompt) <= maxTokens) {
    return res;
  }

  // Step 2: drop receipt payload to a summary if still oversized
  activeReceipts = { summary: `${Object.keys(receipts || {}).length} check receipt(s) compacted` };
  res = trimDiffToBudget(makeBuilder(activeCriteria, activeReceipts), diffText, maxTokens);
  if (estimateTokens(res.prompt) <= maxTokens) {
    return res;
  }

  // Step 3: truncate criteria lines until <= maxTokens
  while (activeCriteria.length > 1 && estimateTokens(res.prompt) > maxTokens) {
    activeCriteria = activeCriteria.slice(0, Math.max(1, Math.floor(activeCriteria.length * 0.75)));
    const withNote = [...activeCriteria, '... *(remaining criteria compacted; see phase contract)*'];
    res = trimDiffToBudget(makeBuilder(withNote, activeReceipts), '', maxTokens);
  }

  if (estimateTokens(res.prompt) > maxTokens) {
    const singleShort = activeCriteria.length > 0
      ? [String(activeCriteria[0]).slice(0, 200)]
      : [];
    res = trimDiffToBudget(makeBuilder(singleShort, activeReceipts), '', maxTokens);
  }

  return res;
}

/**
 * Generates a risk-adaptive, cross-family disjoint L4 Checker Spec for a phase.
 */
export function generateCheckerSpec(root, rawSuite, phaseId, options = {}) {
  const suite = normalizeSuite(root, rawSuite);
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid') {
    return {
      success: false,
      exitCode: 1,
      error: `Invalid plan suite: ${plan.diagnostics.map((d) => d.message).join('; ')}`,
      diagnostics: plan.diagnostics,
    };
  }

  const normTargetId = (phaseId || '').toLowerCase().replace(/^phase-?/, 'p');
  const phase = (plan.manifest?.phases || []).find(
    (p) =>
      p.phaseId === phaseId ||
      p.phaseId.toLowerCase() === normTargetId ||
      p.phaseId.toLowerCase() === (phaseId || '').toLowerCase(),
  );
  if (!phase) {
    return {
      success: false,
      exitCode: 1,
      error: `Phase ${phaseId} not found in manifest`,
    };
  }

  const rawPhasePaths = [
    ...(phase.sourcePaths || []),
    ...(phase.newSourcePaths || []),
  ];
  const { allowed: sanitizedSourcePaths, blocked: blockedHoldouts } = filterHoldoutPaths(rawPhasePaths);

  const diffText =
    typeof options.diffText === 'string'
      ? options.diffText
      : readPhaseGitDiff(root, sanitizedSourcePaths);

  const actualDiffLoc =
    options.diffLoc !== undefined && Number.isFinite(Number(options.diffLoc))
      ? Number(options.diffLoc)
      : countDiffLoc(diffText);

  const policy = inferRiskAndTddPolicy(phase, {
    diffLoc: actualDiffLoc,
    isBugFix: options.isBugFix,
  });

  if (phase.isMilestoneSeal && policy.reviewPolicy !== 'frontier-disjoint') {
    policy.riskTier = 'high';
    policy.reviewPolicy = 'frontier-disjoint';
    policy.modelTier = 'frontier';
    policy.reasons.push('Milestone seal requires frontier-disjoint Two-Gate review');
  }

  const reviewPolicy = policy.reviewPolicy;

  if (reviewPolicy === 'deterministic-only') {
    return {
      success: true,
      exitCode: 0,
      suiteId: plan.manifest.suiteId,
      phaseId: phase.phaseId,
      mode: 'deterministic-only',
      reviewPolicy: 'deterministic-only',
      skipPerPhaseL4: true,
      deferToSuiteRollup: true,
      actualDiffLoc,
      escalatedByDiffLoc: policy.escalatedByDiffLoc,
      blockedHoldouts,
      policy,
    };
  }

  let criteria = [];
  if (phase.contract) {
    try {
      const contractFull = resolveRepoPath(root, phase.contract, { mustExist: false });
      if (fs.existsSync(contractFull)) {
        const extracted = extractCriteriaAndTests(fs.readFileSync(contractFull, 'utf8'));
        criteria = extracted.criteria;
      }
    } catch {}
  }
  if (criteria.length === 0) {
    criteria = (phase.checks || []).flatMap((c) => c.acceptanceIds || []).map((id) => `\`${id}\``);
  }

  const receipts = options.deterministicReceipts ?? readCheckReceipts(root, suite, phase);
  const makerModelFamily = options.makerFamily || options.makerModelFamily || 'anthropic';
  const routing = selectCrossFamilyReviewer(makerModelFamily, reviewPolicy);
  const isFastDiff = reviewPolicy === 'fast-diff';

  let lensesApplied = [];
  if (!isFastDiff) {
    try {
      lensesApplied = resolveLensesForFiles(sanitizedSourcePaths, { root }).map((l) => l.lensId);
    } catch {
      lensesApplied = [];
    }
  }

  const makeBuilder = (activeCriteria, activeReceipts) => (scopedDiff) => {
    const sections = [
      `# Disjoint L4 Checker Specification (${reviewPolicy.toUpperCase()})`,
      `- **Suite:** \`${plan.manifest.suiteId}\` | **Phase:** \`${phase.phaseId}\` | **Risk Tier:** \`${policy.riskTier}\` | **Diff LOC:** ${actualDiffLoc}`,
      `- **Context Isolation:** \`disjoint\` (Maker family \`${routing.makerModelFamily}\` != Reviewer family \`${routing.reviewerModelFamily}\` via \`${routing.reviewerModel}\`)`,
      '',
      '## Anti-Bias & Evidence Rules',
      '1. Length neutrality: do not reward verbose code or comments; cite exact `file:line` evidence for every finding.',
      '2. Verify all edge cases, error handling, and assertion strength; ignore `.shiftstone/harness/evals/holdouts/**` (L3 isolated).',
      '',
      '## Acceptance Criteria',
      ...(activeCriteria.length > 0 ? activeCriteria.map((ac) => `- ${ac}`) : ['- *(none declared)*']),
      '',
      '## Deterministic Check Exit Codes',
      '```json',
      JSON.stringify(activeReceipts, null, 2),
      '```',
    ];

    if (isFastDiff) {
      sections.push(
        '',
        '## Fast-Diff Output Contract & Auto-Escalation',
        'Return strict JSON: `{ "status": "APPROVED"|"ESCALATE"|"REVISE", "confidence": 0..1, "findings": [{ "severity": "low|medium|high|critical", "file": "...", "line": 1, "message": "...", "remediation": "..." }] }`.',
        'AUTO-ESCALATE: If ANY finding has severity `high` or `critical`, OR if `confidence < 0.70`, set `"status": "ESCALATE"` for `frontier-disjoint` review.',
      );
    } else {
      sections.push(
        '',
        '## Frontier-Disjoint Two-Gate Spec (`checker-report/v1`)',
        `- **Active Pack Checker Lenses:** ${lensesApplied.length > 0 ? lensesApplied.join(', ') : 'core-default'}`,
        '- **Gate A (Zero-Tolerance):** `hallucination.raw === 2` AND zero unresolved `critical` or `high` findings with `confidence >= 0.8`.',
        '- **Gate B (Calibrated Quality):** Weighted 5-dimension `normalizedScore >= 80` (0/1/2 scale: `task_success`, `tool_use_quality`, `trajectory_compliance`, `hallucination`, `response_quality`).',
      );
    }

    if (scopedDiff && scopedDiff.trim().length > 0) {
      sections.push('', '## Scoped Git Diff', '```diff', scopedDiff.trimEnd(), '```');
    }

    return sections.join('\n');
  };

  const tokenCeiling = isFastDiff ? FAST_DIFF_TOKEN_CEILING : FRONTIER_DISJOINT_TOKEN_CEILING;
  const { prompt } = isFastDiff
    ? trimFastDiffPromptToBudget(makeBuilder, diffText, criteria, receipts, FAST_DIFF_TOKEN_CEILING)
    : trimDiffToBudget(makeBuilder(criteria, receipts), diffText, FRONTIER_DISJOINT_TOKEN_CEILING);
  const tokenEstimate = estimateTokens(prompt);

  return {
    success: true,
    exitCode: 0,
    suiteId: plan.manifest.suiteId,
    phaseId: phase.phaseId,
    mode: reviewPolicy,
    reviewPolicy,
    skipPerPhaseL4: false,
    deferToSuiteRollup: false,
    actualDiffLoc,
    escalatedByDiffLoc: policy.escalatedByDiffLoc,
    diffEscalationThreshold: DIFF_ESCALATION_LOC_THRESHOLD,
    blockedHoldouts,
    lensesApplied,
    policy,
    routing,
    tokenEstimate,
    maxTokens: tokenCeiling,
    spec: {
      TypeName: 'research',
      Role: `Disjoint Checker [${phase.phaseId} / ${reviewPolicy}]`,
      Model: routing.reviewerModel,
      Workspace: 'inherit',
      Prompt: prompt,
    },
  };
}
