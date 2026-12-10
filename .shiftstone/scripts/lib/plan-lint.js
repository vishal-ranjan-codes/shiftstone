/**
 * Unified Plan Suite Linter (plan.js lint <suite> [--json])
 * Consolidates stage-contract validation, plan-unit DAG validation,
 * manifest/graph validation, source-path existence, and context line/byte budget checks in one process.
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSuite, resolveRepoPath } from './plan-schema.js';
import { validatePlan } from './plan-graph.js';
import { validatePlanUnits } from '../validate-plan-units.js';
import { validateStageContracts } from '../validate-stage-contracts.js';
import { report as reportRuleBudget } from '../check-rule-budget.js';

const PLACEHOLDER_PATTERNS = [
  { pattern: /\bTODO\b/i, name: 'TODO' },
  { pattern: /\bTBD\b/i, name: 'TBD' },
  { pattern: /implement\s+later/i, name: 'implement later' },
  { pattern: /similar\s+to\s+unit/i, name: 'similar to Unit' },
];

const ABSOLUTE_PATH_PATTERNS = [
  /[a-zA-Z]:[\\\/]/,
  /(?:^|["'\s(])\/(?:Users|home|root)\//,
];

const DEFAULT_MAX_CONTRACT_LINES = 500;
const DEFAULT_MAX_CONTRACT_BYTES = 32_768;

const GLOB_CHARS = /[*?[\]{}]/;

/**
 * Normalize a manifest-declared repo-relative path for existence checks.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeRelPath(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/**
 * Collect every phase-scoped path a manifest declares, keeping `newSourcePaths` as the
 * declared-created allowlist so phases can still be authored before their files exist.
 * @param {Array<{phaseId?: string, sourcePaths?: unknown, newSourcePaths?: unknown, checks?: Array<{sourcePaths?: unknown}>}>} phases
 * @returns {Array<{phaseId: string, rel: string}>}
 */
function collectScopedPaths(phases) {
  /** @type {Array<{phaseId: string, rel: string}>} */
  const scoped = [];
  for (const phase of phases || []) {
    const created = new Set(
      (Array.isArray(phase.newSourcePaths) ? phase.newSourcePaths : [])
        .map(normalizeRelPath)
        .filter((p) => p && !GLOB_CHARS.test(p)),
    );
    const declared = [
      ...(Array.isArray(phase.sourcePaths) ? phase.sourcePaths : []),
      ...(Array.isArray(phase.checks) ? phase.checks.flatMap((c) => (Array.isArray(c?.sourcePaths) ? c.sourcePaths : [])) : []),
    ];
    for (const raw of declared) {
      const rel = normalizeRelPath(raw);
      if (!rel || GLOB_CHARS.test(rel) || created.has(rel)) continue;
      scoped.push({ phaseId: phase.phaseId || 'P?', rel });
    }
  }
  return scoped;
}

/**
 * Executes all 4 plan-lint checks in a single deterministic Node pass.
 */
