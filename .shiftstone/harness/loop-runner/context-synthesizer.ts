import fs from 'node:fs';
import path from 'node:path';
import type { ContextSynthesizerOptions, SynthesizedContext } from './types.js';

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export interface ObservationTurn {
  turn: number;
  tool?: string;
  status?: string;
  observation: string;
  checkId?: string;
  ref?: string;
  masked?: boolean;
  rawChars?: number;
}

export interface MaskObservationsOptions {
  turnNumber?: number;
  keepLastN?: number;
  epochSize?: number;
  tokenCeiling?: number;
  freshContextReset?: boolean;
}

export interface MaskObservationsResult {
  turns: ObservationTurn[];
  triggered: boolean;
  reason: 'mid_epoch_append_only' | 'epoch_boundary' | 'token_ceiling' | 'fresh_context_reset';
  turnNumber: number;
  keepLastN: number;
  maskedCount: number;
  pinnedCount: number;
  tokensBefore: number;
  tokensAfter: number;
  reductionRatio: number;
}

const FAILING_STATUSES = new Set(['error', 'failed', 'fail']);
const PASSING_STATUSES = new Set(['passed', 'pass', 'ok', 'success']);

/**
 * Hybrid epoch-boundary observation masking (HR-1 D2):
 * Keeps mid-epoch turns strictly append-only (byte-identical) for KV-cache locality,
 * masks older observations at epoch boundaries or token ceiling into structured placeholders,
 * and pins failing tool/check traces inline until cleared by a later passing check.
 */
export function maskOldObservations(
  turns: ObservationTurn[],
  options: MaskObservationsOptions = {}
): MaskObservationsResult {
  const epochSize = Math.max(1, options.epochSize ?? 8);
  const keepLastN = Math.min(10, Math.max(6, options.keepLastN ?? 8));
  const tokenCeiling = options.tokenCeiling ?? 32000;
  const turnNumber = options.turnNumber ?? (turns.length > 0 ? turns[turns.length - 1].turn : 0);

  const tokensBefore = turns.reduce((sum, item) => sum + estimateTokens(item.observation ?? ''), 0);
  const isEpochBoundary = turnNumber > 0 && turnNumber % epochSize === 0;
  const overCeiling = tokensBefore > tokenCeiling;
  const isFreshReset = options.freshContextReset === true;

  if (!isEpochBoundary && !overCeiling && !isFreshReset) {
    return {
      turns: turns.map((item) => ({ ...item, masked: Boolean(item.masked) })),
      triggered: false,
      reason: 'mid_epoch_append_only',
      turnNumber,
      keepLastN,
      maskedCount: 0,
      pinnedCount: 0,
      tokensBefore,
      tokensAfter: tokensBefore,
      reductionRatio: 0,
    };
  }

  const reason: MaskObservationsResult['reason'] = isFreshReset
    ? 'fresh_context_reset'
    : overCeiling && !isEpochBoundary
      ? 'token_ceiling'
      : 'epoch_boundary';

  const maskCutoff = Math.max(0, turns.length - keepLastN);
  let maskedCount = 0;
  let pinnedCount = 0;

  const outTurns: ObservationTurn[] = turns.map((item, idx) => {
    if (idx >= maskCutoff) {
      return { ...item, masked: Boolean(item.masked) };
    }

    const obs = item.observation ?? '';
    if (item.masked || obs.startsWith('[Observation omitted —')) {
      return { ...item, masked: true };
    }

    const statusNorm = (item.status ?? 'ok').toLowerCase();
    const isFailing = FAILING_STATUSES.has(statusNorm);
    if (isFailing) {
      const checkId = item.checkId;
      const clearedLater =
        Boolean(checkId) &&
        turns.slice(idx + 1).some(
          (later) =>
            later.checkId === checkId &&
            PASSING_STATUSES.has((later.status ?? '').toLowerCase())
        );
      if (!clearedLater) {
        pinnedCount += 1;
        return { ...item, masked: false };
      }
    }

    const rawChars = item.rawChars ?? obs.length;
    const tool = item.tool ?? 'unknown';
    const status = item.status ?? 'ok';
    const ref = item.ref ?? 'inline';
    const placeholder = `[Observation omitted — turn ${item.turn} | tool=${tool} | status=${status} | raw_chars=${rawChars} | ref=${ref}]`;
    maskedCount += 1;

    return {
      ...item,
      observation: placeholder,
      masked: true,
      rawChars,
    };
  });

  const tokensAfter = outTurns.reduce((sum, item) => sum + estimateTokens(item.observation ?? ''), 0);
  const reductionRatio =
    tokensBefore > 0 ? Number(((tokensBefore - tokensAfter) / tokensBefore).toFixed(4)) : 0;

  return {
    turns: outTurns,
    triggered: true,
    reason,
    turnNumber,
    keepLastN,
    maskedCount,
    pinnedCount,
    tokensBefore,
    tokensAfter,
    reductionRatio,
  };
}

