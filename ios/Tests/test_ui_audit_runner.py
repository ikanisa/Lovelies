import hashlib
import importlib.util
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts/build-ios-ui-audit.py"
spec = importlib.util.spec_from_file_location("build_ios_ui_audit", SCRIPT)
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

# Compiler inputs recorded in the 25 October reference UI checkpoint.
PINS = {
    "baseline": "cef012a6a4a9d373ec6e91e27dfc50c8c8dcf967de437eb9dc4ec64c6e3979da",
    "bounded-followup": "fd37ced7289a03e2ba99dcd1f69972cc5397e451cb5c1d8005ab83253bd1da87",
    "filtered-search": "0d6af26b623f72b5fa70d6fda76e7552e46312a3f5a60d85eab354879cb60a6c",
}


class UIAuditRunnerTests(unittest.TestCase):
    def test_maintained_source_reproduces_all_three_qualified_inputs(self):
        self.assertEqual(runner.DEFAULT_SOURCE, ROOT / "ios/Tests/UIAudit/LoveliesFrontendAudit.swift")
        complete = runner.DEFAULT_SOURCE.read_bytes()
        for suite, expected_cases in (("baseline", 7), ("bounded-followup", 8), ("filtered-search", 9)):
            with self.subTest(suite=suite):
                source = runner.compiler_input(complete, suite)
                self.assertEqual(hashlib.sha256(source).hexdigest(), PINS[suite])
                numbers = sorted(int(n) for n in re.findall(rb"^    func test(\d\d)", source, re.MULTILINE))
                self.assertEqual(numbers, list(range(1, expected_cases + 1)))
                self.assertEqual(runner.compiler_input(source, None), source)

    def test_focused_schemes_select_only_the_qualified_case(self):
        expected = {
            "baseline": [],
            "bounded-followup": ["LoveliesFrontendAudit/test08BoundedRecipientAndReadNotificationFollowups()"],
            "filtered-search": ["LoveliesFrontendAudit/test09MaximumFilteredSearchPhysicalReachability()"],
        }
        with tempfile.TemporaryDirectory() as scratch:
            for suite, identifiers in expected.items():
                path = Path(scratch) / f"{suite}.xcscheme"
                runner.write_scheme(path, runner.SUITES[suite])
                cases = ET.parse(path).findall(".//TestableReference/SelectedTests/Test")
                self.assertEqual([case.get("Identifier") for case in cases], identifiers)

    def test_unpinned_suite_is_rejected_before_creating_an_output(self):
        with tempfile.TemporaryDirectory() as scratch:
            output = Path(scratch) / "runner"
            result = subprocess.run(
                [sys.executable, str(SCRIPT), "--suite", "filtered-search", "--source-sha256",
                 PINS["baseline"], "--output", str(output), "--developer-dir", scratch],
                capture_output=True, text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("SHA256 for the selected suite", result.stderr)
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
