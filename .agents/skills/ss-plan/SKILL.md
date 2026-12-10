---
name: ss-plan
description: Creates, evolves, and structures implementation plans, ICM Stage Contracts (CONTEXT.md), and plan-manifest/v1 suites in docs/plans/. Associated with /ss-plan and /new-plan.
type: skill
timestamp: 2026-12-09T02:40:00.000Z
version: 2.4.0
pack: core
---

# ss-plan — Implementation Plan & Triage Engine

Authors and evolves implementation plans in `docs/plans/<suite>/` using the 5-Signal Triage Matrix (`plan.js triage`), Thick Vertical Phases, and `plan-manifest/v1`.

## Operational Modes & References

| Mode | Intent | Controlling Reference |
|---|---|---|
| **Mode 1 — New Plan Authoring** | Triage (`plan.js triage`) → Tier 1 (`CONTEXT.md`) or Tier 2 (`README.md` + `phase-*.md`, 4–8 units/phase) → `scaffold-manifest` → `lint`. | [instructions.md](./instructions.md), [phase-decomposition-guide.md](./resources/phase-decomposition-guide.md), [stage-contract-template.md](./resources/stage-contract-template.md), [plan-manifest-template.json](./resources/plan-manifest-template.json), [plan-unit-template.json](./resources/plan-unit-template.json), [universal-task-patterns.md](./resources/universal-task-patterns.md) |
| **Mode 2 — Intent-Driven Plan Evolution** | Surgical `edit_file` updates preserving depth parity (Structural fix, Additive scope, Corrective refactor). | [plan-evolution-protocol.md](./resources/plan-evolution-protocol.md) |
| **Mode 3 — Phase Resumption** | Bounded intake (`readTargets <= 4,500` real tokens) and prerequisite gating via `plan.js resume`. | [resume-protocol.md](./resources/resume-protocol.md) |
| **Mode 4 — Execution Checkpoints & Close** | Blueprint lifecycle (`start` / `verify --parallel` / `seal` / `next`), CAS locks, and `plan-handoff/v1`. | [execution-handoff-protocol.md](./resources/execution-handoff-protocol.md), [lifecycle-contracts.md](./resources/lifecycle-contracts.md) |

## Associated Slash Commands
- `/ss-plan` · `/new-plan`
