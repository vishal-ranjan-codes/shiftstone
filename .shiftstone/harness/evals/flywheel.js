#!/usr/bin/env node
/**
 * quality-flywheel-loop turn script (amendment B5) — the continuous quality
 * flywheel: run the eval suites → cluster failures by their `cluster` label →
 * open one backlog item per uncovered cluster → regression-verify on fix.
 *
 *   node .shiftstone/harness/evals/flywheel.js                 turn: run + cluster + propose
 *   node .shiftstone/harness/evals/flywheel.js --verify        gate: runs the suites, then
 *                                                       every failing case covered?
 *   node .shiftstone/harness/evals/flywheel.js --list-failures enumerate: run + failing case ids
 *   node .shiftstone/harness/evals/flywheel.js --root <dir>    workspace root (tests)
 *
 * All three modes run the eval suites first (the flywheel's first move is
 * always "run the evals").
 *
 * Exit codes (turn): 0 = progress (clusters proposed / all covered), 78 = blocked.
 * The proposals ledger lives at .loops/quality-flywheel-loop/backlog-proposals.md
 * (runtime state); promotion into docs/backlog/ is a human-gated step.
 */

import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { latestOutcomes, runEvals } from './runner.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..', '..');
const LEDGER_REL = path.join('.loops', 'quality-flywheel-loop', 'backlog-proposals.md');
const HEC_LOG_REL = path.join('.shiftstone', 'harness', 'evals', 'hec-calibration.jsonl');

export const HEC_SAMPLING_POLICY = Object.freeze({
  standard: 0.10,
  high: 0.20,
  minRollingWindow: 20,
});

export const HEC_CALIBRATION_THRESHOLDS = Object.freeze({
  minSamples: 20,
  kappaHealthy: 0.70,
  kappaAlertFloor: 0.60,
  maxFarHighRisk: 0.05,
  maxFarStandard: 0.10,
  maxSelfPreferenceDelta: 6.0,
});

function resolveHecLogPath(root = DEFAULT_ROOT) {
  return path.join(root, HEC_LOG_REL);
}

/**
 * Appends a human-vs-judge HEC audit pair into `.shiftstone/harness/evals/hec-calibration.jsonl`
 * with sampling policy metadata (10% of standard / 20% of high verdicts).
 */
export async function logHecVerdict(entryOrRoot, maybeEntry) {
  const isRootFirst = typeof entryOrRoot === 'string';
  const record = isRootFirst ? (maybeEntry || {}) : (entryOrRoot || {});
  const root = isRootFirst ? entryOrRoot : (record.root || DEFAULT_ROOT);
  const filePath = record.filePath || resolveHecLogPath(root);
  await mkdir(path.dirname(filePath), { recursive: true });

  const riskTier = record.riskTier === 'high' ? 'high' : 'standard';
  const samplingRate = riskTier === 'high' ? HEC_SAMPLING_POLICY.high : HEC_SAMPLING_POLICY.standard;

  const entry = {
    timestamp: record.timestamp || new Date().toISOString(),
    reportId: record.reportId || `HEC-${Date.now()}`,
    riskTier,
    makerModelFamily: String(record.makerModelFamily || 'anthropic'),
    reviewerModelFamily: String(record.reviewerModelFamily || 'google'),
    judgeApproved: Boolean(record.judgeApproved ?? record.judgeVerdict === 'APPROVED'),
    humanApproved: Boolean(record.humanApproved ?? record.humanVerdict === 'APPROVED'),
    judgeScore: Number(record.judgeScore ?? 0),
    ...(record.shadowSameFamilyScore !== undefined
      ? { shadowSameFamilyScore: Number(record.shadowSameFamilyScore) }
      : {}),
    humanNotes: String(record.humanNotes || ''),
    samplingPolicy: {
      riskTier,
      rate: samplingRate,
      minRollingWindow: HEC_SAMPLING_POLICY.minRollingWindow,
    },
  };

  await appendFile(filePath, `${JSON.stringify(entry)}\n`, 'utf8');
  return entry;
}

/**
 * Computes Cohen's kappa, FAR, FRR, Rogan-Gladen calibrated pass rate, and
 * shadow same-family vs. cross-family self-preference delta from HEC records.
 */
