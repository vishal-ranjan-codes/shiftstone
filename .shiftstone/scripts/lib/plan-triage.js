/**
 * 5-Signal Tier 1 vs. Tier 2 Triage Classifier & Suite Inspector (HR-2 / v2.2)
 */
import fs from 'node:fs';
import path from 'node:path';
import { validatePlan } from './plan-graph.js';
import { normalizeSuite, resolveRepoPath } from './plan-schema.js';
import { extractPlanUnitsFromMarkdown } from '../validate-plan-units.js';

export const TRIAGE_THRESHOLDS = Object.freeze({
  maxCleanUnits: 6,
  maxSoftUnits: 8,
  hardTier2Units: 9,
  maxCleanFiles: 8,
  maxSoftFiles: 12,
  hardTier2Files: 13,
  maxCleanIntakeTokens: 3500,
  maxSoftIntakeTokens: 4500,
  hardTier2ContextRatio: 0.35,
  defaultContextWindowTokens: 160_000,
  maxCleanLayers: 2,
  softLayers: 3,
  hardTier2Layers: 4,
  maxCleanProtectedGates: 0,
  softProtectedGates: 1,
  hardTier2ProtectedGates: 2,
  recommendedPhaseMinUnits: 4,
  recommendedPhaseMaxUnits: 8,
  hardPhaseMinUnits: 3,
});

const PROTECTED_GATE_PATTERNS = [
  /(?:^|\/)migrations(?:\/|$)/i,
  /(?:^|\/)\.shiftstone\/(?:static-rules|governance|scripts\/validate-)/i,
  /(?:^|\/)AGENTS\.md$/i,
  /(?:^|\/)wrangler\.(?:toml|jsonc?)$/i,
  /(?:^|\/)(?:auth|security|billing|payments)(?:\/|$)/i,
  /rls/i,
];

