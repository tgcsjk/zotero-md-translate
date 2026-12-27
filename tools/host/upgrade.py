"""Exercise a local XPI upgrade and the real loopback API with a disposable library."""
import argparse
from contextlib import closing
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from zipfile import ZipFile

from run import HERE, ROOT, check_js, launch, prepare
from verify import ADDON_ID, CheckFailure, digest, require, verify


def wait_for(process, path, timeout=60):
    end = time.monotonic() + timeout
    while not path.is_file():
        require(process.poll() is None, "Host exited before checkpoint")
        require(time.monotonic() < end, "Timed out waiting for checkpoint")
        time.sleep(.1)
    return json.loads(path.read_bytes())


def check_cli(process, profile, port, token, version):
    ready = wait_for(process, profile / "ready.json")
    pdf = ready["pdf"]
    cli = ROOT / "packages/cli/dist/zmt.mjs"

    def command(*args):
        proc = subprocess.run(
            ["node", cli, *args, "--url", f"http://127.0.0.1:{port}"], cwd=profile,
            env=dict(os.environ, ZMT_LOCAL_TOKEN=token, NO_PROXY="127.0.0.1", NODE_USE_ENV_PROXY="0"),
            capture_output=True, timeout=15)
        require(proc.returncode == 0, f"CLI {args[0]} failed")
        return json.loads(proc.stdout)

    def rejected(expected, auth):
        with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as conn:
            conn.request("GET", "/zmt/status", headers={"X-ZMT-Token": auth})
            require(conn.getresponse().status == expected, "Unexpected HTTP authorization result")

    rejected(401, "wrong-test-token")
    status = command("status")
    require(status["version"] == version and status["activePaper"]["pdfItemKey"] == pdf,
            "CLI returned the wrong reader")
    require(any(x["pdfItemKey"] == pdf for x in command("items")["items"]), "CLI search failed")
    extracted = command("extract", "--parser", "zotero-pdfjs")
    require(extracted["blockCount"] and extracted["pdfPath"] == status["activePaper"]["pdfPath"],
            "CLI did not extract the active PDF")
    text = json.loads((profile / "seed.json").read_bytes())["text"]
    require("Legacy translation" in text, "Legacy fixture missing")
    draft = profile / "fixture.zh.md"
    draft.write_text(text.split("ZMT personal note")[0].replace("Legacy translation", "Updated translation"),
                     encoding="utf-8")
    saved = command("import", draft, "--item-key", pdf)
    require(saved["pdfItemKey"] == pdf and saved["attachmentKey"] == ready["attachmentKey"] and saved["updated"],
            "CLI import did not reuse the legacy attachment")
    (profile / "imported").touch()
    wait_for(process, profile / "disabled.json")
    rejected(403, token)
    (profile / "checked").touch()


def exercise(args, work, report):
    check_js(HERE / "upgrade.js")
    xpi, info = verify(args.sha256)
    report.update(info)
    with ZipFile(args.previous_xpi) as archive:
        old = json.loads(archive.read("manifest.json"))
        require(old["applications"]["zotero"]["id"] == ADDON_ID, "Wrong previous plugin ID")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    profile, data, temp = (work / name for name in ("profile", "data", "temp"))
    for path in (profile, data, temp):
        path.mkdir()
    token = secrets.token_hex(24)
    config = dict(profile=str(profile), data=str(data), previous=old["version"],
                  version=info["plugin"], port=port, token=token, recover=args.recover)
    report["previousSha256"] = digest(args.previous_xpi)
    installed = prepare(config, args.previous_xpi, report["previousSha256"], "upgrade.js")
    shutil.copyfile(xpi, profile / "candidate.xpi")
    for stage, exe in (("before", args.source_zotero or args.zotero), ("after", args.zotero)):
        report["stage"] = stage
        if stage == "after":
            expected = report["previousSha256"] if args.recover else info["sha256"]
            require(digest(installed) == expected, "Installed XPI SHA-256 mismatch")
        process = launch(exe.resolve(), profile, data, temp)
        try:
            if stage == "after":
                check_cli(process, profile, port, token, info["plugin"])
            require(process.wait(timeout=90) == 0, "Isolated host exit failed")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=15)
            result = profile / (stage + ".json")
            if result.exists():
                report[stage] = json.loads(result.read_bytes())
        require(report.get(stage, {}).get("ok"), "Incomplete host checks")
    require(digest(installed) == digest(xpi) == info["sha256"], "Installed XPI changed")
    report.update(ok=True, stage="complete")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--previous-xpi", type=Path, required=True, help="Trusted local baseline XPI")
    parser.add_argument("--zotero", type=Path, required=True)
    parser.add_argument("--source-zotero", type=Path, help="Earlier host for the baseline")
    parser.add_argument("--recover", action="store_true",
                        help="Install on the new host after confirming it disabled the old XPI")
    parser.add_argument("--sha256")
    args = parser.parse_args()
    report = {"ok": False, "stage": "verify"}
    try:
        with tempfile.TemporaryDirectory(prefix="zmt-upgrade-") as work:
            exercise(args, Path(work).resolve(), report)
    except Exception as error:
        report["error"] = str(error) if isinstance(error, CheckFailure) else type(error).__name__
    (ROOT / "build").mkdir(exist_ok=True)
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", prefix="zmt-upgrade-", suffix=".json",
                                     dir=ROOT / "build", delete=False) as log:
        json.dump(report, log, indent=2)
        print(Path(log.name).name, report)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
