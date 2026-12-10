---
activation: always
---

# {{PROJECT_NAME}} — Verification Rules (Always On)

Two-Gear Verification enforced by `/ss-verify` and `.shiftstone/scripts/plan.js`:

1. **Inner Gear (~80% of edits):** verify at the lowest sufficient rung of the canonical `L1–L5` ladder:
   - `L1` Deterministic: targeted file/unit test (`npm run test:changed`), lint, typecheck (`pnpm -C .shiftstone typecheck`).
   - `L1.5+` Anti-Gaming: `node .shiftstone/scripts/check-anti-gaming.js` (zero skipped/weakened assertions).
   - `L2/L2+` Schema/Budget & High-Risk Mutation: targeted validators (`validate:budgets`, `validate:plans`, `validate:decisions`) and diff-scoped mutation on `high` risk.
   - `L3` Field Truth & Holdouts: `npm run parity:lab` + unexposed holdout checks.
   - `L4` Risk-Adaptive Judge: `fast-diff` for `low`/`standard` (`<= 150` LOC); `frontier-disjoint` Checker for `high`/suite-end (`Gate A` zero-tolerance + `Gate B >= 80`).
   - `L5` Human Sign-Off & HEC Calibration: required for `protected-action-approval/v1` and `/ss-verify` `[x]` closure.
2. **Outer Gate & Doc Edits:** `/ss-push`, `/ss-deploy`, `/ss-new-migration`, and `/ss-sync-bible` doc edits clear the same ≥ 0.8 Checker gate.
3. **Risk-Scoped TDD & Brakes:** Tests and evals before code (red first) for `high`-risk `strict` phases; `verify-after` permitted for `standard` docs/config. Max 2 remediation retries (`OrchestrationBrakes`).
4. **Evidence Over Confidence:** Passing checks collapse to 1 receipt line; failing checks preserve bounded raw error excerpts. Unverified claims are refused.
5. **Iteration Cadence:** Per unit run only the affected slice (`pnpm -C .shiftstone exec vitest run <file>` + `typecheck`). Level-3 gates (full engine suite, `test:framework`, `validate:all`) are the **seal** precondition — once, never after each edit. `verify --check <id>` runs one gate; `seal --dry-run` reports sealability. Commit each green unit so `test:changed` can narrow.
6. **Shell Discipline:** Never redirect into the file you read. Capture `${PIPESTATUS[0]}`, not the pipe's status. One temp log path per run. No glob patterns in block comments.
