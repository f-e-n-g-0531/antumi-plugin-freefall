# -*- coding: utf-8 -*-
"""Freefall drive driver for the antumi freefall plugin (Windows + macOS).

Runs inside Freefall's bundled Python. One process holds the brain Hub, a
local drive client and Freefall's own input backend (SendInput on Windows,
Quartz on macOS):

1. The client proves the owner token, enables Drive consent and captures
   frames with mss (one display per frame, main display by default).
2. Each frame carries its DisplayGeometry, so frame pixels map to real
   screen coordinates on any DPI.
3. computer.commands lines are parsed with Freefall's parser, injected via
   plan_events + the live backend and answered as computer.command.results.
4. A loopback control port (line JSON, token check) lets the Node plugin call
   Session.call ops such as act/observe/set_mode/stop.

Linux is not supported: Freefall ships no live input backend for it.
"""
import asyncio, io, json, secrets, struct, sys, time

sys.path.insert(0, sys.argv[1])  # Freefall brain python site-packages

if sys.platform not in ("win32", "darwin"):
    print(
        json.dumps({"ready": False, "error": "unsupported platform: this plugin supports Windows and macOS; Freefall's Linux client ships no Python-side input backend"}),
        flush=True,
    )
    sys.exit(2)

from freefall.config import Config
from freefall.server import Hub, ws_logger
from freefall.server.__init__ import owner_proof, OWNER_APP_ROLE, OWNER_BRAIN_ROLE
from freefall.act.backend import live_backend
from freefall.act.events import plan_events, release_all
from freefall.act.executor import HeldState
from freefall.capture.displays import list_displays
from freefall.platforms import local_platform
from freefall.types import DisplayGeometry
from freefall.commands import parse_line
import mss
import websockets

HEADER = struct.Struct(">BdI")
MAX_EDGE = 1280
FPS = 4.0
MAX_LINES = 16


class Screen:
    """Frame capture and per-display geometry across Windows and macOS."""

    def __init__(self):
        self.sct = mss.mss()
        self.displays = list_displays()
        if not self.displays:
            raise RuntimeError("no active display")
        self.current = 0  # index into sorted displays (main first)

    def geometry(self):
        d = self.displays[self.current]
        # Physical pixels of this display: origin in points * scale, size in
        # points * scale. On Windows scale is 1 and these are raw pixels.
        x = round(d.x * d.scale)
        y = round(d.y * d.scale)
        w = round(d.width_pt * d.scale)
        h = round(d.height_pt * d.scale)
        return x, y, w, h, d

    def grab(self):
        x, y, w, h, d = self.geometry()
        shot = self.sct.grab({"left": x, "top": y, "width": w, "height": h})
        im = _from_raw(shot)
        scale = min(1.0, MAX_EDGE / max(im.width, im.height))
        if scale < 1.0:
            im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))))
        buf = io.BytesIO()
        im.convert("RGB").save(buf, "JPEG", quality=80)
        return buf.getvalue(), im.width, im.height, d

    def select(self, display: int | None):
        if display is None:
            return
        if not 1 <= display <= len(self.displays):
            raise ValueError(f"display must be 1-{len(self.displays)}")
        self.current = display - 1


def _from_raw(shot):
    try:
        from PIL import Image
        return Image.frombytes("RGB", shot.size, shot.rgb)
    except Exception:
        pass
    try:
        from PIL import Image
        return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
    except Exception as exc:
        raise RuntimeError("PIL is required in the Freefall python to encode JPEG frames: " + str(exc))


SCREEN = Screen()


class Driver:
    def __init__(self):
        self.token = secrets.token_hex(32)
        self.hub = Hub(Config(decider="local", stt="off", drive_allowed=True), owner_token=self.token)
        self.backend = live_backend()
        self.held = HeldState()
        self.session = None
        self.seq = 0
        self.running = True

    def push_frame(self):
        jpeg, w, h, d = SCREEN.grab()
        s = self.session
        if s is None:
            return
        self.seq += 1
        s.media(HEADER.pack(1, time.monotonic(), self.seq) + jpeg)
        f = s.ring.newest()
        if f is not None:
            f.display = DisplayGeometry(
                d.display_id, float(d.x), float(d.y), float(d.width_pt), float(d.height_pt), float(d.scale)
            )
            f.meta["display"] = d.display_id

    def inject(self, line):
        s = self.session
        frame = s.ring.newest()
        cmd = parse_line(line, width=frame.width, height=frame.height)
        if cmd is None:
            raise ValueError("line did not parse as a command: " + line[:80])
        mapping = None
        if frame.display is not None:
            from freefall.act.mapping import Mapping
            mapping = Mapping(
                shot_w=frame.width,
                shot_h=frame.height,
                origin_x=frame.display.x,
                origin_y=frame.display.y,
                width_pt=frame.display.width_pt,
                height_pt=frame.display.height_pt,
                display_id=frame.display.display_id,
            )
        for ev in plan_events(cmd, mapping, self.held):
            if ev.kind == "sleep":
                time.sleep(ev.ms / 1000.0)
                continue
            self.backend.post(ev)
            if ev.kind == "unicode":
                time.sleep(0.015)

    def release(self):
        for ev in release_all(self.held):
            try:
                self.backend.post(ev)
            except Exception:
                pass


