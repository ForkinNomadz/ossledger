"""The precedence probe's lint items (fix round, lane C, LOW clean-up).

The probe is a development tool that talks to a model endpoint the operator names. The audit's
two findings: the URL opener accepts any scheme (S310), and one dict is built from a generator
(C402). Both are checked here: the scheme is an allow-list the probe enforces before it opens
anything, and `ruff` finds nothing when it is installed.

Run: python3 -m unittest discover -s tests/python -t tests/python -p test_*.py -v
"""

from __future__ import annotations

import importlib.util
import shutil
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
PROBE = REPO_ROOT / "scripts" / "precedence_probe.py"


def load_probe():
    spec = importlib.util.spec_from_file_location("precedence_probe", PROBE)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ProbeEndpointScheme(unittest.TestCase):
    def test_only_http_and_https_endpoints_are_opened(self):
        probe = load_probe()
        for endpoint in ("file:///etc/passwd", "ftp://example.org/v1", "gopher://example.org", "/just/a/path", ""):
            # The message, not just the type: a file: endpoint that was opened and failed to parse as
            # JSON is also a ValueError, and must not pass for a refusal.
            with self.assertRaisesRegex(ValueError, "must start with http", msg=endpoint):
                probe.call(endpoint, "m", "s", "u", 1, 1, False)

    def test_an_https_endpoint_gets_as_far_as_the_network(self):
        probe = load_probe()
        # A reserved TLD that never resolves: the scheme check passes and the failure is the network's.
        with self.assertRaises(OSError):
            probe.call("https://endpoint.invalid/v1", "m", "s", "u", 1, 1, False)


class ProbeLintClean(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ruff"), "ruff is not installed here")
    def test_ruff_finds_nothing_for_the_audited_rules(self):
        run = subprocess.run(
            ["ruff", "check", "--select", "S310,C4", str(PROBE)],
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual(run.returncode, 0, run.stdout[-800:])

    def test_the_dict_is_built_by_a_comprehension(self):
        self.assertNotIn("dict((", PROBE.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
