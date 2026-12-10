/**
 * Plan Orchestrate CLI Command (Unit U11 / REQ-11)
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSuite } from './plan-schema.js';
import { verifyCheck, verifyPhaseChecks, verifyPhaseChecksSync } from './plan-execution.js';

/**
 * Outcome reported by a phase dispatcher for one attempt.
 * @typedef {Object} PhaseDispatchResult
 * @property {string} phaseId
 * @property {number} exitCode
 * @property {string} status                 `'success'`, `'blocked'`, or any other terminal state.
 * @property {string} [error]                Explanation accompanying a non-success outcome.
 * @property {string} [diffHash]             Content identity of the attempt, used for stagnation detection.
 */

/**
 * Runs one phase attempt and reports its terminal outcome.
 * @typedef {(phaseId: string, context?: { mode: string, suite: string }) => (PhaseDispatchResult|Promise<PhaseDispatchResult>)} PhaseDispatcher
 */

/**
 * Options accepted by `runOrchestrate`. The `plan.js orchestrate` verb forwards its
 * full parsed option bag, so unrelated CLI flags may appear here.
 * @typedef {Object} OrchestrateOptions
 * @property {string} [phase]                     Restrict the run to a single declared phase.
 * @property {PhaseDispatcher} [dispatcher]       Overrides the default verification dispatcher.
 * @property {any} [governor]                       Prebuilt governor instance (test seam).
 * @property {number} [maxRetries]                Attempts per phase before the circuit breaker trips.
 * @property {boolean} [parallelCheckers]         Run each phase's checks through the concurrent batch verifier.
 */

/**
 * Aggregated per-phase outcome inside the governor summary.
 * @typedef {Object} GovernorPhaseOutcome
 * @property {string} phaseId
 * @property {string} status                 `'success'`, `'blocked'`, `'stalled'`, or `'failed'`.
 * @property {number} exitCode
 * @property {number} turns                  Attempts consumed by the phase.
 * @property {string} [error]
 */

/**
 * Roll-up returned by `PlanGovernorJs.run()`.
 * @typedef {Object} GovernorSummary
 * @property {string} suiteId
 * @property {string} status
 * @property {string} terminalState
 * @property {string[]} executedPhases       Phase IDs in DAG execution order.
 * @property {Record<string, GovernorPhaseOutcome>} phaseResults
 */

/**
 * Terminal result of an orchestration run.
 * @typedef {Object} OrchestrationResult
 * @property {boolean} success                    True only when `exitCode` is 0.
 * @property {string} status                      Governor status (`completed`, `blocked`, `failed`, ...).
 * @property {number} exitCode                    0 success, 1 failure, 2 blocked.
 * @property {string} [error]                     Set when the run aborted before a governor summary existed.
 * @property {string} [terminalState]
 * @property {GovernorSummary} [summary]          Raw governor summary; absent on setup failures.
 * @property {string} [summaryTable]              Markdown phase/status/turns/exit-code table.
 */

/**
 * Builds the default dispatcher. One phase attempt runs that phase's automated checks through
 * the same batch verification path as `plan.js verify`, so orchestrate gets receipts,
 * anti-gaming and snapshot digests instead of a bare per-check loop. `parallel` is the
 * `--parallel-checkers` rung; a phase can opt out with `parallelChecks: false`.
 * @param {string} root
 * @param {string} suite
 * @param {{ phases?: Array<{ phaseId: string, checks?: any[], parallelChecks?: boolean }> }} manifest
 * @param {{ parallel?: boolean, skipUnchanged?: boolean }} [options]
 * @returns {(phaseId: string) => Promise<PhaseDispatchResult>}
 */
