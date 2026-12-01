"""Jupyter notebook kernels: picker · start · interrupt · restart · WebSocket."""

import asyncio
import json
import logging

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Query,
    WebSocket,
    WebSocketDisconnect,
)
from pydantic import BaseModel, Field

from app.i18n import _
from app.services.core.auth_service import AuthService
from app.services.files import notebook_service
from app.services.files.fs_service import FsError
from app.services.files.notebook_service import NotebookError

router = APIRouter()
api_auth = [Depends(AuthService.require_user)]
logger = logging.getLogger(__name__)
AUTH_RECHECK = 10
MAX_MESSAGE = 6 * 1024 * 1024
MAX_CELLS = 2000


class OpenSession(BaseModel):
    path: str = Field(min_length=1, max_length=4096)
    kernel: str | None = Field(default=None, pattern=r"^[0-9a-f]{16}$")
    install: bool = (
        False  # install ipykernel into the chosen environment when it is missing
    )


def _fail(error: Exception):
    if isinstance(error, (NotebookError, FsError)):
        raise HTTPException(status_code=400, detail=str(error)) from error
    if isinstance(error, FileNotFoundError):
        raise HTTPException(
            status_code=404, detail=_("파일이나 폴더가 없습니다.")
        ) from error
    logger.warning("Notebook operation failed: %s", error)
    raise HTTPException(
        status_code=500, detail=_("노트북 작업에 실패했습니다.")
    ) from error


async def _session(session_id: str) -> notebook_service.Session:
    session = await notebook_service.get(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=_("실행 중인 커널이 아닙니다."))
    return session


@router.get("/api/notebook/kernels", dependencies=api_auth)
async def list_kernels(path: str = Query(..., max_length=4096)):
    """Interpreters this notebook can run with, the one selected, and the kernel that is running (if any)."""
    try:
        return await notebook_service.overview(path)
    except (NotebookError, FsError, OSError) as error:
        _fail(error)


@router.get("/api/notebook/sessions", dependencies=api_auth)
async def list_sessions():
    return {"sessions": await notebook_service.sessions()}


@router.post("/api/notebook/sessions", dependencies=api_auth)
async def open_session(body: OpenSession):
    try:
        return await notebook_service.open_session(body.path, body.kernel, body.install)
    except (NotebookError, FsError, OSError) as error:
        _fail(error)


@router.post("/api/notebook/sessions/{session_id}/interrupt", dependencies=api_auth)
async def interrupt(session_id: str):
    session = await _session(session_id)
    await session.interrupt()
    return {"ok": True}


@router.post("/api/notebook/sessions/{session_id}/restart", dependencies=api_auth)
async def restart(session_id: str):
    session = await _session(session_id)
    try:
        await session.restart()
    except (NotebookError, OSError) as error:
        _fail(error)
    return {"session": session.info()}


@router.delete("/api/notebook/sessions/{session_id}", dependencies=api_auth)
async def close_session(session_id: str):
    await notebook_service.close_session(session_id)
    return {"ok": True}


@router.websocket("/ws/notebook/{session_id}")
async def notebook_socket(websocket: WebSocket, session_id: str):
    # SecurityMiddleware checks the Origin; the login is checked here and again periodically (this runs code)
    if not AuthService.current_user(websocket):
        await websocket.close(code=1008)
        return
    await websocket.accept()
    session = await notebook_service.get(session_id)
    if session is None:
        await websocket.send_text(json.dumps({"t": "closed"}))
        await websocket.close()
        return
    queue: asyncio.Queue = asyncio.Queue(maxsize=4000)
    session.clients.add(queue)
    await websocket.send_text(json.dumps(session.snapshot(), ensure_ascii=False))

    async def pump() -> None:
        while True:
            try:
                message = await asyncio.wait_for(queue.get(), timeout=AUTH_RECHECK)
            except TimeoutError:
                message = None
            if not AuthService.current_user(websocket):
                await websocket.close(code=1008)
                return
            if message is None:
                continue
            if message.get("t") == "resync":
                message = session.snapshot()
            await websocket.send_text(json.dumps(message, ensure_ascii=False))

    sender = asyncio.create_task(pump())
    try:
        while True:
            raw = await websocket.receive_text()
            if len(raw) > MAX_MESSAGE:
                continue
            try:
                message = json.loads(raw)
            except ValueError:
                continue
            if not isinstance(message, dict):
                continue
            kind = message.get("t")
            try:
                if kind == "run":
                    cells = message.get("cells")
                    if not isinstance(cells, list) or len(cells) > MAX_CELLS:
                        continue
                    wanted = [
                        {"id": cell["id"], "code": cell["code"]}
                        for cell in cells
                        if isinstance(cell, dict)
                        and isinstance(cell.get("id"), str)
                        and 0 < len(cell["id"]) <= 64
                        and isinstance(cell.get("code"), str)
                        and len(cell["code"]) <= notebook_service.MAX_CODE
                    ]
                    if wanted:
                        await session.run(wanted)
                elif kind in {"complete", "inspect"}:
                    code, pos = message.get("code"), message.get("pos")
                    if (
                        isinstance(code, str)
                        and isinstance(pos, int)
                        and len(code) <= notebook_service.MAX_CODE
                    ):
                        await session.ask(
                            queue, kind, str(message.get("req") or "")[:40], code, pos
                        )
                elif kind == "forget" and isinstance(message.get("ids"), list):
                    session.forget(
                        [i for i in message["ids"][:MAX_CELLS] if isinstance(i, str)]
                    )
                elif kind == "input" and isinstance(message.get("value"), str):
                    session.answer_input(message["value"][:100000])
            except NotebookError as error:
                await websocket.send_text(
                    json.dumps(
                        {"t": "error", "message": str(error)}, ensure_ascii=False
                    )
                )
    except WebSocketDisconnect:
        pass
    finally:
        sender.cancel()
        session.clients.discard(queue)
