---
name: ss-execute-plan
description: Execute approved implementation plans unit-by-unit with bounded context (<= 4,500 tokens), Two-Speed Continuous Execution, Risk-Scoped TDD, and Blueprint CLI handoffs.
type: skill
timestamp: 2026-12-09T02:42:00.000Z
version: 2.5.0
pack: core
---

# ss-execute-plan — Two-Speed Continuous Execution Engine

Executes approved plans in `docs/plans/<suite>/` via `.shiftstone/scripts/plan.js` using bounded intake ($\le 4,500$ real disk tokens), Risk-Scoped TDD, and 3-tier KV-cache prompt ordering.

## Execution Modes

- **Tier 1 (Single Warm Agent):** Clean `<= 6` units / `<= 8` files (or `7–8` units with `< 2` soft triggers) via `CONTEXT.md` virtual graph. Zero subagent spawns.
- **Tier 2 (Lean 1-Worker-Per-Thick-Phase Shift-Change):** Thick vertical phases (`4–8` units/phase). Thin conductor calls `plan.js next` / `seal`, spawns 1 fresh worker per phase (`plan.js start` → Risk-Scoped TDD → `plan.js verify --parallel` → `plan.js seal`), and runs `plan.js checker-spec` (`fast-diff` vs `frontier-disjoint` + suite-end rollup).

## Associated Slash Commands & Resources
- Commands: `/ss-execute-plan` · `/ss-work`
- Execution guide (Iron Laws, CLI, L1–L5 Ladder): [instructions.md](./instructions.md)
- Prompts: [governor-prompt.md](./resources/governor-prompt.md) · [implementer-prompt.md](./resources/implementer-prompt.md)
