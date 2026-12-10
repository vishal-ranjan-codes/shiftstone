# ss-new-feature — Feature Development Lifecycle Guide

End-to-end procedure for triaging, planning, implementing with Risk-Scoped TDD, and documenting new features in ShiftStone.

---

## Iron Law

1. **Physical Plan Output via `/ss-plan`:** Triage via `plan.js triage` and output physical plans to `docs/plans/<feature-slug>/`. Never emit plans to IDE brain artifacts.
2. **Human Gate 1 (Spec Approval):** ⛔ STOP — Obtain explicit human approval on the plan in `docs/plans/<feature-slug>/` before writing implementation code.
3. **Red-First TDD Invariant:** Write failing test scenario(s) before production code on `high`-risk `strict` features (`verify-after` permitted for `low`/`standard` UI/docs/config).
4. **Targeted Inner-Gear Verification:** Verify with `npm run test:changed` or targeted test files while editing; reserve full monorepo sweeps for seal/pre-push.
5. **Mandatory Documentation Parity:** Update relevant `docs/bible/` chapters and `docs/bible/log.md` → `CHANGELOG.md` before closure.

---

## Red Flags & Rationalization Defense

| Excuse / Rationalization | Reality & Anti-Bypass Rule |
|---|---|
| *"I'll draft a quick plan in chat first."* | **Forbidden.** Plans outside `docs/plans/` vanish across sessions; use `/ss-plan` (`CONTEXT.md` for Tier 1). |
| *"User wants the feature fast, so I can skip Gate 1."* | **Forbidden.** Gate 1 prevents scope drift and rework. |
| *"I'll run the entire test suite after every line change."* | **Forbidden.** Use targeted inner-gear tests (`test:changed` / single spec) during development. |
| *"I'll update the Bible on the next feature."* | **Forbidden.** Documentation drift compounds; update `docs/bible/` before `/ss-verify`. |

---

## The U-Shaped Lifecycle

### Phase 1 — Understand (Effort: DIRECTION — Human-Heavy)
1. Read `docs/bible/README.md` and affected SSOT chapters (API routes, auth/RBAC, DB schema/RLS, UI architecture).
2. Load specialist skills matching the active pack's pre-flight matrix.

### Phase 2 — Triage & Plan (Effort: DIRECTION — Human-Heavy)
3. Invoke `/ss-plan` (`plan.js triage` → Tier 1 `CONTEXT.md` in Single Warm Agent OR Tier 2 Thick Vertical Phases `4–8` units/phase).
4. **⛔ STOP — HUMAN GATE 1:** Obtain explicit human sign-off on `docs/plans/<feature-slug>/` before coding.

### Phase 3 — Implement (Effort: AUTOMATED — Agent-Owned)
5. Run `node .shiftstone/scripts/plan.js start <suite> --phase <ID>` (or `agent-preflight.js --target "<targetFiles>" --verify-cmd "<targetedCmd>"`).
6. Follow Risk-Scoped TDD (`strict`: Red failing test first → minimal Green code; `verify-after` for `low`/`standard` UI/docs).
7. Verify with targeted inner-gear tests (`npm run test:changed`) and refactor with `/ss-simplify`.

### Phase 4 — Document & Align (Effort: ALIGNMENT — Human-Heavy)
8. Update `docs/bible/` chapters per `/ss-docs` and append to `docs/bible/log.md` (`compile-changelog.js`).
9. **⛔ STOP — HUMAN GATE 2:** Run `/ss-verify <task-id>` for risk-adaptive `L4` Checker sign-off (`>= 80`) before marking `[x]`.

---

## Verification Ladder

- **L1 (Deterministic):** Targeted tests (`test:changed`), typecheck, and lint exit 0.
- **L1.5+ (Anti-Gaming):** `check-anti-gaming.js` confirms intact assertions and zero suppressions.
- **L2/L2+ (Schema, Budget & Mutation):** Plan/contract/budget validators and `run-diff-mutation.js` (on `high` risk) pass.
- **L3 (Field Truth & Holdouts):** `npm run parity:lab` / `verify-framework-migration.js` (when shared engine touched) pass.
- **L4 (Risk-Adaptive Judge):** `fast-diff` ($\le 150$ LOC `low`/`standard`) or `frontier-disjoint` (`high`/suite-end) clears `Gate A` and `Gate B >= 80`.
- **L5 (Human Acceptance):** Human developer reviews diff and signs off at Gate 2.

---

## Terminal States

- `success`: Feature implemented, tested, Bible updated, and Gate 2 signed off.
- `blocked`: Spec rejected at Gate 1, pre-flight failure, or `L1–L4` gate failure.
- `escalated`: Disputed architectural trade-off requiring technical lead judgment.
