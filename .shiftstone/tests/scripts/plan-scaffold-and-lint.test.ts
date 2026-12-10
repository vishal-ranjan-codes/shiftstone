import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import { validatePlan } from '../../scripts/lib/plan-graph.js';
import { scaffoldManifest } from '../../scripts/lib/plan-scaffold.js';
import { lintPlanSuite } from '../../scripts/lib/plan-lint.js';
import { validatePlanUnits } from '../../scripts/validate-plan-units.js';
import { validateStageContractContent } from '../../scripts/validate-stage-contracts.js';
import { runCli } from '../../scripts/plan.js';

const SHIFTSTONE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO_ROOT = path.resolve(SHIFTSTONE_ROOT, '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFileRel(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function readJson(relFromShiftstone: string): any {
  return JSON.parse(fs.readFileSync(path.join(SHIFTSTONE_ROOT, relFromShiftstone), 'utf8'));
}

function createAjv() {
  const AjvCtor = ((Ajv2020 as unknown as { default?: typeof Ajv2020 }).default ?? Ajv2020) as unknown as new (
    opts: Record<string, unknown>,
  ) => {
    addFormat: (name: string, fn: (v: string) => boolean) => void;
    compile: (schema: unknown) => { (data: unknown): boolean; errors?: unknown[] | null };
  };
  const ajv = new AjvCtor({ strict: true, strictRequired: false, allowUnionTypes: true, allErrors: true });
  ajv.addFormat('date-time', (value: string) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
  });
  return ajv;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Unit U1 — Backwards-Compatible Governance Schema Upgrades (REQ-01)', () => {
  it('TS-U1-01 (L1): validates existing docs/plans/*/plan-manifest.json suites and risk-tiered fixtures', () => {
    const schema = readJson('governance/schemas/plan-manifest-v1.schema.json');
    const ajv = createAjv();
    const validate = ajv.compile(schema);

    const plansDir = path.join(REPO_ROOT, 'docs', 'plans');
    const manifestFiles = fs
      .readdirSync(plansDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(plansDir, d.name, 'plan-manifest.json'))
      .filter((p) => fs.existsSync(p));

    // A Day-0 starter workspace ships docs/plans with no manifested suites, so the live scan
    // cannot be the floor for coverage. The engine fixture below is always present and is what
    // guarantees the schema is exercised; the loop still certifies every real suite in the lab.
    const baseManifest = readJson('tests/fixtures/planning/manifest-valid.json');
    expect(validate(baseManifest), `Fixture manifest-valid.json failed: ${JSON.stringify(validate.errors)}`).toBe(true);
    for (const mf of manifestFiles) {
      const data = JSON.parse(fs.readFileSync(mf, 'utf8'));
      const ok = validate(data);
      expect(ok, `Manifest ${mf} failed: ${JSON.stringify(validate.errors)}`).toBe(true);
    }

    const riskTiered = structuredClone(baseManifest);
    riskTiered.tier = 2;
    riskTiered.triageSummary = {
      tier: 2,
      reasons: ['units >= 9'],
      softCount: 1,
      hardTriggers: ['units >= 9'],
      recommendedExecution: 'sequential-shift-change',
    };
    riskTiered.phases[0].riskTier = 'high';
    riskTiered.phases[0].tddMode = 'strict';
    riskTiered.phases[0].reviewPolicy = 'frontier-disjoint';
    riskTiered.phases[0].modelTier = 'frontier';
    riskTiered.phases[0].parallelChecks = true;
    expect(validate(riskTiered), JSON.stringify(validate.errors)).toBe(true);

    const invalidReview = structuredClone(riskTiered);
    invalidReview.phases[0].reviewPolicy = 'rubber-stamp';
    expect(validate(invalidReview)).toBe(false);
  });

  it('TS-U1-02 (L1): plan-unit-v1, stage-contract, and telemetry schemas accept new fields and reject invalid enums', () => {
    const ajv = createAjv();

    const unitSchema = readJson('governance/schemas/plan-unit-v1.schema.json');
    const validateUnit = ajv.compile(unitSchema);
    const validAppUnit = {
      schemaVersion: 'plan-unit/v1',
      unitId: 'U1',
      phaseId: 'P1a',
      title: 'Implement Supabase RLS and Checkout UI',
      layer: 'frontend',
      status: 'planned',
      dependsOn: [],
      requirementIds: ['FR-01', 'BUG-101', 'FEAT-12'],
      targetFiles: ['src/components/Checkout.tsx'],
      acceptanceCriteria: [
        {
          id: 'AC-U1-01',
          requirementId: 'FR-01',
          criterion: 'Checkout component submits validated form payload.',
        },
      ],
      testScenarios: [
        {
          scenarioId: 'TS-U1-01',
          level: 'L1',
          description: 'Verifies checkout form submission',
          assertion: 'Calls checkout action once',
        },
      ],
      verificationCommand: 'pnpm test',
      confidenceScore: 0.95,
      riskTier: 'high',
      tddMode: 'strict',
    };
    expect(validateUnit(validAppUnit), JSON.stringify(validateUnit.errors)).toBe(true);
    expect(validateUnit({ ...validAppUnit, layer: 'alien-layer' })).toBe(false);

    const scSchema = readJson('governance/schemas/stage-contract.schema.json');
    const validateSc = ajv.compile(scSchema);
    const validSc = {
      schemaVersion: 'stage-contract/v1',
      type: 'stage-contract',
      stageId: 'STAGE-01-checkout',
      planId: 'checkout-polish',
      title: 'Checkout Form Polish',
      status: 'planned',
      undeclaredInputPolicy: 'read-only-discovery',
      inputs: [{ path: 'src/App.tsx', role: 'source-code', requiredStatus: 'active' }],
      outputs: [{ path: 'src/Checkout.tsx', artifactType: 'code' }],
      verificationLevels: ['L1'],
      exitCriteria: [{ id: 'EC-01', level: 'L1', command: 'pnpm test', expected: 'exit 0' }],
    };
    expect(validateSc(validSc), JSON.stringify(validateSc.errors)).toBe(true);
    expect(validateSc({ ...validSc, undeclaredInputPolicy: 'yolo-mode' })).toBe(false);

    const telemetrySchema = readJson('governance/schemas/telemetry.schema.json');
    const validateTel = ajv.compile(telemetrySchema);
    const validTel = {
      schemaVersion: 'telemetry/v1',
      timestamp: '2026-12-09T01:00:00Z',
      runId: 'run-001',
      pack: 'rr8-supabase-cf',
      loopPattern: 'blueprint-tdd',
      iterations: 1,
      terminalState: 'success',
      brakeTriggered: false,
      totalTokens: 12000,
      costUsd: 0.04,
      durationMs: 3200,
      cache_read_tokens: 9000,
      cache_write_tokens: 1500,
      kv_cache_hit_rate: 0.75,
      turns: 4,
      wall_clock_ms: 3200,
    };
    expect(validateTel(validTel), JSON.stringify(validateTel.errors)).toBe(true);
    expect(validateTel({ ...validTel, kv_cache_hit_rate: 1.5 })).toBe(false);
  });
});

