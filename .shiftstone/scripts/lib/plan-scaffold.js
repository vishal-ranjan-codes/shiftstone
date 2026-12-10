/**
 * Tier 2 Manifest Scaffolder (plan.js scaffold-manifest <suite> [--write])
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSuite, resolveRepoPath, validateSchema } from './plan-schema.js';
import { parseCommandToRunner } from './plan-graph.js';
import { extractPlanUnitsFromMarkdown } from '../validate-plan-units.js';
import { inferRiskAndTddPolicy } from './plan-risk-policy.js';
import { classifyTriageSignals } from './plan-triage.js';

function parsePhaseSortKey(filename) {
  const match = filename.match(/^phase-(\d+)([a-z]?)/i);
  if (!match) return { num: 9999, suffix: '', raw: filename };
  return { num: Number(match[1]), suffix: (match[2] || '').toLowerCase(), raw: filename };
}

function comparePhaseFiles(a, b) {
  const ka = parsePhaseSortKey(a);
  const kb = parsePhaseSortKey(b);
  if (ka.num !== kb.num) return ka.num - kb.num;
  if (ka.suffix !== kb.suffix) return ka.suffix.localeCompare(kb.suffix);
  return ka.raw.localeCompare(kb.raw);
}

function derivePhaseId(filename) {
  const match = filename.match(/^phase-(\d+[a-z]?)/i);
  return match ? `P${match[1].toLowerCase()}` : 'P1';
}

function extractExplicitDependsOn(content, selfPhaseId) {
  const deps = new Set();
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\*{0,2}Depends\s+On:\*{0,2}\s+(.+)$/i);
    if (!m) continue;
    const refs = m[1].match(/\bP[1-9][0-9]*[a-z]?\b/g) || [];
    for (const ref of refs) {
      if (ref !== selfPhaseId) deps.add(ref);
    }
  }
  return Array.from(deps);
}

/**
 * Generates a schema-valid plan-manifest.json from phase-*.md contracts in a Tier 2 suite.
 */
