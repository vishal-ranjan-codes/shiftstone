/**
 * Deterministic Risk-Tier, TDD Mode & L4 Review Policy Engine (HR-3 / v2.2)
 */

export const DIFF_ESCALATION_LOC_THRESHOLD = 150;

const HIGH_RISK_PATH_PATTERNS = [
  /(?:^|\/)migrations(?:\/|$)/i,
  /(?:^|\/)auth(?:\/|$)/i,
  /(?:^|\/)security(?:\/|$)/i,
  /rls/i,
  /(?:^|\/)\.shiftstone(?:\/|$)/i,
  /(?:^|\/)schemas(?:\/|$)|\.schema\.json$/i,
  /(?:^|\/)billing(?:\/|$)/i,
  /(?:^|\/)payments(?:\/|$)/i,
];

const LOW_RISK_ONLY_PATH_PATTERNS = [
  /(?:^|\/)docs(?:\/|$)/i,
  /\.css$/i,
  /(?:^|\/)brand-tokens\.json$/i,
  /\.d\.ts$/i,
  /(?:^|\/)(?:fixtures?|mocks?)(?:\/|$)/i,
  /^(?:README|CHANGELOG|LICENSE)\.md$/i,
];

const TEST_ONLY_PATH_PATTERN = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[jt]sx?$/i;

const RISK_ORDER = { low: 0, standard: 1, high: 2 };

/**
 * Infers riskTier, tddMode, reviewPolicy, and modelTier for a plan phase.
 *
 * @param {object} phase
 * @param {number | { diffLoc?: number, changedLoc?: number, isBugFix?: boolean }} [diffLocOrContext=0]
 * @returns {{
 *   riskTier: 'low' | 'standard' | 'high',
 *   tddMode: 'strict' | 'verify-after',
 *   reviewPolicy: 'deterministic-only' | 'fast-diff' | 'frontier-disjoint',
 *   modelTier: 'fast' | 'frontier',
 *   parallelChecks: boolean,
 *   escalatedByDiffLoc: boolean,
 *   reasons: string[],
 * }}
 */
export function inferRiskAndTddPolicy(phase, diffLocOrContext = 0) {
  const ctx = typeof diffLocOrContext === 'number'
    ? { diffLoc: diffLocOrContext }
    : (diffLocOrContext || {});

  const diffLoc = Number(ctx.diffLoc ?? ctx.changedLoc ?? 0);
  const rawPaths = [
    ...(phase?.sourcePaths || []),
    ...(phase?.newSourcePaths || []),
    ...(phase?.targetFiles || []),
  ].map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, ''));

  const uniquePaths = Array.from(new Set(rawPaths));
  const nonTestPaths = uniquePaths.filter((p) => !TEST_ONLY_PATH_PATTERN.test(p));
  const pathsToInspect = nonTestPaths.length > 0 ? nonTestPaths : uniquePaths;

  const reqIds = Array.isArray(phase?.requirementIds) ? phase.requirementIds : [];
  const isBugFix = Boolean(
    ctx.isBugFix ||
    reqIds.some((r) => /\bBUG-[0-9]+/i.test(String(r))) ||
    /\bBUG-[0-9]+/i.test(String(phase?.contract || '')) ||
    /\bBUG-[0-9]+/i.test(String(phase?.title || '')) ||
    uniquePaths.some((p) => /\bBUG-[0-9]+/i.test(p))
  );

  const reasons = [];
  const highRiskMatches = pathsToInspect.filter((p) =>
    HIGH_RISK_PATH_PATTERNS.some((rx) => rx.test(p))
  );

  let inferredRisk = 'standard';
  if (highRiskMatches.length > 0) {
    inferredRisk = 'high';
    reasons.push(`High-risk path match: ${highRiskMatches.slice(0, 3).join(', ')}`);
  }
  if (isBugFix) {
    inferredRisk = 'high';
    reasons.push('Bug-fix scope (BUG-*) requires strict regression reproduction & frontier review');
  }

  const allLowRisk =
    pathsToInspect.length > 0 &&
    pathsToInspect.every((p) => LOW_RISK_ONLY_PATH_PATTERNS.some((rx) => rx.test(p)));

  if (inferredRisk !== 'high' && allLowRisk) {
    inferredRisk = 'low';
    reasons.push('Non-behavioral declarative/doc/CSS/type/fixture paths only');
  } else if (inferredRisk === 'standard') {
    reasons.push('Standard behavioral code within compact diff threshold');
  }

  const escalatedByDiffLoc = diffLoc > DIFF_ESCALATION_LOC_THRESHOLD;
  if (escalatedByDiffLoc) {
    inferredRisk = 'high';
    reasons.push(`Diff size (${diffLoc} LOC) exceeds ${DIFF_ESCALATION_LOC_THRESHOLD}-LOC recall cliff`);
  }

  let riskTier = inferredRisk;
  let tddMode = riskTier === 'low' ? 'verify-after' : 'strict';
  let reviewPolicy =
    riskTier === 'high'
      ? 'frontier-disjoint'
      : riskTier === 'low'
        ? 'deterministic-only'
        : 'fast-diff';
  let modelTier = reviewPolicy === 'frontier-disjoint' ? 'frontier' : 'fast';

  // Explicit manifest overrides (when not overridden by >150 LOC escalation or silent high-risk downgrade)
  if (!escalatedByDiffLoc) {
    if (phase?.riskTier && RISK_ORDER[phase.riskTier] !== undefined) {
      if (inferredRisk !== 'high' || RISK_ORDER[phase.riskTier] >= RISK_ORDER[inferredRisk]) {
        riskTier = phase.riskTier;
        tddMode = riskTier === 'low' ? 'verify-after' : 'strict';
        reviewPolicy =
          riskTier === 'high'
            ? 'frontier-disjoint'
            : riskTier === 'low'
              ? 'deterministic-only'
              : 'fast-diff';
        modelTier = reviewPolicy === 'frontier-disjoint' ? 'frontier' : 'fast';
      }
    }
    if (phase?.tddMode === 'strict' || phase?.tddMode === 'verify-after') {
      if (inferredRisk !== 'high' || phase.tddMode === 'strict') {
        tddMode = phase.tddMode;
      }
    }
    if (
      phase?.reviewPolicy === 'deterministic-only' ||
      phase?.reviewPolicy === 'fast-diff' ||
      phase?.reviewPolicy === 'frontier-disjoint'
    ) {
      if (inferredRisk !== 'high' || phase.reviewPolicy === 'frontier-disjoint') {
        reviewPolicy = phase.reviewPolicy;
        modelTier = reviewPolicy === 'frontier-disjoint' ? 'frontier' : 'fast';
      }
    }
    if (phase?.modelTier === 'fast' || phase?.modelTier === 'frontier') {
      if (inferredRisk !== 'high' || phase.modelTier === 'frontier') {
        modelTier = phase.modelTier;
      }
    }
  }

  const parallelChecks = phase?.parallelChecks !== undefined ? Boolean(phase.parallelChecks) : true;

  return {
    riskTier,
    tddMode,
    reviewPolicy,
    modelTier,
    parallelChecks,
    escalatedByDiffLoc,
    reasons,
  };
}