DRIVER = Driver()


async def client(url):
    async with websockets.connect(url, max_size=8 << 20) as ws:
        nonce = secrets.token_hex(16)
        create = {
            "type": "session.create",
            "data": {
                "owner_nonce": nonce,
                "owner_proof": owner_proof(DRIVER.token, OWNER_APP_ROLE, nonce),
                "platform": local_platform(),
                "modes": ["dry-run", "background", "drive"],
                "mode": "drive",
                "drive_consent": True,
                "capture": "screen",
            },
        }
        await ws.send(json.dumps(create))
        loop = asyncio.get_running_loop()
        while True:
            raw = await asyncio.wait_for(ws.recv(), 10)
            if isinstance(raw, bytes):
                continue
            msg = json.loads(raw)
            if msg.get("type") == "session.created":
                proof = msg.get("data", {}).get("owner_proof")
                if proof != owner_proof(DRIVER.token, OWNER_BRAIN_ROLE, nonce):
                    raise RuntimeError("brain proof mismatch")
                DRIVER.session = next(iter(DRIVER.hub.sessions))
                break
            if msg.get("type") == "error":
                raise RuntimeError("session.create failed: " + json.dumps(msg)[:200])
        await ws.send(json.dumps({"type": "client.state", "data": {"frontmost": "", "held": []}}))

        async def feeder():
            while DRIVER.running:
                try:
                    await loop.run_in_executor(None, DRIVER.push_frame)
                except Exception as exc:
                    print("frame error:", exc, flush=True)
                await asyncio.sleep(1.0 / FPS)

        feed_task = asyncio.create_task(feeder())
        try:
            async for raw in ws:
                if isinstance(raw, bytes):
                    continue
                msg = json.loads(raw)
                if msg.get("type") != "computer.commands":
                    continue
                results = []
                for item in msg.get("data", {}).get("cmds", [])[:MAX_LINES]:
                    cmd_id = item.get("cmd_id", "")
                    line = item.get("line", "")
                    try:
                        await loop.run_in_executor(None, DRIVER.inject, line)
                        results.append({"cmd_id": cmd_id, "ok": True, "at": time.time()})
                    except Exception as exc:
                        results.append({"cmd_id": cmd_id, "ok": False, "error": str(exc)[:200]})
                await ws.send(json.dumps({"type": "computer.command.results", "data": {"results": results}}))
        finally:
            DRIVER.running = False
            feed_task.cancel()
            await loop.run_in_executor(None, DRIVER.release)


async def control(reader, writer):
    peer = writer.get_extra_info("peername")
    if peer is None or peer[0] != "127.0.0.1":
        writer.close()
        return
    try:
        line = await asyncio.wait_for(reader.readline(), 5)
        req = json.loads(line)
        presented = req.pop("token", None)
        if presented != DRIVER.token:
            raise PermissionError("bad token")
        if DRIVER.session is None:
            raise RuntimeError("drive session is not up yet")
        result = {"value": await DRIVER.session.call(**req)}
    except Exception as exc:
        result = {"error": str(exc)[:300]}
    try:
        writer.write(json.dumps(result).encode() + b"\n")
        await writer.drain()
    finally:
        writer.close()


async def main():
    server = await websockets.serve(
        DRIVER.hub.websocket, "127.0.0.1", 0, max_size=8 << 20, origins=[None], logger=ws_logger()
    )
    port = server.sockets[0].getsockname()[1]
    control_port = await asyncio.start_server(control, "127.0.0.1", 0)
    cport = control_port.sockets[0].getsockname()[1]
    print(json.dumps({"ready": True, "control": cport, "token": DRIVER.token}), flush=True)
    try:
        await client("ws://127.0.0.1:%d/v1/session" % port)
    finally:
        server.close()
        await server.wait_closed()
        control_port.close()
        await control_port.wait_closed()


asyncio.run(main())

