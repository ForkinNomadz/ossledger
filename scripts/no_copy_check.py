#!/usr/bin/env python3
"""Check that no sentence in the Contributor Standard was copied from its sources.

Three source sets, three numbers, because the three risks are different:

  1. **the three reference guides** (docs/decisions.md D2): ideas restated, never copied. One copied
     sentence would put a share-alike obligation on an MIT folder.
  2. **the operator's private contribution skills**: read for the method, then rewritten generic. They
     carry names, paths, repositories and infrastructure that must not reach a public folder, and a
     copied sentence would carry them with it.
  3. **the German review skill by GottZ** (M1d): the method behind `oss-evidence-review`. It is a
     different author's text with no stated licence, so a copied run would be both a plagiarism and a
     permission problem. A translation shares no 8-word run by construction, which is why this set is
     checked for carried runs of the SOURCE text rather than for an English echo: the rewrite was done
     from a summary of the method, never sentence by sentence, and nothing of the source's numbering,
     labels or German phrasing survives.

Method: normalise both sides (lowercase, strip code blocks, keep link labels, drop punctuation), then
compare 8-word shingles. Eight words is long enough that a shared shingle is a copied clause and short
enough that ordinary technical phrasing does not collide.

Neither source set is stored in this repository. Private sources are read where they live; only names,
sizes and hash prefixes appear in the report, and `--index-out` writes that inventory.

  python3 scripts/no_copy_check.py --sources /tmp/reference-guides \
      --index-out /tmp/private-source-index.txt
  python3 scripts/no_copy_check.py --planted-failure --sources /tmp/reference-guides

Exit: 0 no overlap, 1 overlap found, 2 bad input.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import pathlib
import re
import shutil
import sys
import tempfile

N = 8
DEFAULT_PRIVATE = pathlib.Path.home() / ".hermes" / "skills"

# Where the review-method source lives is the operator's business, not this repository's:
# pass --german-sources or set OSSLEDGER_REVIEW_SOURCE. Without either, that comparison is
# reported as SKIPPED, never as clean.
GERMAN_DEFAULT = pathlib.Path(os.environ["OSSLEDGER_REVIEW_SOURCE"]) if os.environ.get("OSSLEDGER_REVIEW_SOURCE") else None

PRIVATE_SOURCES = [
    "software-development/opensource-contributions",
    "devops/oss-contribution-pipeline",
    "upstream-pr-preflight",
    "github/release-evidence-reconciliation",
    "github/fork-branch-safety",
    "github/github-pr-workflow",
    "devops/upstream-pr-maintenance",
    "github/upstream-pr-resubmission",
    "software-development/failing-test-triage",
    "software-development/systematic-debugging",
]


def words(text: str) -> list[str]:
    text = re.sub(r"```.*?```", " ", text, flags=re.S)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"[^a-z0-9 ]+", " ", text.lower())
    return text.split()


def shingles(tokens: list[str]) -> set[str]:
    return {" ".join(tokens[i : i + N]) for i in range(len(tokens) - N + 1)}


def standard_markdown(root: pathlib.Path) -> list[pathlib.Path]:
    return sorted(path for path in root.rglob("*.md") if path.is_file())


def load_private(root: pathlib.Path) -> dict[str, pathlib.Path]:
    found: dict[str, pathlib.Path] = {}
    for rel in PRIVATE_SOURCES:
        path = root / rel / "SKILL.md"
        if path.is_file():
            found[rel] = path
        else:
            print(f"  MISSING private source: {rel}", file=sys.stderr)
    return found


def load_german(root: pathlib.Path) -> dict[str, pathlib.Path]:
    """The four files of the German review skill: SKILL.md and its three references."""
    found: dict[str, pathlib.Path] = {}
    if not root.is_dir():
        return found
    for path in sorted(root.rglob("*.md")):
        found[str(path.relative_to(root))] = path
    return found


def compare(
    files: list[pathlib.Path], root: pathlib.Path, corpus: dict[str, set[str]], label: str
) -> int:
    shared_total = 0
    mine_total = 0
    for path in files:
        mine = shingles(words(path.read_text(encoding="utf-8", errors="replace")))
        mine_total += len(mine)
        hits = {name: sorted(mine & other) for name, other in corpus.items() if mine & other}
        total = sum(len(values) for values in hits.values())
        shared_total += total
        rel = path.relative_to(root)
        if hits:
            print(f"  {rel}: {len(mine)} shingles, OVERLAP {total}")
            for name, matches in hits.items():
                for match in matches[:5]:
                    print(f"    {name} shingle sha256[0:12]={hashlib.sha256(match.encode()).hexdigest()[:12]}")
        else:
            print(f"  {rel}: {len(mine)} shingles, overlap none")
    print(f"  {label}: {mine_total} shingles checked, {shared_total} shared {N}-grams")
    return shared_total


def planted_failure(
    root: pathlib.Path, corpora: dict[str, dict[str, pathlib.Path]]
) -> int:
    """Copy a run of words out of each source set into a scratch copy, per set, and prove the check sees it.

    The copied run never enters this repository: it lives in a temporary directory that is deleted, and
    only the shingle hash is printed. A checker that has never failed is not evidence - and a set that
    has never been asked to fail is not checked at all.
    """
    if not any(corpora.values()):
        print("planted failure: no source sets found, cannot run", file=sys.stderr)
        return 2

    result = 0
    for label, sources in corpora.items():
        if not sources:
            print(f"planted failure ({label}): no sources found, SKIPPED", file=sys.stderr)
            result = 1
            continue
        name, path = sorted(sources.items())[0]
        tokens = words(path.read_text(encoding="utf-8", errors="replace"))
        if len(tokens) < 220:
            print(f"planted failure ({label}): {name} is too short to sample", file=sys.stderr)
            result = 1
            continue
        steal = " ".join(tokens[200:212])

        with tempfile.TemporaryDirectory(prefix="no-copy-planted-") as tmp:
            copy = pathlib.Path(tmp) / "contributor-standard"
            shutil.copytree(root, copy)
            target = copy / "skills/oss-contribution-workflow/SKILL.md"
            target.write_text(target.read_text(encoding="utf-8") + f"\n\n{steal}\n", encoding="utf-8")

            corpus = {
                key: shingles(words(value.read_text(encoding="utf-8", errors="replace")))
                for key, value in sources.items()
            }
            planted = shingles(words(steal)) & corpus[name]
            hits = sum(len(shingles(words(target.read_text(encoding="utf-8"))) & other) for other in corpus.values())

            print(f"planted failure ({label}):")
            print(f"  planted a 12-word run from {name}; its shingles: {len(planted)}, sha256[0:12]={hashlib.sha256(steal.encode()).hexdigest()[:12]}")
            print(f"  shared shingles found in the scratch copy: {hits}")
            if hits == 0:
                print("  FAIL: the check did not notice a copied run, so a clean number proves nothing")
                result = 1
            else:
                print("  PASS: the check catches a copied run; the clean result on the real folder means something")
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--standard", type=pathlib.Path, default=pathlib.Path("contributor-standard"))
    parser.add_argument("--sources", type=pathlib.Path, help="directory of the three fetched reference guides")
    parser.add_argument("--private-sources", type=pathlib.Path, default=DEFAULT_PRIVATE)
    parser.add_argument(
        "--german-sources",
        type=pathlib.Path,
        default=GERMAN_DEFAULT,
        help="the German review skill the evidence-review method came from (read, never copied)",
    )
    parser.add_argument("--index-out", type=pathlib.Path, help="write names, sizes and hash prefixes only")
    parser.add_argument("--planted-failure", action="store_true")
    args = parser.parse_args()

    root = args.standard.resolve()
    if not root.is_dir():
        print(f"no Standard folder at {root}", file=sys.stderr)
        return 2

    private = load_private(args.private_sources)
    german = load_german(args.german_sources) if args.german_sources else {}
    print(f"shingle size: {N} words")
    print(f"private sources found: {len(private)} of {len(PRIVATE_SOURCES)}")
    print(f"german review skill files found: {len(german)}")

    if args.index_out:
        lines = ["# Private source index (names, sizes and hash prefixes only - no text)", ""]
        for rel, path in sorted(private.items()):
            raw = path.read_bytes()
            lines.append(
                f"{rel}  {len(raw):>7} bytes  sha256={hashlib.sha256(raw).hexdigest()[:16]}  "
                f"shingles={len(shingles(words(raw.decode('utf-8', errors='replace'))))}"
            )
        args.index_out.parent.mkdir(parents=True, exist_ok=True)
        args.index_out.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"wrote {args.index_out}")

    if args.planted_failure:
        return planted_failure(root, {"private sources": private, "german review skill": german})

    if not args.sources:
        print("--sources is required (the guides are not stored in this repo)", file=sys.stderr)
        return 2

    files = standard_markdown(root)
    result = 0

    if private:
        print("\nvs the operator's private contribution skills:")
        corpus = {
            key: shingles(words(value.read_text(encoding="utf-8", errors="replace")))
            for key, value in private.items()
        }
        if compare(files, root, corpus, "private sources"):
            result = 1
    else:
        print("\nvs private sources: SKIPPED - none found at the given path", file=sys.stderr)

    if german:
        print("\nvs the German review skill the evidence-review method came from:")
        corpus = {
            key: shingles(words(value.read_text(encoding="utf-8", errors="replace")))
            for key, value in german.items()
        }
        for key, value in sorted(german.items()):
            raw = value.read_bytes()
            print(f"  source {key}: {len(corpus[key])} shingles, sha256={hashlib.sha256(raw).hexdigest()[:16]}")
        if compare(files, root, corpus, "german review skill"):
            result = 1
    else:
        print("\nvs the german review skill: SKIPPED - no files at the given path", file=sys.stderr)
        result = 1

    guides = sorted(path for path in args.sources.iterdir() if path.is_file())
    if not guides:
        print(f"no reference guides in {args.sources}", file=sys.stderr)
        return 2
    print("\nvs the three reference guides:")
    corpus = {}
    for path in guides:
        raw = path.read_bytes()
        corpus[path.name] = shingles(words(raw.decode("utf-8", errors="replace")))
        print(
            f"  guide {path.name}: {len(corpus[path.name])} shingles, "
            f"sha256={hashlib.sha256(raw).hexdigest()[:16]}"
        )
    if compare(files, root, corpus, "reference guides"):
        result = 1

    print("\nTOTAL:", "clean" if result == 0 else "overlap found")
    return result


if __name__ == "__main__":
    raise SystemExit(main())
