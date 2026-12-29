#!/usr/bin/env python3
"""Check source candidates and staged bytes before publishing the public fork."""
import argparse
import ipaddress
import os
from pathlib import Path
import re
import subprocess
import sys

PRIVATE_NETWORKS = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
IPV4 = re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)")
TOKEN = re.compile(r"(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|oma_live_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{30,})")
KEY = re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----(?:\s|\\n)+[A-Za-z0-9+/=]{32,}")
MAX_SOURCE_BYTES = 2 * 1024 * 1024


def issues(name: str, data: bytes, markers=()):
    path = Path(name)
    found = []
    if ".local" in path.parts or "secrets" in path.parts or path.name in {".env", ".env.local", ".secrets.toml", "app.json", "installation.json", "conversion.json", "credentials.json", "auth.json", "hosts.yml", "llm-token"}:
        found.append("private configuration path")
    if path.name.startswith(".env.") and path.name != ".env.example":
        found.append("private environment file")
    if path.suffix.lower() in {".pem", ".p12", ".pfx", ".key"}:
        found.append("credential file")
    text = data.decode("utf-8", errors="replace")
    if TOKEN.search(text) or KEY.search(text):
        found.append("credential-shaped content")
    for match in IPV4.finditer(text):
        value = match.group(0)
        try:
            address = ipaddress.ip_address(value)
        except ValueError:
            continue
        # The three canonical RFC1918 CIDRs are public standards, not host addresses.
        reference = any(address == network.network_address
                        and text[match.end():].startswith("/" + str(network.prefixlen))
                        for network in PRIVATE_NETWORKS)
        if not reference and any(address in network for network in PRIVATE_NETWORKS):
            found.append("private network address")
            break
    if any(marker and marker.casefold() in text.casefold() for marker in markers):
        found.append("private installation marker")
    return sorted(set(found))


def check(root: Path, markers=()):
    names = subprocess.check_output(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    ).decode().split("\0")
    failures = {}
    for name in sorted(set(filter(None, names))):
        target = root / name
        findings = issues(name, b"", markers)
        if target.is_symlink():
            data = os.readlink(target).encode()
        elif target.is_file():
            with target.open("rb") as stream:
                data = stream.read(MAX_SOURCE_BYTES + 1)
        else:
            data = b""
        if len(data) > MAX_SOURCE_BYTES:
            findings.append("oversized source artifact; store runtime artifacts outside Git")
        else:
            findings += issues(name, data, markers)
        if findings:
            failures.setdefault(name, set()).update(findings)

    # Enumerate the index independently: a deleted, oversized or substituted
    # working copy must never conceal staged bytes (including merge stages).
    index = subprocess.check_output(["git", "-C", str(root), "ls-files", "--stage", "-z"])
    for entry in filter(None, os.fsdecode(index).split("\0")):
        header, name = entry.split("\t", 1)
        mode, oid, _stage = header.split()
        findings = issues(name, b"", markers)
        if mode != "160000":  # Gitlinks name commits, not publishable file bytes.
            size = int(subprocess.check_output(["git", "-C", str(root), "cat-file", "-s", oid]))
            if size > MAX_SOURCE_BYTES:
                findings.append("oversized staged artifact; store runtime artifacts outside Git")
            else:
                with subprocess.Popen(["git", "-C", str(root), "cat-file", "blob", oid],
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as staged:
                    data = staged.stdout.read(MAX_SOURCE_BYTES + 1)
                    if len(data) > MAX_SOURCE_BYTES:
                        staged.kill()
                        findings.append("oversized staged artifact; store runtime artifacts outside Git")
                    elif staged.wait(timeout=10) != 0:
                        raise RuntimeError("Cannot read staged publication bytes")
                    else:
                        findings += issues(name, data, markers)
        if findings:
            failures.setdefault(name, set()).update(findings)
    return [(name, sorted(messages)) for name, messages in sorted(failures.items())]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    raw = os.environ.get("GITREVIEW_PRIVATE_MARKERS", "")
    if not raw:
        env = args.root / ".env.local"
        if env.is_file():
            for line in env.read_text().splitlines():
                if line.startswith("GITREVIEW_PRIVATE_MARKERS="):
                    raw = line.split("=", 1)[1].strip().strip("\"'")
    failures = check(args.root, [s.strip() for s in raw.split(",") if s.strip()])
    for name, messages in failures:
        print(f"{name}: {', '.join(messages)}", file=sys.stderr)
    if failures:
        return 1
    print("Publication check passed: source candidates and staged bytes checked.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