export function createVerificationDispatcher(root, suite, manifest, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  return async (phaseId) => {
    const phase = (manifest.phases || []).find((p) => p.phaseId === phaseId);
    if (!phase) {
      return { phaseId, exitCode: 1, status: 'blocked', error: `Phase ${phaseId} not found in manifest` };
    }
    const checks = phase.checks || [];
    if (checks.length === 0) {
      return { phaseId, exitCode: 0, status: 'success' };
    }

    const useParallel = options.parallel === true && phase.parallelChecks !== false;
    const verifyOptions = { skipUnchanged: options.skipUnchanged };
    const batch = useParallel
      ? await verifyPhaseChecks(root, normSuite, phaseId, verifyOptions)
      : verifyPhaseChecksSync(root, normSuite, phaseId, verifyOptions);

    if (batch?.error) {
      return { phaseId, exitCode: 2, status: 'blocked', error: `Phase ${phaseId} verification failed: ${batch.error}` };
    }
    if (batch.success) {
      return { phaseId, exitCode: 0, status: 'success' };
    }
    const failing = (batch.results || []).find((r) => !r.success || r.checkResult?.result !== 'passed');
    if (failing) {
      return {
        phaseId,
        exitCode: 2,
        status: 'blocked',
        error: `Check ${failing.checkId} failed: ${
          failing.checkResult?.reason || failing.error || 'Verification check unmet'
        }`,
      };
    }
    const violations = batch.antiGaming?.violations || [];
    return {
      phaseId,
      exitCode: 2,
      status: 'blocked',
      error: `Anti-gaming gate blocked the phase: ${
        violations.map((v) => v.code || v.rule).join(', ') || 'no violations recorded'
      }`,
    };
  };
}

/**
 * Sequences phases over the manifest DAG, retrying non-terminal outcomes until a
 * phase succeeds or the stagnation/circuit-breaker brakes trip.
 */
export class PlanGovernorJs {
  /**
   * @param {{ root?: string, suite?: string, manifest: any, dispatcher?: PhaseDispatcher, dispatcherOptions?: { parallel?: boolean }, maxRetries?: number }} params
   */
  constructor({ root, suite, manifest, dispatcher, dispatcherOptions, maxRetries = 3 }) {
    this.root = root || process.cwd();
    this.suite = suite || '';
    this.manifest = manifest;
    this.dispatcher = dispatcher || createVerificationDispatcher(this.root, this.suite, this.manifest, dispatcherOptions);
    this.maxRetries = maxRetries;
  }

  resolvePhasesDAG() {
    const phases = this.manifest.phases || [];
    const phaseMap = new Map(phases.map((p) => [p.phaseId, p]));
    const inDegree = new Map(phases.map((p) => [p.phaseId, 0]));
    const adj = new Map(phases.map((p) => [p.phaseId, []]));

    for (const p of phases) {
      for (const d of p.dependsOn || []) {
        const depId = typeof d === 'string' ? d : d.phaseId;
        if (adj.has(depId)) {
          adj.get(depId).push(p.phaseId);
          inDegree.set(p.phaseId, (inDegree.get(p.phaseId) || 0) + 1);
        }
      }
    }

    const queue = phases.filter((p) => inDegree.get(p.phaseId) === 0).map((p) => p.phaseId);
    const sorted = [];

    while (queue.length > 0) {
      const curr = queue.shift();
      sorted.push(phaseMap.get(curr));
      for (const next of adj.get(curr) || []) {
        inDegree.set(next, inDegree.get(next) - 1);
        if (inDegree.get(next) === 0) {
          queue.push(next);
        }
      }
    }

    if (sorted.length < phases.length) {
      return phases;
    }
    return sorted;
  }

