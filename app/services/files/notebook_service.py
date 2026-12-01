"""Running Jupyter notebooks (.ipynb) from the file viewer.

One kernel per notebook file, started in the notebook's folder with the interpreter the user picked: a
project virtual environment (.venv · venv found from the notebook's folder upwards), a conda or pyenv
environment, the system Python, a kernel registered with Jupyter (`jupyter kernelspec list`), or the Python
that ships with UnivDash. Only interpreters found by this search can be started; the browser sends an ID.

- The kernel is its own process, detached from the server. A server restart does not end it: the session
  record and connection file stay in the data folder (mode 600) and the server attaches again.
- The kernel's ports listen on 127.0.0.1 and every message is signed with the key in that connection file.
- The dashboard's secrets (.env) are not passed into the kernel's environment (same rule as the terminal).
- Outputs are kept per cell here while they run, so a browser that reconnects gets what it missed.
"""

import asyncio
import contextlib
import hashlib
import inspect
import json
import logging
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import psutil

from app.i18n import _
from app.paths import data_dir
from app.services.files import fs_service

logger = logging.getLogger(__name__)

MAX_KERNELS = 10
IDLE_SECONDS = 12 * 3600  # a kernel nobody looks at and that runs nothing is shut down
START_TIMEOUT = 45
MAX_CODE = 2 * 1024 * 1024
MAX_CELL_TEXT = 2 * 1024 * 1024  # stream text kept per cell
MAX_CELL_BYTES = 40 * 1024 * 1024  # everything kept per cell (images included)
MAX_RECORDS = 400  # finished cells remembered per kernel
VENV_NAMES = (".venv", "venv", "env", ".env")
SEARCH_LEVELS = 8
ID = re.compile(r"^[0-9a-f]{16}$")

# Starts the kernel as a process of its own (not a child of the server), so a server restart leaves it running.
_DETACH = (
    "import os,sys\n"
    "if os.fork(): os._exit(0)\n"
    "os.setsid()\n"
    "os.execvpe(sys.argv[1], sys.argv[1:], os.environ)\n"
)


class NotebookError(Exception):
    """A message that can be shown to the user as it is."""


class NeedsIpykernel(NotebookError):
    """The chosen environment has no ipykernel package yet."""


# ── folders and files ─────────────────────────────────────────────────────────


def _dir() -> Path:
    path = data_dir() / "notebooks"
    path.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(path, 0o700)
    return path


def _write_private(path: Path, text: str) -> None:
    temp = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(temp, path)