export function scaffoldManifest(root, rawSuite, options = {}) {
  const suite = normalizeSuite(root, rawSuite);
  const suiteAbs = resolveRepoPath(root, suite, { mustExist: true });

  const phaseFiles = fs
    .readdirSync(suiteAbs)
    .filter((f) => /^phase-\d+[a-z]?.*\.md$/i.test(f))
    .sort(comparePhaseFiles);

  if (phaseFiles.length === 0) {
    return {
      success: false,
      exitCode: 1,
      suite,
      error: `No phase-*.md files found in ${suite}`,
      warnings: [],
    };
  }

  const warnings = [];
  const parsedPhases = [];
  const unitToPhase = new Map();

  for (const filename of phaseFiles) {
    const phaseId = derivePhaseId(filename);
    const contractRel = `${suite}/${filename}`;
    const fullPath = path.join(suiteAbs, filename);
    const content = fs.readFileSync(fullPath, 'utf8');
    const units = extractPlanUnitsFromMarkdown(content, fullPath);

    if (units.length === 0) {
      return {
        success: false,
        exitCode: 1,
        suite,
        error: `Phase contract ${contractRel} contains zero parseable Plan Units (### Unit U* — ...)`,
        warnings,
      };
    }

    if (units.length < 3) {
      warnings.push(
        `Thick Vertical Phase guidance: ${phaseId} has ${units.length} unit(s) (< 3). Consider merging into a thicker 4-8 unit phase.`
      );
    } else if (units.length > 8) {
      warnings.push(
        `Phase ${phaseId} has ${units.length} units (> 8 schema cap). Split into balanced phases.`
      );
    }

    for (const u of units) {
      unitToPhase.set(u.unitId, phaseId);
    }

    parsedPhases.push({
      phaseId,
      contractRel,
      content,
      units,
    });
  }

  const seenCheckIds = new Set();
  const makeCheckSlug = (base) => {
    const clean =
      String(base)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '') || 'check';
    let candidate = clean;
    let idx = 2;
    while (seenCheckIds.has(candidate)) {
      candidate = `${clean}-${idx++}`;
    }
    seenCheckIds.add(candidate);
    return candidate;
  };

  const phases = [];
  const allFiles = new Set();
  const allLayers = new Set();
  let totalUnits = 0;
  let intakeTokens = 0;

  for (const entry of parsedPhases) {
    const { phaseId, contractRel, content, units } = entry;
    totalUnits += units.length;
    intakeTokens += Math.ceil(Buffer.byteLength(content, 'utf8') / 4);

    const depPhaseIds = new Set(extractExplicitDependsOn(content, phaseId));
    for (const u of units) {
      if (u.layer) allLayers.add(u.layer);
      for (const depUnitId of u.dependsOn || []) {
        const depPhase = unitToPhase.get(depUnitId);
        if (depPhase && depPhase !== phaseId) {
          depPhaseIds.add(depPhase);
        }
      }
    }

    const dependsOn = Array.from(depPhaseIds).map((depId) => ({
      phaseId: depId,
      requires: 'complete',
      reason: `Consumes verified outputs from ${depId}.`,
    }));

    const sourcePaths = [];
    const newSourcePaths = [];
    const seenPaths = new Set();

    for (const u of units) {
      for (const rawTarget of u.targetFiles || []) {
        const norm = String(rawTarget).replace(/\\/g, '/').replace(/^\.\//, '').trim();
        if (!norm || seenPaths.has(norm)) continue;
        seenPaths.add(norm);
        allFiles.add(norm);
        const abs = resolveRepoPath(root, norm, { mustExist: false });
        if (fs.existsSync(abs)) {
          sourcePaths.push(norm);
          intakeTokens += Math.ceil(fs.statSync(abs).size / 4);
        } else {
          newSourcePaths.push(norm);
        }
      }
    }

    if (sourcePaths.length === 0) {
      sourcePaths.push(contractRel);
    }

    const commandBuckets = new Map();
    const allAcceptanceIds = [];
    for (const u of units) {
      const unitAccIds = (u.acceptanceCriteria || []).map((a) => a.id).filter(Boolean);
      const effectiveUnitAccIds = unitAccIds.length > 0 ? unitAccIds : [`AC-${u.unitId}-01`];
      for (const accId of effectiveUnitAccIds) {
        if (!allAcceptanceIds.includes(accId)) allAcceptanceIds.push(accId);
      }
      const cmd = String(u.verificationCommand || 'node --version').trim();
      if (!commandBuckets.has(cmd)) {
        commandBuckets.set(cmd, new Set());
      }
      for (const accId of effectiveUnitAccIds) {
        commandBuckets.get(cmd).add(accId);
      }
    }

    const checks = [];
    let checkIndex = 1;
    for (const [cmd, accSet] of commandBuckets.entries()) {
      checks.push({
        id: makeCheckSlug(`${phaseId.toLowerCase()}-verify-${checkIndex++}`),
        acceptanceIds: Array.from(accSet),
        level: 1,
        kind: 'automated',
        required: true,
        regressionFor: dependsOn.map((d) => d.phaseId),
        sourcePaths,
        environmentKeys: ['node-version'],
        runner: parseCommandToRunner(cmd),
      });
    }

    if (checks.length === 0) {
      checks.push({
        id: makeCheckSlug(`${phaseId.toLowerCase()}-default-check`),
        acceptanceIds: allAcceptanceIds.length > 0 ? allAcceptanceIds : ['AC-U1-01'],
        level: 1,
        kind: 'automated',
        required: true,
        regressionFor: dependsOn.map((d) => d.phaseId),
        sourcePaths,
        environmentKeys: ['node-version'],
        runner: { executable: 'node', args: ['--version'], cwd: '.' },
      });
    }

    const reqIds = Array.from(new Set(units.flatMap((u) => u.requirementIds || [])));
    const policy = inferRiskAndTddPolicy(
      {
        contract: contractRel,
        sourcePaths,
        newSourcePaths,
        unitIds: units.map((u) => u.unitId),
        requirementIds: reqIds,
      },
      0
    );

    phases.push({
      phaseId,
      contract: contractRel,
      unitIds: units.map((u) => u.unitId).slice(0, 8),
      dependsOn,
      sourcePaths,
      ...(newSourcePaths.length > 0 ? { newSourcePaths } : {}),
      checks,
      requiredReview: policy.reviewPolicy !== 'deterministic-only',
      humanApprovalRequired: false,
      riskTier: policy.riskTier,
      tddMode: policy.tddMode,
      reviewPolicy: policy.reviewPolicy,
      modelTier: policy.modelTier,
      parallelChecks: policy.parallelChecks,
      recovery: {
        retry: `Inspect failed ${phaseId} checks and remediate scoped target files.`,
        rollback: `git checkout -- ${sourcePaths.join(' ')}`,
      },
    });
  }

  const suiteId =
    path.posix
      .basename(suite)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'scaffolded-suite';

  const triage = classifyTriageSignals({
    units: totalUnits,
    files: allFiles.size,
    intakeTokens,
    layers: allLayers.size || 1,
    risk: phases.some((p) => p.riskTier === 'high') ? 'high' : 'standard',
  });

  const manifest = {
    schema: 'plan-manifest/v1',
    suiteId,
    definitionRevision: 1,
    tier: phases.length > 1 ? 2 : triage.tier,
    triageSummary: {
      tier: phases.length > 1 ? 2 : triage.tier,
      reasons: triage.reasons,
      softCount: triage.softCount,
      softTriggers: triage.softTriggers,
      hardTriggers: triage.hardTriggers,
      recommendedExecution: phases.length > 1 ? 'sequential-shift-change' : triage.recommendedExecution,
      signals: triage.signals,
    },
    phases,
  };

  const manifestRel = `${suite}/plan-manifest.json`;
  const schemaErrors = validateSchema(manifest, 'plan-manifest/v1', manifestRel);
  if (schemaErrors.length > 0) {
    return {
      success: false,
      exitCode: 1,
      suite,
      suiteId,
      manifestPath: manifestRel,
      manifest,
      warnings,
      error: `Scaffolded manifest failed schema validation: ${schemaErrors.join('; ')}`,
    };
  }

  let written = false;
  if (options.write) {
    const manifestFull = path.join(suiteAbs, 'plan-manifest.json');
    fs.writeFileSync(manifestFull, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    written = true;
  }

  return {
    success: true,
    exitCode: 0,
    suite,
    suiteId,
    manifestPath: manifestRel,
    manifest,
    warnings,
    written,
  };
}
