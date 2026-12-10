#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { normalizeSuite, discoverSuites } from './lib/plan-schema.js';
import { resumePhase, suiteStatus } from './lib/plan-resume.js';
import {
  beginPhase,
  verifyCheck,
  verifyPhaseChecks,
  verifyPhaseChecksSync,
  formatCheckOutput,
  scaffoldFacts,
  createApprovalReceipt,
  checkpointPhase,
  closePhase,
  startPhase,
  sealPhase,
  preflightSeal,
  nextPhase,
} from './lib/plan-execution.js';
import { renderStatus } from './lib/plan-render.js';
import { adoptPlan } from './lib/plan-adoption.js';
import { generateWorkerSpec } from './lib/plan-worker-spec.js';
import { generateCheckerSpec } from './lib/plan-checker-spec.js';
import { renderPlanProgressTable, renderPhaseCompletionCard } from './lib/plan-progress.js';
import { classifyTriageSignals, triagePlanSuite } from './lib/plan-triage.js';
import { scaffoldManifest } from './lib/plan-scaffold.js';
import { lintPlanSuite } from './lib/plan-lint.js';

/**
 * @typedef {Object} ParsedPlanArgs
 * @property {string} action
 * @property {string|null} suite
 * @property {PlanCliOptions} options
 */

/**
 * Sparse CLI option bag: `mode`, `json`, `check`, `write` and `dryRun` always exist; every
 * other key is present only when its flag was passed, so consumers must treat them as absent.
 * @typedef {Object} PlanCliOptions
 * @property {string} mode
 * @property {boolean} json
 * @property {boolean} check
 * @property {boolean} write
 * @property {boolean} dryRun
 * @property {string} [checkId]
 * @property {string} [phase]
 * @property {boolean} [parallelCheckers]
 * @property {boolean} [worktree]
 * @property {string} [facts]
 * @property {number} [expectedRevision]
 * @property {string} [actor]
 * @property {string} [approval]
 * @property {string} [out]
 * @property {string} [reason]
 * @property {boolean} [rebase]
 * @property {string} [activePhase]
 * @property {string} [worker]
 * @property {number} [units]
 * @property {number} [files]
 * @property {number} [layers]
 * @property {string} [risk]
 * @property {number} [intakeTokens]
 * @property {number} [protectedGates]
 * @property {number} [contextWindowTokens]
 * @property {boolean} [parallel]
 * @property {boolean} [sequential]
 * @property {string} [closePhase]
 * @property {string} [startPhase]
 * @property {string} [makerFamily]
 * @property {number} [totalTokens]
 * @property {number} [costUsd]
 * @property {number} [cache_read_tokens]
 * @property {number} [cache_write_tokens]
 * @property {number} [kv_cache_hit_rate]
 * @property {number} [diffLoc]
 * @property {Record<string, unknown>} [environment]
 */

/**
 * @param {string[]} argv
 * @returns {ParsedPlanArgs}
 */
