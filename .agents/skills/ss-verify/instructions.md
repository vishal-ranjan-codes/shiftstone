# ss-verify — Mandatory Outer Gate & Risk-Adaptive Verification Protocol

Procedure for running the canonical `L1–L5` Verification Ladder, Risk-Adaptive `L4` Checker (`fast-diff` vs. `frontier-disjoint`), and HEC calibration before sealing tasks (`[x]`) or releases.

---

## Iron Law

1. **Maker ≠ Checker Invariant:** The verifying agent MUST run in a fresh, disjoint context; a maker never self-approves.
2. **Two-Gate Approval Standard (LOCK-03):** Marking `[x]` requires passing BOTH gates:
   - **Gate A (Zero-Tolerance):** Zero unresolved `critical` or `high` findings (`confidence >= 0.8`), and `hallucination` score `2/2`.
   - **Gate B (Calibrated Quality Gate):** Weighted `normalizedScore >= 80` (`0.8 / 1.0`).
3. **Strict Cross-Family Mode on Irreversible Actions:** `/ss-push`, `/ss-deploy`, destructive migrations, and `high`-risk / suite-end phases require `frontier-disjoint` (`--strict` on a disjoint model family via `.shiftstone/context/model-routing.yaml`).
4. **Physical Disk Output Only:** Record receipts in `docs/backlog/`, `docs/reports/`, or `docs/plans/<suite>/output/`; never use temporary IDE brain artifacts.

---

## Red Flags & Rationalization Defense

| Excuse / Rationalization | Reality & Anti-Bypass Rule |
|---|---|
| *"Tests passed earlier, so I can mark [x] directly."* | **Forbidden.** Step 1 requires fresh command receipts without cached maker assumptions. |
| *"Score is 78/100, close enough to 80."* | **Forbidden (Gate B).** 80 is a hard floor; `< 80` halts as `blocked`. |
| *"I'll run the whole monorepo suite for a 1-file edit."* | **Forbidden (Velocity Rule).** Inner gear runs targeted tests (`test:changed` / touched file); reserve full sweeps for seal/pre-push. |
| *"Vitest passed so I can skip anti-gaming / lint."* | **Forbidden.** `L1.5+` (`check-anti-gaming.js`) and typecheck/lint are mandatory deterministic checks. |

---

## The 5-Step Gate Function

### Step 1: Fresh Evidence Gathering
Assemble task `AC-*` criteria from `docs/backlog/` or `docs/plans/`, `git diff` of modified files, and touched `docs/bible/` chapters / ADRs.

### Step 2: Deterministic Test & Linter Execution (Targeted Inner-Gear First)
Evaluate diff scope and execute the lowest sufficient deterministic command:
- **Case A — Application Changes:** Diff touches `apps/**`, `workers/**`, `src/**` with zero `.shiftstone/**` changes:
  ```bash
  npm run typecheck && npm run lint && npm test
  ```
  *(Targets `{{APP_PATH}}` natively; broken app code halts verification even if engine tests are green.)*
- **Case B — Engine Changes:** Diff touches `.shiftstone/**`, `.agents/skills/ss-*`, `bin/**`, or `packs/**`:
  ```bash
  npm run typecheck:engine && npm run lint:engine && npm run test:engine
  ```
  If root `package.json` declares `verify:migration`, run `npm run verify:migration` before `APPROVED`.
- **Case C — Full Monorepo / Day 0 / Ambiguous:** Diff touches both surfaces (or no app directory exists yet) → run both suites plus `npm run verify:migration` when present.

Collapse passing output to 1 receipt line; preserve bounded raw stderr excerpts (`<= 100` lines) on failure and halt as `blocked`.

### Step 3: `L1.5+` Anti-Gaming & `L2+` Diff-Scoped Mutation
- Run `node .shiftstone/scripts/check-anti-gaming.js` to block assertion-count drops, `.skip`/`.only`/`test.todo`, `@ts-ignore`/`eslint-disable`, or holdout tampering.
- For `high`-risk code diffs, run `L2+` diff-scoped mutation (`node .shiftstone/scripts/run-diff-mutation.js`, $\le 90$s cap, $\ge 70\%$/$80\%$ kill target).

### Step 4: Risk-Adaptive Disjoint Checker (`L4` + `L5` Calibration)
Resolve Checker tier via `.shiftstone/context/model-routing.yaml` (and `node .shiftstone/scripts/plan.js checker-spec` for plan phases):
- **`fast-diff`** (`low`/`standard` diffs $\le 150$ LOC): lightweight spec + receipt check.
- **`frontier-disjoint`** (`high` risk, `> 150` LOC cliff, suite-end rollups, irreversible actions): spawn [resources/checker-prompt.md](./resources/checker-prompt.md) on a maker-disjoint model family.
- **Evaluation Lens (LOCK-B5):** App diffs use active-pack lenses (routes, actions, RLS, auth); engine diffs use harness invariants, budgets, and parity gates.
- Score the 5 Universal Dimensions (`task_success`, `tool_use_quality`, `trajectory_compliance`, `hallucination`, `response_quality`) against `Gate A` and `Gate B >= 80`. Log human calibration overrides to `flywheel.js` (`kappa >= 0.70`, `FAR <= 5%/10%`).

### Step 5: Gated State Transition
- **Approved:** Mark `[/]` → `[x]` with `[x] <task> — verified by <model-family> @ <score> (<date>)`.
- **Rejected:** Set `blocked`, report exact rubric gaps, and return for remediation.

---

## Release Verification Gate (`REL-vX.Y.Z.json`)
Run `npm run validate:workspace` and `node .shiftstone/scripts/validate-release-evidence.js` (requires green `L1–L3`, `APPROVED` `L4` report, signed `L5` `APR-YYYYMMDD-XXX.json`, all trials passing, zero open critical bugs).

---

## Verification Ladder

- **L1 (Deterministic):** Targeted tests (`test:changed` / `Case A–C`), typecheck, and lint exit 0.
- **L1.5+ (Anti-Gaming & Assertion Strength):** `check-anti-gaming.js` detects zero skipped/weakened assertions or suppressions.
- **L2/L2+ (Schema, Budget & High-Risk Mutation):** `validate-workspace` / `check-rule-budget.js --ci` and `run-diff-mutation.js` (on `high` risk) pass.
- **L3 (Field Truth & Holdouts):** `npm run parity:lab` / `verify-framework-migration.js` and unexposed holdouts pass.
- **L4 (Risk-Adaptive Judge):** `fast-diff` ($\le 150$ LOC `low`/`standard`) or `frontier-disjoint` (`high`/suite-end) clears `Gate A` and `Gate B >= 80`.
- **L5 (Human Sign-Off & HEC Calibration):** Signed `[x]` transition / `APR-*` approval and calibration telemetry (`kappa >= 0.70`).

---

## Terminal States

- `success`: `L1–L5` passed, score $\ge 80$, backlog/phase updated.
- `blocked`: Any `L1–L3` check failed, `L4` score $< 80$, missing `L5` approval, or superseded input.
- `escalated`: Disputed calibration score or ambiguous requirement requiring human judgment.