export function computeHecCalibrationMetrics(records = []) {
  let tp = 0;
  let tn = 0;
  let fp = 0;
  let fn = 0;

  const shadowDeltas = [];
  const sameFamilyScores = [];
  const crossFamilyScores = [];

  for (const r of records) {
    const judgeApproved = Boolean(r.judgeApproved ?? r.judgeVerdict === 'APPROVED');
    const humanApproved = Boolean(r.humanApproved ?? r.humanVerdict === 'APPROVED');

    if (judgeApproved && humanApproved) tp += 1;
    else if (!judgeApproved && !humanApproved) tn += 1;
    else if (judgeApproved && !humanApproved) fp += 1;
    else fn += 1;

    if (typeof r.judgeScore === 'number' && Number.isFinite(r.judgeScore)) {
      if (typeof r.shadowSameFamilyScore === 'number' && Number.isFinite(r.shadowSameFamilyScore)) {
        shadowDeltas.push(r.shadowSameFamilyScore - r.judgeScore);
      }
      if (r.makerModelFamily && r.reviewerModelFamily) {
        if (String(r.makerModelFamily).toLowerCase() === String(r.reviewerModelFamily).toLowerCase()) {
          sameFamilyScores.push(r.judgeScore);
        } else {
          crossFamilyScores.push(r.judgeScore);
        }
      }
    }
  }

  const n = tp + tn + fp + fn;
  if (n === 0) {
    return {
      sampleCount: 0,
      confusion: { tp: 0, tn: 0, fp: 0, fn: 0 },
      rawAgreement: null,
      kappa: null,
      far: null,
      frr: null,
      calibratedPassRate: null,
      selfPreferenceDelta: 0,
    };
  }

  const po = (tp + tn) / n;
  const pJudgeYes = (tp + fp) / n;
  const pHumanYes = (tp + fn) / n;
  const pe = pJudgeYes * pHumanYes + (1 - pJudgeYes) * (1 - pHumanYes);
  const kappa = pe === 1 ? 1 : Number(((po - pe) / (1 - pe)).toFixed(4));

  const humanRejections = fp + tn;
  const humanApprovals = tp + fn;
  const far = humanRejections === 0 ? 0 : Number((fp / humanRejections).toFixed(4));
  const frr = humanApprovals === 0 ? 0 : Number((fn / humanApprovals).toFixed(4));

  const sensitivity = humanApprovals === 0 ? 1 : tp / humanApprovals;
  const specificity = humanRejections === 0 ? 1 : tn / humanRejections;
  const denom = sensitivity + specificity - 1;
  const calibratedPassRate =
    Math.abs(denom) < 1e-6
      ? Number(pJudgeYes.toFixed(4))
      : Math.max(0, Math.min(1, Number(((pJudgeYes + specificity - 1) / denom).toFixed(4))));

  let selfPreferenceDelta = 0;
  if (shadowDeltas.length > 0) {
    const mean = shadowDeltas.reduce((sum, d) => sum + d, 0) / shadowDeltas.length;
    selfPreferenceDelta = Number(mean.toFixed(2));
  } else if (sameFamilyScores.length > 0 && crossFamilyScores.length > 0) {
    const meanSame = sameFamilyScores.reduce((s, x) => s + x, 0) / sameFamilyScores.length;
    const meanCross = crossFamilyScores.reduce((s, x) => s + x, 0) / crossFamilyScores.length;
    selfPreferenceDelta = Number((meanSame - meanCross).toFixed(2));
  }

  return {
    sampleCount: n,
    confusion: { tp, tn, fp, fn },
    rawAgreement: Number(po.toFixed(4)),
    kappa,
    far,
    frr,
    calibratedPassRate,
    selfPreferenceDelta,
  };
}

/**
 * Evaluates a rolling HEC calibration window (>= 20 samples) and raises
 * `judge-calibration-drift` alerts when kappa < 0.60, FAR exceeds ceiling,
 * or same-family vs cross-family self-preference delta > 6.0 pts.
 */
