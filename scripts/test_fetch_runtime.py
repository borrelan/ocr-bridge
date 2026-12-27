"""Exercise artifact publication with deterministic concurrent winners."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("fetch_runtime", Path(__file__).with_name("fetch-runtime.py"))
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


class RuntimePublicationTests(unittest.TestCase):
    def test_concurrent_winner_is_verified_and_never_replaced(self):
        for kind in ("download", "exact", "different", "symlink", "directory"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(prefix="ocr-fetch-") as tmp:
                root = Path(tmp)
                (root / "deploy").mkdir()
                payload = b"pinned artifact"
                lock = {"version": "test", "sha256": hashlib.sha256(payload).hexdigest(), "url": "https://example.invalid/artifact"}
                (root / "deploy/runtime.lock.json").write_text(json.dumps({"ocr": lock}))
                destination = root / ".local/artifacts/ocr-vtest-linux-amd64"
                winner_inode = []
                real_link = runtime.os.link

                def publish_winner(staged, target):
                    if kind == "download":
                        real_link(staged, target)
                        winner_inode.append(target.lstat().st_ino)
                        return
                    if kind == "symlink":
                        winner = root / "winner"
                        winner.write_bytes(payload)
                        target.symlink_to(winner)
                    elif kind == "directory":
                        target.mkdir()
                    else:
                        target.write_bytes(payload if kind == "exact" else b"different artifact")
                    winner_inode.append(target.lstat().st_ino)
                    raise FileExistsError("concurrent publication")

                with patch.object(runtime, "__file__", str(root / "scripts/fetch-runtime.py")), \
                     patch.object(runtime.shutil, "disk_usage", return_value=SimpleNamespace(free=20 * 1024**3, total=100 * 1024**3)), \
                     patch.object(runtime.urllib.request, "urlopen", return_value=io.BytesIO(payload)), \
                     patch.object(runtime.os, "link", side_effect=publish_winner):
                    if kind in ("download", "exact"):
                        runtime.main()
                        # An already-published regular artifact is independently
                        # checked without another download or publication attempt.
                        runtime.main()
                        self.assertEqual(runtime.urllib.request.urlopen.call_count, 1)
                        self.assertEqual(runtime.os.link.call_count, 1)
                    elif kind == "different":
                        with self.assertRaisesRegex(RuntimeError, "differs from the pinned hash"):
                            runtime.main()
                    else:
                        with self.assertRaises((RuntimeError, OSError)):
                            runtime.main()
                self.assertEqual(destination.lstat().st_ino, winner_inode[0])
                if kind != "directory":
                    self.assertEqual(destination.read_bytes(), b"different artifact" if kind == "different" else payload)
                self.assertEqual(list(destination.parent.glob(".ocr-*")), [])


if __name__ == "__main__":
    unittest.main()