describe('Unit U2 — Universal App Workspace Validators (REQ-02)', () => {
  it('TS-U2-01 (L1): validate-plan-units.js validates React/Supabase app layers and FR/BUG IDs while catching cycles', () => {
    const root = makeTempDir('app-units-');
    const suiteDir = path.join(root, 'docs', 'plans', 'saas-checkout');
    writeFileRel(
      root,
      'docs/plans/saas-checkout/phase-1a-checkout.md',
      `---
type: plan
title: Phase 1a Checkout
status: planned
---

### Unit U1 — Supabase Orders Migration
- **Layer:** database
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`supabase/migrations/001_orders.sql\`
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): Orders table and RLS policies created cleanly.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Migration SQL validates cleanly.
- **Verification Command:** \`pnpm test:db\`
- **Confidence Score:** 0.95

### Unit U2 — React Checkout Form
- **Layer:** frontend
- **Depends On:** ["U1"]
- **Requirement IDs:** ["BUG-101"]
- **Target Files:**
  - \`app/components/CheckoutForm.tsx\`
- **Acceptance Criteria:**
  - \`AC-U2-01\` (\`BUG-101\`): Prevents double submission on slow networks.
- **Test Scenarios:**
  - \`TS-U2-01\` (\`L1\`): Component test verifies disabled button while submitting.
- **Verification Command:** \`pnpm test:ui\`
- **Confidence Score:** 0.95
`,
    );

    const okRes = validatePlanUnits({ root, suiteDir });
    expect(okRes.violations).toEqual([]);
    expect(okRes.ok).toBe(true);
    expect(okRes.unitsCount).toBe(2);

    // Cycle detection still fails
    const cycleRes = validatePlanUnits({
      units: [
        { ...okRes.units[0], dependsOn: ['U2'] },
        { ...okRes.units[1], dependsOn: ['U1'] },
      ],
    });
    expect(cycleRes.ok).toBe(false);
    expect(cycleRes.violations.some((v) => v.code === 'CYCLIC_DEPENDENCY_DETECTED')).toBe(true);
  });

  it('TS-U2-02 (L1): validate-stage-contracts.js accepts read-only-discovery and source-code while blocking superseded inputs', () => {
    const root = makeTempDir('sc-app-');
    writeFileRel(root, 'src/Cart.tsx', 'export const Cart = () => null;\n');
    writeFileRel(root, 'docs/decisions/DEC-OLD.md', '---\nstatus: superseded\n---\n# Old\n');

    const validContent = `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-cart
planId: cart-fix
title: Cart Quantity Fix
status: planned
undeclaredInputPolicy: read-only-discovery
inputs:
  - path: src/Cart.tsx
    role: source-code
    requiredStatus: active
outputs:
  - path: src/Cart.tsx
    artifactType: code
verificationLevels:
  - L1
exitCriteria:
  - id: EC-01
    level: L1
    command: pnpm test
    expected: exit 0
---
# Cart Fix
`;
    const validRes = validateStageContractContent(validContent, 'docs/plans/cart-fix/CONTEXT.md', { root });
    expect(validRes.violations).toEqual([]);
    expect(validRes.ok).toBe(true);

    const supersededContent = validContent.replace('src/Cart.tsx\n    role: source-code', 'docs/decisions/DEC-OLD.md\n    role: decision');
    const badRes = validateStageContractContent(supersededContent, 'docs/plans/cart-fix/CONTEXT.md', { root });
    expect(badRes.ok).toBe(false);
    expect(badRes.violations.some((v) => v.code === 'SUPERSEDED_INPUT_BLOCKED')).toBe(true);
  });
});