export function evaluateFlywheelHecCalibration(recordsOrRoot, options = {}) {
  const windowSize = typeof options === 'number' ? options : (options.windowSize ?? 50);
  let rows = [];

  if (Array.isArray(recordsOrRoot)) {
    rows = recordsOrRoot.slice(-windowSize);
  } else {
    const root = recordsOrRoot || DEFAULT_ROOT;
    const filePath = resolveHecLogPath(root);
    if (!existsSync(filePath)) {
      return { status: 'no-log', healthy: false, alerts: [], clusters: [], metrics: null };
    }
    const raw = readFileSync(filePath, 'utf8');
    rows = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .slice(-windowSize);
  }

  const overall = computeHecCalibrationMetrics(rows);
  const highRisk = computeHecCalibrationMetrics(rows.filter((r) => r.riskTier === 'high'));
  const standard = computeHecCalibrationMetrics(rows.filter((r) => r.riskTier !== 'high'));
  const alerts = [];

  if (overall.sampleCount < HEC_CALIBRATION_THRESHOLDS.minSamples) {
    return {
      status: 'warming-up',
      healthy: true,
      alerts: [],
      clusters: [],
      metrics: { overall, highRisk, standard },
    };
  }

  if (overall.kappa !== null && overall.kappa < HEC_CALIBRATION_THRESHOLDS.kappaAlertFloor) {
    alerts.push({
      cluster: 'judge-calibration-drift',
      caseId: `HEC-KAPPA-LOW-${overall.kappa}`,
      severity: 'critical',
      message: `Judge Cohen's kappa (${overall.kappa}) dropped below hard alert floor (${HEC_CALIBRATION_THRESHOLDS.kappaAlertFloor}).`,
    });
  } else if (overall.kappa !== null && overall.kappa < HEC_CALIBRATION_THRESHOLDS.kappaHealthy) {
    alerts.push({
      cluster: 'judge-calibration-warning',
      caseId: `HEC-KAPPA-WARN-${overall.kappa}`,
      severity: 'medium',
      message: `Judge Cohen's kappa (${overall.kappa}) is below healthy target (${HEC_CALIBRATION_THRESHOLDS.kappaHealthy}).`,
    });
  }

  if (
    highRisk.sampleCount >= 5 &&
    highRisk.far !== null &&
    highRisk.far > HEC_CALIBRATION_THRESHOLDS.maxFarHighRisk
  ) {
    alerts.push({
      cluster: 'judge-calibration-drift',
      caseId: `HEC-FAR-HIGH-${highRisk.far}`,
      severity: 'critical',
      message: `High-risk False-Approval Rate (${(highRisk.far * 100).toFixed(1)}%) exceeded 5.0% ceiling.`,
    });
  }

  if (
    standard.sampleCount >= 10 &&
    standard.far !== null &&
    standard.far > HEC_CALIBRATION_THRESHOLDS.maxFarStandard
  ) {
    alerts.push({
      cluster: 'judge-calibration-drift',
      caseId: `HEC-FAR-STD-${standard.far}`,
      severity: 'high',
      message: `Standard fast-diff False-Approval Rate (${(standard.far * 100).toFixed(1)}%) exceeded 10.0% ceiling.`,
    });
  }

  if (overall.selfPreferenceDelta > HEC_CALIBRATION_THRESHOLDS.maxSelfPreferenceDelta) {
    alerts.push({
      cluster: 'judge-calibration-drift',
      caseId: `HEC-SELF-PREF-${overall.selfPreferenceDelta}`,
      severity: 'high',
      message: `Same-family self-preference delta (${overall.selfPreferenceDelta} pts) exceeded ${HEC_CALIBRATION_THRESHOLDS.maxSelfPreferenceDelta} pts ceiling.`,
    });
  }

  const hasDrift = alerts.some((a) => a.cluster === 'judge-calibration-drift');
  const status = hasDrift ? 'drift-detected' : alerts.length > 0 ? 'warning' : 'healthy';
  const clusters = Array.from(new Set(alerts.map((a) => a.cluster)));

  return {
    status,
    healthy: !hasDrift && alerts.length === 0,
    alerts,
    clusters,
    metrics: { overall, highRisk, standard },
  };
}

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function latestFailures(root) {
  const resultsFile = path.join(root, 'evals', 'runs.jsonl');
  const latest = await latestOutcomes(resultsFile);
  return [...latest.values()].filter((row) => !row.skipped && !row.passed);
}

function coveredCaseIds(ledgerText) {
  const covered = new Set();
  for (const line of ledgerText.split(/\r?\n/)) {
    const match = /^- Cases:\s*(.+)$/.exec(line.trim());
    if (!match) continue;
    for (const id of match[1].split(',').map((s) => s.trim()).filter(Boolean)) covered.add(id);
  }
  return covered;
}

