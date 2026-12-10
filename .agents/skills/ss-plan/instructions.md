# ss-plan — Procedural Authoring Guide & Contract Verification

Universal implementation plan authoring, 5-signal triage, intent-driven evolution, and lifecycle management workflow for ShiftStone.

---

## Iron Laws

1. **Physical Disk Output Only:** Write every `CONTEXT.md`, `phase-*.md`, `plan-manifest.json`, and `plan-units/U*.json` directly to `docs/plans/<suite-name>/`. Never emit plans to temporary chat artifacts.
2. **Zero-Placeholder Law:** `TODO`, `TBD`, `implement later`, and `similar to Unit` are forbidden. Every unit declares exact `targetFiles`, `acceptanceCriteria`, `testScenarios`, and a real `verificationCommand`.
3. **Machine-Relative Paths Only:** All paths must be repo-relative (`.shiftstone/...`, `docs/...`, `apps/...`). Machine-absolute paths are rejected.
4. **The Surgical Edit Rule:** Modify existing mature plans via targeted `edit_file` patches—never blanket overwrites that compress technical depth.
5. **No Technical Compression for Line Budgets:** Split oversized phases ($\le 500$ lines) into sub-phases, never summarize unit depth.
6. **No Fabricated Execution Evidence:** `output/state.json` and handoffs are produced exclusively by `.shiftstone/scripts/plan.js`.

---

## Red Flags & Rationalization Defense

| Excuse / Rationalization | Reality & Anti-Bypass Rule |
|---|---|
| *"The plan is small, I'll emit it in chat."* | **Forbidden.** Small tasks use Tier 1 `CONTEXT.md` on disk so `plan.js` and `lint` can verify them. |
| *"I'll use TBD for acceptance criteria now."* | **Forbidden.** Zero-Placeholder Law; `plan.js lint` and `validate-plan-units.js` reject placeholders. |
| *"2 phases exist, so I'll split a 6-unit task into 4 tiny phases."* | **Forbidden.** Use `plan.js triage` and Thick Vertical Phases (`4–8` units/phase) to avoid multi-agent spawn tax. |
| *"I'll rewrite the whole phase file to fix one lint error."* | **Forbidden.** Intent Mode 1 requires zero technical mutation via surgical `edit_file`. |
| *"This plan depends on a superseded ADR, only a small part."* | **Forbidden.** `validate-stage-contracts.js` blocks `status: superseded` inputs; upgrade to the active ADR. |

---

## 1. Intent-Driven Plan Evolution

Classify edits to existing plans into one of three **Intent Modes**:

### Mode 1: Structural & Validation Fixes
- **Triggers:** `validate-stage-contracts.js` / `plan.js lint` fixes, broken links, missing structural headings.
- **Allowed Actions:** Insert missing structural headings, frontmatter keys, or tables.
- **Strict Invariant — Zero Technical Content Mutation:** Existing analyses, schemas, and unit specs remain untouched.

### Mode 2: Additive Scope & Audit Updates
- **Triggers:** Adding newly scoped units (`Un+1`), criteria, or audit findings.
- **Allowed Actions:** Append units/criteria alongside existing ones.
- **Strict Invariant — Strict Preservation:** Existing units retain full technical depth; new units match that granularity.

### Mode 3: Corrective Refactoring & Explicit Deletion
- **Triggers:** Re-architecting a phase or replacing an invalidated approach.
- **Allowed Actions:** Delete or replace units as explicitly requested.
- **Strict Invariant — Depth Parity Invariant:** Replacement units MUST maintain equal or greater technical depth (Target Files, Schemas, Mechanics, Verification).

---

## 2. Five-Phase Authoring Workflow (New Plans)

```
Intake & Retrieval → 5-Signal Triage → Detailed Blueprint → Scaffold & Lint → Self-Verification
```

### Step 1: Compounding Context & Decision Retrieval
1. **Query Learning Records:** Scan `docs/reports/learning/` or run `node .shiftstone/scripts/validate-learning.js --list`.
2. **Inline Active ADRs:** Check `docs/decisions/` and `docs/bible/DECISIONS.md`. Inline active invariants; ensure zero `superseded` / `deprecated` inputs.
3. **Role-Aware Distribution Check:** Inspect `.shiftstone/governance/workspace-manifest.json` (`spec.workspaceRole`) and root `package.json` (`migrate:framework` / `verify:migration`). If `workspaceRole === "engineering-hub"` and targets touch `.shiftstone/**`, `.agents/skills/ss-*`, `bin/**`, or `packs/**`, append a terminal **Distribution Sync & Child Verification** unit (`Tier 1`) or phase (`Tier 2`).

