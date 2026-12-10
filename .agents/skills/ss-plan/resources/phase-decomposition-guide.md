# Phase Decomposition Guide: Tier 1 vs. Tier 2 & Thick Vertical Phases

Defines how to triage, size, and structure implementation plans in ShiftStone (`DEC-019`).

---

## 1. 5-Signal Triage Matrix (`plan.js triage`)

Run `node .shiftstone/scripts/plan.js triage --units <N> --files <F> [--intake-tokens <T>] [--worktrees] [--risk <low|standard|high>]` before scaffolding:

1. **Hard Tier-2 Triggers (any 1 forces Tier 2):**
   - `units >= 9`
   - `files >= 13`
   - `realIntakeTokens > 4,500`
   - `parallelWorktrees === true`
2. **Soft Triggers (any 2 on 7–8 units forces Tier 2):**
   - `files > 8` · `realIntakeTokens > 3,500` · `riskTier === "high"` · multi-surface boundary (`core` + `app`).
3. **Clean Tier 1:** `<= 6` units and `<= 8` files (or `7–8` units with `< 2` soft triggers).

---

## 2. Tier 1: Single-File Stage Contract (`docs/plans/<plan-id>/CONTEXT.md`)

- Stored in `docs/plans/<plan-id>/CONTEXT.md` (`stage-contract/v1` frontmatter, $\le 400$ lines).
- Contains `## Human Effort`, `## Inputs`, `## Process`, `## Outputs`, `## Plan Units` (`U1`–`U8`).
- `plan.js` synthesizes a **virtual graph** directly from `CONTEXT.md`—no `plan-manifest.json` boilerplate required unless opting in.
- Executes in **1 Single Warm Agent** with zero subagent spawn overhead.

---

## 3. Tier 2: Thick Vertical Phases (`4–8` Units Per Phase)

- Stored in `docs/plans/<suite-name>/README.md` ($\le 150$ lines) + `phase-<N>-<slug>.md` ($\le 500$ lines) + `plan-manifest.json` (generated via `plan.js scaffold-manifest`).
- **Thick Vertical Phase Rule:** Slice Tier 2 suites into **4–8 cohesive units per phase** (not 1–2 unit micro-phases). This caps shift-change spawn tax while staying cleanly inside the `<= 4,500` true disk intake ceiling.
- Each `phase-<N>-<slug>.md` includes `type: plan` frontmatter, Objective & Scope, Plan Units (`AC-*`, `TS-*`, `riskTier`, `tddMode`), Exit Criteria, and Research Traceability.

---

## 4. Plan Unit Sizing, File-Specific Scopes & Holdouts

1. **Atomicity & Target Ceiling:** Each unit `U*` maps 100% of its `requirementIds` to `AC-*` and targets $\le 5\text{–}7$ files.
2. **File-Specific `sourcePaths` & `newSourcePaths`:**
   - Declare **file-specific `sourcePaths`** (e.g., `[".shiftstone/scripts/lib/plan-state.js"]`), never broad directories (e.g., `[".shiftstone/scripts"]`), to avoid `OVERLAPPING_DIRECTORY_SCOPE` lint errors.
   - Declare files that do not exist yet at `begin` in **`newSourcePaths`** so `snapshot()` tracks pending creations cleanly without `MISSING_SCOPE_PATH`.
3. **Holdout Exclusion:** Never place `.shiftstone/governance/holdouts/**` or `docs/plans/*/holdouts/**` inside worker `sourcePaths` or `readTargets` (`HOLDOUT_LEAK_BLOCKED`).
4. **True Intake Ceiling ($\le 4,500$ tokens):** `plan.js lint` measures prompt skeleton + phase spec + predecessor `summary.md` + `progress.md` + actual disk bytes of `readTargets`. If `> 4,500` tokens, split into sub-phases (`phase-1a.md`, `phase-1b.md`) or narrow `readTargets` to `#Lstart-Lend` line ranges.

---

## 5. Role-Aware Distribution Sync (`DEC-014`)

Inspect `.shiftstone/governance/workspace-manifest.json` (`spec.workspaceRole`) and root `package.json` (`migrate:framework` / `verify:migration`):
- In `engineering-hub` when touching `.shiftstone/**`, `.agents/skills/ss-*`, `bin/**`, or `packs/**`, append a terminal **Distribution Sync & Child Verification** unit (`Tier 1`) or closing phase (`Tier 2`) running `npm run migrate:framework` (plus `--smoke` on `init*`/starter edits). Child repos skip cleanly.
