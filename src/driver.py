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
from typing import NamedTuple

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
try:
    from freefall.act.events import sync_held  # 0.3.1 handles mouse buttons separately
except ImportError:
    sync_held = None
from freefall.act.executor import HeldState
from freefall.capture.displays import list_displays
from freefall.platforms import local_platform
from freefall.types import DisplayGeometry
from freefall.commands import Command, parse_line
from live_media import LiveMedia, protected_grab
from live_target import check_target, escape_pressed
import mss
import websockets

HEADER = struct.Struct(">BdI")
MAX_EDGE = 1280
MAX_CACHED_RAW = 32 << 20  # One MSS buffer, up to 3840 x 2160 BGRA.
FPS = 4.0
MAX_LINES = 16


class Screen:
    """Frame capture and per-display geometry across Windows and macOS."""

    def __init__(self):
        # MSS stores native handles in thread-local storage on Windows.
        self.sct = None
        self.last_encoded = None  # Accessed only by the single capture worker.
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

    def signature(self, geometry):
        d = geometry[4]
        return self.current, d.display_id, d.x, d.y, d.width_pt, d.height_pt, d.scale

    def grab(self, geometry):
        x, y, w, h, _ = geometry
        if self.sct is None:
            self.sct = mss.mss()
        started = time.monotonic()
        shot = protected_grab(self.sct, {"left": x, "top": y, "width": w, "height": h})
        # Compare the new grab, not a timer or a sample of pixels. Keep an
        # immutable snapshot even if the backend recycles its mutable buffer.
        raw = getattr(shot, "raw", None)
        key = (geometry[4].display_id, x, y, w, h, shot.size)
        cacheable = isinstance(raw, bytearray) and len(raw) <= MAX_CACHED_RAW
        if (cacheable and self.last_encoded is not None
                and key == self.last_encoded[0] and raw == self.last_encoded[1]):
            return started, *self.last_encoded[2]
        self.last_encoded = None
        snapshot = bytes(raw) if cacheable else None
        im = _from_raw(shot, snapshot)
        scale = min(1.0, MAX_EDGE / max(im.width, im.height))
        if scale < 1.0:
            im = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))))
        buf = io.BytesIO()
        im.save(buf, "JPEG", quality=80)
        encoded = buf.getvalue(), im.width, im.height
        if snapshot is not None:
            self.last_encoded = key, snapshot, encoded
        return started, *encoded

    def select(self, display: int | None):
        if display is None:
            return
        if not 1 <= display <= len(self.displays):
            raise ValueError(f"display must be 1-{len(self.displays)}")
        self.current = display - 1


def _from_raw(shot, snapshot):
    try:
        from PIL import Image
        return Image.frombytes("RGB", shot.size, snapshot if snapshot is not None else shot.bgra, "raw", "BGRX")
    except Exception:
        pass
    try:
        from PIL import Image
        return Image.frombytes("RGB", shot.size, shot.rgb)
    except Exception as exc:
        raise RuntimeError("PIL is required in the Freefall python to encode JPEG frames: " + str(exc))


SCREEN = Screen()


class CapturedFrame(NamedTuple):
    started: float
    frame: object
    geometry: dict
    signature: tuple
    context: str


