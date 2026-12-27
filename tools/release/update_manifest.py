"""Update the Zotero feed from a published GitHub Release, never a local rebuild."""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import time
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
REPO = "tgcsjk/zotero-md-translate"
PLUGIN = "zotero-md-translate@local.dev"
FEED = f"https://raw.githubusercontent.com/{REPO}/main/updates.json"
MAX_BYTES = 32 * 1024 * 1024


def version_key(value):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise ValueError("Expected a stable major.minor.patch version")
    return tuple(map(int, value.split(".")))


def compatibility_key(value):
    return tuple(float("inf") if part == "*" else int(part) for part in value.split("."))


def download(url):
    # Use the public link Zotero will receive. No authorization headers on redirects.
    return subprocess.check_output([
        "curl", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
        "--max-filesize", str(MAX_BYTES), "--max-time", "60", "--retry", "2", url,
    ])


def make_entry(release, fetch):
    tag = release["tag_name"]
    version = tag.removeprefix("v")
    version_key(version)
    name = f"zotero-md-translate-{version}.xpi"
    url = f"https://github.com/{REPO}/releases/download/{tag}/{name}"
    assets = [a for a in release["assets"] if a["name"] == name]
    if not assets or assets[0]["state"] != "uploaded":
        raise FileNotFoundError(f"Waiting for the release asset {name}")
    asset = assets[0]
    if len(assets) != 1 or asset["browser_download_url"] != url or not 0 < asset["size"] <= MAX_BYTES:
        raise ValueError("Unexpected release asset, URL or size")
    data = fetch(url)
    digest = "sha256:" + sha256(data).hexdigest()
    if len(data) != asset["size"] or asset.get("digest") != digest:
        raise ValueError("Release asset does not match GitHub's size and SHA-256")

    with ZipFile(BytesIO(data)) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or not {"manifest.json", "bootstrap.js"} <= set(names):
            raise ValueError("Invalid plugin ZIP entries")
        if sum(item.file_size for item in archive.infolist()) > MAX_BYTES or archive.testzip():
            raise ValueError("Invalid plugin archive size or CRC")
        manifest = json.loads(archive.read("manifest.json"))
    app = manifest["applications"]["zotero"]
    if manifest["version"] != version or app["id"] != PLUGIN or app["update_url"] != FEED:
        raise ValueError("Plugin version, ID or update URL does not match")
    low, high = app["strict_min_version"], app["strict_max_version"]
    if not (re.fullmatch(r"[0-9]+(?:\.[0-9]+)*", low)
            and re.fullmatch(r"[0-9]+(?:\.[0-9]+)*(?:\.\*)?", high)):
        raise ValueError("Invalid Zotero compatibility range")
    if compatibility_key(low) > compatibility_key(high):
        raise ValueError("Reversed Zotero compatibility range")
    return {
        "version": version,
        "update_link": url,
        "update_hash": digest,
        "applications": {"zotero": {"strict_min_version": low, "strict_max_version": high}},
    }


def sync(path, release, fetch=download):
    if release["draft"] or release["prerelease"]:
        print("Skipping a draft or pre-release")
        return
    feed = json.loads(path.read_bytes())
    updates = feed["addons"][PLUGIN]["updates"]
    current = max(updates, key=lambda u: version_key(u["version"]))
    new = version_key(release["tag_name"].removeprefix("v"))
    old = version_key(current["version"])
    if new < old:
        print("Skipping older release")
        return
    entry = make_entry(release, fetch)
    if new == old:
        if current != entry:
            raise ValueError("Published version already exists with different metadata. Bump the version.")
        print(f"Verified v{entry['version']}, feed is current")
        return
    feed["addons"][PLUGIN]["updates"] = [entry]
    path.write_text(json.dumps(feed, indent=2) + "\n", encoding="utf-8", newline="\n")
    print(f"Generated v{entry['version']} with {entry['update_hash']}")


def main():
    if os.environ.get("GITHUB_REPOSITORY", REPO) != REPO:
        raise ValueError("Unexpected repository")
    target = os.environ.get("RELEASE_ID") or "latest"
    if target != "latest" and not target.isdecimal():
        raise ValueError("Expected a numeric release ID")
    # A release may be published just before its XPI finishes uploading.
    for attempt in range(6):
        try:
            metadata = subprocess.check_output(["gh", "api", f"repos/{REPO}/releases/{target}"])
            sync(ROOT / "updates.json", json.loads(metadata))
            return
        except (FileNotFoundError, subprocess.CalledProcessError) as exc:
            if attempt == 5:
                raise
            print(f"{exc}. Retrying in 20 seconds", flush=True)
            time.sleep(20)


if __name__ == "__main__":
    main()
