#!/usr/bin/env python3
"""Fetch the pinned official OCR CLI for direct qualification, outside Git."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import tempfile
import urllib.request


def digest(path):
    # Do not follow a concurrent winner's symlink or block on a special file.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise RuntimeError('OCR artifact must be a regular file')
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def main():
    root = Path(__file__).resolve().parents[1]
    lock = json.loads((root / 'deploy/runtime.lock.json').read_text())['ocr']
    destination = root / '.local/artifacts' / f"ocr-v{lock['version']}-linux-amd64"
    if destination.is_file():
        if digest(destination) != lock['sha256']:
            raise RuntimeError('Existing OCR artifact differs from the pinned hash')
        print(f'Pinned OCR {lock["version"]} already verified')
        return
    free = shutil.disk_usage(root).free
    if free < max(10 * 1024**3, shutil.disk_usage(root).total * .05):
        raise RuntimeError('Insufficient artifact filesystem capacity')
    destination.parent.mkdir(parents=True, exist_ok=True)
    staged = None
    try:
        with tempfile.NamedTemporaryFile(dir=destination.parent, prefix='.ocr-', delete=False) as stream:
            staged = Path(stream.name)
            with urllib.request.urlopen(lock['url'], timeout=60) as response:
                total = 0
                while block := response.read(1024 * 1024):
                    total += len(block)
                    if total > 128 * 1024**2:
                        raise RuntimeError('OCR artifact exceeds the bounded download size')
                    stream.write(block)
            stream.flush()
            os.fsync(stream.fileno())
        if digest(staged) != lock['sha256']:
            raise RuntimeError('OCR release hash mismatch')
        staged.chmod(0o755)
        # Exclusive link preserves a concurrently created artifact; never overwrite it.
        try:
            os.link(staged, destination)
        except FileExistsError:
            if digest(destination) != lock['sha256']:
                raise RuntimeError('Existing OCR artifact differs from the pinned hash')
            print(f'Pinned OCR {lock["version"]} already verified')
            return
        print(f'Pinned OCR {lock["version"]} downloaded and verified')
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


if __name__ == '__main__':
    main()
