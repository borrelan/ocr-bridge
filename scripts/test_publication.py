import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("publication", Path(__file__).with_name("check-publication.py"))
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


class PublicationTests(unittest.TestCase):
    def test_sentence_period_ends_an_address_but_numeric_components_continue_it(self):
        address = b".".join((b"192", b"168", b"9", b"23"))
        for ending in (b".", b". Next sentence.", b".\n"):
            with self.subTest(ending=ending):
                self.assertIn("private network address", publication.issues("README.md", b"Connect to " + address + ending))
        for sequence in (address + b".5", b"1." + address + b".", address + b"0a"):
            with self.subTest(sequence=sequence):
                self.assertEqual(publication.issues("README.md", sequence), [])

    def test_generic_examples_and_loopback_are_allowed(self):
        self.assertEqual(publication.issues(".env.example", b"URL=https://example.com\nHOST=127.0.0.1\n"), [])

    def test_private_network_and_installation_markers_are_refused(self):
        address = b"HOST=" + b"192." + b"168.9.2"
        self.assertIn("private network address", publication.issues("config.json", address))
        self.assertIn("private installation marker", publication.issues("config.json", b"private-install.invalid", ["private-install.invalid"]))

    def test_forced_private_paths_and_credentials_are_refused(self):
        self.assertTrue(publication.issues(".local/state.json", b"{}"))
        self.assertTrue(publication.issues(".env.local", b"SETTING=value"))
        self.assertTrue(publication.issues("app.json", b"{}"))
        self.assertTrue(publication.issues("key.pem", b"placeholder"))
        self.assertTrue(publication.issues("code.mjs", ("ghp_" + "x" * 40).encode()))

    def test_conversion_response_is_a_credential_path(self):
        self.assertIn("private configuration path", publication.issues("conversion.json", b"{}"))

    def test_staged_secret_is_checked_when_working_file_is_deleted_or_oversized(self):
        for working_state in ("deleted", "oversized"):
            with self.subTest(working_state=working_state), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                git = lambda *args: subprocess.run(["git", "-C", tmp, *args], check=True, capture_output=True)
                git("init", "-q")
                target = root / "config.json"
                target.write_text("TOKEN=" + "ghp_" + "x" * 40)
                git("add", "config.json")
                if working_state == "deleted":
                    target.unlink()
                else:
                    target.write_bytes(b"x" * (2 * 1024 * 1024 + 1))
                findings = dict(publication.check(root)).get("config.json", [])
                self.assertIn("credential-shaped content", findings)

    def test_oversized_staged_blob_is_rejected_with_small_or_absent_working_file(self):
        for working_state in ("deleted", "small"):
            with self.subTest(working_state=working_state), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                git = lambda *args: subprocess.run(["git", "-C", tmp, *args], check=True, capture_output=True)
                git("init", "-q")
                target = root / "large.txt"
                target.write_bytes(b"x" * (2 * 1024 * 1024 + 1))
                git("add", "large.txt")
                if working_state == "deleted":
                    target.unlink()
                else:
                    target.write_text("safe")
                findings = dict(publication.check(root)).get("large.txt", [])
                self.assertTrue(any("oversized" in finding and "staged" in finding for finding in findings))

    def test_ignored_configuration_stays_out_and_staged_private_bytes_cannot_hide(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git = lambda *args: subprocess.run(["git", "-C", tmp, *args], check=True, capture_output=True)
            git("init", "-q")
            (root / ".gitignore").write_text(".env.local\n.local/\n")
            (root / ".env.local").write_text("SECRET=private")
            (root / "config.json").write_text("https://example.com")
            git("add", ".gitignore", "config.json")
            self.assertEqual(publication.check(root), [])
            git("add", "-f", ".env.local")
            self.assertTrue(publication.check(root))
            git("rm", "--cached", "-f", ".env.local")
            (root / "config.json").write_text("TOKEN=" + "ghp_" + "x" * 40)
            git("add", "config.json")
            (root / "config.json").write_text("https://example.com")
            self.assertTrue(publication.check(root))


if __name__ == "__main__":
    unittest.main()
