"""FastAPI + WebSocket bridge connecting the Python CPS logic and the 3D frontend.

Run directly with:
    py api.py
"""

from __future__ import annotations

import asyncio
import contextlib
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from logic.elevator import DT, ElevatorCPS

BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR / "frontend"


class SimulationManager:
    """Manages the single authoritative CPS elevator loop and WS subscribers."""

    def __init__(self) -> None:
        self.elevator = ElevatorCPS()
        self.clients: set[WebSocket] = set()
        self.paused: bool = True
        self.auto_paused: bool = True
        self.cycle_active: bool = False
        self.speed: float = 1.0
        self._lock = asyncio.Lock()

    def build_payload(self) -> dict[str, Any]:
        snap = self.elevator.get_snapshot()
        snap["paused"] = self.paused
        snap["auto_paused"] = self.auto_paused
        snap["cycle_active"] = self.cycle_active
        snap["speed"] = self.speed
        return snap

    async def broadcast(self) -> None:
        if not self.clients:
            return
        payload = self.build_payload()
        disconnected: list[WebSocket] = []
        for ws in list(self.clients):
            try:
                await ws.send_json(payload)
            except Exception:
                disconnected.append(ws)
        for ws in disconnected:
            self.clients.discard(ws)

    async def run_loop(self) -> None:
        while True:
            interval = DT / max(0.25, self.speed)
            await asyncio.sleep(interval)
            async with self._lock:
                if not self.paused and self.clients:
                    self.elevator.step()
                    snap = self.elevator.get_snapshot()
                    if self.cycle_active and snap["state"] == "IDLE" and not snap["pending_calls"]:
                        self.paused = True
                        self.auto_paused = True
                        self.cycle_active = False
                    await self.broadcast()

    async def handle_command(self, data: dict[str, Any]) -> None:
        action = data.get("action")
        async with self._lock:
            if action == "call_floor":
                floor = int(data.get("floor", 1))
                source = str(data.get("source", "cabin"))
                self.elevator.call_floor(floor, source=source)
                self.cycle_active = True
                if self.auto_paused:
                    self.paused = False
                    self.auto_paused = False
            elif action == "set_weight":
                self.elevator.set_weight(float(data.get("kg", 0.0)))
            elif action == "set_obstacle":
                self.elevator.set_obstacle(bool(data.get("active", False)))
            elif action == "set_latency":
                self.elevator.set_latency(float(data.get("seconds", 0.0)))
            elif action == "emergency_stop":
                self.elevator.emergency_stop()
                self.elevator.apply_immediate_commands()
            elif action == "emergency_reset":
                self.elevator.emergency_reset()
                self.elevator.apply_immediate_commands()
            elif action == "toggle_pause":
                if not self.auto_paused:
                    self.paused = not self.paused
            elif action == "set_mode":
                mode = str(data.get("mode", "realtime"))
                self.paused = mode == "manual"
                self.auto_paused = False
            elif action == "step_once":
                self.paused = True
                self.auto_paused = False
                self.elevator.step()
            elif action == "set_speed":
                speed = float(data.get("speed", 1.0))
                self.speed = max(0.5, min(5.0, speed))
            elif action == "reset_sim":
                self.paused = True
                self.auto_paused = True
                self.cycle_active = False
                self.speed = 1.0
                self.elevator.reset_simulation()

            await self.broadcast()


manager = SimulationManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    task = asyncio.create_task(manager.run_loop())
    try:
        yield
    finally:
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await task


app = FastAPI(title="Smart Elevator CPS Simulator", lifespan=lifespan)


@app.middleware("http")
async def add_no_cache_headers(request, call_next):
    response = await call_next(request)
    if request.url.path == "/" or request.url.path.startswith("/static"):
        response.headers["Cache-Control"] = "no-store, must-revalidate"
    return response


if FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(str(FRONTEND_DIR / "index.html"))


@app.get("/favicon.ico")
async def favicon() -> Response:
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
        '<rect width="32" height="32" rx="8" fill="#0284c7"/>'
        '<path d="M16 5l6 7H10l6-7zm0 22l-6-7h12l-6 7z" fill="#ffffff"/>'
        '</svg>'
    )
    return Response(content=svg, media_type="image/svg+xml")


@app.get("/api/formal-model")
async def formal_model() -> dict[str, Any]:
    return ElevatorCPS.get_formal_model()


@app.get("/api/state")
async def current_state() -> dict[str, Any]:
    return manager.build_payload()


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket) -> None:
    await websocket.accept()
    manager.clients.add(websocket)
    try:
        await websocket.send_json(manager.build_payload())
        while True:
            msg = await websocket.receive_json()
            if isinstance(msg, dict):
                await manager.handle_command(msg)
    except WebSocketDisconnect:
        manager.clients.discard(websocket)
    except Exception:
        manager.clients.discard(websocket)


if __name__ == "__main__":
    print("Starting Smart Elevator CPS Simulator at http://127.0.0.1:8000")
    uvicorn.run(app, host="127.0.0.1", port=8000, log_level="info")