  async run() {
    const sortedPhases = this.resolvePhasesDAG();
    const executedOrder = [];
    const phaseResults = {};

    let governorStatus = 'running';
    let terminalState = 'success';

    for (const phase of sortedPhases) {
      const phaseId = phase.phaseId;
      executedOrder.push(phaseId);

      let attempts = 0;
      let phaseCompleted = false;
      let lastDiffHash = null;

      while (!phaseCompleted) {
        attempts++;
        const mode = attempts > 1 ? 'remediate' : 'implement';

        const dispatchResult = await this.dispatcher(phaseId, {
          mode,
          suite: this.suite,
        });

        if (dispatchResult.exitCode === 0 && dispatchResult.status === 'success') {
          phaseResults[phaseId] = {
            phaseId,
            status: 'success',
            exitCode: 0,
            turns: attempts,
          };
          phaseCompleted = true;
        } else if (dispatchResult.status === 'blocked') {
          governorStatus = 'blocked';
          terminalState = 'blocked';
          phaseResults[phaseId] = {
            phaseId,
            status: 'blocked',
            exitCode: dispatchResult.exitCode || 2,
            error: dispatchResult.error || `Phase ${phaseId} execution blocked`,
            turns: attempts,
          };
          return {
            suiteId: this.manifest.suiteId || this.suite,
            status: governorStatus,
            terminalState,
            executedPhases: executedOrder,
            phaseResults,
          };
        } else {
          // Check stagnation & circuit breaker
          if (dispatchResult.diffHash && dispatchResult.diffHash === lastDiffHash) {
            governorStatus = 'stalled';
            terminalState = 'stalled';
            phaseResults[phaseId] = {
              phaseId,
              status: 'stalled',
              exitCode: dispatchResult.exitCode || 1,
              error: 'STAGNATION_DETECTED: Identical diff hash across consecutive attempts',
              turns: attempts,
            };
            return {
              suiteId: this.manifest.suiteId || this.suite,
              status: governorStatus,
              terminalState,
              executedPhases: executedOrder,
              phaseResults,
            };
          }
          lastDiffHash = dispatchResult.diffHash || null;

          if (attempts >= this.maxRetries) {
            governorStatus = 'failed';
            terminalState = 'exhausted';
            phaseResults[phaseId] = {
              phaseId,
              status: 'failed',
              exitCode: dispatchResult.exitCode || 1,
              error: 'CIRCUIT_BREAKER_TRIPPED: Maximum retries exceeded',
              turns: attempts,
            };
            return {
              suiteId: this.manifest.suiteId || this.suite,
              status: governorStatus,
              terminalState,
              executedPhases: executedOrder,
              phaseResults,
            };
          }
        }
      }
    }

    governorStatus = 'completed';
    terminalState = 'success';

    return {
      suiteId: this.manifest.suiteId || this.suite,
      status: governorStatus,
      terminalState,
      executedPhases: executedOrder,
      phaseResults,
    };
  }
}

/**
 * Loads a suite manifest and drives the Autonomous Governor across its phase DAG.
 * @param {string} root
 * @param {string} suite
 * @param {OrchestrateOptions} [options]
 * @returns {Promise<OrchestrationResult>}
 */
export async function runOrchestrate(root, suite, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const suiteDir = path.isAbsolute(normSuite) ? normSuite : path.join(root, normSuite);
  const manifestPath = path.join(suiteDir, 'plan-manifest.json');

  if (!fs.existsSync(manifestPath)) {
    return {
      success: false,
      status: 'failed',
      exitCode: 1,
      error: `Manifest not found at ${manifestPath}`,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      success: false,
      status: 'failed',
      exitCode: 1,
      error: `Malformed manifest at ${manifestPath}: ${err.message}`,
    };
  }

  let effectiveManifest = manifest;
  if (options.phase) {
    const targetPhase = (manifest.phases || []).find((p) => p.phaseId === options.phase);
    if (!targetPhase) {
      return {
        success: false,
        status: 'failed',
        exitCode: 1,
        error: `Phase ${options.phase} not found in manifest`,
      };
    }
    effectiveManifest = {
      ...manifest,
      phases: [targetPhase],
    };
  }

  try {
    const governor =
      options.governor ||
      new PlanGovernorJs({
        root,
        suite,
        manifest: effectiveManifest,
        dispatcher: options.dispatcher,
        dispatcherOptions: { parallel: options.parallelCheckers === true, skipUnchanged: options.skipUnchanged },
        maxRetries: options.maxRetries ?? 3,
      });

    const summary = await governor.run();

    let exitCode = 0;
    if (summary.status === 'blocked' || summary.terminalState === 'blocked') {
      exitCode = 2;
    } else if (
      summary.status === 'failed' ||
      summary.status === 'stalled' ||
      summary.terminalState === 'error' ||
      summary.terminalState === 'stalled' ||
      summary.terminalState === 'exhausted'
    ) {
      exitCode = 1;
    } else if (summary.status === 'completed' || summary.terminalState === 'success') {
      exitCode = 0;
    }

    const lines = [
      `Suite: ${summary.suiteId || suite} — Orchestration Status: ${summary.status} (exit ${exitCode})`,
      '',
      '| Phase | Status | Turns | Exit Code |',
      '|---|---|---|---|',
    ];
    for (const [pid, res] of Object.entries(summary.phaseResults || {})) {
      lines.push(`| ${pid} | ${res.status} | ${res.turns || 1} | ${res.exitCode} |`);
    }

    return {
      success: exitCode === 0,
      status: summary.status,
      terminalState: summary.terminalState,
      exitCode,
      summary,
      summaryTable: lines.join('\n'),
    };
  } catch (err) {
    return {
      success: false,
      status: 'failed',
      exitCode: 1,
      error: `Governor execution failed: ${err.message || String(err)}`,
    };
  }
}