class OutcomeUnknown(RuntimeError):
    pass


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
        self.display_revision = 0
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
        self.frame = None
        self.feedback_after = 0
        self.context_session = secrets.token_hex(16)
        self.geometry_generation = 0
        self.action_context = None
        self.release_failed = False

    @property
    def coordinate_context(self):
        return f"{self.context_session}:{self.geometry_generation}"

    async def refresh(self, *, after=0, max_age=0.6, feedback=True):
        # A waiter can arrive while the feeder is capturing. Check both
        # the operation's lower bound and the selected geometry under the lock.
        while True:
            minimum = max(after, self.feedback_after) if feedback else after
            if time.monotonic() < minimum:
                await asyncio.sleep(max(0, minimum - time.monotonic()))
            async with self.frame_lock:
                geometry = SCREEN.geometry()
                signature = SCREEN.signature(geometry)
                generation = self.geometry_generation
                minimum = max(after, self.feedback_after) if feedback else after
                now = time.monotonic()
                current = self.frame
                if (current and current.context == self.coordinate_context and current.signature == signature
                        and current.started >= minimum and now - current.started <= max_age):
                    return current
                if now < minimum:
                    continue
                started, jpeg, width, height = await asyncio.get_running_loop().run_in_executor(
                    SCREEN.worker, SCREEN.grab, geometry)
                if (generation != self.geometry_generation or signature != SCREEN.signature(SCREEN.geometry())
                        or started < minimum or (feedback and started < self.feedback_after)):
                    continue
                size = width, height
                if current and (signature != current.signature or size != (current.frame.width, current.frame.height)):
                    self.geometry_generation += 1
                self.seq += 1
                self.session.media(HEADER.pack(1, time.monotonic(), self.seq) + jpeg)
                frame = self.session.ring.newest()
                if frame is None or frame.seq != self.seq or (frame.width, frame.height) != size:
                    raise RuntimeError("no fresh frame")
                _, display_id, x, y, w, h, scale = signature
                frame.display = DisplayGeometry(display_id, float(x), float(y), float(w), float(h), float(scale))
                frame.meta["display"] = display_id
                self.frame = CapturedFrame(started, frame, self.media.geometry(geometry, width, height),
                                           signature, self.coordinate_context)
                self.last_capture = started
                return self.frame

    def check_context(self, context, frame):
        if context is not None and (context != frame.context or context != self.coordinate_context
                                    or frame.signature != SCREEN.signature(SCREEN.geometry())):
            raise ValueError("stale_coordinate_context, get a new liveFrame")

    def stop_input(self):
        self.accept_input = False
        self.running = False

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
        captured = self.frame
        self.check_context(self.action_context, captured)
        frame = captured.frame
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
            if ev.kind != "key_up" or ev.key != "escape" or not self.running or not self.accept_input:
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
                if ev.kind == "mouse_down":
                    self.posted.button = ev.button
                elif ev.kind == "key_down":
                    self.posted.keys.append(ev.key)
                self.backend.post(ev)
                if ev.kind == "mouse_up":
                    self.posted.button = None
                elif ev.kind == "key_up" and ev.key in self.posted.keys:
                    self.posted.keys.remove(ev.key)
        self.media.mark(cmd)

    def sync_input(self):
        # Same-process Hub: publish after the input worker is fenced and before
        # acknowledging the command. Track only plugin-owned inputs, not user keys.
        state = getattr(self.session, "state", None)
        if state is not None:
            names = self.posted.keys.copy()
            if self.posted.button and sync_held is not None:
                names.append("mouse_" + self.posted.button)
            state["held"] = names

    def release(self):
        self.held = HeldState()
        pending = HeldState()
        pending.keys = self.posted.keys.copy()
        pending.button = self.posted.button
        try:
            for ev in release_all(pending):
                try:
                    self.backend.post(ev)
                except Exception:
                    self.release_failed = True
                    continue
                if ev.kind == "mouse_up":
                    self.posted.button = None
                else:
                    self.posted.keys.remove(ev.key)
        except Exception:
            self.release_failed = True
        # 0.3.1 skips unknown names; never acknowledge an incomplete release.
        if self.posted.keys or self.posted.button:
            self.release_failed = True
        if self.release_failed:
            self.stop_input()
        return not self.release_failed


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
                        await DRIVER.refresh(max_age=1.0 / FPS)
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
                DRIVER.sync_input()
                await ws.send(json.dumps({"type": "computer.command.results", "data": {"results": results}}))
        finally:
            DRIVER.stop_input()
            feed_task.cancel()
            await asyncio.gather(feed_task, return_exceptions=True)


