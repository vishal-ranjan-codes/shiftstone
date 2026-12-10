---
activation: always
---

# {{PROJECT_NAME}} — Global Rules

## Task → Rule File Dispatch

| Task Type | Rule File |
|---|---|
| Stack-specific code | `.shiftstone/path-scoped-rules/` (pack rules, e.g. `stack-rules.md`) |
| Structure / code quality / UI | `structure.md` · `code-quality.md` · `ui-rules.md` |
| Research / Bible & ADRs | `research-rules.md` · `bible-rules.md` |
| Harness (`AGENTS.md`, rules, skills, evals) | `.shiftstone/path-scoped-rules/governance.md` |
| Engagement mode (undeclared ⇒ structured) | `docs/bible/MODE.md` |

## Mode Detection (Bible Update Checks)
- **Research Mode** (`docs/research/**`): skip `docs/bible/` checks; update `docs/research/README.md`.
- **Development Mode** (`{{APP_PATH}}/`): check `docs/bible/` via `bible-rules.md`.
- **Config Mode** (`.agent/`, `.agents/`, `.claude/`, `docs/bugs/`, `docs/plans/`, `docs/reports/`): skip `docs/bible/` checks.
