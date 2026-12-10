#!/usr/bin/env node
/**
 * /status loop-health dashboard (task 5.4) — prints the CAC + first-pass +
 * token-burn + terminal-histogram + oversight report from runs.jsonl.
 *
 *   node .shiftstone/scripts/status-dashboard.js [root]
 *
 * The rendering lives in .shiftstone/observability/cac-aggregator.ts; this launcher
 * exists so markdown workflows can invoke it directly.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDashboard } from '../observability/cac-aggregator.ts';

export { buildDashboard };

export async function runStatusDashboard(rootArg) {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const root = rootArg ? path.resolve(rootArg) : defaultRoot;
  return buildDashboard(root);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  console.log(await runStatusDashboard(process.argv[2]));
}