async def next_frame(*, after=0, feedback=True):
    delay = max(0, DRIVER.feedback_after - time.monotonic()) if feedback else 0
    return await asyncio.wait_for(DRIVER.refresh(after=after, feedback=feedback), 3 + delay)


async def observe_frame(*, after=0):
    revision = DRIVER.display_revision
    await next_frame(after=after)
    if not DRIVER.running or revision != DRIVER.display_revision:
        raise ValueError("display or feedback changed, observe again")
    state = await DRIVER.session.call("observe")
    frame = DRIVER.frame
    if (not DRIVER.running or revision != DRIVER.display_revision or frame.context != DRIVER.coordinate_context
            or frame.signature != SCREEN.signature(SCREEN.geometry())
            or frame.started < max(after, DRIVER.feedback_after)):
        raise ValueError("display or feedback changed, observe again")
    if not isinstance(state, dict) or type(state.get("seq")) is not int or state["seq"] != frame.frame.seq:
        raise ValueError("frame changed, observe again")
    if not isinstance(state.get("jpeg"), str) or not state["jpeg"]:
        raise ValueError("no fresh image, observe again")
    return state, frame


async def set_mode(mode):
    if mode not in ("dry-run", "drive"):
        raise ValueError("live supports dry-run and drive; use submit for background")
    if not DRIVER.running:
        raise RuntimeError("input cancelled")
    s = DRIVER.session
    previous = s.mode
    try:
        if previous != mode:
            await s.call("set_mode", mode=mode)
        # Confirm through the existing SDK operation that reports the current mode.
        state = await s.call("observe")
        confirmed = state.get("mode") if isinstance(state, dict) else None
    except Exception:
        raise OutcomeUnknown("mode change outcome unknown") from None
    if not DRIVER.running or confirmed != s.mode or confirmed not in (mode, previous):
        raise OutcomeUnknown("mode change outcome unknown")
    if confirmed != mode:
        raise ValueError("mode change refused")
    return {"mode": confirmed}


def effect_box(region, frame):
    if region is None:
        return None
    if (not isinstance(region, dict) or set(region) != {"x", "y", "width", "height"}
            or any(type(n) is not int for n in region.values())):
        raise ValueError("invalid effectRegion")
    x, y, w, h = (region[k] for k in ("x", "y", "width", "height"))
    if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > frame.width or y + h > frame.height:
        raise ValueError("effectRegion outside liveFrame")
    return x, y, x + w, y + h


def region_pixels(jpeg, box):
    from PIL import Image
    with Image.open(io.BytesIO(jpeg)) as image:
        return image.crop(box).tobytes()


async def visual_feedback(before, box, after, timeout_ms, return_frame):
    # Compare the actual plugin view, not seq or timestamps. Use only frames
    # captured after release + settle, and never compare across geometries.
    deadline = after + timeout_ms / 1000
    baseline = before.frame.jpeg
    pixels = None
    minimum = after
    while DRIVER.running:
        captured = await next_frame(after=minimum)
        DRIVER.check_context(before.context, captured)
        if captured.frame.seq <= before.frame.seq:
            raise ValueError("no post-action frame")
        changed = captured.frame.jpeg != baseline
        if changed and box:
            if pixels is None:
                pixels = await asyncio.to_thread(region_pixels, baseline, box)
            changed = pixels != await asyncio.to_thread(region_pixels, captured.frame.jpeg, box)
        if changed or time.monotonic() >= deadline:
            state = None
            if return_frame:
                state, observed = await observe_frame(after=captured.started)
                if observed.frame.seq != captured.frame.seq:
                    raise ValueError("feedback frame changed")
            DRIVER.check_context(before.context, captured)
            return {"status": "changed" if changed else "unchanged", "beforeSeq": before.frame.seq,
                    "afterSeq": captured.frame.seq}, state, captured
        # Prefer a newer feeder frame over forcing a second grab at the same cadence.
        await asyncio.sleep(max(0, min(deadline - time.monotonic(), 1 / FPS)))
        minimum = deadline if time.monotonic() >= deadline else captured.started + 0.000001
    raise RuntimeError("drive stopped")


