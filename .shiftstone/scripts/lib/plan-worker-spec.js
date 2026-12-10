import fs from 'node:fs';
import path from 'node:path';
import { normalizeSuite, resolveRepoPath } from './plan-schema.js';
import { validatePlan } from './plan-graph.js';
import { budgetReadTargets, filterHoldoutPaths, loadHandoffs, resumePhase } from './plan-resume.js';
import { renderPlanProgressTable } from './plan-progress.js';
import { sha256 } from './plan-source.js';
import { loadModelRouting, resolveSubagentModel } from '../../context/model-routing.ts';

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Lexicographically sorted static tool/execution rules for Tier 1 KV-cache prefix stability.
 * Contains zero timestamps, UUIDs, runIds, or phase-specific identifiers.
 */
const STATIC_TOOL_RULES = [
  'Modify ONLY declared approved target files.',
  'Never skip, weaken, or comment out existing test assertions.',
  'Prefer targeted unit tests over full-repo sweeps during Red/Green turns.',
  'Use git grep or Get-ChildItem instead of POSIX-only globs on Windows.',
  'Write all changes directly to disk; never leave TODO/TBD placeholders.',
].sort((a, b) => a.localeCompare(b));

/**
 * Extracts acceptance criteria lines (AC-*) and test scenarios (TS-*) from contract content.
 */
export function extractCriteriaAndTests(content) {
  const criteria = [];
  const tests = [];
  if (!content) return { criteria, tests };

  const lines = content.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (/\bAC-U\d+-\d+\b/.test(trimmed)) {
      criteria.push(trimmed.replace(/^[-*]\s*/, ''));
    } else if (/\bTS-U\d+-\d+\b/.test(trimmed)) {
      tests.push(trimmed.replace(/^[-*]\s*/, ''));
    }
  }

  return { criteria, tests };
}

function inferTaskClassFromPhase(phase, contractContent) {
  if (phase.riskTier === 'low') {
    const slug = String(phase.contract || '').toLowerCase();
    if (slug.includes('handoff') || slug.includes('summary')) return 'handoff_summary';
    return 'documentation';
  }
  const riskMatch = String(contractContent || '').match(/\*\*Risk Tier:\*\*\s*`?(low|standard|high)`?/i);
  if (riskMatch && riskMatch[1].toLowerCase() === 'low') {
    return 'documentation';
  }
  return undefined;
}