const LAYER_PATTERNS = [
  { layer: 'database', pattern: /(?:^|\/)(?:migrations|supabase|schema|sql)\//i },
  { layer: 'backend', pattern: /(?:^|\/)(?:api|server|workers|routes\/api|actions|services)\//i },
  { layer: 'frontend', pattern: /(?:^|\/)(?:components|pages|app|ui|styles|hooks)\//i },
  { layer: 'core', pattern: /(?:^|\/)\.shiftstone\/|\.agents\//i },
  { layer: 'infra', pattern: /(?:^|\/)(?:\.github|wrangler|infra|docker|deploy)/i },
];

function estimateTokensForPath(fullPath) {
  if (!fs.existsSync(fullPath)) return 0;
  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) return 0;
  return Math.ceil(stat.size / 4);
}

/**
 * Classifies 5 planning signals deterministically into Tier 1 or Tier 2.
 *
 * @param {object} input
 * @returns {{
 *   tier: 1 | 2,
 *   reasons: string[],
 *   softCount: number,
 *   softTriggers: string[],
 *   hardTriggers: string[],
 *   recommendedExecution: string,
 *   riskTier: 'low' | 'standard' | 'high',
 *   tddMode: 'strict' | 'verify-after',
 *   reviewPolicy: 'deterministic-only' | 'fast-diff' | 'frontier-disjoint',
 *   modelTier: 'fast' | 'frontier',
 *   signals: {
 *     units: number,
 *     files: number,
 *     intakeTokens: number,
 *     layers: number,
 *     protectedGates: number,
 *     parallelWorktrees: boolean,
 *   }
 * }}
 */
export function classifyTriageSignals(input = {}) {
  const units = Number(input.units ?? 0);
  const files = Number(input.files ?? 0);
  const intakeTokens = Number(input.intakeTokens ?? 0);
  const layers = Number(input.layers ?? 0);
  const riskInput = String(input.risk ?? 'standard').toLowerCase();
  const protectedGates =
    input.protectedGates !== undefined
      ? Number(input.protectedGates)
      : riskInput === 'high'
        ? 1
        : 0;
  const parallelWorktrees = Boolean(input.parallelWorktrees ?? input.parallel ?? false);
  const contextWindowTokens = Number(
    input.contextWindowTokens ?? TRIAGE_THRESHOLDS.defaultContextWindowTokens
  );

  const hardTriggers = [];
  const softTriggers = [];

  // Signal 1: Units
  if (units >= TRIAGE_THRESHOLDS.hardTier2Units) {
    hardTriggers.push(`units >= ${TRIAGE_THRESHOLDS.hardTier2Units} (got ${units})`);
  } else if (units > TRIAGE_THRESHOLDS.maxCleanUnits) {
    softTriggers.push(`units in soft zone 7..8 (got ${units})`);
  }

  // Signal 2: Target files
  if (files >= TRIAGE_THRESHOLDS.hardTier2Files) {
    hardTriggers.push(`files >= ${TRIAGE_THRESHOLDS.hardTier2Files} (got ${files})`);
  } else if (files > TRIAGE_THRESHOLDS.maxCleanFiles) {
    softTriggers.push(`files in soft zone 9..12 (got ${files})`);
  }

  // Signal 3: Intake tokens / context window ratio
  const contextRatio = contextWindowTokens > 0 ? intakeTokens / contextWindowTokens : 0;
  if (
    intakeTokens > TRIAGE_THRESHOLDS.maxSoftIntakeTokens ||
    contextRatio > TRIAGE_THRESHOLDS.hardTier2ContextRatio
  ) {
    hardTriggers.push(
      `intakeTokens (${intakeTokens}) exceeds ${TRIAGE_THRESHOLDS.maxSoftIntakeTokens} tokens or 35% context window`
    );
  } else if (intakeTokens > TRIAGE_THRESHOLDS.maxCleanIntakeTokens) {
    softTriggers.push(
      `intakeTokens in soft zone 3501..4500 (got ${intakeTokens})`
    );
  }

  // Signal 4: Architectural layers & parallel worktrees
  if (layers >= TRIAGE_THRESHOLDS.hardTier2Layers) {
    hardTriggers.push(`layers >= ${TRIAGE_THRESHOLDS.hardTier2Layers} (got ${layers})`);
  } else if (layers === TRIAGE_THRESHOLDS.softLayers) {
    softTriggers.push(`layers === ${TRIAGE_THRESHOLDS.softLayers}`);
  }
  if (parallelWorktrees) {
    hardTriggers.push('parallelWorktrees === true');
  }

  // Signal 5: Protected gates / high-risk boundary
  if (protectedGates >= TRIAGE_THRESHOLDS.hardTier2ProtectedGates) {
    hardTriggers.push(
      `protectedGates >= ${TRIAGE_THRESHOLDS.hardTier2ProtectedGates} (got ${protectedGates})`
    );
  } else if (protectedGates === TRIAGE_THRESHOLDS.softProtectedGates) {
    softTriggers.push('protectedGates === 1 (high-risk boundary)');
  }

  const softCount = softTriggers.length;
  const tier = hardTriggers.length > 0 || softCount >= 2 ? 2 : 1;
  const reasons = [...hardTriggers, ...softTriggers];
  if (reasons.length === 0) {
    reasons.push('All 5 signals within clean Tier 1 thresholds');
  }

  const recommendedExecution = tier === 1 ? 'single-warm-agent' : 'sequential-shift-change';
  const isHighRisk = riskInput === 'high' || protectedGates >= 1;
  const riskTier = isHighRisk ? 'high' : riskInput === 'low' ? 'low' : 'standard';
  const tddMode = riskTier === 'low' ? 'verify-after' : 'strict';
  const reviewPolicy =
    riskTier === 'high'
      ? 'frontier-disjoint'
      : riskTier === 'low'
        ? 'deterministic-only'
        : 'fast-diff';
  const modelTier = reviewPolicy === 'frontier-disjoint' ? 'frontier' : 'fast';

  return {
    tier,
    reasons,
    softCount,
    softTriggers,
    hardTriggers,
    recommendedExecution,
    riskTier,
    tddMode,
    reviewPolicy,
    modelTier,
    signals: {
      units,
      files,
      intakeTokens,
      layers,
      protectedGates,
      parallelWorktrees,
    },
  };
}

/**
 * Inspects an existing plan suite (Tier 1 CONTEXT.md or Tier 2 plan-manifest.json)
 * and evaluates the 5 deterministic triage signals + thick-vertical phase sizing.
 */
export function triagePlanSuite(root, rawSuite, options = {}) {
  const suite = normalizeSuite(root, rawSuite);
  const plan = validatePlan(root, suite);
  if (plan.status !== 'valid' || !plan.manifest) {
    return {
      ok: false,
      exitCode: 1,
      suite,
      error: `Invalid or unverified plan suite: ${suite}`,
      diagnostics: plan.diagnostics,
    };
  }

  const phases = plan.manifest.phases || [];
  const allFiles = new Set();
  const layers = new Set();
  const protectedHits = new Set();
  const phaseDiagnostics = [];
  let unitCount = 0;
  let intakeTokens = 0;

  for (const phase of phases) {
    const phaseUnits = phase.unitIds || [];
    unitCount += phaseUnits.length;

    if (phases.length > 1 && phaseUnits.length < TRIAGE_THRESHOLDS.hardPhaseMinUnits) {
      phaseDiagnostics.push({
        code: 'THIN_PHASE_WARNING',
        severity: 'warning',
        phaseId: phase.phaseId,
        message: `Phase ${phase.phaseId} has ${phaseUnits.length} unit(s) (< ${TRIAGE_THRESHOLDS.hardPhaseMinUnits}); merge for thick vertical slicing.`,
      });
    }

    const contractFull = resolveRepoPath(root, phase.contract, { mustExist: false });
    if (fs.existsSync(contractFull)) {
      const content = fs.readFileSync(contractFull, 'utf8');
      intakeTokens += Math.ceil(Buffer.byteLength(content, 'utf8') / 4);
      for (const u of extractPlanUnitsFromMarkdown(content, contractFull)) {
        if (u.layer) layers.add(u.layer);
        for (const tf of u.targetFiles || []) allFiles.add(tf);
      }
    }

    for (const sp of [...(phase.sourcePaths || []), ...(phase.newSourcePaths || [])]) {
      const norm = String(sp).replace(/\\/g, '/');
      allFiles.add(norm);
      const abs = path.join(root, norm);
      intakeTokens += estimateTokensForPath(abs);

      if (PROTECTED_GATE_PATTERNS.some((rx) => rx.test(norm))) {
        protectedHits.add(norm);
      }
      for (const { layer, pattern } of LAYER_PATTERNS) {
        if (pattern.test(norm)) layers.add(layer);
      }
    }

    if (phase.humanApprovalRequired) {
      protectedHits.add(`phase:${phase.phaseId}:humanApprovalRequired`);
    }
  }

  // Fallback unit layer count from unit JSON records if present
  for (const u of plan.units || []) {
    if (u.record?.layer) layers.add(u.record.layer);
  }

  const effectiveLayers = layers.size > 0 ? layers.size : allFiles.size > 0 ? 1 : 0;
  const protectedGates = Math.min(protectedHits.size, 2);
  const risk =
    protectedHits.size > 0 || phases.some((p) => p.riskTier === 'high')
      ? 'high'
      : 'standard';

  const classification = classifyTriageSignals({
    units: unitCount,
    files: allFiles.size,
    intakeTokens,
    layers: effectiveLayers,
    protectedGates,
    risk,
    parallelWorktrees: Boolean(options.parallel || options.parallelWorktrees),
    contextWindowTokens: options.contextWindowTokens,
  });

  return {
    ok: true,
    exitCode: 0,
    suite,
    ...classification,
    phaseDiagnostics,
  };
}
