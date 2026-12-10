# ss-execute-plan — Two-Speed Continuous Execution & Lifecycle Guide

Orchestrates deterministic execution of approved implementation plans (`docs/plans/<suite>/`) through `.shiftstone/scripts/plan.js` using Two-Speed Continuous Execution, Risk-Scoped TDD, and the canonical `L1–L5` verification ladder.

---

## Iron Laws

1. **Approved Plan Required:** NEVER execute without an existing plan (`plan-manifest.json` or Tier 1 `CONTEXT.md`) in `docs/plans/<suite>/`.
2. **Bounded Reading Intake ($\le 4,500$ Real Disk Tokens):** Governors read only `README.md` + `plan.js status`/`next`; workers read only active `phase-<N>.md` + bounded `readTargets` (`<phaseId>-summary.md` + `progress.md`, never raw `attempt-XXX.json`).
3. **One Phase/Stage Turn at a Time:** Execute one Thick Vertical Phase (`4–8` units) or Tier 1 stage per worker turn; never bundle future phases.
4. **Preflight & Scope Invariant:** Run `agent-preflight.js` (or composite `plan.js start`) before editing; modify ONLY declared `sourcePaths`/`newSourcePaths`.
5. **Risk-Scoped TDD Invariant:** `high`-risk `strict` phases require pre-mutation Red-First test failure (`A1`); `low`/`standard` docs/config/UI may use `verify-after`.
6. **Anti-Gaming Invariant:** Never skip, comment out, or weaken existing assertions (`L1.5+` `check-anti-gaming.js`).
7. **Strict Close Gate:** Advancing downstream is **STRICTLY PROHIBITED** if `plan.js close` / `plan.js seal` exits code 2 (`OrchestrationBrakes` cap: `maxRetries = 2`).
8. **Physical Disk Output Only:** Write all code, tests, and handoffs directly to disk; never emit implementation artifacts to IDE brain scratchpads.

---

## Red Flags & Rationalization Defense

| Excuse / Rationalization | Reality & Anti-Bypass Rule |
|---|---|
| *"I'll spawn subagents for a 4-unit Tier 1 task."* | **Forbidden.** Tier 1 runs in **1 Single Warm Agent** (`plan.js triage`); subagent spawns waste tokens and cache prefix. |
| *"I'll run the full repo suite after every file edit."* | **Forbidden.** Run targeted tests on changed files during edits, then `plan.js verify --parallel` once per phase. |
| *"I'll read all `phase-*.md` files into the Governor."* | **Forbidden.** Use `plan.js status` / `plan.js next` and `summary.md` ($\le 400$ tok) + `progress.md` ($\le 200$ tok). |
| *"Close exited code 2, but it's minor so I'll continue."* | **Forbidden.** Exit code 2 blocks advancement (`remediate` within `maxRetries = 2` before `blocked`). |
| *"I'll weaken a failing test to clear verification."* | **Anti-Gaming Violation.** `L1.5+` blocks assertion drops and suppression flags; fix production code. |

---

## Two-Speed Continuous Execution Lifecycle

### Step 0: Triage & Environment Pre-Check
Verify `.shiftstone/node_modules/ajv` exists (`pnpm -C .shiftstone install --ignore-workspace` if missing). On Windows PowerShell, use `git grep` or `Get-ChildItem -Recurse` instead of `rg` or POSIX globs. Run `plan.js triage` (or inspect `plan-manifest.json` / `CONTEXT.md`):
- **Tier 1 (Single Warm Agent):** Clean `<= 6` units / `<= 8` files (or `7–8` units with `< 2` soft triggers) with `CONTEXT.md`. One warm agent executes `resume` → `begin` → Risk-Scoped TDD → `verify` → `close` directly with zero subagent spawns.
- **Tier 2 (Lean 1-Worker-Per-Thick-Phase Shift-Change):** Thick vertical phases (`4–8` units). Thin conductor runs `plan.js next <suite>` (prints `worker-spec` + compact `progress.md`), spawns 1 fresh ephemeral worker per phase via [resources/implementer-prompt.md](./resources/implementer-prompt.md), and seals via [resources/governor-prompt.md](./resources/governor-prompt.md).

### Step 1: Resumption & Intake (`<= 4,500` Real Tokens)
```bash
node .shiftstone/scripts/plan.js resume <suite> --phase <ID>
```
Validates dependencies, selects `implement` vs. `remediate`, and emits `readTargets` within the `4,500`-token disk budget (`<phaseId>-summary.md` + `progress.md` + `#Lstart-Lend` ranges).

