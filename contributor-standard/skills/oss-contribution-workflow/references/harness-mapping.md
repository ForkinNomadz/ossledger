# Harness mapping

Documentation only. This bundle promises no installer, and every harness is free to change its own
loading rules; what follows is how to point a harness at these files today.

## What the bundle actually is

Portable Markdown and JSON: a persona (`PERSONA.md`, `persona.json`), its member skills
(`SKILL.md` plus `references/`, `templates/`, `LICENSE`, `NOTICE.md`) and one bundle manifest
(`bundle.json`) naming the members. Nothing in it imports a runtime, calls a network service or
assumes a particular agent framework. The rules are read by a model; the file layout is read by
whoever installs it.

## SKILL.md harnesses (Hermes-style, and the same shape in several others)

A SKILL.md harness discovers skills by directory and reads YAML frontmatter (`name`, `description`,
`license`) plus the Markdown body. To load the bundle:

1. Copy the six member directories from `skills/` into the harness's skill directory, keeping each
   directory name: the frontmatter `name` must match its directory or strict loaders reject it.
2. Copy `personas/oss-contributor/PERSONA.md` in as the profile's system or persona prompt. It is
   written to be read as instructions, not as documentation.
3. Keep `references/` and `templates/` beside each `SKILL.md`: the bodies link to them by relative
   path, and a loader that flattens files will leave dead links.
4. Load the persona only after the members are installed, as `persona.json` says under `activation`.
   A persona naming skills that are not present is worse than no persona.

Harnesses differ in whether they auto-discover skills or require a list. If yours requires a list,
the six member names in `bundle.json` are the complete set.

## AGENTS.md harnesses

An `AGENTS.md` harness reads one repository-level file at the start of a session. Map the bundle
like this:

- Paste `personas/oss-contributor/PERSONA.md` under a heading such as `## Contribution rules`, and
  `skills/oss-contribution-workflow/references/contributor.md` under
  `## Contribution precedence`. The precedence document is the part that must not be summarised:
  it is the contract about which rule wins.
- Copy the four templates into the repository, or link them where the harness can read files.
- Do not paste the six skill bodies into `AGENTS.md`. They are workflow detail; a session-start file
  that carries all of it crowds out the repository's own instructions, which the bundle says win.

## CLAUDE.md harnesses

Same mapping, different file name: `CLAUDE.md` at the repository root, with the persona and the
precedence document inlined and the skills left on disk. If the harness supports nested
`CLAUDE.md` files, put the contribution rules at the root and leave the repository's own guidance
where the project already keeps it.

## What the harness must not do

- It must not let the bundle override the target repository's contribution rules. The bundle's first
  sentence is that the target repo wins; a harness that concatenates both without the precedence
  document inverts that.
- It must not carry a personal overlay. Anything specific to one operator belongs in that operator's
  own store, not in a public bundle.
- It must not grant the bundle permissions. Pushing, commenting, requesting review and merging are the
  host's and the user's decisions, and every skill in the bundle ends by handing back instead.

## Not covered

No installer, no package registry publication, no automatic update path. If a harness grows a bundle
format, this note will need updating rather than the skills, which are plain Markdown on purpose.
