"""Read-only verification of a built plugin and its exact XPI."""
from hashlib import sha256
import json
from pathlib import Path
import re
import stat
import struct
import xml.etree.ElementTree as ET
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
PLUGIN = ROOT / "packages" / "zotero-plugin"
ADDON_ID = "zotero-md-translate@local.dev"


class CheckFailure(Exception):
    """Messages must only contain fixed diagnostic descriptions."""


def require(ok, message):
    if not ok:
        raise CheckFailure(message)


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def verify(expected):
    build = PLUGIN / "build" / "addon"
    manifest = json.loads((PLUGIN / "addon/manifest.json").read_bytes())
    version = manifest["version"]
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "Invalid version")
    require(json.loads((PLUGIN / "package.json").read_bytes())["version"] == version,
            "Package version differs from manifest")
    require(manifest["applications"]["zotero"]["id"] == ADDON_ID, "Wrong plugin ID")
    helper = json.loads((Path(__file__).parent / "manifest.json").read_bytes())
    for config in (manifest, helper):
        app = config["applications"]["zotero"]
        require(app.get("strict_min_version") == "6.999" and app.get("strict_max_version") == "11.*",
                "Unexpected Zotero compatibility range")
    xpi = PLUGIN / "dist" / f"zotero-md-translate-{version}.xpi"
    require(xpi.is_file() and build.is_dir(), "Missing XPI or build directory (run pnpm run build)")
    checksum = digest(xpi)
    if expected is not None:
        require(checksum == expected.strip().lower(), "Incorrect XPI SHA-256")

    allowed = {"bootstrap.js", "manifest.json", "prefs.js", "content/panel.css",
               "content/preferences.xhtml", "content/scripts/main.js", "content/scripts/prefsPane.js"}
    for size in (48, 96):
        for ext in ("png", "svg"):
            allowed.add(f"content/icons/favicon-{size}.{ext}")
    with ZipFile(xpi) as z:
        names = z.namelist()
        require(len(names) == len(set(names)), "Duplicate ZIP entries")
        fonts = {n for n in names if re.fullmatch(r"content/assets/katex/fonts/KaTeX_[\w-]+\.woff2", n)}
        require(len(fonts) == 20, "Expected 20 offline fonts")
        allowed.update(fonts)
        dirs = {parent.as_posix() + "/" for n in allowed for parent in Path(n).parents if parent != Path(".")}
        require(set(names) == allowed | dirs, "Unexpected ZIP paths or non-release files")
        require(z.testzip() is None, "ZIP CRC mismatch")
        require({f.relative_to(build).as_posix() for f in build.rglob("*") if f.is_file()} == allowed,
                "XPI file list differs from build")
        for entry in z.infolist():
            mode = stat.S_IFDIR | 0o755 if entry.is_dir() else stat.S_IFREG | 0o644
            require(entry.create_system == 3 and entry.external_attr >> 16 == mode, "Invalid file mode")
            if entry.is_dir():
                continue
            data = z.read(entry)
            require(data == (build / entry.filename).read_bytes(), "ZIP content differs from build")
            if entry.filename in fonts:
                require(data.startswith(b"wOF2"), "Invalid font")
            elif entry.filename.endswith((".xhtml", ".svg")):
                ET.fromstring(data)
        require(json.loads(z.read("manifest.json")) == manifest, "Wrong manifest")
        for size in (48, 96):
            icon = z.read(manifest["icons"][str(size)])
            require(icon.startswith(b"\x89PNG\r\n\x1a\n") and struct.unpack(">II", icon[16:24]) == (size, size),
                    "Invalid PNG icon")
    return xpi, {"plugin": version, "sha256": checksum, "bytes": xpi.stat().st_size,
                 "entries": len(names), "fonts": len(fonts)}