def _prefs() -> dict[str, str]:
    try:
        data = json.loads((_dir() / "prefs.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _remember(path: str, kernel_id: str) -> None:
    prefs = _prefs()
    prefs.pop(path, None)
    prefs[path] = kernel_id
    while len(prefs) > 500:
        prefs.pop(next(iter(prefs)))
    _write_private(_dir() / "prefs.json", json.dumps(prefs, ensure_ascii=False))


def notebook_path(path: str) -> Path:
    file = fs_service.resolve(path)
    if file.suffix.lower() != ".ipynb" or not file.is_file():
        raise NotebookError(_("노트북(.ipynb) 파일이 아닙니다."))
    return file


# ── finding interpreters ──────────────────────────────────────────────────────


def _kernel_id(kind: str, key: str) -> str:
    return hashlib.sha256(f"{kind}\0{key}".encode()).hexdigest()[:16]


def _short(path: Path | str) -> str:
    text = str(path)
    home = str(Path.home())
    return (
        "~" + text[len(home) :] if text == home or text.startswith(home + "/") else text
    )


def _venv_version(venv: Path) -> str:
    try:
        for line in (venv / "pyvenv.cfg").read_text(encoding="utf-8").splitlines():
            key, _sep, value = line.partition("=")
            if key.strip() in {"version", "version_info"}:
                return ".".join(value.strip().split(".")[:3])
    except OSError:
        pass
    return ""


def _conda_version(env: Path) -> str:
    try:
        for item in (env / "conda-meta").glob("python-3*.json"):
            return item.name.split("-")[1]
    except OSError:
        pass
    return ""


def _python_entry(kind: str, python: Path, label: str, version: str = "") -> dict:
    return {
        "id": _kernel_id(kind, str(python)),
        "kind": kind,
        "label": f"{label} (Python {version})" if version else label,
        "detail": _short(python),
        "python": str(python),
        "language": "python",
    }


def _is_python(path: Path) -> bool:
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


def _project_venvs(folder: Path) -> list[dict]:
    found = []
    home = Path.home()
    current = folder
    for _level in range(SEARCH_LEVELS):
        for name in VENV_NAMES:
            venv = current / name
            python = venv / "bin" / "python"
            if (venv / "pyvenv.cfg").is_file() and _is_python(python):
                found.append(
                    _python_entry(
                        "venv",
                        python,
                        f"{name} · {current.name or '/'}",
                        _venv_version(venv),
                    )
                )
        if current in {home, current.parent}:
            break
        current = current.parent
    return found


def _conda_envs() -> list[dict]:
    roots: list[Path] = []
    try:
        listed = (Path.home() / ".conda" / "environments.txt").read_text(
            encoding="utf-8"
        )
        roots += [Path(line.strip()) for line in listed.splitlines() if line.strip()]
    except OSError:
        pass
    for base in ("miniconda3", "anaconda3", "miniforge3", "mambaforge", "micromamba"):
        for root in (Path.home() / base, Path("/opt") / base):
            roots.append(root)
            with contextlib.suppress(OSError):
                roots += [item for item in (root / "envs").iterdir() if item.is_dir()]
    roots.append(Path("/opt/conda"))
    found, seen = [], set()
    for env in roots:
        python = env / "bin" / "python"
        if str(env) in seen or not (env / "conda-meta").is_dir():
            continue
        seen.add(str(env))
        if _is_python(python):
            name = "base" if (env / "envs").is_dir() else env.name
            found.append(
                _python_entry("conda", python, f"conda · {name}", _conda_version(env))
            )
    return found


def _pyenv_versions() -> list[dict]:
    found = []
    try:
        versions = sorted((Path.home() / ".pyenv" / "versions").iterdir())
    except OSError:
        return found
    for item in versions:
        python = item / "bin" / "python"
        if _is_python(python):
            found.append(_python_entry("pyenv", python, f"pyenv · {item.name}"))
    return found


def _kernelspecs(known: set[str]) -> list[dict]:
    try:
        from jupyter_client.kernelspec import KernelSpecManager

        specs = KernelSpecManager().get_all_specs()
    except Exception:  # noqa: BLE001 — a broken kernelspec folder must not hide the other choices
        return []
    found = []
    for name, info in sorted(specs.items()):
        spec = info.get("spec") or {}
        argv = [str(part) for part in spec.get("argv") or []]
        if not argv:
            continue
        resource = str(info.get("resource_dir") or "")
        if resource.startswith(sys.prefix + os.sep):
            continue  # the kernel that comes with UnivDash's own Python (listed as built-in)
        program = shutil.which(argv[0]) or argv[0]
        if program in known or str(Path(program).resolve()) in known:
            continue  # the same interpreter is already in the list
        found.append(
            {
                "id": _kernel_id("spec", name),
                "kind": "spec",
                "label": str(spec.get("display_name") or name),
                "detail": f"Jupyter kernel · {name}",
                "argv": argv,
                "env": {str(k): str(v) for k, v in (spec.get("env") or {}).items()},
                "interrupt_mode": str(spec.get("interrupt_mode") or "signal"),
                "language": str(spec.get("language") or ""),
            }
        )
    return found


def find_kernels(notebook: Path) -> list[dict]:
    """Every interpreter this notebook can run with, the project's own environment first."""
    kernels = _project_venvs(notebook.parent)
    kernels += _conda_envs()
    kernels += _pyenv_versions()
    system = shutil.which("python3", path="/usr/local/bin:/usr/bin:/bin")
    if system:
        kernels.append(_python_entry("system", Path(system), _("시스템 Python")))
    own = Path(sys.executable)
    kernels.append(
        _python_entry(
            "builtin",
            own,
            _("UnivDash 내장 Python"),
            ".".join(str(part) for part in sys.version_info[:3]),
        )
    )
    known = {item["python"] for item in kernels}
    known |= {str(Path(item["python"]).resolve()) for item in kernels}
    kernels += _kernelspecs(known)
    unique, seen = [], set()
    for item in kernels:
        if item["id"] not in seen:
            seen.add(item["id"])
            unique.append(item)
    return unique


def _public_kernel(kernel: dict | None) -> dict | None:
    if not kernel:
        return None
    return {
        key: kernel.get(key) for key in ("id", "kind", "label", "detail", "language")
    }


def _default_kernel(notebook: Path, kernels: list[dict]) -> dict | None:
    """The one remembered for this notebook, else the project's own environment.

    With neither, nothing is chosen for the user (the picker opens): the built-in Python is UnivDash's own
    environment, and a `%pip install` there would change the dashboard itself.
    """
    by_id = {item["id"]: item for item in kernels}
    remembered = _prefs().get(str(notebook))
    if remembered in by_id:
        return by_id[remembered]
    return next((item for item in kernels if item["kind"] == "venv"), None)


def _has_ipykernel(python: str) -> bool:
    try:
        result = subprocess.run(
            [
                python,
                "-c",
                "import importlib.util,sys;sys.exit(0 if importlib.util.find_spec('ipykernel') else 3)",
            ],
            capture_output=True,
            timeout=30,
            check=False,
            env=_kernel_env(None),
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def install_ipykernel(kernel: dict) -> str:
    """Installs ipykernel into the chosen environment (what VS Code offers to do). Returns the tool's output."""
    python = kernel.get("python")
    if not python:
        raise NotebookError(_("이 커널에는 설치할 수 없습니다."))
    uv = shutil.which("uv") or shutil.which(
        "uv", path=f"{Path.home()}/.local/bin:{Path.home()}/.cargo/bin"
    )
    commands = []
    if uv:
        commands.append([uv, "pip", "install", "--python", python, "ipykernel"])
    commands.append([python, "-m", "pip", "install", "ipykernel"])
    output = ""
    for command in commands:
        try:
            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=600,
                check=False,
                env=_kernel_env(None),
            )
        except (OSError, subprocess.TimeoutExpired) as error:
            output = str(error)
            continue
        output = (result.stdout + result.stderr).strip()[-3000:]
        if result.returncode == 0 and _has_ipykernel(python):
            return output
    raise NotebookError(
        _("ipykernel 을 설치하지 못했습니다.\n{output}", output=output[-1200:])
    )


# ── starting a kernel process ─────────────────────────────────────────────────


def _kernel_env(kernel: dict | None) -> dict[str, str]:
    from app.services.agents.pty_service import DASH_ONLY_KEYS, DASH_ONLY_PREFIXES

    env = {
        key: value
        for key, value in os.environ.items()
        if key not in DASH_ONLY_KEYS and not key.startswith(DASH_ONLY_PREFIXES)
    }
    for key in ("TMUX", "TMUX_PANE", "VIRTUAL_ENV", "PYTHONHOME", "PYTHONPATH"):
        env.pop(key, None)
    env.setdefault("LANG", "C.UTF-8")
    env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
    if kernel and kernel.get("python"):
        # as if the environment were activated: `!pip`, `!python` and subprocesses use the same interpreter
        bin_dir = str(Path(kernel["python"]).parent)
        env["PATH"] = f"{bin_dir}:{env['PATH']}"
        if kernel["kind"] in {"venv", "builtin"}:
            env["VIRTUAL_ENV"] = str(Path(bin_dir).parent)
        elif kernel["kind"] == "conda":
            env["CONDA_PREFIX"] = str(Path(bin_dir).parent)
    if kernel:
        env.update(kernel.get("env") or {})
    env["PYDEVD_DISABLE_FILE_VALIDATION"] = "1"
    return env


def _find_pid(connection_file: str, timeout: float = 8.0) -> int | None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        for process in psutil.process_iter(["pid", "cmdline"]):
            try:
                if connection_file in (process.info.get("cmdline") or []):
                    return int(process.info["pid"])
            except (psutil.Error, TypeError):
                continue
        time.sleep(0.15)
    return None


def _alive(pid: int | None, connection_file: str) -> bool:
    if not pid:
        return False
    try:
        process = psutil.Process(pid)
        return (
            process.status() != psutil.STATUS_ZOMBIE
            and connection_file in process.cmdline()
        )
    except (psutil.Error, OSError):
        return False


def _signal(pid: int, signum: int) -> None:
    """To the kernel and what it started (it leads its own process group)."""
    try:
        if os.getpgid(pid) == pid:
            os.killpg(pid, signum)
        else:
            os.kill(pid, signum)
    except (ProcessLookupError, PermissionError):
        pass


def _spawn(session_id: str, kernel: dict, cwd: Path) -> tuple[int, str]:
    from jupyter_client.connect import write_connection_file

    folder = _dir()
    connection_file = str(folder / f"kernel-{session_id}.json")
    with contextlib.suppress(OSError):
        os.unlink(connection_file)
    write_connection_file(
        connection_file,
        ip="127.0.0.1",
        key=secrets.token_hex(32).encode(),
        transport="tcp",
        kernel_name=kernel.get("label", ""),
    )
    os.chmod(connection_file, 0o600)
    if kernel.get("python"):
        argv = [kernel["python"], "-m", "ipykernel_launcher", "-f", connection_file]
    else:
        argv = [
            part.replace("{connection_file}", connection_file)
            for part in kernel["argv"]
        ]
    log_path = folder / f"kernel-{session_id}.log"
    log = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        subprocess.run(
            [sys.executable, "-c", _DETACH, *argv],
            cwd=str(cwd),
            env=_kernel_env(kernel),
            stdin=subprocess.DEVNULL,
            stdout=log,
            stderr=log,
            timeout=20,
            check=False,
        )
    finally:
        os.close(log)
    pid = _find_pid(connection_file)
    if not pid:
        raise NotebookError(
            _("커널을 시작하지 못했습니다.\n{output}", output=_log_tail(session_id))
        )
    return pid, connection_file


def _log_tail(session_id: str) -> str:
    try:
        text = (_dir() / f"kernel-{session_id}.log").read_text(
            encoding="utf-8", errors="replace"
        )
    except OSError:
        return ""
    return text.strip()[-1500:]


# ── a running kernel ──────────────────────────────────────────────────────────


def fold_returns(text: str) -> str:
    """Applies carriage returns the way a terminal shows them (progress bars rewrite their line).

    A carriage return at the very end is kept: the text that follows decides what it does.
    The same function exists in notebook.js; both must give fold(fold(a) + b) == fold(a + b).
    """
    if "\r" not in text:
        return text
    lines = text.split("\n")
    last = len(lines) - 1
    for index, line in enumerate(lines):
        if "\r" not in line:
            continue
        pending = ""
        if index == last:
            stripped = line.rstrip("\r")
            pending = "\r" if len(stripped) != len(line) else ""
            line = stripped
        else:
            line = line.rstrip("\r")
        lines[index] = line.rsplit("\r", 1)[-1] + pending
    return "\n".join(lines)


def _output_size(output: dict) -> int:
    if output.get("output_type") == "stream":
        return len(output.get("text") or "")
    if output.get("output_type") == "error":
        return sum(len(line) for line in output.get("traceback") or [])
    return sum(
        len(value) if isinstance(value, str) else len(json.dumps(value))
        for value in (output.get("data") or {}).values()
    )


@dataclass
class CellRun:
    run: int
    status: str = "queued"  # queued · running · ok · error · aborted
    count: int | None = None
    outputs: list[dict] = field(default_factory=list)
    started: float | None = None
    ended: float | None = None
    size: int = 0
    text_size: int = 0
    truncated: bool = False
    clear_pending: bool = False
    replied: bool = False
    idle: bool = False
    msg_id: str = ""

    def public(self, cell_id: str, with_outputs: bool = False) -> dict:
        data = {
            "id": cell_id,
            "run": self.run,
            "status": self.status,
            "count": self.count,
            "started": self.started,
            "ended": self.ended,
        }
        if with_outputs:
            data["outputs"] = self.outputs
        return data

    @property
    def done(self) -> bool:
        return self.status in {"ok", "error", "aborted"}


class Session:
    def __init__(self, session_id: str, path: str, kernel: dict):
        self.id = session_id
        self.path = path
        self.kernel = kernel
        self.pid: int | None = None
        self.connection_file = ""
        self.client = None
        self.state = "starting"  # starting · idle · busy · dead
        self.started = time.time()
        self.last_used = time.time()
        self.cells: dict[str, CellRun] = {}
        self.by_msg: dict[str, str] = {}
        self.displays: dict[str, list[tuple[str, int, int]]] = {}
        self.requests: dict[str, tuple[asyncio.Queue, str, object]] = {}
        self.clients: set[asyncio.Queue] = set()
        self.run_seq = 0
        self.input: dict | None = None
        self.language: dict = {}
        self.tasks: list[asyncio.Task] = []
        self.lock = asyncio.Lock()

    # ── what the browser is told ──
    def info(self) -> dict:
        return {
            "id": self.id,
            "path": self.path,
            "kernel": _public_kernel(self.kernel),
            "state": self.state,
            "started": self.started,
            "language": self.language,
            "running": sum(1 for cell in self.cells.values() if not cell.done),
            "clients": len(self.clients),
        }

    def snapshot(self) -> dict:
        return {
            "t": "hello",
            "session": self.info(),
            "cells": [
                cell.public(cell_id, with_outputs=True)
                for cell_id, cell in self.cells.items()
            ],
            "input": self.input,
        }

    def send(self, message: dict) -> None:
        for queue in list(self.clients):
            try:
                queue.put_nowait(message)
            except asyncio.QueueFull:
                # a browser that cannot keep up is told to load the whole state again
                with contextlib.suppress(asyncio.QueueEmpty):
                    while True:
                        queue.get_nowait()
                queue.put_nowait({"t": "resync"})

    def _set_state(self, state: str) -> None:
        if self.state != state:
            self.state = state
            self.send({"t": "state", "state": state})

    def _record(self) -> None:
        _write_private(
            _dir() / f"session-{self.id}.json",
            json.dumps(
                {
                    "id": self.id,
                    "path": self.path,
                    "kernel": self.kernel,
                    "pid": self.pid,
                    "connection_file": self.connection_file,
                    "started": self.started,
                },
                ensure_ascii=False,
            ),
        )

    def _forget_files(self) -> None:
        for name in (
            f"session-{self.id}.json",
            f"kernel-{self.id}.json",
            f"kernel-{self.id}.log",
        ):
            with contextlib.suppress(OSError):
                (_dir() / name).unlink()

    # ── connecting to the kernel ──
    async def _connect(self, wait: bool = True) -> None:
        from jupyter_client import AsyncKernelClient

        client = AsyncKernelClient()
        client.load_connection_file(self.connection_file)
        client.start_channels()
        self.client = client
        if wait:
            deadline = time.monotonic() + START_TIMEOUT
            while True:
                try:
                    await client.wait_for_ready(timeout=2)
                    break
                except RuntimeError as error:
                    if not _alive(self.pid, self.connection_file):
                        raise NotebookError(
                            _(
                                "커널이 시작하자마자 종료되었습니다.\n{output}",
                                output=_log_tail(self.id),
                            )
                        ) from error
                    if time.monotonic() > deadline:
                        raise NotebookError(_("커널이 응답하지 않습니다.")) from error
        self.tasks = [
            asyncio.create_task(self._pump("iopub")),
            asyncio.create_task(self._pump("shell")),
            asyncio.create_task(self._pump("stdin")),
            asyncio.create_task(self._pump("control")),
            asyncio.create_task(self._watch()),
        ]
        self._set_state("idle")
        await self._request("kernel_info")

    async def _disconnect(self) -> None:
        tasks, self.tasks = self.tasks, []
        current = asyncio.current_task()
        for task in tasks:
            if task is not current:
                task.cancel()
        for task in tasks:
            if task is not current:
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await task
        if self.client is not None:
            with contextlib.suppress(Exception):
                self.client.stop_channels()
            self.client = None

    async def start(self) -> None:
        cwd = Path(self.path).parent
        self.pid, self.connection_file = await asyncio.to_thread(
            _spawn, self.id, self.kernel, cwd
        )
        self._record()
        await self._connect()

    async def _request(self, name: str, *args, **kwargs) -> str:
        result = getattr(self.client, name)(*args, **kwargs)
        if inspect.isawaitable(result):
            result = await result
        return str(result)

    # ── messages from the kernel ──
    async def _pump(self, channel: str) -> None:
        reader = getattr(self.client, f"get_{channel}_msg")
        handler = getattr(self, f"_on_{channel}")
        while True:
            try:
                message = await reader(timeout=None)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 — a broken message must not stop the reader
                await asyncio.sleep(0.2)
                continue
            try:
                handler(message)
            except Exception:  # noqa: BLE001
                logger.exception("notebook: could not handle a %s message", channel)

    async def _watch(self) -> None:
        while True:
            await asyncio.sleep(2)
            if not await asyncio.to_thread(_alive, self.pid, self.connection_file):
                self._died()
                return

    def _died(self) -> None:
        for cell_id, cell in self.cells.items():
            if not cell.done:
                self._append(
                    cell_id,
                    cell,
                    {
                        "output_type": "error",
                        "ename": "KernelDied",
                        "evalue": _("커널이 종료되었습니다."),
                        "traceback": [_("커널이 종료되었습니다.")],
                    },
                )
                self._finish(cell_id, cell, "error")
        self.input = None
        self._set_state("dead")

    def _cell_of(self, message: dict) -> tuple[str, CellRun] | tuple[None, None]:
        cell_id = self.by_msg.get((message.get("parent_header") or {}).get("msg_id"))
        cell = self.cells.get(cell_id) if cell_id else None
        if cell is None or cell.msg_id != message["parent_header"]["msg_id"]:
            return None, None
        return cell_id, cell

    def _append(self, cell_id: str, cell: CellRun, output: dict) -> None:
        if cell.clear_pending:
            cell.clear_pending = False
            self._clear(cell_id, cell)
        if cell.truncated:
            return
        size = _output_size(output)
        is_text = output["output_type"] == "stream"
        if cell.size + size > MAX_CELL_BYTES or (
            is_text and cell.text_size + size > MAX_CELL_TEXT
        ):
            cell.truncated = True
            output = {
                "output_type": "stream",
                "name": "stderr",
                "text": "\n"
                + _("… 출력이 너무 길어 여기서 잘랐습니다. 실행은 계속됩니다.")
                + "\n",
            }
            is_text, size = True, 0
        cell.size += size
        if is_text:
            cell.text_size += size
            last = cell.outputs[-1] if cell.outputs else None
            if (
                last
                and last["output_type"] == "stream"
                and last["name"] == output["name"]
            ):
                last["text"] = fold_returns(last["text"] + output["text"])
                self.send(
                    {
                        "t": "stream",
                        "id": cell_id,
                        "run": cell.run,
                        "at": len(cell.outputs) - 1,
                        "text": output["text"],
                    }
                )
                return
            output["text"] = fold_returns(output["text"])
        cell.outputs.append(output)
        self.send(
            {
                "t": "out",
                "id": cell_id,
                "run": cell.run,
                "at": len(cell.outputs) - 1,
                "output": output,
            }
        )

    def _clear(self, cell_id: str, cell: CellRun) -> None:
        cell.outputs = []
        cell.size = cell.text_size = 0
        cell.truncated = False
        self.send({"t": "clear", "id": cell_id, "run": cell.run})

    def _finish(self, cell_id: str, cell: CellRun, status: str | None = None) -> None:
        if cell.done:
            return
        cell.status = status or ("error" if cell.status == "error-pending" else "ok")
        cell.ended = time.time()
        self.send({"t": "cell", **cell.public(cell_id)})
        self._trim()
        self._settle()

    def _settle(self) -> None:
        """Idle again once nothing that was asked for is left (queued cells keep it busy in between)."""
        if self.state == "busy" and all(cell.done for cell in self.cells.values()):
            self._set_state("idle")

    def _trim(self) -> None:
        if len(self.cells) <= MAX_RECORDS:
            return
        for cell_id in [key for key, cell in self.cells.items() if cell.done]:
            if len(self.cells) <= MAX_RECORDS:
                break
            cell = self.cells.pop(cell_id)
            self.by_msg.pop(cell.msg_id, None)

    def _on_iopub(self, message: dict) -> None:
        kind = message["header"]["msg_type"]
        content = message.get("content") or {}
        if kind == "update_display_data":
            self._update_display(content)
            return
        cell_id, cell = self._cell_of(message)
        if kind == "status":
            state = content.get("execution_state")
            if self.state in {"dead", "starting"} or cell is None:
                return
            if state == "busy":
                self._set_state("busy")
            elif state == "idle":
                cell.idle = True
                if cell.replied:
                    self._finish(cell_id, cell)
                self._settle()
            return
        if cell is None:
            return
        self.last_used = time.time()
        if kind == "execute_input":
            cell.status = "running"
            cell.count = content.get("execution_count")
            cell.started = time.time()
            self.send({"t": "cell", **cell.public(cell_id)})
        elif kind == "stream":
            self._append(
                cell_id,
                cell,
                {
                    "output_type": "stream",
                    "name": "stderr" if content.get("name") == "stderr" else "stdout",
                    "text": str(content.get("text") or ""),
                },
            )
        elif kind in {"display_data", "execute_result"}:
            output = {
                "output_type": kind,
                "data": content.get("data") or {},
                "metadata": content.get("metadata") or {},
            }
            if kind == "execute_result":
                output["execution_count"] = content.get("execution_count")
            self._append(cell_id, cell, output)
            display_id = (content.get("transient") or {}).get("display_id")
            if display_id and cell.outputs and cell.outputs[-1] is output:
                self.displays.setdefault(str(display_id), []).append(
                    (cell_id, cell.run, len(cell.outputs) - 1)
                )
        elif kind == "error":
            self._append(
                cell_id,
                cell,
                {
                    "output_type": "error",
                    "ename": str(content.get("ename") or ""),
                    "evalue": str(content.get("evalue") or ""),
                    "traceback": [str(line) for line in content.get("traceback") or []],
                },
            )
        elif kind == "clear_output":
            if content.get("wait"):
                cell.clear_pending = True
            else:
                self._clear(cell_id, cell)

    def _update_display(self, content: dict) -> None:
        display_id = str((content.get("transient") or {}).get("display_id") or "")
        for cell_id, run, index in self.displays.get(display_id, []):
            cell = self.cells.get(cell_id)
            if cell is None or cell.run != run or index >= len(cell.outputs):
                continue
            output = cell.outputs[index]
            if output.get("output_type") not in {"display_data", "execute_result"}:
                continue
            output["data"] = content.get("data") or {}
            output["metadata"] = content.get("metadata") or {}
            self.send(
                {"t": "out", "id": cell_id, "run": run, "at": index, "output": output}
            )

    def _on_shell(self, message: dict) -> None:
        kind = message["header"]["msg_type"]
        content = message.get("content") or {}
        parent = (message.get("parent_header") or {}).get("msg_id")
        if kind == "kernel_info_reply":
            language = content.get("language_info") or {}
            self.language = {
                "name": str(language.get("name") or ""),
                "version": str(language.get("version") or ""),
                "banner": str(content.get("banner") or "")[:300],
            }
            self.send({"t": "session", "session": self.info()})
            return
        if kind in {"complete_reply", "inspect_reply"}:
            waiting = self.requests.pop(parent, None)
            if waiting:
                queue, request, _extra = waiting
                reply = {"t": kind.split("_")[0], "req": request}
                if kind == "complete_reply":
                    reply.update(
                        matches=[str(item) for item in content.get("matches") or []][
                            :200
                        ],
                        start=content.get("cursor_start"),
                        end=content.get("cursor_end"),
                    )
                else:
                    reply.update(
                        found=bool(content.get("found")),
                        text=str((content.get("data") or {}).get("text/plain") or "")[
                            :20000
                        ],
                    )
                with contextlib.suppress(asyncio.QueueFull):
                    queue.put_nowait(reply)
            return
        if kind != "execute_reply":
            return
        cell_id, cell = self._cell_of(message)
        if cell is None:
            return
        status = content.get("status")
        if cell.count is None:
            cell.count = content.get("execution_count")
        for payload in content.get("payload") or []:
            if payload.get("source") == "page" and payload.get("data"):
                self._append(
                    cell_id,
                    cell,
                    {
                        "output_type": "display_data",
                        "data": payload["data"],
                        "metadata": {},
                    },
                )
        cell.replied = True
        if status == "aborted" or cell.status == "queued":
            self._finish(cell_id, cell, "aborted" if status != "ok" else "ok")
            return
        if status == "error":
            cell.status = "error-pending"
        if cell.idle:
            self._finish(cell_id, cell)
        else:
            # the last outputs travel on another socket; normally "idle" follows at once
            asyncio.get_running_loop().call_later(
                1.5, lambda: self._finish(cell_id, cell)
            )

    def _on_stdin(self, message: dict) -> None:
        if message["header"]["msg_type"] != "input_request":
            return
        cell_id, _cell = self._cell_of(message)
        content = message.get("content") or {}
        self.input = {
            "id": cell_id,
            "prompt": str(content.get("prompt") or ""),
            "password": bool(content.get("password")),
        }
        self.send({"t": "input", **self.input})

    def _on_control(self, message: dict) -> None:
        return

    # ── what the browser asks for ──
    async def run(self, cells: list[dict]) -> None:
        if self.state in {"dead", "starting"} or self.client is None:
            raise NotebookError(_("커널이 실행 중이 아닙니다."))
        self.last_used = time.time()
        for item in cells:
            cell_id, code = str(item["id"]), str(item["code"])
            old = self.cells.pop(cell_id, None)
            if old is not None:
                self.by_msg.pop(old.msg_id, None)
            self.run_seq += 1
            cell = CellRun(run=self.run_seq)
            self.cells[cell_id] = cell
            cell.msg_id = await self._request(
                "execute", code, allow_stdin=True, stop_on_error=True
            )
            self.by_msg[cell.msg_id] = cell_id
            self.send({"t": "cell", **cell.public(cell_id), "outputs": []})

    async def ask(
        self, queue: asyncio.Queue, kind: str, request: str, code: str, pos: int
    ) -> None:
        if self.client is None or self.state in {"dead", "starting"}:
            return
        if len(self.requests) > 200:
            self.requests.clear()
        msg_id = await self._request(kind, code, pos)
        self.requests[msg_id] = (queue, request, None)

    def forget(self, cell_ids: list[str]) -> None:
        """The browser cleared these outputs: a later reconnect must not bring them back."""
        for cell_id in cell_ids:
            cell = self.cells.get(cell_id)
            if cell is not None and cell.done:
                del self.cells[cell_id]
                self.by_msg.pop(cell.msg_id, None)

    def answer_input(self, value: str) -> None:
        if self.input is None or self.client is None:
            return
        self.input = None
        self.client.input(value)
        self.send({"t": "input_done"})

    async def interrupt(self) -> None:
        if self.state == "dead" or not self.pid:
            return
        if self.input is not None:
            self.input = None
            self.send({"t": "input_done"})
        if self.kernel.get("interrupt_mode") == "message" and self.client is not None:
            message = self.client.session.msg("interrupt_request", {})
            self.client.control_channel.send(message)
        else:
            _signal(self.pid, signal.SIGINT)

    async def _kill(self) -> None:
        pid = self.pid
        if not pid:
            return
        if _alive(pid, self.connection_file):
            _signal(pid, signal.SIGTERM)
            for _step in range(20):
                await asyncio.sleep(0.1)
                if not _alive(pid, self.connection_file):
                    break
            else:
                _signal(pid, signal.SIGKILL)
        self.pid = None

    def _abort_all(self) -> None:
        for cell_id, cell in self.cells.items():
            if not cell.done:
                self._finish(cell_id, cell, "aborted")
        self.by_msg.clear()
        self.requests.clear()
        self.displays.clear()
        self.input = None

    async def restart(self, kernel: dict | None = None) -> None:
        async with self.lock:
            self._abort_all()
            self._set_state("starting")
            await self._disconnect()
            await self._kill()
            if kernel is not None:
                self.kernel = kernel
            self.cells.clear()
            self.started = time.time()
            try:
                await self.start()
            except NotebookError:
                self._set_state("dead")
                raise
            self.send({"t": "restarted", "session": self.info()})

    async def shutdown(self) -> None:
        async with self.lock:
            self._abort_all()
            self._set_state("dead")
            await self._disconnect()
            await self._kill()
            self._forget_files()
            self.send({"t": "closed"})


# ── all kernels ───────────────────────────────────────────────────────────────

_sessions: dict[str, Session] = {}
_loaded = False
_guard = asyncio.Lock()


async def _load() -> None:
    """Attaches again to the kernels that were running before the server restarted."""
    global _loaded
    if _loaded:
        return
    _loaded = True
    for record_file in _dir().glob("session-*.json"):
        try:
            record = json.loads(record_file.read_text(encoding="utf-8"))
            session = Session(str(record["id"]), str(record["path"]), record["kernel"])
            session.pid = int(record["pid"])
            session.connection_file = str(record["connection_file"])
            session.started = float(record.get("started") or time.time())
            if not ID.match(session.id) or not _alive(
                session.pid, session.connection_file
            ):
                raise ValueError("not running")
            await session._connect(wait=False)
            _sessions[session.id] = session
            logger.info("Notebook kernel attached again · %s", session.path)
        except Exception:  # noqa: BLE001 — a stale record is simply removed
            name = record_file.name[len("session-") : -len(".json")]
            for leftover in (
                record_file,
                _dir() / f"kernel-{name}.json",
                _dir() / f"kernel-{name}.log",
            ):
                with contextlib.suppress(OSError):
                    leftover.unlink()


def _by_path(path: str) -> Session | None:
    return next((s for s in _sessions.values() if s.path == path), None)


async def overview(path: str) -> dict:
    """What the kernel picker shows for this notebook."""
    notebook = await asyncio.to_thread(notebook_path, path)
    async with _guard:
        await _load()
    kernels = await asyncio.to_thread(find_kernels, notebook)
    session = _by_path(str(notebook))
    selected = session.kernel if session else _default_kernel(notebook, kernels)
    return {
        "path": str(notebook),
        "kernels": [_public_kernel(item) for item in kernels],
        "selected": _public_kernel(selected),
        "session": session.info() if session else None,
        "running": [s.info() for s in _sessions.values()],
    }


async def sessions() -> list[dict]:
    async with _guard:
        await _load()
    return [session.info() for session in _sessions.values()]


async def get(session_id: str) -> Session | None:
    async with _guard:
        await _load()
    return _sessions.get(session_id) if ID.match(session_id or "") else None


async def open_session(path: str, kernel_id: str | None, install: bool = False) -> dict:
    """Starts the kernel of a notebook (or returns the one already running).

    With a kernel_id that differs from the running one, the kernel is replaced.
    """
    notebook = await asyncio.to_thread(notebook_path, path)
    kernels = await asyncio.to_thread(find_kernels, notebook)
    async with _guard:
        await _load()
        session = _by_path(str(notebook))
        if kernel_id:
            kernel = next((k for k in kernels if k["id"] == kernel_id), None)
            if kernel is None:
                raise NotebookError(_("선택한 커널을 찾을 수 없습니다."))
        elif session is not None:
            kernel = session.kernel
        else:
            kernel = _default_kernel(notebook, kernels)
        if kernel is None:
            raise NotebookError(_("먼저 커널을 선택해 주십시오."))

        if (
            session is not None
            and session.kernel["id"] == kernel["id"]
            and session.state != "dead"
        ):
            return {"session": session.info()}

        if kernel.get("python") and not await asyncio.to_thread(
            _has_ipykernel, kernel["python"]
        ):
            if not install:
                return {"need_ipykernel": True, "kernel": _public_kernel(kernel)}
            await asyncio.to_thread(install_ipykernel, kernel)

        if session is None and len(_sessions) >= MAX_KERNELS:
            raise NotebookError(
                _(
                    "커널이 이미 {count}개 실행 중입니다. 쓰지 않는 커널을 종료한 뒤 다시 해 주십시오.",
                    count=len(_sessions),
                )
            )
        await asyncio.to_thread(_remember, str(notebook), kernel["id"])
        if session is None:
            session = Session(secrets.token_hex(8), str(notebook), kernel)
            _sessions[session.id] = session
            try:
                async with session.lock:
                    await session.start()
            except NotebookError:
                _sessions.pop(session.id, None)
                await session._disconnect()
                await session._kill()
                session._forget_files()
                raise
            logger.info(
                "Notebook kernel started · %s · %s", session.path, kernel["label"]
            )
        else:
            await session.restart(kernel)
        return {"session": session.info()}


async def close_session(session_id: str) -> None:
    session = await get(session_id)
    if session is None:
        return
    _sessions.pop(session.id, None)
    await session.shutdown()
    logger.info("Notebook kernel stopped · %s", session.path)


async def cleanup_loop() -> None:
    """Shuts down kernels that nobody has open and that have run nothing for a long time."""
    while True:
        await asyncio.sleep(300)
        try:
            async with _guard:
                await _load()
            now = time.time()
            for session in list(_sessions.values()):
                dead = session.state == "dead" and not session.clients
                idle = (
                    not session.clients
                    and session.state == "idle"
                    and now - session.last_used > IDLE_SECONDS
                )
                if dead or idle:
                    await close_session(session.id)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            logger.exception("notebook: cleanup failed")


async def detach_all() -> None:
    """On server shutdown: the connections are closed, the kernels keep running."""
    for session in list(_sessions.values()):
        with contextlib.suppress(Exception):
            await session._disconnect()