async def execute_batch(lines, expectedMode, settleMs=0, targetPid=None, targetHwnd=None, returnFrame=False,
                        mode=None, coordinateContext=None, verifyEffect=None, effectTimeoutMs=None, effectRegion=None):
    if DRIVER.session.mode != expectedMode:
        raise OutcomeUnknown("mode changed, verify live mode before retrying")
    desired_mode = expectedMode if mode is None else mode
    if desired_mode not in ("dry-run", "drive"):
        raise ValueError("live supports dry-run and drive; use submit for background")
    if type(settleMs) is not int or not 0 <= settleMs <= 3000:
        raise ValueError("settleMs must be 0-3000")
    if targetPid is not None and (type(targetPid) is not int or targetPid <= 0):
        raise ValueError("Invalid targetPid")
    if targetPid is not None and sys.platform != "win32":
        raise ValueError("targetPid requires Windows")
    if targetHwnd is not None:
        if (not targetPid or not isinstance(targetHwnd, str) or not 1 <= len(targetHwnd) <= 16
                or any(c not in "0123456789abcdefABCDEF" for c in targetHwnd) or not int(targetHwnd, 16)):
            raise ValueError("targetHwnd requires targetPid and a nonzero hexadecimal handle")
    if type(returnFrame) is not bool:
        raise ValueError("returnFrame must be a boolean")
    if not isinstance(lines, list) or not 1 <= len(lines) <= MAX_LINES:
        raise ValueError("expected 1-16 commands")
    if verifyEffect not in (None, "visual-change"):
        raise ValueError("invalid verifyEffect")
    if not verifyEffect and (effectTimeoutMs is not None or effectRegion is not None):
        raise ValueError("effectTimeoutMs and effectRegion require verifyEffect")
    if effectTimeoutMs is None:
        effectTimeoutMs = 800
    if type(effectTimeoutMs) is not int or not 1 <= effectTimeoutMs <= 3000:
        raise ValueError("effectTimeoutMs must be 1-3000")
    verify = verifyEffect and desired_mode == "drive"
    # Coordinate validation can use an existing mapping while a feedback grab
    # is in flight. A changed selection or expired mapping needs a new frame.
    captured = DRIVER.frame
    if (not captured or captured.context != DRIVER.coordinate_context or captured.signature != SCREEN.signature(SCREEN.geometry())
            or time.monotonic() - captured.started > 0.6):
        captured = await next_frame(feedback=False)
    DRIVER.check_context(coordinateContext, captured)
    frame = captured.frame
    # Validate the entire request before the first input. Keep hold/release pairs together.
    groups, group = [], []
    held = set()
    estimate_ms = settleMs
    for i, line in enumerate(lines, 1):
        if not isinstance(line, str) or not line or "\n" in line or "\r" in line:
            raise ValueError(f"Invalid command on line {i}")
        cmd = parse_line(line, width=frame.width, height=frame.height)
        if not isinstance(cmd, Command) or cmd.verb not in {
            "move", "click", "double", "drag", "scroll", "type", "press", "wait", "hold", "release"
        }:
            raise ValueError(f"Invalid command on line {i}. Use scroll X Y DX DY or wait MS.")
        group.append(line)
        if cmd.verb == "wait":
            estimate_ms += cmd.args["ms"]
        if cmd.verb == "type" and sys.platform == "win32":
            estimate_ms += 16 * len(cmd.args["text"])
        if cmd.verb in ("hold", "release"):
            key = cmd.args["key"]
            if cmd.verb == "hold":
                if key in held:
                    raise ValueError(f"Invalid command on line {i}: duplicate hold")
                held.add(key)
            elif key == "all":
                held.clear()
            else:
                if key not in held:
                    raise ValueError(f"Invalid command on line {i}: release without hold")
                held.remove(key)
        if cmd.verb == "wait" and not held:
            groups.append(group)
            group = []
    if held:
        raise ValueError("Pair each hold with release in the same liveAct call")
    if estimate_ms > 21000:
        raise ValueError("Batch may exceed timeout. Split it into shorter calls.")
    if group:
        groups.append(group)

    box = effect_box(effectRegion, frame)
    if verify:
        before = await next_frame(after=time.monotonic())
        DRIVER.check_context(captured.context, before)
        coordinateContext = before.context
    if desired_mode != expectedMode:
        await set_mode(desired_mode)
    if not DRIVER.running:
        raise OutcomeUnknown("live drive stopped before executing the batch")
    s = DRIVER.session
    completed = 0
    DRIVER.target_pid = targetPid
    DRIVER.target_hwnd = targetHwnd
    DRIVER.confirmation = False
    DRIVER.interrupted = False
    DRIVER.action_context = coordinateContext
    DRIVER.accept_input = True
    result = {"mode": s.mode, "ok": False, "completed": 0}
    try:
        async with asyncio.timeout(24):
            for i, batch in enumerate(groups):
                if i:
                    captured = await next_frame(after=time.monotonic())
                    DRIVER.check_context(coordinateContext, captured)
                replies = await s.call("act", lines=batch)
                for reply in replies:
                    if not reply.endswith(("(ok)", "(ok, simulated)", "(ok, would ask user)", "(ok, simulated, would ask user)")):
                        result["reason"] = ("user_interrupted" if DRIVER.interrupted else
                                            "confirmation_required" if DRIVER.confirmation else
                                            "target_changed" if "target_changed" in reply else
                                            "stale_coordinate_context" if "stale_coordinate_context" in reply else
                                            "stale_target" if "stale_target" in reply else "command_refused_or_failed")
                        break
                    completed += 1
                if "reason" in result:
                    break
                if len(replies) != len(batch):
                    result["reason"] = "interrupted"
                    break
            result["ok"] = "reason" not in result
    except TimeoutError:
        result.update(reason="timeout", outcomeUnknown=True)
        DRIVER.stop_input()
    except Exception as exc:
        result["reason"] = str(exc)[:160]
    finally:
        DRIVER.accept_input = False
        released = await asyncio.get_running_loop().run_in_executor(DRIVER.input_worker, DRIVER.release)
        DRIVER.sync_input()
        # The input worker is fenced here, including any partial command and key-up cleanup.
        after = time.monotonic() + settleMs / 1000
        DRIVER.feedback_after = max(DRIVER.feedback_after, after)
        DRIVER.target_pid = None
        DRIVER.target_hwnd = None
        DRIVER.action_context = None
    if not released:
        result.update(ok=False, reason="input_release_failed", outcomeUnknown=True)
    if verifyEffect:
        result["effect"] = {"status": "unchecked"}
    if DRIVER.running and (settleMs or returnFrame or verify and result["ok"]):
        try:
            if verify and result["ok"]:
                async with asyncio.timeout(settleMs / 1000 + effectTimeoutMs / 1000 + 3):
                    result["effect"], state, captured = await visual_feedback(
                        before, box, after, effectTimeoutMs, returnFrame)
            elif returnFrame:
                state, captured = await observe_frame(after=after)
            else:
                await next_frame(after=after)
            if returnFrame:
                result.update(jpeg=state["jpeg"], geometry=captured.geometry,
                              coordinateContext=captured.context)
        except Exception:
            if result["ok"]:
                result.update(ok=False, reason="feedback_unavailable")
    if verify and result["effect"]["status"] != "changed":
        result["verifyBeforeRetry"] = True
    result.update(completed=completed, frameSeq=result.get("effect", {}).get("afterSeq") or (
        captured.frame.seq if "jpeg" in result else DRIVER.frame.frame.seq))
    if not result["ok"]:
        result["verifyBeforeRetry"] = True
        if completed < len(lines):
            result["failedLine"] = completed + 1
    return result