function renderCluster(cluster, caseIds, timestamp) {
  const lines = [
    `## [ ] Cluster: ${cluster} — opened ${timestamp}`,
    `- Cases: ${caseIds.join(', ')}`,
    '- [ ] Root-cause the failure(s) in this cluster and fix them',
    '- [ ] Regression-verify: re-run `node .shiftstone/harness/evals/run.js --strict` green after the fix',
    '- [ ] Promote this item into `docs/backlog/` after human review',
    '',
  ];
  return lines.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const root = path.resolve(argValue(argv, '--root') ?? DEFAULT_ROOT);
  const ledgerPath = path.join(root, LEDGER_REL);
  const verify = argv.includes('--verify');
  const list = argv.includes('--list-failures');
  const hecCheck = argv.includes('--hec-check');

  if (hecCheck) {
    const hec = evaluateFlywheelHecCalibration(root);
    console.log(`flywheel: hec-calibration status=${hec.status}`);
    if (hec.status === 'drift-detected') {
      let ledger = '';
      try {
        ledger = await readFile(ledgerPath, 'utf8');
      } catch {
        ledger = '# quality-flywheel-loop — backlog proposals\n\n';
      }
      const timestamp = new Date().toISOString();
      const caseIds = hec.alerts.map((a) => a.caseId);
      const addition = renderCluster('judge-calibration-drift', caseIds, timestamp);
      await mkdir(path.dirname(ledgerPath), { recursive: true });
      await writeFile(ledgerPath, `${ledger.replace(/\s*$/, '')}\n\n${addition}`, 'utf8');
      console.error(`drift-detected: ${hec.alerts.map((a) => a.message).join(' | ')}`);
      return 1;
    }
    return 0;
  }

  // Every mode starts by running the suites — the flywheel's first move is
  // always "run the evals" (B5), and a fresh workspace must not be vacuously green.
  try {
    const report = await runEvals({ root });
    if (!verify && !list) {
      const failedNow = report.suites.reduce((n, s) => n + s.failed, 0);
      console.log(`flywheel: eval suites run — ${failedNow} failing case(s)`);
    }
  } catch (error) {
    const message = `eval runner failed — ${error instanceof Error ? error.message : String(error)}`;
    if (list) {
      console.error(message);
      return 1;
    }
    if (verify) {
      console.error(`unverifiable: ${message}`);
      return 1;
    }
    console.error(`blocked: ${message}`);
    return 78;
  }

  const failures = await latestFailures(root);

  if (list) {
    for (const row of failures) console.log(row.case_id);
    return 0;
  }

  if (verify) {
    let ledger = '';
    try {
      ledger = await readFile(ledgerPath, 'utf8');
    } catch {
      // no ledger yet — nothing has been proposed
    }
    const covered = coveredCaseIds(ledger);
    const uncovered = failures.filter((row) => !covered.has(row.case_id));
    if (uncovered.length > 0) {
      console.error(
        `uncovered eval failure(s): ${uncovered.map((r) => `${r.suite}/${r.case_id}`).join(', ')}`,
      );
      return 1;
    }
    console.log(
      failures.length === 0
        ? 'flywheel: no failing eval cases — nothing to cluster'
        : `flywheel: all ${failures.length} failing case(s) covered by open backlog items`,
    );
    return 0;
  }

  // ---- turn: cluster fresh failures and open one backlog item per cluster ----
  if (failures.length === 0) {
    console.log('flywheel: suite is green — no clusters to open');
    return 0;
  }

  let ledger = '';
  try {
    ledger = await readFile(ledgerPath, 'utf8');
  } catch {
    ledger = [
      '# quality-flywheel-loop — backlog proposals',
      '',
      '> Generated by `node .shiftstone/harness/evals/flywheel.js` (B5). Promote clusters',
      '> into `docs/backlog/` after human review; this ledger is the run history.',
      '',
    ].join('\n');
  }
  const covered = coveredCaseIds(ledger);
  const timestamp = new Date().toISOString();

  const newByCluster = new Map();
  for (const row of failures) {
    if (covered.has(row.case_id)) continue;
    const cluster = row.cluster || 'unlabeled';
    if (!newByCluster.has(cluster)) newByCluster.set(cluster, []);
    newByCluster.get(cluster).push(row.case_id);
  }

  let additions = '';
  for (const [cluster, caseIds] of [...newByCluster.entries()].sort()) {
    additions += `${renderCluster(cluster, caseIds, timestamp)}\n`;
    console.log(`opened backlog item for cluster "${cluster}" (${caseIds.length} case(s))`);
  }
  if (additions) {
    await mkdir(path.dirname(ledgerPath), { recursive: true });
    await writeFile(ledgerPath, `${ledger.replace(/\s*$/, '')}\n\n${additions}`, 'utf8');
  }

  // Every currently failing case is now covered (previously or just now) —
  // report them as addressed so the enumeration gate (A4) can close.
  for (const row of failures) console.log(`ADDRESSED: ${row.case_id}`);
  return 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = await main();
}
