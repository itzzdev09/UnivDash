"""Run UnivDash under PM2 and list it in the PM2 ecosystem file.

    uv run python tools/pm2_register.py            # asks first
    uv run python tools/pm2_register.py --yes      # no question
    uv run python tools/pm2_register.py --status   # exit 0 when PM2 already runs this copy of UnivDash

PM2 keeps the server running after a crash, and after a reboot once `pm2 startup` has been set up. The entry is
added to the ecosystem file (~/ecosystem.config.js, or PM2_ECOSYSTEM_FILE): an existing file keeps every app it
has and gets one more; a missing file is created. The file is checked with node before it replaces the old one,
and the old one is kept as a backup.

Exit codes: 0 UnivDash runs under PM2 · 3 nothing was changed (declined, or PM2 / node is not installed) ·
1 it was tried and failed.
"""

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

APP_NAME = "univdash"
DECLINED = 3


def _tty():
    """Questions are read from the terminal even when the installer itself is piped (curl … | sh)."""
    if sys.stdin.isatty():
        return sys.stdin
    try:
        return open("/dev/tty")
    except OSError:
        return None


def _pm2(*args: str, timeout: int = 60) -> subprocess.CompletedProcess[str]:
    from app.services.server.ecosystem_service import child_env

    return subprocess.run(
        [shutil.which("pm2") or "pm2", *args],
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
        env=child_env(),
    )


def _stop_background() -> None:
    """Stops the copy started by `./univdash up` (its own tmux session only), so PM2 can take the port."""
    subprocess.run(
        [str(ROOT / "univdash"), "down", "--tmux-only"],
        capture_output=True,
        timeout=30,
        check=False,
    )


def pm2_process(root: Path) -> dict | None:
    """The PM2 process that runs the UnivDash in this folder, if there is one."""
    if not shutil.which("pm2"):
        return None
    try:
        result = _pm2("jlist", timeout=20)
        text = result.stdout
        processes = json.loads(text[text.index("[") :]) if "[" in text else []
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None
    for process in processes:
        env = process.get("pm2_env") or {}
        try:
            same = Path(env.get("pm_cwd") or "").resolve() == root.resolve()
        except OSError:
            same = False
        if same and Path(env.get("pm_exec_path") or "").name == "run.py":
            return {"name": process.get("name"), "status": env.get("status")}
    return None


def _listed(root: Path, path: Path) -> str | None:
    """Name of the ecosystem entry that already starts this folder's run.py."""
    from app.services.server.ecosystem_service import load_apps

    for app in load_apps(path):
        try:
            same = Path(str(app.get("cwd") or "")).expanduser().resolve() == root
        except OSError:
            same = False
        if same and Path(str(app.get("script") or "")).name == "run.py":
            return str(app.get("name"))
    return None


def register(root: Path, path: Path, say=print, before_start=None) -> int:
    """before_start runs just before PM2 starts the server (it frees the port a background copy holds)."""
    from app.services.server import ecosystem_service

    root = root.resolve()
    try:
        name = _listed(root, path)
        if name:
            say(f"  Already in {path} as '{name}'. The file was not changed.")
        else:
            taken = {app.get("name") for app in ecosystem_service.load_apps(path)}
            name = APP_NAME
            number = 2
            while name in taken:  # the name belongs to something else in that file
                name = f"{APP_NAME}-{number}"
                number += 1
            existed = path.exists()
            result = ecosystem_service.add_app(
                {
                    "name": name,
                    "cwd": str(root),
                    "script": "run.py",
                    "interpreter": str(root / ".venv" / "bin" / "python"),
                    "watch": False,
                    "time": True,
                },
                path,
            )
            say(f"  {'Added' if existed else 'Created'} '{name}' in {path}")
            if result.get("backup"):
                say(f"  The previous file is kept as {result['backup']}")

        running = pm2_process(root)
        if running and running.get("status") == "online":
            say(f"  PM2 already runs it as '{running['name']}'.")
        else:
            if before_start:
                before_start()
            ok, output = ecosystem_service.start_app(name, path)
            if not ok:
                say(output)
                say("  PM2 could not start UnivDash.")
                return 1
            say(f"  Started with PM2 as '{name}'.")
    except (
        ecosystem_service.EcosystemError,
        ValueError,
        KeyError,
        OSError,
    ) as error:
        say(f"  PM2 registration failed: {error}")
        return 1

    saved = _pm2("save")
    if saved.returncode == 0:
        say("  Saved the PM2 process list (pm2 save).")
    say("  To start it again after a reboot, run once:  pm2 startup")
    say(f"  Manage it with:  pm2 logs {name} · pm2 restart {name} · pm2 stop {name}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run UnivDash under PM2.")
    parser.add_argument("--yes", action="store_true", help="do not ask")
    parser.add_argument(
        "--status",
        action="store_true",
        help="only report whether PM2 runs this UnivDash",
    )
    args = parser.parse_args(argv)

    if args.status:
        running = pm2_process(ROOT)
        if running:
            print(f"{running['name']} {running['status']}")
            return 0
        return DECLINED

    if not shutil.which("pm2") or not shutil.which("node"):
        print("  PM2 is not installed (npm install -g pm2). Skipping.")
        return DECLINED

    from app.services.server.ecosystem_service import ecosystem_path

    path = ecosystem_path()
    if not args.yes:
        stream = _tty()
        if stream is None:
            return DECLINED
        where = (
            f"add it to your existing {path}"
            if path.exists()
            else f"create {path} with it"
        )
        print("\n  PM2 was found on this machine.")
        print(
            "  It can keep UnivDash running (restart after a crash, start again after a reboot)."
        )
        sys.stdout.write(f"  Register UnivDash with PM2 and {where}? (y/N): ")
        sys.stdout.flush()
        if not stream.readline().strip().lower().startswith("y"):
            print("  Not registered. You can do it later with:  ./univdash pm2")
            return DECLINED
    return register(ROOT, path, before_start=_stop_background)


if __name__ == "__main__":
    raise SystemExit(main())
