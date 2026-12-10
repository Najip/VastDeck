#!/usr/bin/env python3
"""Pins, and checks the pin of, the cloudflared release VastDeck uses
(src-tauri/cloudflared.json). cloudflared is Cloudflare's tunnel program, for the
coming Cloudflare Tunnel feature. The desktop app downloads Cloudflare's own file on
first use; the Android module builds the same release from source, at the commit
pinned under "android" (Cloudflare publishes no Android build).

  python3 tools/cloudflared_pin.py check [--local DIR]   download every pinned file
                                                         (or read it from DIR) and
                                                         compare size and SHA-256
  python3 tools/cloudflared_pin.py latest                say whether Cloudflare has a
                                                         newer release than the pin
  python3 tools/cloudflared_pin.py bump [VERSION]        pin the latest (or VERSION)

Each file is also compared with GitHub's own record of it (the SHA-256 "digest" of a
release file) and with the checksums Cloudflare lists in the release notes, when
those can be read, and the Android commit with the commit the release tag names.
Set GITHUB_TOKEN to avoid the API's rate limit.
"""
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import urllib.request

PIN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src-tauri", "cloudflared.json")
REPO = "cloudflare/cloudflared"
URL = "https://github.com/cloudflare/cloudflared/releases/download/{version}/{name}"
# Which official file each system uses. Windows on arm64 runs the x64 file:
# Cloudflare publishes no arm64 build for Windows.
FILES = {
    "windows-x86_64": ("cloudflared-windows-amd64.exe", None),
    "windows-aarch64": ("cloudflared-windows-amd64.exe", None),
    "linux-x86_64": ("cloudflared-linux-amd64", None),
    "linux-aarch64": ("cloudflared-linux-arm64", None),
    "macos-x86_64": ("cloudflared-darwin-amd64.tgz", "tgz"),
    "macos-aarch64": ("cloudflared-darwin-arm64.tgz", "tgz"),
}


def request(url, accept=None):
    req = urllib.request.Request(url, headers={"User-Agent": "VastDeck-pin-tool"})
    if accept:
        req.add_header("Accept", accept)
    token = os.environ.get("GITHUB_TOKEN")
    if token and url.startswith("https://api.github.com/"):
        req.add_header("Authorization", "Bearer " + token)
    return urllib.request.urlopen(req, timeout=60)


def release(version=None):
    """GitHub's record of a release, or None when the API cannot be read."""
    path = f"tags/{version}" if version else "latest"
    try:
        with request(f"https://api.github.com/repos/{REPO}/releases/{path}", "application/vnd.github+json") as r:
            return json.load(r)
    except Exception as e:  # noqa: BLE001 - any failure just means "no second opinion"
        print(f"note: GitHub's release record could not be read ({e}); checking the files alone.")
        return None


def tag_commit(version):
    """The commit Cloudflare's release tag names: "" when there is no such tag, None
    when git cannot reach GitHub."""
    tag = f"refs/tags/{version}"
    try:
        out = subprocess.run(["git", "ls-remote", f"https://github.com/{REPO}", tag, tag + "^{}"],
                             capture_output=True, text=True, timeout=120, check=True).stdout
    except Exception as e:  # noqa: BLE001 - reported, and then the check goes on without it
        print(f"note: the release tag could not be read with git ({e}).")
        return None
    refs = {}
    for line in out.splitlines():
        sha, _, ref = line.partition("\t")
        refs[ref.strip()] = sha.strip()
    # An annotated tag is listed twice: the tag itself, and (^{}) the commit it names.
    return refs.get(tag + "^{}") or refs.get(tag) or ""


def notes_checksum(body, name):
    """The SHA-256 Cloudflare lists for `name` in the release notes, if any."""
    for line in (body or "").splitlines():
        if name in line:
            m = re.search(r"\b([0-9a-fA-F]{64})\b", line)
            if m:
                return m.group(1).lower()
    return None


def measure(version, name, local=None, archive=None):
    """SHA-256 and size of a release file and, for an archive, the SHA-256 of the
    cloudflared program inside it."""
    if local:
        with open(os.path.join(local, name), "rb") as f:
            data = f.read()
    else:
        with request(URL.format(version=version, name=name)) as r:
            data = r.read()
    inner = None
    if archive == "tgz":
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:
            member = next(m for m in t.getmembers() if m.isfile() and os.path.basename(m.name) == "cloudflared")
            inner = hashlib.sha256(t.extractfile(member).read()).hexdigest()
    return hashlib.sha256(data).hexdigest(), len(data), inner


