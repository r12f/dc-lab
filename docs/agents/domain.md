# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Frontend UI addressing (`spec/app/ui-map.md`)

- Read **`spec/app/ui-map.md`** whenever a task, bug report, or user message references any part of the frontend UI (including Chinese or mixed-language chat shorthands such as `topo.左下.port pools`, `optics.左栏`, or `顶栏.文件栏`).
- Always translate informal chat hints into the single **Canonical UI Path** defined in `spec/app/ui-map.md` (e.g. `topo.left-bottom.port-pools`, `optics.left.tree`, `shell.topbar.project`) when writing specs, issues, pull request descriptions, review comments, and UI test descriptions. Never invent ad-hoc path synonyms or 4-segment paths.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root, or
- **`GLOSSARY-MAP.md`** at the repo root if it exists: it points at one `GLOSSARY.md` per context. Read each one relevant to the topic.
- **`docs/adr/`**: read ADRs that touch the area you're about to work in. In multi-context repos, also check `src/<context>/docs/adr/` for context-scoped decisions.
- **`spec/`**: the module specs, indexed by `spec/README.md`. Read the spec of the module you're about to work in.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill (reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates them lazily when terms or decisions actually get resolved.

## File structure

This repo is single-context:

```
/
├── GLOSSARY.md      ← domain terms (created by /domain-modeling when first needed)
├── docs/adr/        ← decisions (created by /domain-modeling when first needed)
├── spec/            ← module specs; spec/README.md indexes them
└── src/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `GLOSSARY.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
