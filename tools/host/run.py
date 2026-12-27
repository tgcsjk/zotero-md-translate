"""Opt-in, headless Zotero integration test. Never reuse a profile or a database."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from zipfile import ZipFile

from verify import ROOT, PLUGIN, ADDON_ID, CheckFailure, digest, require, verify

HERE = Path(__file__).resolve().parent


def sample_pdf():
    text = b"BT /F1 16 Tf 64 600 Td (Regression paper sample) Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> "
        b"/MediaBox [0 0 600 800] /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(text), text),
    ]
    pdf = b"%PDF-1.4\n"
    xref = b"xref\n0 6\n0000000000 65535 f \n"
    for i, obj in enumerate(objects, 1):
        xref += b"%010d 00000 n \n" % len(pdf)
        pdf += b"%d 0 obj\n%s\nendobj\n" % (i, obj)
    return pdf + xref + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % len(pdf)


def check_js(script):
    require(shutil.which("node"), "Node.js not found")
    require(script.is_file(), f"Missing script {script.name}")
    result = subprocess.run(["node", "--check", script], capture_output=True, timeout=15)
    area = "integration helper" if script.parent == HERE else "built script"
    require(result.returncode == 0, f"Syntax check failed for {area} {script.name}")


def prepare(config, xpi, sha, script="bootstrap.js"):
    profile = Path(config["profile"])
    prefs = {
        "extensions.zoteroWinWordIntegration.skipInstallation": True,
        "extensions.zoteroOpenOfficeIntegration.skipInstallation": True,
        "extensions.zoteroWinWordIntegration.version": "9.0.6.SOURCE",
        "extensions.zoteroWinWordIntegration.lastAttemptedVersion": "9.0.6.SOURCE",
        "extensions.zoteroOpenOfficeIntegration.lastAttemptedVersion": "9.0.2.SOURCE",
        "extensions.zotero.useDataDir": True,
        "extensions.zotero.dataDir": config["data"],
        "extensions.zotero.firstRun2": False,
        "extensions.zotero.firstRunGuidance": False,
        "extensions.zotero.httpServer.enabled": False,
        "extensions.zotero.zmt.parserProvider": "pdfjs",
        "extensions.autoDisableScopes": 14,
        "extensions.update.enabled": False,
        "app.update.auto": False,
        "extensions.zotero.automaticScraperUpdates": False,
    }
    (profile / "user.js").write_text("".join(
        f'user_pref("{key}", {json.dumps(value)});\n' for key, value in prefs.items()), encoding="utf-8")
    check_js(profile / "user.js")
    (profile / "fixture.pdf").write_bytes(sample_pdf())
    extensions = profile / "extensions"
    extensions.mkdir()
    installed = extensions / f"{ADDON_ID}.xpi"
    shutil.copyfile(xpi, installed)
    require(digest(installed) == sha, "Test copy SHA-256 mismatch")
    manifest = (HERE / "manifest.json").read_bytes()
    require(json.loads(manifest)["applications"]["zotero"]["id"] == "zmt-smoke@local.dev",
            "Invalid helper ID")
    with ZipFile(extensions / "zmt-smoke@local.dev.xpi", "x") as helper:
        helper.writestr("manifest.json", manifest)
        helper.writestr("bootstrap.js", "const zmtRun = " + json.dumps(config) + ";\n" +
                        (HERE / script).read_text(encoding="utf-8"))
    return installed


def launch(exe, profile, data, temp):
    env = dict(os.environ, TMP=str(temp), TEMP=str(temp), TMPDIR=str(temp), MOZ_NO_REMOTE="1")
    return subprocess.Popen(
        [exe, "-no-remote", "-headless", "-offline", "-profile", profile, "-datadir", data],
        cwd=temp, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def run_host(args, work, xpi, result):
    from mock import MockServer
    result["stage"] = "locate Zotero"
    exe = args.zotero or shutil.which("zotero") or Path(os.environ.get("ProgramFiles", "")) / "Zotero/zotero.exe"
    require(Path(exe).is_file(), "Zotero not found (use --zotero)")
    exe = Path(exe).resolve()
    result["stage"] = "allocate isolated profile, data and temp directories"
    profile, data, temp = (work / name for name in ("profile", "data", "temp"))
    for path in (profile, data, temp):
        path.mkdir()
    result["stage"] = "bind mock server on loopback"
    with MockServer() as server:
        config = dict(profile=str(profile), data=str(data), version=result["plugin"],
                      resource=f"http://127.0.0.1:{server.server_port}/")
        result["stage"] = "prepare test extensions and fixtures"
        installed = prepare(config, xpi, result["sha256"])
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            result["stage"] = "launch isolated Zotero"
            process = launch(exe, profile, data, temp)
            result["stage"] = "wait for Zotero smoke report"
            try:
                process.wait(timeout=args.timeout)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=15)
                raise CheckFailure("Timed out waiting for isolated Zotero")
            finally:
                smoke = profile / "smoke.json"
                if smoke.exists():
                    result["host"] = json.loads(smoke.read_bytes())
            host = result.get("host", {})
            require(process.returncode == 0, "Zotero exited abnormally")
            require(host.get("ok") and host.get("installed") == result["plugin"], "Host checks incomplete")
            result["stage"] = "verify installed XPI after shutdown"
            require(digest(installed) == digest(xpi) == result["sha256"], "Installed XPI changed")
        finally:
            server.shutdown()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true", help="Check XPI and scripts without starting Zotero")
    parser.add_argument("--zotero", type=Path, default=os.environ.get("ZOTERO_EXE"))
    parser.add_argument("--sha256", help="Pin the exact SHA-256 of a previously built package")
    parser.add_argument("--timeout", type=int, default=240, help="Zotero timeout in seconds")
    args = parser.parse_args()
    result = {"ok": False, "stage": "create report directory"}
    log_dir = ROOT / "build"
    start = time.monotonic()
    try:
        log_dir.mkdir(exist_ok=True)
        result["stage"] = "verify XPI"
        xpi, package = verify(args.sha256)
        result.update(package)
        result["stage"] = "check scripts"
        for script in [(HERE / "bootstrap.js"), ROOT / "packages/cli/dist/zmt.mjs",
                       *sorted((PLUGIN / "build/addon").rglob("*.js"))]:
            check_js(script)
        compile((HERE / "mock.py").read_bytes(), "mock.py", "exec")
        if not args.verify_only:
            require(args.timeout > 0, "Timeout must be positive")
            result["stage"] = "create temporary test root"
            with tempfile.TemporaryDirectory(prefix="zmt-host-") as work:
                run_host(args, Path(work).resolve(), xpi, result)
        result.update(ok=True, stage="complete")
    except Exception as error:
        # No raw subprocess output, credentials, machine paths, or library text in the report.
        result["error"] = str(error) if isinstance(error, CheckFailure) else type(error).__name__
    result["elapsedSeconds"] = round(time.monotonic() - start, 2)
    # A file named 'build' in the checkout should not hide the failure.
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", prefix="zmt-check-", suffix=".json",
                                     dir=log_dir if log_dir.is_dir() else None, delete=False) as log:
        json.dump(result, log, ensure_ascii=False, indent=2)
        path = Path(log.name)
        print("Report:", path.relative_to(ROOT) if path.is_relative_to(ROOT) else "TEMP/" + path.name)
    host = result.get("host", {})
    steps = host.get("steps", [])
    if not result["ok"]:
        print("Failure:", result["stage"], result["error"], "after", len(steps), "checks",
              host.get("failure", ""), file=sys.stderr)
        return 1
    print("Verified XPI:", result["sha256"])
    if steps:
        print(f"Zotero {host['version']}: {len(steps)} checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