export function synthesizeWorkerContext(options: ContextSynthesizerOptions): SynthesizedContext {
  const maxTokens = options.maxTokens ?? 4500;
  const suite = options.suite;
  const phaseId = options.phaseId;
  const mode = options.mode || 'implement';
  const readTargets = options.readTargets || [];
  const acceptanceCriteria = options.acceptanceCriteria || [];
  const testScenarios = options.testScenarios || [];

  // Try loading base template from disk if not provided
  let template = options.customPromptTemplate;
  if (!template) {
    const templatePath = path.resolve(
      process.cwd(),
      '.agents/skills/ss-execute-plan/resources/implementer-prompt.md'
    );
    if (fs.existsSync(templatePath)) {
      template = fs.readFileSync(templatePath, 'utf8');
    }
  }

  const sections: string[] = [];

  if (template) {
    sections.push(template.trim());
  } else {
    sections.push('# Implementer Subagent Prompt (Unit Execution)');
    sections.push(
      'You are the **Implementer Subagent** executing a single Plan Unit in the ShiftStone AI-Native Workspace.'
    );
  }

  sections.push(`\n## Active Assignment: Phase ${phaseId}`);
  sections.push(`- **Plan Suite:** \`${suite}\``);
  sections.push(`- **Target Phase:** \`${phaseId}\``);
  sections.push(`- **Execution Mode:** \`${mode}\``);

  if (readTargets.length > 0) {
    sections.push('\n### Bounded readTargets (Context Ceiling <= 4,500 tokens)');
    for (const target of readTargets) {
      sections.push(`- \`${target}\``);
    }
  }

  if (acceptanceCriteria.length > 0) {
    sections.push('\n### Target Acceptance Criteria');
    for (const ac of acceptanceCriteria) {
      sections.push(`- \`${ac}\``);
    }
  }

  if (testScenarios.length > 0) {
    sections.push('\n### Active Test Scenarios');
    for (const ts of testScenarios) {
      sections.push(`- \`${ts}\``);
    }
  }

  sections.push(`\n### Required Execution Commands`);
  sections.push(`1. \`node .shiftstone/scripts/plan.js resume ${suite} --phase ${phaseId}\``);
  sections.push(`2. \`node .shiftstone/scripts/plan.js begin ${suite} --phase ${phaseId}\``);
  sections.push(`3. Red-First TDD: Author test, observe failure, implement minimal code.`);
  sections.push(`4. \`node .shiftstone/scripts/plan.js verify ${suite} --phase ${phaseId}\``);
  sections.push(`5. \`node .shiftstone/scripts/plan.js close ${suite} --phase ${phaseId}\``);

  const fullPrompt = sections.join('\n');
  const tokenEstimate = estimateTokens(fullPrompt);

  if (tokenEstimate > maxTokens) {
    throw new Error(
      `CONTEXT_LIMIT_EXCEEDED: Synthesized worker prompt estimate (${tokenEstimate} tokens) exceeds maximum allowance of ${maxTokens} tokens`
    );
  }

  return {
    prompt: fullPrompt,
    tokenEstimate,
    readTargets: [...readTargets],
    acceptanceCriteria: [...acceptanceCriteria],
    testScenarios: [...testScenarios],
  };
}