async def handle(op, **args):
    if DRIVER.switching and op not in ("windows", "shutdown"):
        raise ValueError("display switch in progress")
    if op == "windows" and sys.platform == "win32":
        from live_windows import windows
        return await asyncio.to_thread(windows)
    if op == "displays":
        result = {"selected": SCREEN.current + 1, "displays": [
            dict(index=i, id=str(d.display_id), left=d.x, top=d.y,
                 width=d.width_pt, height=d.height_pt, scale=d.scale)
            for i, d in enumerate(SCREEN.displays, 1)
        ]}
        frame = DRIVER.frame
        if frame and frame.context == DRIVER.coordinate_context and frame.signature == SCREEN.signature(SCREEN.geometry()):
            result["coordinateContext"] = frame.context
        return result
    if op == "shutdown":
        DRIVER.stop_input()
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
                    DRIVER.display_revision += 1
                    if SCREEN.current != previous:
                        DRIVER.geometry_generation += 1
                    state, frame = await observe_frame(after=time.monotonic())
                    return {**state, "geometry": frame.geometry, "coordinateContext": frame.context}
                except Exception:
                    if SCREEN.current != previous:
                        SCREEN.current = previous
                        DRIVER.geometry_generation += 1
                        DRIVER.frame = None
                        try:
                            await next_frame(after=time.monotonic())
                        except Exception:
                            raise OutcomeUnknown("display switch outcome unknown, original mapping unavailable") from None
                    raise
                finally:
                    DRIVER.switching = False
            if op == "act":
                return await execute_batch(**args)
            return await set_mode(**args)
        finally:
            DRIVER.busy = False
    if op == "recordStatus":
        return DRIVER.media.status()
    if op == "recordStop":
        return DRIVER.media.stop()
    if op not in ("observe", "capture", "record"):
        raise ValueError("unknown operation")
    state, frame = await observe_frame()
    if op == "observe":
        if not args.get("image"):
            state["jpegLength"] = len(state.pop("jpeg"))
        return {**state, "seq": frame.frame.seq, "geometry": frame.geometry, "coordinateContext": frame.context}
    if op == "capture":
        return await asyncio.to_thread(DRIVER.media.capture, frame.geometry, **args)
    return DRIVER.media.start(frame.geometry, **args)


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
        if isinstance(result["value"], dict) and result["value"].get("outcomeUnknown"):
            result["outcomeUnknown"] = True
    except OutcomeUnknown as exc:
        DRIVER.stop_input()
        result = {"error": str(exc), "outcomeUnknown": True}
    except Exception as exc:
        result = {"error": str(exc)[:300]}
    try:
        send_reply(id=request_id, **result)
    except OSError:
        DRIVER.stop_input()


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
        DRIVER.stop_input()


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
        send_reply(id=0, value={"mode": DRIVER.session.mode})
        while not task.done() and DRIVER.running:
            await asyncio.sleep(0.1)
        if task.done():
            await task
    finally:
        DRIVER.stop_input()
        for request in requests:
            request.cancel()
        await asyncio.gather(*requests, return_exceptions=True)
        if DRIVER.session is not None and not task.done():
            try:
                await asyncio.wait_for(DRIVER.session.call("stop"), 1)
            except Exception:
                pass
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        released = await asyncio.get_running_loop().run_in_executor(DRIVER.input_worker, DRIVER.release)
        try:
            send_reply(id=-1, value=released)
        except OSError:
            pass
        DRIVER.media.stop()
        DRIVER.input_worker.shutdown(wait=True)
        SCREEN.worker.shutdown(wait=True)
        server.close()
        await server.wait_closed()


asyncio.run(main())

