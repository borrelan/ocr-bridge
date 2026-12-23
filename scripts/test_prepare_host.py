"""Exercise configuration refusal without installing or starting anything."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


class InstallerConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="ocr-host-config-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "scripts").mkdir()
        self.script = self.root / "scripts/prepare-host.sh"
        shutil.copyfile(Path(__file__).with_name("prepare-host.sh"), self.script)
        self.base = {
            "OCR_DOCKER_BUNDLE": str(self.root / "missing-bundle"),
            "OCR_NODE_BINARY": "/usr/bin/node",
            "OCR_DATA_ROOT": "/mnt/ocr",
        }

    def run_plan(self, values, inherited, mode="--plan"):
        (self.root / ".env.local").write_text("".join(f"{key}={value}\n" for key, value in values.items()))
        env = {key: value for key, value in os.environ.items() if not key.startswith("OCR_")}
        env.update(inherited)
        return subprocess.run(["bash", str(self.script), mode], env=env, capture_output=True, text=True, timeout=5)

    def test_secret_values_are_never_evaluated_as_shell(self):
        marker = self.root / "unexpected-execution"
        values = dict(self.base, GITHUB_WEBHOOK_SECRET=f"$(touch {marker})")
        result = self.run_plan(values, {})
        self.assertFalse(marker.exists())
        self.assertIn("missing bundled executable: docker", result.stderr)

    def test_quoted_paths_are_literal_and_duplicate_bootstrap_fields_are_refused(self):
        quoted = {key: "'" + value + "'" for key, value in self.base.items()}
        result = self.run_plan(quoted, {})
        self.assertIn("missing bundled executable: docker", result.stderr)
        (self.root / ".env.local").write_text("".join(f"{key}={value}\n" for key, value in self.base.items()) + "OCR_DATA_ROOT=/other\n")
        result = subprocess.run(["bash", str(self.script), "--plan"], env={key: value for key, value in os.environ.items() if not key.startswith("OCR_")}, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("duplicate bootstrap setting", result.stderr)

    def test_inline_comments_cannot_change_bootstrap_values_at_runtime(self):
        for value in ("docker # local execution", "'docker' # local execution"):
            with self.subTest(value=value):
                result = self.run_plan(dict(self.base, OCR_RUNNER=value), {})
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stderr, "prepare-host: invalid bootstrap setting\n")

    def test_conflicting_override_is_refused_before_host_preflight_in_both_modes(self):
        for mode in ("--plan", "--apply"):
            with self.subTest(mode=mode):
                result = self.run_plan(self.base, {"OCR_DATA_ROOT": "/private-override-value"}, mode)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stderr, "prepare-host: conflicting inherited OCR_DATA_ROOT; set it in .env.local or unset the override\n")
                self.assertNotIn("/private-override-value", result.stdout + result.stderr)
                self.assertEqual(result.stdout, "")

    def test_inherited_value_cannot_fill_missing_canonical_runtime_field(self):
        values = {key: value for key, value in self.base.items() if key != "OCR_DATA_ROOT"}
        result = self.run_plan(values, {"OCR_DATA_ROOT": "/mnt/ocr"})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("conflicting inherited OCR_DATA_ROOT", result.stderr)

    def test_missing_canonical_required_field_is_refused_without_override(self):
        values = {key: value for key, value in self.base.items() if key != "OCR_DATA_ROOT"}
        result = self.run_plan(values, {})
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr, "prepare-host: missing OCR_DATA_ROOT in .env.local\n")

    def test_equal_override_reaches_the_same_read_only_preflight_as_baseline(self):
        baseline = self.run_plan(self.base, {})
        equal = self.run_plan(self.base, {"OCR_DATA_ROOT": self.base["OCR_DATA_ROOT"]})
        self.assertEqual(equal.returncode, baseline.returncode)
        self.assertEqual(equal.stderr, baseline.stderr)
        self.assertIn("missing bundled executable: docker", equal.stderr)


if __name__ == "__main__":
    unittest.main()
