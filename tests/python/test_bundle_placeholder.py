"""Spec-pack drift detector (Python interpreter, per docs/tech-spec.md).

The suite proves the interpreter tier runs and that the spec pack still says what the Standard must
satisfy, so the documents and the folder cannot drift apart silently.

Amended for D20 (2026-12-11): the Standard is `contributor-standard/` in this repo, one profile with
every member inside it, one LICENSE and one NOTICE.md at the folder root.

Run: python3 -m unittest discover -s tests/python -t tests/python -p test_*.py -v
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
TECH_SPEC = REPO_ROOT / "docs" / "tech-spec.md"

# Expected by docs/tech-spec.md "Verify at build time": python 3.14.9.
EXPECTED_PYTHON = (3, 14)

# Amended in M1c (D20): the folder, one licence and one notice at its root, and the M1 skills inside it.
# This list is the drift detector between the spec pack and the Standard.
STANDARD_PATHS = (
    "contributor-standard/README.md",
    "contributor-standard/LICENSE",
    "contributor-standard/NOTICE.md",
    "contributor-standard/bundle.json",
    "contributor-standard/persona/PERSONA.md",
    "contributor-standard/persona/persona.json",
    "contributor-standard/skills/oss-contribution-workflow/SKILL.md",
    "contributor-standard/skills/oss-contribution-workflow/references/contributor.md",
    "contributor-standard/skills/oss-contribution-workflow/templates/",
    "contributor-standard/skills/oss-rework-runbook/SKILL.md",
    "contributor-standard/skills/oss-issue-craft/SKILL.md",
)

# Four public skills copied in with an origin line each (M1c).
COPIED_MEMBERS = ("github-pr-review-response", "hermaguard-candidate", "simplify-swarm", "test-driven-development")
# Five written for the Standard from private source material, never copied.
REWRITTEN_MEMBERS = (
    "oss-scouting-and-fit",
    "oss-pr-preflight",
    "oss-fork-and-branch-safety",
    "oss-pr-maintenance",
    "oss-ci-failure-triage",
)
REMOVED_SKILLS = ("oss-review-methods", "oss-pr-etiquette")


def read_tech_spec() -> str:
    return TECH_SPEC.read_text(encoding="utf-8")


class InterpreterTierTest(unittest.TestCase):
    def test_python_matches_the_spec_pin(self) -> None:
        self.assertEqual(
            sys.version_info[:2],
            EXPECTED_PYTHON,
            f"spec pins python {EXPECTED_PYTHON[0]}.{EXPECTED_PYTHON[1]}.x, got {sys.version.split()[0]}",
        )


class SpecPackContractTest(unittest.TestCase):
    def test_standard_layout_block_lists_every_expected_path(self) -> None:
        text = read_tech_spec()
        block = re.search(r"### Standard layout.*?```\w*\n(.*?)```", text, re.S)
        self.assertIsNotNone(block, "tech-spec has no Standard layout code block")
        assert block is not None  # narrows the type for the checker

        listed = block.group(1)
        for path in STANDARD_PATHS:
            self.assertIn(path, listed, f"the Standard layout no longer lists {path}")

        # the old agent-personas placement must be gone from the layout block
        self.assertNotIn("bundles/oss-contributor", listed, "the layout still uses the agent-personas paths")
        self.assertNotIn("personas/oss-contributor", listed, "the layout still uses the agent-personas paths")

        text_after = text[block.end() : block.end() + 4000]  # noqa: E501 - block is narrowed above
        for member in COPIED_MEMBERS + REWRITTEN_MEMBERS:
            self.assertIn(member, text_after, f"the layout no longer names the member {member}")
        for removed in REMOVED_SKILLS:
            self.assertNotIn(
                f"skills/{removed}/SKILL.md",
                listed,
                f"{removed} was removed in M1a but is still in the layout",
            )

    def test_gate_script_is_the_declared_caller_for_g1_g3_g6(self) -> None:
        text = read_tech_spec()
        rows = {
            m.group(1): m.group(2)
            for m in re.finditer(r"^\|\s*(G[1-6])\b[^|]*\|\s*([^|]+?)\s*\|", text, re.M)
        }

        for gate in ("G1", "G3", "G6"):
            self.assertIn(gate, rows, f"gate {gate} is not in the gates table")
            self.assertIn(
                "scripts/gate.sh",
                rows[gate],
                f"gate {gate} is no longer called from scripts/gate.sh: {rows[gate]}",
            )

    def test_g2_caller_defaults_to_the_standard_folder(self) -> None:
        """G2 is the no-personal-refs gate; D20 moves its default target into this repo."""
        text = read_tech_spec()
        rows = {
            m.group(1): m.group(2)
            for m in re.finditer(r"^\|\s*(G[1-6])\b[^|]*\|\s*([^|]+?)\s*\|", text, re.M)
        }
        self.assertIn("G2", rows, "gate G2 is not in the gates table")
        self.assertIn("scripts/gate.sh", rows["G2"], f"G2 is no longer called from scripts/gate.sh: {rows['G2']}")
        self.assertIn("contributor-standard", rows["G2"], f"G2 does not default to the Standard folder: {rows['G2']}")


if __name__ == "__main__":
    unittest.main()