export function parseArgs(argv) {
  const action = argv[2];
  let suite = null;
  const options = { mode: 'implement', json: false, check: false, write: false, dryRun: false };

  for (let i = 3; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      options.json = true;
    } else if (arg === '--check') {
      if (action === 'verify' && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        options.checkId = argv[++i];
      } else {
        options.check = true;
      }
    } else if (arg === '--check-id' && i + 1 < argv.length) {
      options.checkId = argv[++i];
    } else if (arg === '--write') {
      options.write = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--phase' && i + 1 < argv.length) {
      options.phase = argv[++i];
    } else if (arg === '--parallel-checkers') {
      options.parallelCheckers = true;
    } else if (arg === '--worktree') {
      options.worktree = true;
    } else if (arg === '--mode' && i + 1 < argv.length) {
      options.mode = argv[++i];
    } else if (arg === '--facts' && i + 1 < argv.length) {
      options.facts = argv[++i];
    } else if (arg === '--expected-revision' && i + 1 < argv.length) {
      options.expectedRevision = Number(argv[++i]);
    } else if (arg === '--actor' && i + 1 < argv.length) {
      options.actor = argv[++i];
    } else if (arg === '--approval' && i + 1 < argv.length) {
      options.approval = argv[++i];
    } else if (arg === '--out' && i + 1 < argv.length) {
      options.out = argv[++i];
    } else if (arg === '--reason' && i + 1 < argv.length) {
      options.reason = argv[++i];
    } else if (arg === '--rebase') {
      options.rebase = true;
    } else if (arg === '--no-skip') {
      // Escape hatch: run every automated check even when its watched inputs are unchanged
      // since phase entry, so a carried-forward result can always be superseded by a real run.
      options.skipUnchanged = false;
    } else if ((arg === '--active' || arg === '--active-phase') && i + 1 < argv.length) {
      options.activePhase = argv[++i];
    } else if (arg === '--worker' && i + 1 < argv.length) {
      options.worker = argv[++i];
    } else if (arg === '--units' && i + 1 < argv.length) {
      options.units = Number(argv[++i]);
    } else if (arg === '--files' && i + 1 < argv.length) {
      options.files = Number(argv[++i]);
    } else if (arg === '--layers' && i + 1 < argv.length) {
      options.layers = Number(argv[++i]);
    } else if (arg === '--risk' && i + 1 < argv.length) {
      options.risk = argv[++i];
    } else if (arg === '--intake-tokens' && i + 1 < argv.length) {
      options.intakeTokens = Number(argv[++i]);
    } else if (arg === '--protected-gates' && i + 1 < argv.length) {
      options.protectedGates = Number(argv[++i]);
    } else if (arg === '--context-window' && i + 1 < argv.length) {
      options.contextWindowTokens = Number(argv[++i]);
    } else if (arg === '--parallel') {
      options.parallel = true;
    } else if (arg === '--sequential') {
      options.sequential = true;
    } else if (arg === '--close' && i + 1 < argv.length) {
      options.closePhase = argv[++i];
    } else if (arg === '--start' && i + 1 < argv.length) {
      options.startPhase = argv[++i];
    } else if (arg === '--maker-family' && i + 1 < argv.length) {
      options.makerFamily = argv[++i];
    } else if (arg === '--tokens' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Error: --tokens must be a non-negative number, got '${argv[i]}'`);
        process.exit(1);
      }
      options.totalTokens = Math.round(n);
    } else if (arg === '--cost' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Error: --cost must be a non-negative number, got '${argv[i]}'`);
        process.exit(1);
      }
      options.costUsd = n;
    } else if (arg === '--cache-read' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Error: --cache-read must be a non-negative number, got '${argv[i]}'`);
        process.exit(1);
      }
      options.cache_read_tokens = Math.round(n);
    } else if (arg === '--cache-write' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Error: --cache-write must be a non-negative number, got '${argv[i]}'`);
        process.exit(1);
      }
      options.cache_write_tokens = Math.round(n);
    } else if (arg === '--kv-cache-hit-rate' && i + 1 < argv.length) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        console.error(`Error: --kv-cache-hit-rate must be a number between 0 and 1, got '${argv[i]}'`);
        process.exit(1);
      }
      options.kv_cache_hit_rate = n;
    } else if (arg === '--diff-loc' && i + 1 < argv.length) {
      options.diffLoc = Number(argv[++i]);
    } else if (arg === '--environment-file' && i + 1 < argv.length) {
      const envPath = argv[++i];
      try {
        options.environment = JSON.parse(fs.readFileSync(envPath, 'utf8'));
      } catch (e) {
        console.error(`Failed to read environment file: ${e.message}`);
        process.exit(1);
      }
    } else if (!arg.startsWith('--') && !suite) {
      suite = arg;
    }
  }

  return { action, suite, options };
}

