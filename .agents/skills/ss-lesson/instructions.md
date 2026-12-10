# ss-lesson — Rule Accumulation & 4-Tier OpenAI Ratchet Guide

Procedure for turning agent mistakes and hard-won insights into mechanical ratchets, verified learning records, and budget-compliant steering rules.

---

## Iron Law

1. **Human Approval Gate:** ⛔ STOP — Never append rules to `.shiftstone/static-rules/` or promote lessons to `docs/bible/` without explicit human sign-off.
2. **4-Tier Ratchet Hierarchy (`HR-2`):** Always encode lessons at the **highest feasible tier** (Tier A → Tier B → Tier C → Tier D). Static prose (`Tier D`) is **BLOCKED** unless Tier A–C infeasibility is explicitly justified.
3. **Evidence-Grounded Learning:** Every lesson MUST cite concrete disk evidence (commit hash, `file:line`, failing test output, or regression trace).
4. **Layer 0+1 Budget Ceiling (`HR-1`):** Static context must stay within `AGENTS.md <= 60` lines / `<= 650` tokens, `.shiftstone/static-rules/ <= 4` files / `<= 1,400` tokens, and combined `<= 2,050` tokens (`node .shiftstone/scripts/check-rule-budget.js --ci`).
5. **Physical Disk Output & Proposal Pipeline (`UG-22`):** Write learning records to `docs/reports/learning/` and promote SSOT changes via `node .shiftstone/scripts/sync-bible-proposal.js`.

---

## Red Flags & Rationalization Defense

| Excuse / Rationalization | Reality & Anti-Bypass Rule |
|---|---|
| *"I'll just add a quick prose bullet to `global.md` instead of writing a check or test."* | **Forbidden (Ratchet Violation).** Prose (`Tier D`) burns always-on Layer-1 tokens and decays. Build a Tier A linter, Tier B Vitest test, or Tier C Checker lens first. |
| *"Tier A/B wouldn't catch this, trust me."* | **Forbidden without proof.** Record explicit infeasibility rationale for Tiers A–C in the learning record before proposing `<= 2` lines of Tier D prose. |
| *"The Layer 0+1 budget is full, but one more rule won't hurt."* | **Forbidden.** `check-rule-budget.js --ci` fails CI above `2,050` tokens. Merge or compress existing rules first. |
| *"I can mark status 'promoted' on a learning record by hand."* | **Forbidden (`UG-20`).** `validate-learning.js` rejects manual `promoted` status; use `sync-bible-proposal.js --apply`. |

---

## 4-Tier Ratchet Hierarchy (`HR-2`)

When fixing a recurring failure, choose the lowest-numbered (strongest) tier that can deterministically prevent recurrence:

| Tier | Mechanism | Where It Lives | Budget Cost |
|---|---|---|---|
| **Tier A (Preferred)** | **Mechanical Linter / Validator / CI Gate** (AST, schema, regex, or CLI invariant) | `.shiftstone/scripts/` | `0` Layer-0/1 prompt tokens |
| **Tier B** | **Structural Vitest Test** (regression test asserting contract or boundary) | `.shiftstone/tests/` | `0` Layer-0/1 prompt tokens |
| **Tier C** | **Disjoint Checker Lens** (evaluation criterion in `L4` review) | `.shiftstone/governance/lenses/` | Loaded only at `L4` review |
| **Tier D (Last Resort)** | **Static Prose Rule (`<= 2` lines)** — blocked unless Tiers A–C are proven infeasible | `.shiftstone/path-scoped-rules/` or `static-rules/` | Consumes Layer-0/1 token cap |

---

## Lesson Lifecycle

### Phase 1: Capture Evidence & Triage Ratchet Tier
- Document exact failure (`file:line`, test output, commit), root cause, and recurrence cost.
- Evaluate Tier A → Tier B → Tier C feasibility before considering Tier D.

### Phase 2: Draft Learning Record & Ratchet Artifact
1. Check existing records in `docs/reports/learning/` (`Jaccard < 0.70` deduplication).
2. Draft `learning-record/v1` (`category`, `status: candidate`, disk `evidence` paths, `ratchetTier: A|B|C|D`, and explicit `infeasibilityJustification` if Tier D).
3. If Tier D is justified, draft at most **2 imperative lines**:
   `**<Rule in one sentence>.** <Why / what it prevents (source: <task-id>)>`.

### Phase 3: Human Approval & Validation Gate
- Present the evidence, chosen Ratchet Tier, and drafted artifact to the human developer.
- **⛔ STOP — Await explicit approval before saving.**
- Validate with `node .shiftstone/scripts/validate-learning.js` and (for Tier D) `node .shiftstone/scripts/check-rule-budget.js --ci`.

### Phase 4: SSOT Promotion via `/ss-sync-bible`
1. Generate and review proposal:
   ```bash
   node .shiftstone/scripts/sync-bible-proposal.js --dry-run
   node .shiftstone/scripts/sync-bible-proposal.js
   ```
2. Apply approved proposal (`status` → `"promoted"`):
   ```bash
   node .shiftstone/scripts/sync-bible-proposal.js --apply SYNC-YYYYMMDD-XXX --approval <approvalId>
   ```
3. Run `node .shiftstone/scripts/check-rule-budget.js --ci` and `npm run parity:lab`.

---

## Verification Ladder

- **L1 (Deterministic):** `validate-learning.js` confirms `learning-record/v1` schema and disk evidence paths.
- **L1.5+ (Anti-Gaming):** Zero hand-marked `promoted` records; Tier D blocked if Tiers A–C are feasible without justification.
- **L2 (Budget & Deduplication):** Jaccard overlap `< 0.70` and `check-rule-budget.js --ci` ($\le 2,050$ Layer 0+1 tokens) exit 0.
- **L3 (Parity Gate):** `npm run parity:lab` passes zero duplication/broken-link errors.
- **L4 (Checker Review):** Disjoint Checker verifies cited evidence and ratchet tier choice.
- **L5 (Human Gate):** Explicit human approval and `sync-bible-proposal.js --apply` sign-off.

---

## Terminal States

- `success`: Ratchet artifact (Tier A–C or justified Tier D) and learning record validated and promoted.
- `no_op`: Mistake already prevented by an existing validator, test, lens, or rule.
- `blocked`: Layer 0+1 token budget (`2,050` tok) full or Tier D attempted without Tier A–C infeasibility proof.
- `escalated`: Disputed ratchet tier or conflicting steering rules requiring human judgment.