### Step 2: 5-Signal Triage (`plan.js triage`)
Run deterministic triage instead of guessing Tier 1 vs. Tier 2:
```bash
node .shiftstone/scripts/plan.js triage --units <N> --files <F> [--intake-tokens <T>] [--worktrees] [--risk <low|standard|high>]
```
| Tier | Trigger Conditions | Structure & Execution Mode |
|---|---|---|
| **Tier 1 (Single Stage)** | $\le 6$ units and $\le 8$ files cleanly, OR $7\text{–}8$ units with $< 2$ soft triggers (`>8` files, `>3500` tok, `high` risk, multi-surface). | Single-file `docs/plans/<id>/CONTEXT.md` ($\le 400$ lines). `plan.js` builds a virtual graph automatically; runs in **1 Single Warm Agent**. |
| **Tier 2 (Thick Vertical Phases)** | $\ge 9$ units, $\ge 13$ files, $> 4,500$ real intake tokens, parallel worktrees, or $7\text{–}8$ units with $\ge 2$ soft triggers. | `README.md` ($\le 150$ lines) + **Thick Vertical Phases (`4–8` units per `phase-*.md`, $\le 500$ lines)** + `plan-manifest.json`. Runs via **Lean 1-Worker-Per-Thick-Phase Shift-Change**. |

See [resources/phase-decomposition-guide.md](./resources/phase-decomposition-guide.md) for sizing and file-specific `sourcePaths` / `newSourcePaths` rules.

### Step 3: Author Contracts & Declare Risk-Scoped TDD
- Every `CONTEXT.md` or `phase-*.md` satisfies `stage-contract.schema.json` (frontmatter + `Inputs`, `Process`, `#### Unit U<n>`, `Outputs`, `Verification`, `Durable Memory`, `Human Checkpoint`, `Blocked Conditions`, `Failure Conditions`, `Bounded Loading & Terminal State`).
- Declare `riskTier` (`low` | `standard` | `high`) and `tddMode` (`strict` for `high` risk requiring pre-mutation Red-First proof; `verify-after` permitted for `low`/`standard` docs, config, or UI layout).

### Step 4: Scaffold Manifest & Lint (`scaffold-manifest` + `lint`)
For Tier 2 (or Tier 1 opting into a manifest), scaffold `plan-manifest.json` directly from authored markdown contracts instead of hand-writing boilerplate JSON:
```bash
node .shiftstone/scripts/plan.js scaffold-manifest docs/plans/<suite-name>
node .shiftstone/scripts/plan.js lint docs/plans/<suite-name>
```
`plan.js lint` checks structural completeness, acyclic DAG, file-specific `sourcePaths`/`newSourcePaths`, holdout path exclusion, zero placeholders, and real `<= 4,500` token intake feasibility.

---

## 3. Resumption & Execution Handoff Protocols

- **Resuming:** See [resume-protocol.md](./resources/resume-protocol.md) (`plan.js resume <suite> --phase <ID>`).
- **Executing:** See [execution-handoff-protocol.md](./resources/execution-handoff-protocol.md) and [lifecycle-contracts.md](./resources/lifecycle-contracts.md) (`start`, `verify --parallel`, `seal`, `next`).

---

## 4. Self-Verification Pipeline

```bash
node .shiftstone/scripts/plan.js lint docs/plans/<suite-name>
node .shiftstone/scripts/validate-stage-contracts.js
node .shiftstone/scripts/validate-plan-units.js --suite docs/plans/<suite-name>
node .shiftstone/scripts/validate-plans.js docs/plans/<suite-name>
node .shiftstone/scripts/validate-context-budgets.js
```

---

## Verification Ladder

- **L1 (Deterministic):** Schema parsing, JSON/YAML validity, and `plan.js lint` exit 0.
- **L1.5+ (Anti-Gaming):** Zero placeholders, zero holdout leaks, and intact assertion coverage.
- **L2/L2+ (Schema & Budget Gate):** `validate-stage-contracts.js`, `validate-plan-units.js`, `validate-plans.js`, and `validate-context-budgets.js` ($\le 4,500$ real intake tokens) exit 0.
- **L3 (DAG & Field Truth):** Acyclic dependency graph with 100% requirement traceability (`REQ-*` / `UG-*`).
- **L4 (Risk-Adaptive Judge):** `plan.js checker-spec` routes `low`/`standard` plans (`<= 150` LOC) to `fast-diff` and `high`/suite plans to `frontier-disjoint` Checker (`Gate A` zero-tolerance + `Gate B >= 80`).
- **L5 (Human Sign-Off & HEC):** Human developer reviews stage boundaries, risk tiers, and milestone sequencing.

---

## Terminal States

- `success`: Contracts, units, and manifest authored/evolved, `plan.js lint` + L1–L3 validators exit 0.
- `blocked`: Missing inputs, superseded ADRs, or intake budget `> 4,500` tokens unresolvable without splitting.
- `escalated`: Ambiguous requirements or conflicting ADR constraints requiring human clarification.
