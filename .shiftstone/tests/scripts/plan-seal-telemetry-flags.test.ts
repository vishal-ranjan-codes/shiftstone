import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../../scripts/plan.js';
import { validateTelemetryLog } from '../../scripts/record-telemetry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeRel(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function contract(title: string, unitId: string, target: string, dependsOn: string): string {
  return `---
type: plan
title: ${title}
status: planned
timestamp: 2026-12-09T00:00:00.000Z
---

# ${title}

${dependsOn ? `**Depends On:** ${dependsOn}\n\n` : ''}### Unit ${unitId} — Update ${target}
- **Layer:** docs
- **Depends On:** []
- **Requirement IDs:** ["REQ-${unitId}"]
- **Target Files:**
  - \`docs/${target}.md\`
- **Implementation Mechanics:**
  1. Update \`docs/${target}.md\`.
- **Acceptance Criteria:**
  - \`AC-${unitId}-01\` (\`REQ-${unitId}\`): ${target} updated.
- **Test Scenarios:**
  - \`TS-${unitId}-01\` (\`L1\`): Runs \`node --version\`.
- **Verification Command:** \`node --version\`
`;
}

function createTier2Root(prefix: string): string {
  const root = makeTempDir(prefix);
  writeRel(root, 'docs/intro.md', '# Intro\n');
  writeRel(root, 'docs/outro.md', '# Outro\n');
  writeRel(root, 'docs/plans/telemetry-suite/README.md', '# Telemetry Suite\n');
  writeRel(root, 'docs/plans/telemetry-suite/phase-1-intro.md', contract('Phase 1 — Intro', 'U1', 'intro', ''));
  writeRel(root, 'docs/plans/telemetry-suite/phase-2-outro.md', contract('Phase 2 — Outro', 'U2', 'outro', 'P1'));
  expect(runCli(['node', 'plan.js', 'scaffold-manifest', 'docs/plans/telemetry-suite', '--write'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'start', 'docs/plans/telemetry-suite', '--phase', 'P1'], root)).toBe(0);
  expect(runCli(['node', 'plan.js', 'verify', 'docs/plans/telemetry-suite', '--phase', 'P1'], root)).toBe(0);
  return root;
}

function readRunRows(root: string): any[] {
  const runsPath = path.join(root, '.shiftstone', 'observability', 'runs', 'plan-runs.jsonl');
  return fs
    .readFileSync(runsPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Unit 4 — seal/next CAC telemetry flags (G2)', () => {
  it('TS-U4-01 (L1): next --close and seal persist host-reported token, cost, and cache counters', () => {
    const root = createTier2Root('shiftstone-seal-cac-');
    const suite = 'docs/plans/telemetry-suite';

    expect(
      runCli(
        [
          'node', 'plan.js', 'next', suite, '--close', 'P1', '--start', 'P2',
          '--tokens', '12345', '--cost', '0.42',
          '--cache-read', '9000', '--cache-write', '800', '--kv-cache-hit-rate', '0.64',
        ],
        root,
      ),
    ).toBe(0);
    expect(runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P2'], root)).toBe(0);
    expect(
      runCli(
        [
          'node', 'plan.js', 'seal', suite, '--phase', 'P2',
          '--tokens', '777', '--cost', '0.03',
          '--cache-read', '500', '--cache-write', '27', '--kv-cache-hit-rate', '0.95',
        ],
        root,
      ),
    ).toBe(0);

    const rows = readRunRows(root);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      phaseId: 'P1',
      totalTokens: 12345,
      costUsd: 0.42,
      cache_read_tokens: 9000,
      cache_write_tokens: 800,
      kv_cache_hit_rate: 0.64,
    });
    expect(rows[1]).toMatchObject({
      phaseId: 'P2',
      totalTokens: 777,
      costUsd: 0.03,
      cache_read_tokens: 500,
      cache_write_tokens: 27,
      kv_cache_hit_rate: 0.95,
    });

    const logCheck = validateTelemetryLog(path.join(root, '.shiftstone', 'observability', 'runs', 'plan-runs.jsonl'));
    expect(logCheck.ok).toBe(true);
    expect(logCheck.validLines).toBe(2);
  });

  it('TS-U4-02 (L1): flagless seal still succeeds and omits unknown cache counters instead of inventing them', () => {
    const root = createTier2Root('shiftstone-seal-plain-');
    const suite = 'docs/plans/telemetry-suite';

    expect(runCli(['node', 'plan.js', 'next', suite, '--close', 'P1', '--start', 'P2'], root)).toBe(0);
    expect(runCli(['node', 'plan.js', 'verify', suite, '--phase', 'P2'], root)).toBe(0);
    expect(runCli(['node', 'plan.js', 'seal', suite, '--phase', 'P2'], root)).toBe(0);

    const rows = readRunRows(root);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.totalTokens).toBe(0);
      expect(row).not.toHaveProperty('kv_cache_hit_rate');
      expect(row).not.toHaveProperty('cache_read_tokens');
    }
    expect(validateTelemetryLog(path.join(root, '.shiftstone', 'observability', 'runs', 'plan-runs.jsonl')).ok).toBe(true);
  });
});