function resolveApprovalReference(root, phase) {
  const approvalsDir = path.resolve(root, '.shiftstone', 'governance', 'approvals');
  if (!fs.existsSync(approvalsDir)) return null;
  try {
    const approvalFiles = fs.readdirSync(approvalsDir).filter((f) => f.endsWith('.json')).sort();
    for (const f of approvalFiles) {
      const full = path.join(approvalsDir, f);
      const data = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (data.status === 'active' || data.status === 'approved') {
        const covers = (phase.sourcePaths || []).some((sp) => {
          const norm = sp.replace(/\\/g, '/').replace(/^\.\//, '');
          return data.scopePaths?.some((p) => p === '**' || p === '.' || norm === p || norm.startsWith(`${p}/`));
        });
        if (covers) {
          return { approvalId: data.approvalId, actionClass: data.actionClass };
        }
      }
    }
  } catch (_) {}
  return null;
}

function readProgressTailSnippet(root, suite, maxChars = 480) {
  try {
    const full = resolveRepoPath(root, `${suite}/output/progress.md`, { mustExist: false });
    if (!fs.existsSync(full)) return '';
    const raw = fs.readFileSync(full, 'utf8').trim();
    if (!raw) return '';
    if (raw.length <= maxChars) return raw;
    return raw.slice(raw.length - maxChars);
  } catch (_) {
    return '';
  }
}

function buildTier1StaticPrefix(root, customTemplate) {
  let template = customTemplate;
  if (!template) {
    const templatePath = path.resolve(
      root,
      '.agents/skills/ss-execute-plan/resources/implementer-prompt.md'
    );
    if (fs.existsSync(templatePath)) {
      const raw = fs.readFileSync(templatePath, 'utf8').trim();
      // Keep Tier 1 compact (<= ~450 tok) so total wrapper stays within HR-1 D4 <= 1,100 tok
      if (raw.length <= 1600) {
        template = raw;
      }
    }
  }

  const base = template
    ? template.trim()
    : [
        '# Implementer Subagent Prompt (Unit Execution)',
        'You are the **Implementer Subagent** executing a single Plan Unit in the ShiftStone AI-Native Workspace.',
        'Follow the Lifecycle CLI Protocol strictly: `resume` -> `agent-preflight` -> `begin` -> Red-First TDD -> `verify` -> hand off to Governor.',
      ].join('\n');

  const rulesBlock = [
    '## Static Execution & Tool Rules',
    ...STATIC_TOOL_RULES.map((rule) => `- ${rule}`),
  ].join('\n');

  return `${base}\n\n${rulesBlock}`;
}

function buildTier2SemiStaticBlock({
  normSuite,
  phaseId,
  phase,
  approvalRef,
  readTargets,
}) {
  const lines = [
    `## Active Assignment: Phase ${phaseId}`,
    `- **Plan Suite:** \`${normSuite}\``,
    `- **Target Phase:** \`${phaseId}\``,
  ];

  const { allowed: safeSourcePaths } = filterHoldoutPaths(phase.sourcePaths || []);
  if (safeSourcePaths.length > 0) {
    lines.push('\n### Approved Target Files');
    for (const p of [...safeSourcePaths].sort()) {
      lines.push(`- \`${p}\``);
    }
  }

  if (approvalRef) {
    lines.push('\n### Active Governance Approval Reference');
    lines.push(`- Approval ID: \`${approvalRef.approvalId}\` (${approvalRef.actionClass})`);
    lines.push(`  Include in output facts JSON under \`approvalRefs\` if modifying protected paths.`);
  }

  if (readTargets.length > 0) {
    lines.push('\n### Bounded readTargets (Context Ceiling <= 4,500 tokens)');
    for (const target of readTargets) {
      lines.push(`- \`${target}\``);
    }
  }

  lines.push('\n### Required Execution Commands');
  lines.push(`1. \`node .shiftstone/scripts/plan.js resume ${normSuite} --phase ${phaseId}\``);
  lines.push(`2. \`node .shiftstone/scripts/agent-preflight.js --suite ${normSuite} --phase ${phaseId}\``);
  lines.push(`3. \`node .shiftstone/scripts/plan.js begin ${normSuite} --phase ${phaseId}\``);
  lines.push(`4. Red-First TDD -> \`node .shiftstone/scripts/plan.js verify ${normSuite} --phase ${phaseId}\``);

  return lines.join('\n');
}

function compactIdOrLine(line, maxLen = 64) {
  const clean = String(line || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function buildTier3VolatileTail({
  mode,
  failedChecks,
  criteria,
  tests,
  progressTail,
}) {
  const lines = [
    '### Execution Context & Tail Recitation',
    `- **Execution Mode:** \`${mode || 'implement'}\``,
  ];

  if (mode === 'remediate' && failedChecks.length > 0) {
    lines.push(`- **Failing Checks to Remediate:** ${failedChecks.map((id) => `\`${id}\``).join(', ')}`);
  }

  if (criteria.length > 0) {
    lines.push('\n### Target Acceptance Criteria');
    if (criteria.length > 4) {
      const ids = criteria.map((c) => (c.match(/\bAC-U\d+-\d+\b/)?.[0] || compactIdOrLine(c, 40)));
      lines.push(`- ${ids.join(', ')} (see phase contract for full wording)`);
    } else {
      for (const ac of criteria) {
        lines.push(`- ${compactIdOrLine(ac)}`);
      }
    }
  }

  if (tests.length > 0) {
    lines.push('\n### Active Test Scenarios');
    if (tests.length > 4) {
      const ids = tests.map((t) => (t.match(/\bTS-U\d+-\d+\b/)?.[0] || compactIdOrLine(t, 40)));
      lines.push(`- ${ids.join(', ')} (see phase contract for full scenarios)`);
    } else {
      for (const ts of tests) {
        lines.push(`- ${compactIdOrLine(ts)}`);
      }
    }
  }

  if (progressTail) {
    lines.push('\n### Recent Progress Recitation');
    lines.push(progressTail);
  }

  return lines.join('\n');
}

/**
 * Generates an immutable, KV-cache-ordered, content-budgeted SubagentInvocationSpec for an Ephemeral Worker.
 */
export function generateWorkerSpec(root, suite, phaseId, options = {}) {
  const normSuite = normalizeSuite(root, suite);
  const maxTokens = options.maxTokens ?? 4500;

  // 1. Resume phase to evaluate readiness, turnMode, and initial budgeted readTargets
  const resumeResult = resumePhase(root, normSuite, phaseId, options);
  if (resumeResult.exitCode !== 0) {
    const primaryDiag =
      resumeResult.diagnostics?.find((d) => d.code === 'INTAKE_BUDGET_EXCEEDED') ||
      resumeResult.diagnostics?.[0];
    return {
      success: false,
      exitCode: resumeResult.exitCode || 1,
      code: primaryDiag?.code,
      diagnostics: resumeResult.diagnostics,
      error: primaryDiag?.message || `Prerequisites not ready for phase ${phaseId}`,
    };
  }

  // 2. Validate plan and locate target phase
  const plan = validatePlan(root, normSuite);
  if (plan.status !== 'valid') {
    return {
      success: false,
      exitCode: 1,
      error: `Invalid plan suite: ${plan.diagnostics.map((d) => d.message).join('; ')}`,
    };
  }

  const phase = (plan.manifest?.phases || []).find((p) => p.phaseId === phaseId);
  if (!phase) {
    return {
      success: false,
      exitCode: 1,
      error: `Phase ${phaseId} not found in manifest`,
    };
  }

  // 3. Extract Acceptance Criteria and Test Scenarios
  let criteria = [];
  let tests = [];
  let contractContent = '';

  if (phase.contract) {
    try {
      const contractFull = resolveRepoPath(root, phase.contract, { mustExist: false });
      if (fs.existsSync(contractFull)) {
        contractContent = fs.readFileSync(contractFull, 'utf8');
        const extracted = extractCriteriaAndTests(contractContent);
        criteria = extracted.criteria;
        tests = extracted.tests;
      }
    } catch (_) {}
  }

  if (criteria.length === 0) {
    criteria = (phase.checks || []).flatMap((c) => c.acceptanceIds || []).map((id) => `\`${id}\``);
  }

  // 4. Construct 3-tier KV-cache-stable prompt and align disk intake budget
  const tier1 = buildTier1StaticPrefix(root, options.customPromptTemplate);
  const tier1Sha256 = sha256(Buffer.from(tier1, 'utf8'));
  const approvalRef = resolveApprovalReference(root, phase);

  let failedChecks = [];
  if (resumeResult.mode === 'remediate') {
    const { handoffs } = loadHandoffs(root, plan);
    const phaseHandoff = handoffs.get(phase.phaseId);
    failedChecks = (phaseHandoff?.checks || [])
      .filter((ch) => ch.result === 'failed')
      .map((ch) => ch.checkId);
  }

  const progressTail = readProgressTailSnippet(root, normSuite);
  const tier3 = buildTier3VolatileTail({
    mode: resumeResult.mode || 'implement',
    failedChecks,
    criteria,
    tests,
    progressTail,
  });

  const { allowed: safeSourcePaths, blocked: specBlockedSource } = filterHoldoutPaths([
    ...(phase.sourcePaths || []),
    ...(phase.newSourcePaths || []),
  ]);
  const blockedHoldouts = Array.from(
    new Set([...(resumeResult.blockedHoldouts || []), ...(plan.blockedHoldouts || []), ...specBlockedSource])
  );
  const holdoutDiagnostics = (resumeResult.diagnostics || []).filter((d) => d.code === 'HOLDOUT_LEAK_BLOCKED');

  const sanitizedPhase = {
    ...phase,
    sourcePaths: filterHoldoutPaths(phase.sourcePaths || []).allowed,
    ...(Array.isArray(phase.newSourcePaths)
      ? { newSourcePaths: filterHoldoutPaths(phase.newSourcePaths).allowed }
      : {}),
  };

  let readTargets = filterHoldoutPaths(resumeResult.readTargets || []).allowed;
  let tier2 = buildTier2SemiStaticBlock({
    normSuite,
    phaseId,
    phase: sanitizedPhase,
    approvalRef,
    readTargets,
  });
  let prompt = [tier1, tier2, tier3].join('\n\n');
  let promptWrapperTokens = estimateTokens(prompt);

  // Re-evaluate true disk intake budget with exact synthesized wrapper token count
  let intakeBudget = budgetReadTargets(root, resumeResult.rawReadTargets || readTargets, promptWrapperTokens, {
    maxTotal: maxTokens,
  });

  if (intakeBudget.targets.join('|') !== readTargets.join('|')) {
    readTargets = intakeBudget.targets;
    tier2 = buildTier2SemiStaticBlock({
      normSuite,
      phaseId,
      phase: sanitizedPhase,
      approvalRef,
      readTargets,
    });
    prompt = [tier1, tier2, tier3].join('\n\n');
    promptWrapperTokens = estimateTokens(prompt);
    intakeBudget = budgetReadTargets(root, resumeResult.rawReadTargets || readTargets, promptWrapperTokens, {
      maxTotal: maxTokens,
    });
  }

  if (promptWrapperTokens > maxTokens || intakeBudget.exceeded) {
    const errMsg =
      intakeBudget.diagnostics?.[0]?.message ||
      `INTAKE_BUDGET_EXCEEDED: Synthesized worker intake (${intakeBudget.totalIntakeTokens} tokens) exceeds maximum allowance of ${maxTokens} tokens`;
    return {
      success: false,
      exitCode: 1,
      code: 'INTAKE_BUDGET_EXCEEDED',
      error: errMsg,
      totalIntakeTokens: intakeBudget.totalIntakeTokens,
      promptWrapperTokens,
      readTargetDiskTokens: intakeBudget.readTargetDiskTokens,
    };
  }

  // 5. Resolve model dynamically via model-routing.yaml
  const rootRoutingFile = path.join(root, '.shiftstone', 'context', 'model-routing.yaml');
  const routing = fs.existsSync(rootRoutingFile)
    ? loadModelRouting(rootRoutingFile)
    : loadModelRouting();

  const inferredTaskClass = options.taskClass ?? inferTaskClassFromPhase(phase, contractContent);
  const modelResolution = resolveSubagentModel(routing, {
    explicitModel: options.model,
    modelTier: options.modelTier ?? phase.modelTier,
    task_class: inferredTaskClass,
    loop: options.loop,
    riskTier: phase.riskTier,
  });

  const expectedTurns = options.expectedTurns ?? Math.max(2, (phase.unitIds || []).length || 2);
  const cacheHints = {
    enableEphemeralCacheControl: expectedTurns >= 2,
    expectedTurns,
    tier1PrefixSha256: tier1Sha256,
  };

  const spec = {
    TypeName: 'self',
    Role: `Ephemeral Plan Worker [${phaseId}]`,
    Prompt: prompt,
    Workspace: options.worktree ? 'branch' : 'inherit',
    Model: modelResolution.model,
    cacheHints,
  };

  const progressDashboard = renderPlanProgressTable(root, normSuite, {
    activePhase: phaseId,
    worker: spec.Role,
  });

  return {
    success: true,
    exitCode: 0,
    suiteId: plan.manifest?.suiteId || normSuite,
    phaseId,
    mode: resumeResult.mode,
    tokenEstimate: promptWrapperTokens,
    promptWrapperTokens,
    readTargetDiskTokens: intakeBudget.readTargetDiskTokens,
    totalIntakeTokens: intakeBudget.totalIntakeTokens,
    intakeBudget,
    blockedHoldouts,
    diagnostics: holdoutDiagnostics,
    approvedTargetFiles: safeSourcePaths,
    modelResolution,
    cacheHints,
    promptTiers: {
      tier1,
      tier2,
      tier3,
      tier1Sha256,
    },
    spec,
    progressDashboard,
  };
}
