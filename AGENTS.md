# {{PROJECT_NAME}} — Workspace Orientation

Universal entry point (`ANTIGRAVITY.md`, `CLAUDE.md`, `COMMANDCODE.md`, `opencode.json`). Architecture SSOT: `docs/bible/`.

## Universal Hard Rules
1. **NEVER put source code in root** — app code in `{{APP_PATH}}/`, engine in `.shiftstone/`.
2. **ALWAYS read relevant `docs/bible/`** before modifying application code.
3. **ALWAYS read `docs/research/README.md`** before recommending external libraries.
4. **ALWAYS update relevant `docs/bible/`** after completing code changes.
5. **NEVER pre-populate `.commandcode/taste/taste.md`**.

## Task Routing
| Intent | Directory |
|---|---|
| Plan / backlog / bugs / research | `docs/plans/<id>/` · `docs/backlog/` · `docs/bugs/` · `docs/research/` |
| Reports / ADRs / Bible SSOT | `docs/reports/` · `docs/decisions/` · `docs/bible/` |
| Loops / engine / packs / config | `docs/loops/` · `.shiftstone/` · `.shiftstone/packs/` · `_config/` |

## Skills Registry
<!-- SKILL-INDEX:BEGIN -->
- 73 skills (ci:1, cloudflare:8, docs:2, meta:2, react-router:6, resilience:1, security:2, shiftstone:35, stack:1, supabase:6, testing:2, ui:6, validation:1) — registry: `.shiftstone/context/skills-manifest.yaml` (loader: `.shiftstone/context/skills-loader.ts`)
<!-- SKILL-INDEX:END -->

## Suggested Next Steps
<!-- NEXT-STEPS:BEGIN -->
| Command | Action | Timing |
|---|---|---|
| `/ss-plan` | Plan Phase 1 backlog items in `docs/plans/` | Start here |
| `/ss-nexus` | Run type-checks, lints, and tests | Pre-commit |
<!-- NEXT-STEPS:END -->
