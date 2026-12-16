# Attribution and provenance

## Author

Author credit: Sahil Saghir.
Copyright (c) 2026 Sahil Saghir.

The Standard is MIT-licensed (see `LICENSE` in this folder). The rest of this repository is
AGPL-3.0-or-later; the two are separate works.

## Licence identity

`LICENSE` in this folder is byte-for-byte the same text as the licence this project's public skill
collection uses. Recorded so drift can be checked without opening the other repository:

    LICENSE  sha256 53b1fbe1cc8bc1c73b26134a01739227be8babfd97513a717783b67e3522c742

## Members written for this Standard

Original composition: Sahil Saghir. These carry no third-party text.

| Member | Origin |
|---|---|
| `oss-contribution-workflow` | written for the Standard (M1) |
| `oss-issue-craft` | written for the Standard (M1) |
| `oss-rework-runbook` | written for the Standard (M1) |
| `oss-scouting-and-fit` | written for the Standard from methods the author applies privately, restated generically |
| `oss-pr-preflight` | same |
| `oss-fork-and-branch-safety` | same |
| `oss-pr-maintenance` | same |
| `oss-ci-failure-triage` | same |
| `oss-evidence-review` | method carried from a review skill by GottZ, with the author's agreement; no text copied, no translation |

`oss-evidence-review` is the one member whose method came from another author. It was read for the
method and rewritten in English for a public reader: the numbering, the internal labels, the
vendor-specific framing and the German-language rules of the source are not part of this folder, and
no sentence was carried across or translated line by line. The author offered the method for this
Standard and it is published here under the folder's MIT licence.

Author credit: GottZ, author of the review method behind `oss-evidence-review`.

The private source material for the rest of the written members is not reproduced, quoted or shipped. Only the method was
carried across, in new wording, with every personal name, path, repository and internal identifier
removed. A private build record (not shipped) lists only the source names, sizes and hash prefixes.

## Members copied from a public collection

Four skills are copied from the author's public skill collection (MIT, same author) so this folder stands
on its own. Each keeps its method unchanged; the file hash identifies the exact revision copied.

| Member | Source path | sha256 of the copied `SKILL.md` |
|---|---|---|
| `github-pr-review-response` | `skills/github-pr-review-response/SKILL.md` | `f4b63d3eabfad3ba7573b9852455f0dd96ccb81ad6cd9c2457be5e969029fd60` |
| `hermaguard-candidate` | `skills/hermaguard-candidate/SKILL.md` | `871320b9d788eecbd588b75e3dc7eae47e34f0fca7784111b050862ebc35bb51` |
| `simplify-swarm` | `skills/simplify-swarm/SKILL.md` | `6c9e71f35b7b37074e182a9672f58e8775fd18b9b7a016b1e14b7f03ad7c6aa6` |
| `test-driven-development` | `skills/test-driven-development/SKILL.md` | `acb04f68f7a96c2b08810a6fe05b8b99afc88b9c674a304f92aa9398feb1c6aa` |

Attribution from the originals is preserved here rather than in per-skill notice files. These are
credit lines in the same form as the author credit above, so the sweep exempts them and prints each one:

- Author credit: Nous Research and Jesse Vincent (superpowers) - source collection credits carried by the copied skills.
- Author credit: Hermes Agent - original composition of `test-driven-development`, per that skill's source notice.

Those names are attribution for MIT material. They are not runtime dependencies, endorsements, or a
description of anyone's private setup, and nothing else in this folder refers to them.

`hermaguard-candidate` came with its own provenance note: original composition by the author, informed by
public research and open-source practice, no third-party text, prompts or code reproduced. The name keeps
the word "candidate" because it has not been through the author's own benchmark; do not read it as a claim.

## Reference guides (ideas restated, no text copied)

Three public guides inform the sequence and habits in the workflow and issue skills. They are linked,
never quoted, so nothing share-alike enters this MIT folder:

- freeCodeCamp, *how-to-contribute-to-open-source* (CC-BY-SA-4.0)
- firstcontributions/first-contributions
- GitHub Docs, *Contributing to a project*

Every sentence in this folder that resembles them is a restatement in original words. The overlap check
in `scripts/no_copy_check.py` reports zero shared 8-word shingles against all three.