export function printHelp() {
  console.log(`Usage: node .shiftstone/scripts/plan.js <action> <suite> [options]

Actions:
  status                                Show all axes, freshness, gaps, and suggested next action
  start [--phase <ID>]                  Composite intake: validate, silent preflight, begin/remediate & brief
  resume --phase <ID>                   Validate prerequisites and emit bounded reading packet
  begin --phase <ID>                    Record entry snapshot and preservation inventory
  verify --phase <ID> [--parallel|--sequential|--check <ID>] [--no-skip] Run manifest automated check(s) with output discipline
                                        (--no-skip runs every check even when its watched inputs are unchanged since phase entry)
  seal --phase <ID> [--dry-run]         Synthesize facts, close gate, emit summary.md, progress.md & telemetry
                                        (--dry-run reports sealability + blockers without writing or running checks)
  seal|close --phase <ID> --rebase --reason R
                                        Re-anchor the entry baseline to an amended contract; prior attempts stay on disk
  next --close <ID> [--start <ID>]      Seal phase N and start phase N+1 atomically in one turn
  [--tokens N --cost USD --cache-read N --cache-write N --kv-cache-hit-rate 0..1]  CAC telemetry on seal/next (omit when unknown)
  scaffold-facts --phase <ID> [--out P] Synthesize schema-valid facts JSON from receipts & diffs
  approve --phase <ID> --actor A --reason R Write protected-action/v1 approval receipt
  checkpoint --phase <ID> --facts <F>   Append immutable handoff attempt and atomically refresh state
  close --phase <ID> --facts <F>        Verify strict acceptance gate and close phase
  render [--check|--write]              Compare or update managed README status spans
  adopt [--dry-run|--write]             Propose or apply an opt-in manifest/state migration without changing source or historical reports
  orchestrate [--phase <ID>] [--parallel-checkers] Run Autonomous Governor across manifest DAG (--parallel-checkers fans each phase's checks out concurrently)
  worker-spec --phase <ID> [--json]     Synthesize bounded ephemeral worker subagent invocation spec
  checker-spec --phase <ID> [--maker-family F] [--json] Synthesize cross-family risk-adaptive L4 checker spec
  progress [--active <ID>] [--worker <W>] Display visual progress dashboard table with Unicode bar
  triage [<suite>] [--units N --files M --layers L --risk R] Classify Tier 1 vs Tier 2 execution
  scaffold-manifest [--write]           Generate schema-valid plan-manifest.json from phase-*.md contracts
  lint [<suite>|all] [--json]           Stage-contract, plan-unit, graph, source-path existence, and budget checks (no suite = sweep docs/plans)
`);
}

