"""Offline release tests. Never publish a test version to the live feed."""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from zipfile import ZipFile

import update_manifest as updater


def fixture(version, *, plugin=updater.PLUGIN, url=updater.FEED, maximum="11.*", package_version=None):
    manifest = {
        "version": package_version or version,
        "applications": {"zotero": {
            "id": plugin, "update_url": url,
            "strict_min_version": "6.999", "strict_max_version": maximum,
        }},
    }
    buf = BytesIO()
    with ZipFile(buf, "w") as archive:
        archive.writestr("manifest.json", json.dumps(manifest))
        archive.writestr("bootstrap.js", "")
    data = buf.getvalue()
    name = f"zotero-md-translate-{version}.xpi"
    asset = {
        "name": name, "size": len(data), "digest": "sha256:" + sha256(data).hexdigest(),
        "state": "uploaded",
        "browser_download_url": f"https://github.com/{updater.REPO}/releases/download/v{version}/{name}",
    }
    return {"tag_name": "v" + version, "draft": False, "prerelease": False, "assets": [asset]}, data


class ManifestTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "updates.json"
        self.original = json.dumps({"addons": {updater.PLUGIN: {"updates": [
            {"version": "0.9.0", "update_hash": "old"},
        ]}}}).encode()
        self.path.write_bytes(self.original)

    def test_publish_and_repeat(self):
        release, data = fixture("0.10.0", maximum="12.*")
        fetch = Mock(return_value=data)
        updater.sync(self.path, release, fetch)
        asset = release["assets"][0]
        fetch.assert_called_once_with(asset["browser_download_url"])
        published = self.path.read_bytes()
        self.assertEqual(json.loads(published)["addons"][updater.PLUGIN]["updates"], [{
            "version": "0.10.0",
            "update_link": asset["browser_download_url"],
            "update_hash": asset["digest"],
            "applications": {"zotero": {"strict_min_version": "6.999", "strict_max_version": "12.*"}},
        }])
        updater.sync(self.path, release, fetch)
        self.assertEqual(self.path.read_bytes(), published)

    def test_skips_non_stable_and_older_releases(self):
        release, _ = fixture("1.0.0")
        fetch = Mock()
        for changes in ({"draft": True}, {"prerelease": True}, {"tag_name": "v0.8.9"}):
            updater.sync(self.path, release | changes, fetch)
            self.assertEqual(self.path.read_bytes(), self.original)
        fetch.assert_not_called()

    def test_rejects_incorrect_assets_without_touching_feed(self):
        for changes in ({"state": "new"}, {"digest": "sha256:bad"}, {"size": 0},
                        {"name": "other.xpi"}, {"browser_download_url": "https://example.org/file"}):
            with self.subTest(changes=changes):
                release, data = fixture("1.0.0")
                release["assets"][0].update(changes)
                with self.assertRaises((ValueError, FileNotFoundError)):
                    updater.sync(self.path, release, lambda _: data)
                self.assertEqual(self.path.read_bytes(), self.original)

    def test_rejects_changed_same_version_or_wrong_plugin(self):
        for version, attrs in (("0.9.0", {}), ("1.0.0", {"package_version": "0.8.0"}),
                               ("1.0.0", {"plugin": "another"}),
                               ("1.0.0", {"url": "https://example.org/feed"}),
                               ("1.0.0", {"maximum": "5.*"}), ("1.0.0-rc1", {})):
            with self.subTest(version=version, attrs=attrs):
                release, data = fixture(version, **attrs)
                with self.assertRaises(ValueError):
                    updater.sync(self.path, release, lambda _: data)
                self.assertEqual(self.path.read_bytes(), self.original)

    def test_public_download_must_match_github_digest(self):
        release, data = fixture("1.0.0")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            updater.sync(self.path, release, lambda _: b"X" + data[1:])
        self.assertEqual(self.path.read_bytes(), self.original)

    def test_missing_asset_is_rechecked_for_the_specific_release(self):
        release, data = fixture("1.0.0")
        with (patch.object(updater, "ROOT", self.path.parent),
              patch.dict(updater.os.environ, {"RELEASE_ID": "555", "GITHUB_REPOSITORY": updater.REPO}),
              patch.object(updater.time, "sleep") as wait,
              patch.object(updater.subprocess, "check_output", side_effect=[
                  json.dumps(release | {"assets": []}).encode(), json.dumps(release).encode(), data
              ]) as calls):
            updater.main()
        wait.assert_called_once()
        self.assertEqual(calls.call_args_list[0], calls.call_args_list[1])
        self.assertTrue(calls.call_args_list[0].args[0][-1].endswith("/releases/555"))
        self.assertEqual(json.loads(self.path.read_bytes())["addons"][updater.PLUGIN]["updates"][0]["version"], "1.0.0")