def second_opinions(rel, name, sha, inner=None):
    """Compares `sha` with GitHub's digest and the release notes. Returns problems."""
    if not rel:
        return []
    problems = []
    asset = next((a for a in rel.get("assets", []) if a.get("name") == name), None)
    digest = (asset or {}).get("digest") or ""
    if digest.startswith("sha256:") and digest[7:].lower() != sha:
        problems.append(f"{name}: GitHub records SHA-256 {digest[7:]}, the file has {sha}")
    listed = notes_checksum(rel.get("body"), name)
    # For the macOS archives the notes list the checksum of the program inside.
    if listed and listed not in (sha, inner):
        problems.append(f"{name}: the release notes list {listed}, the file has {sha}"
                        + (f" and the program in it {inner}" if inner else ""))
    if not digest and not listed:
        print(f"note: no published checksum found for {name}")
    return problems


def check(local=None):
    pin = json.load(open(PIN))
    version = pin["version"]
    rel = release(version)
    problems, seen = [], {}
    for key, f in pin["files"].items():
        name = f["name"]
        if name not in seen:
            # Each file once, even when two systems share it.
            seen[name] = measure(version, name, local, f.get("archive"))
            problems += second_opinions(rel, name, seen[name][0], seen[name][2])
        sha, size, _ = seen[name]
        if sha != f["sha256"] or size != f["size"]:
            problems.append(f"{key}: pinned {f['sha256']} ({f['size']} bytes), the file is {sha} ({size} bytes)")
        print(f"{key:16} {name:32} {size:>10}  {sha}")
    want = (pin.get("android") or {}).get("commit", "")
    got = tag_commit(version)
    if got == "":
        problems.append(f"android: Cloudflare has no tag {version}")
    elif got and got != want:
        problems.append(f"android: pinned commit {want}, but tag {version} names {got}")
    elif got:
        print(f"{'android':16} {'source, built by the module':32} {'':>10}  commit {got}")
    for p in problems:
        print("PROBLEM: " + p)
    print("pin OK" if not problems else f"{len(problems)} problem(s)")
    return 0 if not problems else 1


def latest():
    pin = json.load(open(PIN))
    rel = release()
    if not rel:
        return 0
    newest = rel.get("tag_name", "")
    if newest and newest != pin["version"]:
        # A notice, not a failure: updating the pin is a deliberate step.
        print(f"::notice::cloudflared {newest} is out; VastDeck pins {pin['version']}. Run: python3 tools/cloudflared_pin.py bump")
    else:
        print(f"cloudflared {pin['version']} is the newest release.")
    return 0


def bump(version=None):
    rel = release(version)
    if not rel and not version:
        print("Name the version: GitHub's release record could not be read.")
        return 1
    version = version or rel["tag_name"]
    if not re.fullmatch(r"[0-9]+(\.[0-9]+)+", version):
        print(f"Unexpected version {version!r}.")
        return 1
    pin = json.load(open(PIN))
    files, seen, problems = {}, {}, []
    for key, (name, archive) in FILES.items():
        if name not in seen:
            seen[name] = measure(version, name, archive=archive)
            problems += second_opinions(rel, name, seen[name][0], seen[name][2])
        sha, size, _ = seen[name]
        entry = {"name": name, "size": size, "sha256": sha}
        if archive:
            entry["archive"] = archive
        if key == "windows-aarch64":
            entry["note"] = "no arm64 build; Windows runs the x64 one"
        files[key] = entry
    commit = tag_commit(version)
    if not commit:
        problems.append(f"android: the commit of tag {version} could not be read")
    if problems:
        for p in problems:
            print("PROBLEM: " + p)
        print("Not pinned.")
        return 1
    android = dict(pin.get("android") or {})
    android["commit"] = commit
    pin.update({"version": version, "url": URL, "android": android, "files": files})
    with open(PIN, "w") as f:
        f.write(json.dumps(pin, indent=2) + "\n")
    print(f"Pinned cloudflared {version}.")
    return 0


if __name__ == "__main__":
    args = sys.argv[1:]
    cmd = args[0] if args else "check"
    if cmd == "check":
        sys.exit(check(args[2] if len(args) > 2 and args[1] == "--local" else None))
    if cmd == "latest":
        sys.exit(latest())
    if cmd == "bump":
        sys.exit(bump(args[1] if len(args) > 1 else None))
    print(__doc__)
    sys.exit(2)