export function runCli(argv = process.argv, root = process.cwd()) {
  const { action, suite: rawSuite, options } = parseArgs(argv);

  if (!action || action === '--help' || action === '-h') {
    printHelp();
    return 0;
  }

  if (action === 'triage') {
    if (rawSuite) {
      const suite = normalizeSuite(root, rawSuite);
      const result = triagePlanSuite(root, suite, options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.ok) {
        console.log(`Triage ${suite}: Tier ${result.tier} (${result.recommendedExecution})`);
        console.log(`  Soft Triggers (${result.softCount}): ${result.softTriggers.join('; ') || 'none'}`);
        console.log(`  Hard Triggers (${result.hardTriggers.length}): ${result.hardTriggers.join('; ') || 'none'}`);
        console.log(`  Policy: risk=${result.riskTier}, tdd=${result.tddMode}, review=${result.reviewPolicy}`);
      } else {
        console.error(`Error: ${result.error}`);
      }
      return result.exitCode;
    }
    const hasFlags =
      options.units !== undefined ||
      options.files !== undefined ||
      options.layers !== undefined ||
      options.risk !== undefined ||
      options.intakeTokens !== undefined ||
      options.protectedGates !== undefined ||
      options.parallel === true;
    if (!hasFlags) {
      console.error('Error: triage requires either <suite> or signal flags (--units, --files, --layers, --risk)');
      return 1;
    }
    const result = classifyTriageSignals(options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Triage Result: Tier ${result.tier} (${result.recommendedExecution})`);
      console.log(`  Soft Triggers (${result.softCount}): ${result.softTriggers.join('; ') || 'none'}`);
      console.log(`  Hard Triggers (${result.hardTriggers.length}): ${result.hardTriggers.join('; ') || 'none'}`);
      console.log(`  Policy: risk=${result.riskTier}, tdd=${result.tddMode}, review=${result.reviewPolicy}`);
    }
    return 0;
  }

  // `lint` with no suite (or `lint all`) sweeps every discovered suite, so `npm run plan:lint`
  // is a real workspace gate rather than a command that dies on a missing argument.
  if (action === 'lint' && (!rawSuite || rawSuite === 'all')) {
    const suites = discoverSuites(root, 'docs/plans');
    if (suites.length === 0) {
      console.log('Lint: no plan suites discovered under docs/plans');
      return 0;
    }
    const perSuite = suites.map((s) => ({ suite: s, result: lintPlanSuite(root, s, options) }));
    const failed = perSuite.filter((entry) => !entry.result.ok);
    if (options.json) {
      console.log(JSON.stringify({ ok: failed.length === 0, suites: perSuite }, null, 2));
    } else {
      for (const entry of perSuite) {
        if (entry.result.ok) {
          console.log(`Lint PASSED ${entry.suite} (tier=${entry.result.tier ?? 'unknown'})`);
        } else {
          console.error(`Lint FAILED ${entry.suite} (${entry.result.violations.length} violation(s)):`);
          for (const v of entry.result.violations) console.error(`  [${v.check}:${v.code}] ${v.message}`);
        }
      }
      console.log(`\nLint sweep: ${perSuite.length - failed.length}/${perSuite.length} suites clean`);
    }
    return failed.length === 0 ? 0 : 1;
  }

  if (!rawSuite) {
    console.error('Error: suite path is required (e.g. docs/plans/sample)');
    return 1;
  }

  const suite = normalizeSuite(root, rawSuite);

  if (action === 'status') {
    const result = suiteStatus(root, suite, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Suite: ${result.suiteId || suite} (${suite}) — Status: ${result.status}\n`);
      if (result.statusTable) console.log(result.statusTable + '\n');
      if (result.diagnostics?.length) {
        console.log('Diagnostics:');
        result.diagnostics.forEach((d) => console.log(`  - [${d.code}] ${d.message}`));
      }
    }
    return result.exitCode;
  }

  if (action === 'resume') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for resume');
      return 1;
    }
    const result = resumePhase(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Resume Phase ${result.phaseId} (${result.suiteId}) — Mode: ${result.mode} — Ready: ${result.ready}`
      );
      if (result.statuses) {
        console.log(
          `  Implementation: ${result.statuses.implementation} | Verification: ${result.statuses.verification} | Review: ${result.statuses.review} | Acceptance: ${result.statuses.acceptance} | Freshness: ${result.statuses.freshness}`
        );
      }
      if (result.readTargets?.length) {
        console.log('\nBounded readTargets:');
        result.readTargets.forEach((t) => console.log(`  - ${t}`));
      }
      if (result.regressionCheckIds?.length) {
        console.log('\nRegression checks to run:');
        result.regressionCheckIds.forEach((c) => console.log(`  - ${c}`));
      }
      if (result.firstAction) {
        console.log(`\nNext Action: ${result.firstAction}`);
      }
      if (result.diagnostics?.length) {
        console.log('\nDiagnostics:');
        result.diagnostics.forEach((d) => console.log(`  - [${d.code}] ${d.message}`));
      }
    }
    return result.exitCode;
  }

  if (action === 'start') {
    const result = startPhase(root, suite, options.phase || null, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.alreadyComplete) {
      console.log(result.message);
    } else if (result.success) {
      const b = result.brief;
      console.log(`Start Phase ${b.phaseId} (${b.suiteId}, tier=${b.tier}) — mode=${b.turnMode} | ${b.progressBar}`);
      console.log(`  Policy: risk=${b.riskTier}, tdd=${b.tddMode}, review=${b.reviewPolicy}, model=${b.modelTier}`);
      console.log(`  Targets (${b.targetFiles.length}): ${b.targetFiles.join(', ')}`);
      if (b.failedChecks?.length) {
        console.log(`  Failed Checks: ${b.failedChecks.join(', ')}`);
      }
      console.log(`  Preflight Receipt: ${b.preflightReceiptPath}`);
    } else {
      console.error(`Error: ${result.error}`);
      if (result.diagnostics?.length) {
        result.diagnostics.forEach((d) => console.error(`  - [${d.code}] ${d.message}`));
      }
    }
    return result.exitCode;
  }

  if (action === 'begin') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for begin');
      return 1;
    }
    const result = beginPhase(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Phase ${options.phase} began successfully at attempt 1.`);
    } else {
      console.error(`Error: ${result.error}`);
      if (result.diagnostics?.length) {
        result.diagnostics.forEach((d) => console.error(`  - [${d.code}] ${d.message}`));
      }
    }
    return result.exitCode;
  }

  if (action === 'verify') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for verify');
      return 1;
    }
    const checkId = options.checkId;
    if (checkId) {
      const result = verifyCheck(root, suite, options.phase, checkId, options);
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.success) {
        console.log(`Check ${checkId}: ${result.checkResult?.result} (${result.checkResult?.reason})`);
      } else {
        console.error(`Error: ${result.error}`);
      }
      return result.exitCode;
    }

    const printVerifyResult = (result) => {
      if (options.json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.error) {
        console.error(`Error: ${result.error}`);
      } else {
        for (const r of result.results || []) {
          const formatted = formatCheckOutput(r);
          if (formatted.isError) console.error(formatted.text);
          else console.log(formatted.text);
        }
        if (result.antiGaming && !result.antiGaming.ok) {
          console.error(`FAIL anti-gaming (${result.antiGaming.violations.length} violation(s))`);
        }
        if (result.terminalState === 'stalled') {
          console.error(`STALLED [${result.trippedReason}]: ${result.brakeError}`);
          console.error(`Rollback hint: ${result.rollbackHint}`);
        }
        // The full batch is the seal precondition, not the iteration loop. Calling that out
        // stops a whole-suite run from becoming the default answer to every single edit.
        const levels = (result.results || []).map((r) => r.level).filter((v) => typeof v === 'number');
        if (levels.some((v) => v >= 3)) {
          console.log(
            '\nNote: this batch includes level-3 gates (the seal precondition). ' +
              'Iterate with `verify --phase <ID> --check <id>` for a single check, ' +
              'or `pnpm -C .shiftstone exec vitest run <file>` + `typecheck` for a unit.'
          );
        }
      }
      return result.exitCode;
    };

    const runAsync = options.parallel || isDirectRun;
    if (runAsync) {
      return verifyPhaseChecks(root, suite, options.phase, options).then(printVerifyResult);
    }
    return printVerifyResult(verifyPhaseChecksSync(root, suite, options.phase, options));
  }

  if (action === 'scaffold-facts') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for scaffold-facts');
      return 1;
    }
    const result = scaffoldFacts(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Scaffolded facts written to ${result.outPath}`);
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'approve') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for approve');
      return 1;
    }
    const result = createApprovalReceipt(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Approval ${result.approvalId} written to ${result.approvalPath}`);
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'checkpoint') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for checkpoint');
      return 1;
    }
    const factsInput = options.facts || {
      summary: `Checkpoint for phase ${options.phase}`,
      event: 'checkpoint',
    };
    const result = checkpointPhase(root, suite, options.phase, factsInput, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Phase ${options.phase} checkpoint attempt ${result.handoff?.attempt} recorded.`);
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'seal') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for seal');
      return 1;
    }
    if (options.rebase && !options.reason) {
      console.error('Error: --rebase requires --reason "<contract amendment being rebased onto>"');
      return 1;
    }
    if (options.dryRun) {
      const pre = preflightSeal(root, suite, options.phase, options);
      if (options.json) {
        console.log(JSON.stringify(pre, null, 2));
      } else if (!pre.success) {
        console.error(`Error: ${pre.error}`);
      } else {
        console.log(`Seal pre-flight for ${options.phase} (nothing written, no checks run):`);
        console.log(`  acceptance gate: ${pre.acceptance === 'complete' ? 'MET' : 'OPEN'} (${pre.acceptance})`);
        if (pre.wouldWrite) console.log(`  would write:     ${pre.wouldWrite}`);
        if (pre.closeError) {
          const lines = String(pre.closeError).split('\n').filter(Boolean).slice(0, 10);
          console.log(`  gate detail:     ${lines[0]}`);
          for (const line of lines.slice(1)) console.log(`                   ${line}`);
        }
        const renderList = (label, items) => {
          if (!items?.length) {
            console.log(`  ${label.padEnd(16)}none`);
            return;
          }
          console.log(`  ${label} (${items.length}):`);
          for (const item of items) {
            console.log(`   - [${item.code}] ${item.message}`);
            console.log(`     fix: ${item.remediation}`);
          }
        };
        renderList('blockers:', pre.blockers);
        renderList('warnings:', pre.warnings);
        console.log(pre.canSeal ? '\nReady to seal.' : '\nNot ready to seal.');
      }
      return pre.exitCode;
    }
    const result = sealPhase(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(result.completionCard);
      console.log(`\nSummary: ${result.summaryPath}`);
      console.log(`Progress: ${result.progressPath}`);
    } else {
      console.error(result.error);
    }
    return result.exitCode;
  }

  if (action === 'next') {
    const result = nextPhase(root, suite, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(result.sealResult.completionCard);
      if (result.suiteComplete) {
        console.log('\nSuite complete — no remaining phases.');
      } else if (result.startResult?.brief) {
        const b = result.startResult.brief;
        console.log(`\nNext Phase Ready: ${b.phaseId} (mode=${b.turnMode}, risk=${b.riskTier}, review=${b.reviewPolicy})`);
        console.log(`Targets: ${b.targetFiles.join(', ')}`);
      }
    } else {
      console.error(result.error);
    }
    return result.exitCode;
  }

  if (action === 'close') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for close');
      return 1;
    }
    if (options.rebase && !options.reason) {
      console.error('Error: --rebase requires --reason "<contract amendment being rebased onto>"');
      return 1;
    }
    const factsInput = options.facts || {
      summary: `Close for phase ${options.phase}`,
      event: 'close',
    };
    const result = closePhase(root, suite, options.phase, factsInput, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Phase ${options.phase} closed successfully.\n`);
      const card = renderPhaseCompletionCard(root, suite, options.phase, result.handoff);
      console.log(card);
    } else {
      console.error(result.error);
    }
    return result.exitCode;
  }

  if (action === 'render') {
    const result = renderStatus(root, suite, {
      checkOnly: options.check,
      write: options.write,
      expectedRevision: options.expectedRevision,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.matches !== undefined) {
      console.log(`Status table matches: ${result.matches}`);
      if (result.table) console.log('\n' + result.table);
    } else if (result.success) {
      console.log('Managed status table written to README.md');
      if (result.table) console.log('\n' + result.table);
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'adopt') {
    const result = adoptPlan(root, suite, {
      write: options.write,
      dryRun: options.dryRun,
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`Adoption completed for ${suite}:`);
      console.log(`  Manifest: ${result.manifestPath}`);
      console.log(`  State: ${result.statePath}`);
    } else if (result.eligible) {
      console.log(`Suite ${suite} is eligible for adoption.`);
    } else {
      console.error(`Adoption error: ${result.error || 'Conflicts detected'}`);
      if (result.conflicts?.length) {
        result.conflicts.forEach((c) => console.error(`  - ${c}`));
      }
    }
    return result.exitCode || 0;
  }

  if (action === 'orchestrate') {
    if (options.worktree) {
      console.error(
        'Error: --worktree is a worker-spec flag (it sets Workspace: branch in the emitted spec). ' +
          'The governor always runs in the current checkout; use `plan.js worker-spec <suite> --phase <ID> --worktree` instead.',
      );
      return 1;
    }
    return import('./lib/plan-orchestrate.js').then(({ runOrchestrate }) =>
      runOrchestrate(root, suite, options).then((res) => {
        if (options.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          if (res.summaryTable) console.log('\n' + res.summaryTable);
          if (res.error) console.error(`Error: ${res.error}`);
        }
        return res.exitCode;
      })
    );
  }

  if (action === 'worker-spec') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for worker-spec');
      return 1;
    }
    const result = generateWorkerSpec(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(`=== Ephemeral Worker Spec: ${options.phase} (${result.suiteId}) ===`);
      console.log(`Estimated Tokens: ${result.tokenEstimate} / 4,500`);
      console.log(`Role: ${result.spec.Role}`);
      console.log(`TypeName: ${result.spec.TypeName}`);
      console.log(`Mode: ${result.mode}`);
      console.log(`\n--- Prompt Preview ---\n${result.spec.Prompt}`);
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'checker-spec') {
    if (!options.phase) {
      console.error('Error: --phase <ID> is required for checker-spec');
      return 1;
    }
    const result = generateCheckerSpec(root, suite, options.phase, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (!result.success) {
      console.error(`Error: ${result.error}`);
    } else if (result.skipPerPhaseL4) {
      console.log(
        `Checker Spec ${options.phase} (${result.suiteId}): mode=${result.mode} (skipPerPhaseL4=true, deferToSuiteRollup=true)`,
      );
    } else {
      console.log(
        `Checker Spec ${options.phase} (${result.suiteId}): mode=${result.mode} | model=${result.routing.reviewerModel} (maker=${result.routing.makerModelFamily} != reviewer=${result.routing.reviewerModelFamily}) | tokens=${result.tokenEstimate}/${result.maxTokens}`,
      );
    }
    return result.exitCode;
  }

  if (action === 'progress') {
    const table = renderPlanProgressTable(root, suite, options);
    if (options.json) {
      console.log(JSON.stringify({ suite, progressDashboard: table }, null, 2));
    } else {
      console.log(table);
    }
    return 0;
  }

  if (action === 'scaffold-manifest') {
    const result = scaffoldManifest(root, suite, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.success) {
      console.log(
        `${result.written ? 'Wrote' : 'Previewed'} manifest for ${result.suiteId} at ${result.manifestPath} (${result.manifest.phases.length} phase(s))`
      );
      for (const w of result.warnings || []) {
        console.warn(`  WARN: ${w}`);
      }
    } else {
      console.error(`Error: ${result.error}`);
    }
    return result.exitCode;
  }

  if (action === 'lint') {
    const result = lintPlanSuite(root, suite, options);
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      console.log(`Lint PASSED for ${result.suite} (tier=${result.tier ?? 'unknown'})`);
    } else {
      console.error(`Lint FAILED for ${result.suite} (${result.violations.length} violation(s)):`);
      for (const v of result.violations) {
        console.error(`  [${v.check}:${v.code}] ${v.message}`);
      }
    }
    return result.exitCode;
  }

  console.error(`Error: unknown action "${action}"`);
  printHelp();
  return 1;
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('plan.js') || process.argv[1].replace(/\\/g, '/').endsWith('.shiftstone/scripts/plan.js'));

if (isDirectRun) {
  const result = runCli(process.argv, process.cwd());
  if (result && typeof result.then === 'function') {
    result.then((code) => process.exit(code)).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  } else {
    process.exit(result);
  }
}