export function lintPlanSuite(root, rawSuite, options = {}) {
  const suite = normalizeSuite(root, rawSuite);
  const suiteAbs = resolveRepoPath(root, suite, { mustExist: true });

  const violations = [];
  const warnings = [];

  // 1. Stage-contract validation + phase contract placeholder/path hygiene
  const scResult = validateStageContracts({ root, suiteDir: suiteAbs });
  for (const v of scResult.violations) {
    violations.push({ check: 'stageContracts', code: v.code, message: v.message, file: v.file });
  }

  const phaseFiles = fs
    .readdirSync(suiteAbs)
    .filter((f) => f.startsWith('phase-') && f.endsWith('.md'))
    .sort();
  for (const pf of phaseFiles) {
    const rel = `${suite}/${pf}`;
    const content = fs.readFileSync(path.join(suiteAbs, pf), 'utf8');
    const proseOnly = content
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\r\n]+`/g, '');
    for (const { pattern, name } of PLACEHOLDER_PATTERNS) {
      if (pattern.test(proseOnly)) {
        violations.push({
          check: 'stageContracts',
          code: 'PLACEHOLDER_DETECTED',
          file: rel,
          message: `Phase contract ${rel} contains placeholder '${name}'`,
        });
      }
    }
    for (const rx of ABSOLUTE_PATH_PATTERNS) {
      if (rx.test(proseOnly)) {
        violations.push({
          check: 'stageContracts',
          code: 'ABSOLUTE_PATH_DETECTED',
          file: rel,
          message: `Phase contract ${rel} contains machine-absolute path reference`,
        });
        break;
      }
    }
  }

  // 2. Plan-unit DAG validation
  const unitResult = validatePlanUnits({ root, suiteDir: suiteAbs });
  for (const v of unitResult.violations) {
    violations.push({ check: 'planUnits', code: v.code, message: v.message, unitId: v.unitId });
  }

  // 3. Manifest & phase-graph validation (including Tier 1 virtual CONTEXT.md)
  const graphResult = validatePlan(root, suite);
  for (const d of graphResult.diagnostics || []) {
    if (d.severity === 'warning' || d.code === 'OVERLAPPING_DIRECTORY_SCOPE') {
      warnings.push({ check: 'planGraph', code: d.code, message: d.message, path: d.path });
    } else {
      violations.push({ check: 'planGraph', code: d.code, message: d.message, path: d.path });
    }
  }
  // A legacy Tier 1 suite (CONTEXT.md only, no manifest) is a supported authoring state that
  // `plan.js status` reports; it is not a hygiene defect, so it warns instead of failing the lint.
  if (graphResult.status === 'legacy/unverified') {
    warnings.push({
      check: 'planGraph',
      code: 'LEGACY_UNVERIFIED',
      message: `Suite ${suite} is legacy/unverified — no plan-manifest.json, so graph checks were skipped`,
      path: suite,
    });
  } else if (graphResult.status !== 'valid' && !(graphResult.diagnostics || []).some((d) => d.severity !== 'warning')) {
    violations.push({
      check: 'planGraph',
      code: 'PLAN_NOT_VALID',
      message: `Suite ${suite} resolved to status '${graphResult.status}'`,
      path: suite,
    });
  }

  // 4. Declared source-path existence (phantom scopes mislead worker intake and diff scoping)
  const scopedPaths = collectScopedPaths(graphResult.manifest?.phases || []);
  const missingSeen = new Set();
  for (const { phaseId, rel } of scopedPaths) {
    if (fs.existsSync(path.join(root, rel))) continue;
    const key = `${phaseId}::${rel}`;
    if (missingSeen.has(key)) continue;
    missingSeen.add(key);
    violations.push({
      check: 'manifestPaths',
      code: 'SOURCE_PATH_MISSING',
      file: `${suite}/plan-manifest.json`,
      phaseId,
      message: `Phase ${phaseId} declares sourcePath "${rel}" which does not exist (move it to newSourcePaths or fix the reference)`,
    });
  }

  // 5. Context line/byte budget checks
  const maxLines = options.maxContractLines ?? DEFAULT_MAX_CONTRACT_LINES;
  const maxBytes = options.maxContractBytes ?? DEFAULT_MAX_CONTRACT_BYTES;
  const contractFiles = [
    ...phaseFiles,
    ...(fs.existsSync(path.join(suiteAbs, 'CONTEXT.md')) ? ['CONTEXT.md'] : []),
  ];

  const budgetFiles = [];
  for (const cf of contractFiles) {
    const abs = path.join(suiteAbs, cf);
    const content = fs.readFileSync(abs, 'utf8');
    const lines = content.split(/\r?\n/).length;
    const bytes = Buffer.byteLength(content, 'utf8');
    budgetFiles.push({ file: `${suite}/${cf}`, lines, bytes });
    if (lines > maxLines) {
      violations.push({
        check: 'contextBudget',
        code: 'CONTRACT_LINE_BUDGET_EXCEEDED',
        file: `${suite}/${cf}`,
        message: `${suite}/${cf} has ${lines} lines (exceeds ${maxLines}-line ceiling)`,
      });
    }
    if (bytes > maxBytes) {
      violations.push({
        check: 'contextBudget',
        code: 'CONTRACT_BYTE_BUDGET_EXCEEDED',
        file: `${suite}/${cf}`,
        message: `${suite}/${cf} is ${bytes} bytes (exceeds ${maxBytes}-byte ceiling)`,
      });
    }
  }

  let staticBudget = null;
  const tokenBudgetPath = path.join(root, '.shiftstone', 'context', 'token-budget.json');
  if (fs.existsSync(tokenBudgetPath)) {
    staticBudget = reportRuleBudget(root);
    if (staticBudget.level === 'over') {
      violations.push({
        check: 'contextBudget',
        code: 'STATIC_CONTEXT_OVER_BUDGET',
        message: `Static context is ${staticBudget.total}/${staticBudget.cap} lines`,
      });
    } else if (staticBudget.level === 'warn') {
      warnings.push({
        check: 'contextBudget',
        code: 'STATIC_CONTEXT_NEAR_BUDGET',
        message: `Static context is at ${staticBudget.total}/${staticBudget.cap} lines`,
      });
    }
  }

  const ok = violations.length === 0;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    suite,
    tier: graphResult.tier ?? null,
    checks: {
      stageContracts: {
        ok: !violations.some((v) => v.check === 'stageContracts'),
        contractsChecked: scResult.contractsChecked + phaseFiles.length,
      },
      planUnits: {
        ok: unitResult.ok,
        unitsCount: unitResult.unitsCount,
      },
      planGraph: {
        ok: graphResult.status === 'valid',
        status: graphResult.status,
        phaseCount: graphResult.phaseCount,
      },
      manifestPaths: {
        ok: !violations.some((v) => v.check === 'manifestPaths'),
        pathsChecked: scopedPaths.length,
        missing: [...missingSeen].map((k) => k.split('::')[1]),
      },
      contextBudget: {
        ok: !violations.some((v) => v.check === 'contextBudget'),
        files: budgetFiles,
        staticBudget,
      },
    },
    violations,
    warnings,
  };
}
