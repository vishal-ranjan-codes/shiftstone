#!/usr/bin/env node
/**
 * Static-context budget reporter (amendment B9 & HR-1 Layer 0+1 diet) — the /ss-lesson pre-append
 * check and CI gate. Counts always-loaded static context (AGENTS.md + one IDE shim +
 * .shiftstone/static-rules activation:always files) against static_max_lines (200), AND
 * enforces HR-1 Minimal Effective Context ceilings:
 *   - AGENTS.md <= 60 lines and <= 650 tokens
 *   - .shiftstone/static-rules/ <= 4 files totaling <= 1,400 tokens
 *   - Combined Layer 0 + Layer 1 <= 2,050 tokens
 *
 *   node .shiftstone/scripts/check-rule-budget.js           report + near-budget warning
 *   node .shiftstone/scripts/check-rule-budget.js --strict  exit 1 when over budget
 *   node .shiftstone/scripts/check-rule-budget.js --ci      CI gate: lines + Layer 0+1 tokens <= 2,050
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lineCount } from './check-md-duplication.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WARN_RATIO = 0.9;

export const LAYER01_CEILINGS = {
  AGENTS_MAX_LINES: 60,
  AGENTS_MAX_TOKENS: 650,
  STATIC_RULE_MAX_FILES: 4,
  STATIC_RULES_MAX_TOKENS: 1400,
  COMBINED_MAX_TOKENS: 2050,
};

function estimateTokens(content) {
  return content.length === 0 ? 0 : Math.ceil(Buffer.byteLength(content, 'utf8') / 4);
}

/** @returns {{files: Record<string, number>, tokens: Record<string, number>, per_ide: Record<string, number>, total: number, cap: number, ratio: number, level: 'ok'|'warn'|'over', agentsLines: number, agentsTokens: number, staticRuleFiles: number, staticRulesTokens: number, combinedTokens: number, tokenCap: number, agentsTokenCap: number, staticRulesTokenCap: number, staticRuleMaxFiles: number, agentsLineCap: number, tokenViolations: string[]}} */
export function report(root = ROOT) {
  const budget = JSON.parse(readFileSync(path.join(root, '.shiftstone', 'context', 'token-budget.json'), 'utf8'));
  const files = {};
  const tokens = {};
  const shims = {};

  const agents = path.join(root, 'AGENTS.md');
  const agentsRaw = existsSync(agents) ? readFileSync(agents, 'utf8') : '';
  const agentsLines = existsSync(agents) ? lineCount(agentsRaw) : 0;
  const agentsTokens = estimateTokens(agentsRaw);
  if (existsSync(agents)) {
    files['AGENTS.md'] = agentsLines;
    tokens['AGENTS.md'] = agentsTokens;
  }

  for (const shim of Object.keys(budget.shim_max_lines ?? {})) {
    if (shim === 'AGENTS.md') continue;
    const abs = path.join(root, shim);
    if (existsSync(abs)) {
      files[shim] = lineCount(readFileSync(abs, 'utf8'));
      shims[shim] = files[shim];
    }
  }

  let ruleLines = 0;
  let staticRuleFiles = 0;
  let staticRulesTokens = 0;
  const rulesDir = path.join(root, '.shiftstone', 'static-rules');
  if (existsSync(rulesDir)) {
    for (const name of readdirSync(rulesDir).sort()) {
      if (!name.endsWith('.md')) continue;
      staticRuleFiles += 1;
      const content = readFileSync(path.join(rulesDir, name), 'utf8');
      const relPath = `.shiftstone/static-rules/${name}`;
      const tok = estimateTokens(content);
      tokens[relPath] = tok;
      staticRulesTokens += tok;
      if (/^---[\s\S]*?activation:\s*always[\s\S]*?---/.test(content)) {
        files[relPath] = lineCount(content);
        ruleLines += files[relPath];
      }
    }
  }

  // The cap is PER IDE: AGENTS.md + that IDE's shim + the always-on rules
  // (same math as check-md-duplication.js). The governing total is the worst IDE.
  const perIde = Object.fromEntries(
    Object.entries(shims).map(([shim, lines]) => [shim, agentsLines + lines + ruleLines]),
  );
  const total = Math.max(agentsLines + ruleLines, ...Object.values(perIde));
  const cap = budget.static_max_lines;
  const ratio = cap > 0 ? total / cap : 1;
  const level = total > cap ? 'over' : ratio >= WARN_RATIO ? 'warn' : 'ok';

  const combinedTokens = agentsTokens + staticRulesTokens;
  const tokenViolations = [];
  if (agentsLines > LAYER01_CEILINGS.AGENTS_MAX_LINES) {
    tokenViolations.push(`AGENTS.md (${agentsLines} lines) exceeds ${LAYER01_CEILINGS.AGENTS_MAX_LINES}-line ceiling`);
  }
  if (agentsTokens > LAYER01_CEILINGS.AGENTS_MAX_TOKENS) {
    tokenViolations.push(`AGENTS.md (${agentsTokens} tok) exceeds ${LAYER01_CEILINGS.AGENTS_MAX_TOKENS}-token ceiling`);
  }
  if (staticRuleFiles > LAYER01_CEILINGS.STATIC_RULE_MAX_FILES) {
    tokenViolations.push(`.shiftstone/static-rules/ has ${staticRuleFiles} files (max ${LAYER01_CEILINGS.STATIC_RULE_MAX_FILES})`);
  }
  if (staticRulesTokens > LAYER01_CEILINGS.STATIC_RULES_MAX_TOKENS) {
    tokenViolations.push(`.shiftstone/static-rules/ (${staticRulesTokens} tok) exceeds ${LAYER01_CEILINGS.STATIC_RULES_MAX_TOKENS}-token ceiling`);
  }
  if (combinedTokens > LAYER01_CEILINGS.COMBINED_MAX_TOKENS) {
    tokenViolations.push(`combined Layer 0+1 (${combinedTokens} tok) exceeds ${LAYER01_CEILINGS.COMBINED_MAX_TOKENS}-token ceiling`);
  }

  return {
    files,
    tokens,
    per_ide: perIde,
    total,
    cap,
    ratio,
    level,
    agentsLines,
    agentsTokens,
    staticRuleFiles,
    staticRulesTokens,
    combinedTokens,
    tokenCap: LAYER01_CEILINGS.COMBINED_MAX_TOKENS,
    agentsTokenCap: LAYER01_CEILINGS.AGENTS_MAX_TOKENS,
    staticRulesTokenCap: LAYER01_CEILINGS.STATIC_RULES_MAX_TOKENS,
    staticRuleMaxFiles: LAYER01_CEILINGS.STATIC_RULE_MAX_FILES,
    agentsLineCap: LAYER01_CEILINGS.AGENTS_MAX_LINES,
    tokenViolations,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const strict = process.argv.includes('--strict');
  const ci = process.argv.includes('--ci');
  const result = report();
  for (const [file, count] of Object.entries(result.files)) {
    const tokStr = result.tokens[file] != null ? ` (${String(result.tokens[file]).padStart(4)} tok)` : '';
    console.log(`  ${String(count).padStart(4)} lines${tokStr}  ${file}`);
  }
  const percent = Math.round(result.ratio * 100);
  console.log(`static budget: ${result.total}/${result.cap} lines (${percent}%)`);
  console.log(
    `layer 0+1 tokens: ${result.combinedTokens}/${result.tokenCap} tok ` +
      `(AGENTS.md ${result.agentsTokens}/${result.agentsTokenCap} tok, ${result.agentsLines}/${result.agentsLineCap} lines; ` +
      `static-rules/ ${result.staticRuleFiles}/${result.staticRuleMaxFiles} files, ${result.staticRulesTokens}/${result.staticRulesTokenCap} tok)`,
  );
  if (result.level === 'over') {
    console.warn(`WARN: static context is OVER budget — trim or merge a rule before appending (/lesson refuses to append)`);
  } else if (result.level === 'warn') {
    console.warn(
      `WARN: static context is at ${percent}% of the ${result.cap}-line budget — ` +
        'a new /lesson rule requires merging or compressing an existing one first',
    );
  }
  if (ci) {
    if (result.level === 'over') {
      console.error(`FAIL: static context (${result.total} lines) exceeds ${result.cap}-line budget`);
      process.exit(1);
    }
    if (result.tokenViolations.length > 0) {
      for (const v of result.tokenViolations) {
        console.error(`FAIL: ${v}`);
      }
      process.exit(1);
    }
    console.log(
      `ok — always-on static context is within ${result.cap}-line budget (${result.total}/${result.cap}) ` +
        `and ${result.tokenCap}-token Layer 0+1 ceiling (${result.combinedTokens}/${result.tokenCap} tok)`,
    );
    process.exit(0);
  }
  if (strict && (result.level === 'over' || result.tokenViolations.length > 0)) process.exit(1);
}