### Step 2: Preflight & Begin (or Composite `plan.js start`)
```bash
node .shiftstone/scripts/agent-preflight.js --suite <suite> --phase <ID> --target "<targetFiles>"
node .shiftstone/scripts/plan.js begin <suite> --phase <ID>
# Composite fast-path equivalent:
node .shiftstone/scripts/plan.js start <suite> --phase <ID> --quiet
```
`plan.js start` chains silent preflight + `resume` + `begin` with CAS lock and baseline snapshot.

### Step 3: Risk-Scoped TDD & Implementation
- **`strict` (`high` risk):** Write failing `TS-U*-*` test(s) first and observe failure before mutating source; then implement minimal code to green.
- **`verify-after` (`low`/`standard` docs, rules, UI layout):** Implement changes and verify immediately with targeted checks.
- Keep edits Single-Pass: run only targeted unit tests and `pnpm -C .shiftstone typecheck` while editing.

### Step 4: Verify (`--parallel` + Single Snapshot)
```bash
node .shiftstone/scripts/plan.js verify <suite> --phase <ID> --parallel
```
Computes one `after` snapshot, executes declared checks in parallel, collapses passing output to 1 deterministic receipt line, preserves bounded raw stderr excerpts (`<= 100` lines / `<= 1,200` tok) on failures, and records `output/checks/`. Pre-existing failures outside `phase.sourcePaths` (at `entryGitHead`) are non-blocking advisories.

### Step 5: Intermediate Checkpoint (Optional)
```bash
node .shiftstone/scripts/plan.js checkpoint <suite> --phase <ID>
```

### Step 6: Risk-Adaptive Review, Migration Gate & Close (`seal` / `next`)
1. **Risk-Adaptive Checker (`plan.js checker-spec`):**
   ```bash
   node .shiftstone/scripts/plan.js checker-spec <suite> --phase <ID> --json
   ```
   Routes `low`/`standard` phases (`<= 150` changed LOC) to `fast-diff`, and `high`-risk or final suite-end phases to `frontier-disjoint` (`Gate A` zero-tolerance + `Gate B >= 80`). Only `BLOCKING` findings trigger remediation (`maxRetries = 2` via `OrchestrationBrakes`); never loop on `advisory` findings.
2. **Pre-Close Migration Gate:** If root `package.json` defines `migrate:framework` / `verify:migration` and `.shiftstone/**`, `.agents/skills/ss-*`, `bin/**`, or `packs/**` changed, run `npm run migrate:framework` (plus `--smoke` for `init*`/starter edits).
3. **Facts, Approvals & Close / Seal:**
   ```bash
   node .shiftstone/scripts/plan.js scaffold-facts <suite> --phase <ID>
   # If protected paths require human approval:
   node .shiftstone/scripts/plan.js approve <suite> --phase <ID> --actor human --reason "<text>"
   node .shiftstone/scripts/plan.js close <suite> --phase <ID> --facts <suite>/output/<phaseId>-facts.json
   # Composite fast-path equivalent (scaffold-facts + close + summary.md + progress.md):
   node .shiftstone/scripts/plan.js seal <suite> --phase <ID>
   ```
   If subsequent phases remain, run `node .shiftstone/scripts/plan.js next <suite>` (or `worker-spec` + `progress`) and dispatch the next fresh worker. Advancing past exit code 2 is **strictly prohibited**.

---

## Verification Ladder

- **L1 (Deterministic):** Targeted tests (`npm run test:changed`), `pnpm -C .shiftstone typecheck`, and `plan.js verify --parallel` exit 0.
- **L1.5+ (Anti-Gaming):** `check-anti-gaming.js` confirms zero weakened assertions, skips, or tampered checks.
- **L2/L2+ (Schema, Budget & High-Risk Mutation):** `validate-plan-units.js`, `check-rule-budget.js --ci`, and `run-diff-mutation.js` (when `riskTier === "high"`) pass.
- **L3 (Field Truth & Holdouts):** `npm run parity:lab` / `npm run validate:all` + unexposed holdouts pass.
- **L4 (Risk-Adaptive Judge):** `plan.js checker-spec` (`fast-diff` or `frontier-disjoint` at suite-end) clears `Gate A` and `Gate B >= 80`.
- **L5 (Phase Seal & Human Sign-Off):** `plan.js close` / `seal` exits 0, writing immutable handoff, `summary.md` ($\le 400$ tok), and `progress.md` ($\le 200$ tok).

---

## Terminal States

- **`success`:** Phase checks, risk-adaptive review, and `plan.js close` / `seal` exit 0.
- **`remediate`:** Prior attempt failed (`maxRetries = 2`); turn strictly scoped to flagged blocking defects.
- **`blocked`:** Preflight failed, prerequisites incomplete, or `plan.js close` exits code 2 after 2 retries.
- **`escalated`:** Irreconcilable conflict between plan spec and codebase reality requiring human direction.