describe('Unit U4 — Virtual Tier 1 CONTEXT.md, scaffold-manifest & plan.js lint (REQ-04)', () => {
  it('TS-U4-01 (L1): validatePlan synthesizes virtual P1 from standalone Tier 1 CONTEXT.md with existing/new path splitting', () => {
    const root = makeTempDir('tier1-virtual-');
    writeFileRel(root, 'src/existing.ts', 'export const ok = true;\n');
    writeFileRel(
      root,
      'docs/plans/quick-feature/CONTEXT.md',
      `---
schemaVersion: stage-contract/v1
type: stage-contract
stageId: STAGE-01-quick-feature
planId: quick-feature
title: Quick Feature Single File Plan
status: planned
undeclaredInputPolicy: read-only-discovery
inputs:
  - path: src/existing.ts
    role: source-code
    requiredStatus: active
outputs:
  - path: src/existing.ts
    artifactType: code
  - path: src/new-helper.ts
    artifactType: code
verificationLevels:
  - L1
exitCriteria:
  - id: EC-01
    level: L1
    command: node --version
    expected: Prints node version
---
# Quick Feature

### Unit U1 — Add Helper and Wire Existing Module
- **Layer:** frontend
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`src/existing.ts\`
  - \`src/new-helper.ts\`
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): Helper exports utility and existing module consumes it.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Unit test verifies utility behavior.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`,
    );

    const res = validatePlan(root, 'docs/plans/quick-feature') as any;
    expect(res.diagnostics).toEqual([]);
    expect(res.status).toBe('valid');
    expect(res.tier).toBe(1);
    expect(res.phaseCount).toBe(1);
    expect(res.activeUnits).toBe(1);
    expect(res.manifest.phases[0].phaseId).toBe('P1');
    expect(res.manifest.phases[0].contract).toBe('docs/plans/quick-feature/CONTEXT.md');
    expect(res.manifest.phases[0].sourcePaths).toContain('src/existing.ts');
    expect(res.manifest.phases[0].newSourcePaths).toContain('src/new-helper.ts');
  });

  it('TS-U4-02 (L1): scaffold-manifest --write followed by plan.js lint passes with exit code 0 in one pass', () => {
    const root = makeTempDir('tier2-scaffold-');
    writeFileRel(root, 'src/api.ts', 'export const api = () => "ok";\n');
    writeFileRel(root, 'src/ui.tsx', 'export const Ui = () => null;\n');
    writeFileRel(
      root,
      'docs/plans/billing-upgrade/phase-1-core-api.md',
      `---
type: plan
title: Phase 1 Core API
status: planned
---

### Unit U1 — Existing API Route Update
- **Layer:** backend
- **Depends On:** []
- **Requirement IDs:** ["FR-01"]
- **Target Files:**
  - \`src/api.ts\`
- **Acceptance Criteria:**
  - \`AC-U1-01\` (\`FR-01\`): API returns structured billing summary.
- **Test Scenarios:**
  - \`TS-U1-01\` (\`L1\`): Unit test verifies billing summary shape.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95

### Unit U2 — New Webhook Handler
- **Layer:** backend
- **Depends On:** ["U1"]
- **Requirement IDs:** ["FR-02"]
- **Target Files:**
  - \`src/webhook.ts\`
- **Acceptance Criteria:**
  - \`AC-U2-01\` (\`FR-02\`): Webhook handler verifies signatures cleanly.
- **Test Scenarios:**
  - \`TS-U2-01\` (\`L1\`): Unit test verifies signature rejection on tamper.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95

### Unit U3 — Frontend Billing Card
- **Layer:** frontend
- **Depends On:** ["U1"]
- **Requirement IDs:** ["FR-03"]
- **Target Files:**
  - \`src/ui.tsx\`
- **Acceptance Criteria:**
  - \`AC-U3-01\` (\`FR-03\`): Billing card displays active subscription status.
- **Test Scenarios:**
  - \`TS-U3-01\` (\`L1\`): Component test renders active status badge.
- **Verification Command:** \`node --version\`
- **Confidence Score:** 0.95
`,
    );

    const scaffolded = scaffoldManifest(root, 'docs/plans/billing-upgrade', { write: true }) as any;
    expect(scaffolded.success).toBe(true);
    expect(fs.existsSync(path.join(root, 'docs/plans/billing-upgrade/plan-manifest.json'))).toBe(true);
    expect(scaffolded.manifest.phases[0].sourcePaths).toContain('src/api.ts');
    expect(scaffolded.manifest.phases[0].newSourcePaths).toContain('src/webhook.ts');

    const lintRes = lintPlanSuite(root, 'docs/plans/billing-upgrade');
    expect(lintRes.violations).toEqual([]);
    expect(lintRes.ok).toBe(true);
    expect(lintRes.exitCode).toBe(0);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(' '));
    let cliExit = 1;
    try {
      cliExit = runCli(['node', 'plan.js', 'lint', 'docs/plans/billing-upgrade', '--json'], root) as number;
    } finally {
      console.log = origLog;
    }
    expect(cliExit).toBe(0);
    const parsed = JSON.parse(logs.join('\n'));
    expect(parsed.ok).toBe(true);
  });
});
