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
4. Private stdin/stdout pipes carry Node requests and responses by ID.
   Freefall's internal session still authenticates with the owner token.

Linux is not supported: Freefall ships no live input backend for it.
"""
import asyncio, io, json, os, secrets, struct, sys, time
from threading import Thread
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, sys.argv[1])  # Freefall brain python site-packages
sys.path.insert(1, str(Path(__file__).resolve().parent))

if sys.platform not in ("win32", "darwin"):
    print(
        json.dumps({"ready": False, "error": "unsupported platform: this plugin supports Windows and macOS; Freefall's Linux client ships no Python-side input backend"}),
        flush=True,
    )
    sys.exit(2)

CONTROL_OUT, sys.stdout = sys.stdout, sys.stderr

from freefall.config import Config
from freefall.server import Hub, ws_logger
from freefall.server.__init__ import owner_proof, OWNER_APP_ROLE, OWNER_BRAIN_ROLE
from freefall.act.backend import live_backend
from freefall.act.events import plan_events, release_all
from freefall.act.executor import HeldState
from freefall.capture.displays import list_displays
from freefall.platforms import local_platform
from freefall.types import DisplayGeometry
from freefall.commands import Command, parse_line
from live_media import LiveMedia
from live_target import check_target, escape_pressed
import mss
import websockets

HEADER = struct.Struct(">BdI")
MAX_EDGE = 1280
FPS = 4.0
MAX_LINES = 16


class Screen:
    """Frame capture and per-display geometry across Windows and macOS."""

    def __init__(self):
        # MSS stores native handles in thread-local storage on Windows.
        self.sct = None
        self.worker = ThreadPoolExecutor(max_workers=1)
        self.displays = list_displays()
        if not self.displays:
            raise RuntimeError("no active display")
        self.current = 0  # index into sorted displays (main first)

    def geometry(self):
        d = self.displays[self.current]
        # MSS accepts Quartz points on macOS and physical pixels on Windows.
        x, y = round(d.x), round(d.y)
        w, h = round(d.width_pt), round(d.height_pt)
        return x, y, w, h, d

    def grab(self):
        x, y, w, h, d = self.geometry()
        if self.sct is None:
            self.sct = mss.mss()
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
        return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")
    except Exception:
        pass
    try:
        from PIL import Image
        return Image.frombytes("RGB", shot.size, shot.rgb)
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
        self.busy = False
        self.switching = False
        self.input_worker = ThreadPoolExecutor(max_workers=1)
        self.posted = HeldState()
        self.accept_input = False
        self.interrupted = False
        self.confirmation = False
        self.target_pid = None
        self.target_hwnd = None
        self.media = LiveMedia()
        self.frame_lock = asyncio.Lock()
        self.last_capture = 0

    async def refresh(self):
        async with self.frame_lock:
            started = time.monotonic()
            jpeg, w, h, d = await asyncio.get_running_loop().run_in_executor(SCREEN.worker, SCREEN.grab)
            self.push_frame(jpeg, d)
            self.last_capture = started

    def push_frame(self, jpeg, d):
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

    def check_input(self):
        if not self.running or not self.accept_input:
            raise RuntimeError("input cancelled")
        if self.session.mode == "drive" and escape_pressed():
            self.interrupted = True
            self.accept_input = False
            raise RuntimeError("user_interrupted")

    def inject(self, line):
        self.check_input()
        s = self.session
        frame = s.ring.newest()
        cmd = parse_line(line, width=frame.width, height=frame.height)
        if not isinstance(cmd, Command):
            raise ValueError("invalid command")
        if s.mode == "dry-run":
            return
        if s.mode != "drive":
            raise ValueError("background requires submit with an explicit application")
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
        check_target(self.target_pid, cmd, mapping, self.target_hwnd)
        for ev in plan_events(cmd, mapping, self.held):
            # Let a normal "press escape" finish its own key-up event.
            if ev.kind != "key_up" or ev.key != "escape":
                self.check_input()
            if ev.kind == "sleep":
                end = time.monotonic() + ev.ms / 1000
                while self.running and self.accept_input and time.monotonic() < end:
                    self.check_input()
                    time.sleep(max(0, min(0.02, end - time.monotonic())))
                continue
            if ev.kind == "unicode" and self.target_pid and len(ev.text or "") > 8:
                # Recheck the active window during longer text entry.
                from dataclasses import replace
                for pos in range(0, len(ev.text), 8):
                    self.check_input()
                    check_target(self.target_pid, cmd, mapping, self.target_hwnd)
                    self.backend.post(replace(ev, text=ev.text[pos:pos+8]))
            else:
                if ev.kind in ("key_down", "mouse_down", "unicode", "scroll"):
                    check_target(self.target_pid, cmd, mapping, self.target_hwnd)
                self.backend.post(ev)
                if ev.kind == "mouse_down":
                    self.posted.button = ev.button
                elif ev.kind == "mouse_up":
                    self.posted.button = None
                elif ev.kind == "key_down":
                    self.posted.keys.append(ev.key)
                elif ev.kind == "key_up" and ev.key in self.posted.keys:
                    self.posted.keys.remove(ev.key)
        self.media.mark(cmd)

    def release(self):
        self.held = HeldState()
        for ev in release_all(self.posted):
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
                "modes": ["dry-run", "drive"],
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
                    if time.monotonic() - DRIVER.last_capture >= 1.0 / FPS:
                        await DRIVER.refresh()
                except Exception as exc:
                    print("frame error:", exc, flush=True)
                await asyncio.sleep(1.0 / FPS)

        feed_task = asyncio.create_task(feeder())
        try:
            async for raw in ws:
                if isinstance(raw, bytes):
                    continue
                msg = json.loads(raw)
                if msg.get("type") == "confirm.request":
                    # This client has no trusted approval UI. Never approve on the caller's behalf.
                    DRIVER.confirmation = True
                    await ws.send(json.dumps({"type": "confirm.reply", "data": {
                        "confirm_id": msg["data"]["confirm_id"], "approved": False,
                    }}))
                    continue
                if msg.get("type") != "computer.commands":
                    continue
                results = []
                for item in msg.get("data", {}).get("cmds", [])[:MAX_LINES]:
                    cmd_id = item.get("cmd_id", "")
                    line = item.get("line", "")
                    try:
                        if item.get("mode") != DRIVER.session.mode:
                            raise ValueError("mode changed")
                        await loop.run_in_executor(DRIVER.input_worker, DRIVER.inject, line)
                        results.append({"cmd_id": cmd_id, "ok": True, "at": time.time()})
                    except Exception as exc:
                        DRIVER.accept_input = False
                        results.append({"cmd_id": cmd_id, "ok": False, "error": str(exc)[:200]})
                await ws.send(json.dumps({"type": "computer.command.results", "data": {"results": results}}))
        finally:
            DRIVER.running = False
            feed_task.cancel()
            await loop.run_in_executor(DRIVER.input_worker, DRIVER.release)


async def next_frame():
    last = DRIVER.session.ring.newest().seq
    await asyncio.wait_for(DRIVER.refresh(), 3)
    if DRIVER.session.ring.newest().seq <= last:
        raise RuntimeError("no fresh frame")


async def execute_batch(lines, expectedMode, settleMs=0, targetPid=None, targetHwnd=None, returnFrame=False):
    if DRIVER.session.mode != expectedMode:
        raise ValueError("mode changed, verify live mode before retrying")
    if not isinstance(settleMs, int) or not 0 <= settleMs <= 3000:
        raise ValueError("settleMs must be 0-3000")
    if targetPid is not None and (not isinstance(targetPid, int) or targetPid <= 0):
        raise ValueError("Invalid targetPid")
    if targetPid is not None and sys.platform != "win32":
        raise ValueError("targetPid requires Windows")
    if targetHwnd is not None and (not targetPid or int(targetHwnd, 16) <= 0):
        raise ValueError("targetHwnd requires targetPid and a nonzero handle")
    s = DRIVER.session
    if time.monotonic() - DRIVER.last_capture > 0.6:
        await next_frame()
    frame = s.ring.newest()
    if not 1 <= len(lines) <= MAX_LINES:
        raise ValueError("expected 1-16 commands")
    # Validate the entire request before the first input. Keep hold/release pairs together.
    groups, group = [], []
    held = set()
    estimate_ms = settleMs
    for i, line in enumerate(lines, 1):
        cmd = parse_line(line, width=frame.width, height=frame.height)
        if not isinstance(cmd, Command) or "\n" in line or "\r" in line or cmd.verb not in {
            "move", "click", "double", "drag", "scroll", "type", "press", "wait", "hold", "release"
        }:
            raise ValueError(f"Invalid command on line {i}. Use scroll X Y DX DY or wait MS.")
        group.append(line)
        if cmd.verb == "wait":
            estimate_ms += cmd.args["ms"]
        if cmd.verb == "type" and sys.platform == "win32":
            estimate_ms += 16 * len(cmd.args["text"])
        if cmd.verb == "hold":
            held.add(cmd.args["key"])
        elif cmd.verb == "release":
            if cmd.args["key"] == "all":
                held.clear()
            else:
                held.discard(cmd.args["key"])
        if cmd.verb == "wait" and not held:
            groups.append(group)
            group = []
    if held:
        raise ValueError("Pair each hold with release in the same liveAct call")
    if estimate_ms > 21000:
        raise ValueError("Batch may exceed timeout. Split it into shorter calls.")
    if group:
        groups.append(group)

    completed = 0
    DRIVER.target_pid = targetPid
    DRIVER.target_hwnd = targetHwnd
    DRIVER.confirmation = False
    DRIVER.interrupted = False
    DRIVER.accept_input = True
    result = {"mode": s.mode, "ok": False, "completed": 0}
    try:
        async with asyncio.timeout(24):
            for i, batch in enumerate(groups):
                if i:
                    await next_frame()
                replies = await s.call("act", lines=batch)
                for reply in replies:
                    if not reply.endswith(("(ok)", "(ok, simulated)", "(ok, would ask user)", "(ok, simulated, would ask user)")):
                        result["reason"] = ("user_interrupted" if DRIVER.interrupted else
                                            "confirmation_required" if DRIVER.confirmation else
                                            "target_changed" if "target_changed" in reply else
                                            "stale_target" if "stale_target" in reply else "command_refused_or_failed")
                        return result
                    completed += 1
                if len(replies) != len(batch):
                    result["reason"] = "interrupted"
                    return result
            if settleMs or returnFrame:
                await asyncio.sleep(settleMs / 1000)
                await next_frame()
            if returnFrame:
                result["jpeg"] = (await s.call("observe"))["jpeg"]
            result["ok"] = True
    except TimeoutError:
        result["reason"] = "timeout"
        DRIVER.running = False
    except Exception as exc:
        result["reason"] = str(exc)[:160]
    finally:
        DRIVER.accept_input = False
        await asyncio.get_running_loop().run_in_executor(DRIVER.input_worker, DRIVER.release)
        DRIVER.target_pid = None
        DRIVER.target_hwnd = None
        result.update(completed=completed, frameSeq=s.ring.newest().seq)
        if not result["ok"]:
            result["verifyBeforeRetry"] = True
            if completed < len(lines):
                result["failedLine"] = completed + 1
    return result


async def handle(op, **args):
    s = DRIVER.session
    if DRIVER.switching and op not in ("windows", "shutdown"):
        raise ValueError("display switch in progress")
    if op == "windows" and sys.platform == "win32":
        from live_windows import windows
        return await asyncio.to_thread(windows)
    if op == "displays":
        return {"selected": SCREEN.current + 1, "displays": [
            dict(index=i, id=str(d.display_id), left=d.x, top=d.y,
                 width=d.width_pt, height=d.height_pt, scale=d.scale)
            for i, d in enumerate(SCREEN.displays, 1)
        ]}
    if op == "shutdown":
        DRIVER.running = False
        await s.call("stop")
        DRIVER.media.stop()
        return True
    if op in ("set_mode", "act", "select"):
        if DRIVER.busy:
            raise ValueError("liveAct already running")
        DRIVER.busy = True
        try:
            if op == "select":
                if DRIVER.media.status()["state"] in ("recording", "encoding"):
                    raise ValueError("stop recording before switching displays")
                previous = SCREEN.current
                DRIVER.switching = True
                try:
                    SCREEN.select(args["index"])
                    await next_frame()
                except Exception:
                    SCREEN.current = previous
                    DRIVER.last_capture = 0
                    raise
                finally:
                    DRIVER.switching = False
                return await handle("observe", image=True)
            if op == "act":
                return await execute_batch(**args)
            return await s.call(op, **args)
        finally:
            DRIVER.busy = False
    if op == "recordStatus":
        return DRIVER.media.status()
    if op == "recordStop":
        return DRIVER.media.stop()
    if op not in ("observe", "capture", "record"):
        raise ValueError("unknown operation")
    if time.monotonic() - DRIVER.last_capture > 0.6:
        await next_frame()
    state = await s.call("observe")
    frame = s.ring.newest()
    if DRIVER.switching or frame.display.display_id != SCREEN.displays[SCREEN.current].display_id:
        raise ValueError("display changed, observe again")
    geometry = DRIVER.media.geometry(SCREEN.geometry(), frame.width, frame.height)
    if op == "observe":
        if not args.get("image"):
            state["jpegLength"] = len(state.pop("jpeg"))
        return {**state, "geometry": geometry}
    if op == "capture":
        return await asyncio.to_thread(DRIVER.media.capture, geometry, **args)
    return DRIVER.media.start(geometry, **args)


def send_reply(**reply):
    # Only the asyncio thread writes replies. Keep library output off the wire.
    print(json.dumps(reply, ensure_ascii=True), file=CONTROL_OUT, flush=True)


async def control(line):
    request_id = None
    try:
        req = json.loads(line)
        request_id = req.pop("id")
        if not DRIVER.running or DRIVER.session is None:
            raise RuntimeError("drive session is not up")
        result = {"value": await handle(**req)}
    except Exception as exc:
        result = {"error": str(exc)[:300]}
    try:
        send_reply(id=request_id, **result)
    except OSError:
        DRIVER.running = False


def read_commands(loop, dispatch):
    # A dedicated reader works with anonymous pipes on both Windows and macOS.
    # Use raw reads so interpreter shutdown never waits for a stdin buffer lock.
    pending = bytearray()
    try:
        while DRIVER.running:
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                break
            pending.extend(chunk)
            while b"\n" in pending:
                end = pending.index(b"\n")
                if end > 256 * 1024:
                    return
                loop.call_soon_threadsafe(dispatch, bytes(pending[:end]))
                del pending[:end + 1]
            if len(pending) > 256 * 1024:
                break
    finally:
        # EOF includes an unexpected parent exit. Stop accepting real input.
        DRIVER.running = False


async def main():
    requests = set()

    def dispatch(line):
        if DRIVER.running:
            request = asyncio.create_task(control(line))
            requests.add(request)
            request.add_done_callback(requests.discard)

    Thread(target=read_commands, args=(asyncio.get_running_loop(), dispatch), daemon=True).start()
    server = await websockets.serve(
        DRIVER.hub.websocket, "127.0.0.1", 0, max_size=8 << 20, origins=[None], logger=ws_logger()
    )
    port = server.sockets[0].getsockname()[1]
    task = asyncio.create_task(client("ws://127.0.0.1:%d/v1/session" % port))
    try:
        while DRIVER.running and not task.done() and (not DRIVER.session or not DRIVER.session.ring.newest()):
            await asyncio.sleep(0.03)
        if not DRIVER.running:
            return
        if task.done():
            await task
            return
        send_reply(id=0, value=True)
        while not task.done() and DRIVER.running:
            await asyncio.sleep(0.1)
        if task.done():
            await task
    finally:
        DRIVER.running = False
        for request in requests:
            request.cancel()
        await asyncio.gather(*requests, return_exceptions=True)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        DRIVER.media.stop()
        DRIVER.input_worker.shutdown(wait=True)
        SCREEN.worker.shutdown(wait=True)
        server.close()
        await server.wait_closed()


asyncio.run(main())

