"""Offline drive SDK, screen and input stand-ins. Run only with Python -I -B."""
import asyncio
import base64
from contextvars import ContextVar
import json
from pathlib import Path
import struct
import sys
import time
from types import ModuleType, SimpleNamespace as NS


counts = dict(grabs=0, encodes=0, observes=0, conversions=0, confirms=0, posts=0, freshness=0, base64=0,
              act_calls=0, modes=0, mode_confirm_base64=0)
confirming_mode = ContextVar("confirming_mode", default=False)
displays = [NS(display_id=i + 1, x=i * 120, y=0, width_pt=120, height_pt=90, scale=1.0) for i in range(2)]
clock = time
on_grab = None
on_post = None
block_target = False
escape = False


class MSS:
    def grab(self, box):
        counts["grabs"] += 1
        shot = NS(size=(box["width"], box["height"]), bgra=(counts["grabs"], counts["posts"], box["left"]))
        if on_grab:
            on_grab()
        return shot


class Image:
    @staticmethod
    def frombytes(mode, size, data, *_):
        image = Image()
        image.mode, (image.width, image.height), image.data = mode, size, data
        return image

    def convert(self, mode):
        assert self.mode == mode
        counts["conversions"] += 1
        return self

    def save(self, buf, format, **_):
        assert format == "JPEG"
        counts["encodes"] += 1
        buf.write(json.dumps([self.width, self.height, *self.data]).encode())


class Media:
    def __init__(self):
        self.state = "idle"
        self.captures = []
        self.recordings = []

    @staticmethod
    def geometry(display, fw, fh):
        left, top, width, height, d = display
        return dict(left=left, top=top, width=width, height=height, display=str(d.display_id),
                    frameWidth=fw, frameHeight=fh, scale=d.scale)

    def mark(self, _):
        pass

    def status(self):
        return {"state": self.state}

    def stop(self):
        if self.state == "recording":
            self.state = "encoding"
        return self.status()

    def capture(self, geometry, **_):
        self.captures.append(geometry)
        return {"geometry": geometry}

    def start(self, geometry, **_):
        if self.state in ("recording", "encoding"):
            raise ValueError("Recording already active")
        self.recordings.append(geometry)
        self.state = "recording"
        return self.status()


class Held:
    def __init__(self):
        self.keys = []
        self.button = None


def release_all(held):
    events = [NS(kind="key_up", key=key) for key in held.keys]
    if held.button:
        events.append(NS(kind="mouse_up", button=held.button))
    held.keys.clear()
    held.button = None
    return events


class Command:
    def __init__(self, verb, **args):
        self.verb, self.args = verb, args


def parse_line(line, *, width, height):
    parts = line.split()
    match parts:
        case ["click" | "move" as verb, x, y] if x.isdigit() and y.isdigit():
            if int(x) < width and int(y) < height:
                return Command(verb, x=int(x), y=int(y))
        case ["wait", ms] if ms.isdigit():
            return Command("wait", ms=int(ms))
        case ["hold" | "release" | "press" as verb, key]:
            return Command(verb, key=key)
    return None


def plan_events(cmd, mapping, held):
    if cmd.verb == "wait":
        return [NS(kind="sleep", ms=cmd.args["ms"])]
    if cmd.verb == "hold":
        key = cmd.args["key"]
        held.keys.append(key)
        return [NS(kind="key_down", key=key)]
    if cmd.verb == "release":
        key = cmd.args["key"]
        if key == "all":
            return release_all(held)
        if key in held.keys:
            held.keys.remove(key)
        return [NS(kind="key_up", key=key)]
    return [NS(kind="mouse_down", button="left"), NS(kind="mouse_up", button="left")]


def post(event):
    if clock is not time:
        clock.sleep(0.001)
    if on_post:
        on_post(event)
    counts["posts"] += 1


def check_target(*_):
    if block_target:
        raise ValueError("target_changed")


class Ring:
    frame = None

    def newest(self):
        return self.frame


class Session:
    def __init__(self):
        self.mode, self.ring = "drive", Ring()
        self.act = None
        self.mode_changes = 0

    def media(self, frame):
        _, _, seq = struct.unpack(">BdI", frame[:13])
        jpeg = frame[13:]
        width, height, *_ = json.loads(jpeg)
        self.ring.frame = NS(width=width, height=height, seq=seq, jpeg=jpeg, display=None, meta={})

    async def call(self, op, **args):
        if op == "observe":
            counts["observes"] += 1
            counts["freshness"] += 1
            frame = self.ring.newest()
            counts["base64"] += 1
            counts["mode_confirm_base64"] += int(confirming_mode.get())
            return dict(mode=self.mode, label="fixture", seq=frame.seq, jpeg=base64.b64encode(frame.jpeg).decode())
        if op == "set_mode":
            counts["modes"] += 1
            self.mode_changes += 1
            self.mode = args["mode"]
        if op == "act":
            counts["act_calls"] += 1
            return await self.act(args["lines"])


class Hub:
    def __init__(self, *_args, **_kw):
        self.session = Session()
        self.sessions = [self.session]
        self.websocket = None


class Wire:
    """In-memory Freefall protocol used by the real client coroutine."""
    def __init__(self, session):
        self.session = session
        self.incoming = asyncio.Queue()
        self.reply = None
        self.confirmed = None
        self.session.act = self.act

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.recv()

    async def recv(self):
        return json.dumps(await self.incoming.get())

    async def send(self, text):
        message = json.loads(text)
        match message["type"]:
            case "session.create":
                await self.incoming.put(dict(type="session.created", data={"owner_proof": "fixture"}))
            case "computer.command.results":
                if not self.reply.done():
                    self.reply.set_result(message["data"]["results"])
            case "confirm.reply":
                assert message["data"]["approved"] is False
                counts["confirms"] += 1
                self.confirmed.set_result(False)

    async def act(self, lines):
        if lines == ["press enter"] and self.session.mode == "drive":
            self.confirmed = asyncio.get_running_loop().create_future()
            await self.incoming.put(dict(type="confirm.request", data={"confirm_id": "fixture"}))
            assert await self.confirmed is False
            return ["(refused)"]
        if self.session.mode == "dry-run":
            return ["(ok, simulated)"] * len(lines)
        self.reply = asyncio.get_running_loop().create_future()
        await self.incoming.put(dict(type="computer.commands", data={"cmds": [
            dict(cmd_id=str(i), line=line, mode=self.session.mode) for i, line in enumerate(lines)
        ]}))
        return ["(ok)" if item["ok"] else item["error"] for item in await self.reply]


async def serve(*_, **__):
    async def done():
        pass
    return NS(sockets=[NS(getsockname=lambda: ("fixture", 0))], close=lambda: None, wait_closed=done)


def provide(name, **attrs):
    module = ModuleType(name)
    module.__dict__.update(attrs)
    sys.modules[name] = module


def load_driver(path):
    assert sys.flags.isolated and sys.dont_write_bytecode
    provide("freefall.config", Config=NS)
    provide("freefall.server", Hub=Hub, ws_logger=lambda: None)
    provide("freefall.server.__init__", owner_proof=lambda *_: "fixture", OWNER_APP_ROLE="app", OWNER_BRAIN_ROLE="brain")
    provide("freefall.act.backend", live_backend=lambda: NS(post=post))
    provide("freefall.act.events", plan_events=plan_events, release_all=release_all)
    provide("freefall.act.executor", HeldState=Held)
    provide("freefall.act.mapping", Mapping=NS)
    provide("freefall.capture.displays", list_displays=lambda: displays)
    provide("freefall.platforms", local_platform=lambda: "fixture")
    provide("freefall.types", DisplayGeometry=lambda *v: NS(display_id=v[0], x=v[1], y=v[2], width_pt=v[3], height_pt=v[4], scale=v[5]))
    provide("freefall.commands", Command=Command, parse_line=parse_line)
    provide("live_media", LiveMedia=Media, protected_grab=lambda sct, box: sct.grab(box))
    provide("live_target", check_target=check_target, escape_pressed=lambda: escape)
    provide("live_windows", windows=lambda: [])
    provide("mss", mss=MSS)
    provide("PIL", Image=Image)
    scope = {"__file__": str(path), "__name__": "offline_driver"}
    provide("websockets", serve=serve, connect=lambda *_a, **_k: Wire(scope["DRIVER"].hub.session))

    # Prevent auto-start during load, including for the unchanged baseline.
    original_run, platform, argv, stdout = asyncio.run, sys.platform, sys.argv, sys.stdout
    path_entries = sys.path[:]
    asyncio.run = lambda coroutine: coroutine.close()
    try:
        sys.platform = "win32"
        sys.argv = [str(path), str(path.parent)]
        exec(compile(path.read_bytes(), str(path), "exec"), scope)
    finally:
        asyncio.run, sys.platform, sys.argv, sys.stdout = original_run, platform, argv, stdout
        sys.path[:] = path_entries
    return scope


def run_pipe(path):
    scope = load_driver(path)
    if len(sys.argv) == 3:
        directory = Path(sys.argv[2])
        scans = json.loads((directory / 'windows.json').read_text(encoding='utf-8'))

        def windows():
            with (directory / 'events').open('a', encoding='utf-8') as log:
                print(json.dumps({'event': 'live-windows'}), file=log)
            result = scans.pop(0) if len(scans) > 1 else scans[0]
            if result is None:
                raise RuntimeError('fixture enumeration failed')
            return result

        provide('live_windows', windows=windows)
    handle = scope["handle"]
    set_mode = scope.get("set_mode")

    if set_mode is not None:
        async def measured_set_mode(*args, **kwargs):
            token = confirming_mode.set(True)
            try:
                return await set_mode(*args, **kwargs)
            finally:
                confirming_mode.reset(token)

        scope["set_mode"] = measured_set_mode

    async def instrumented(op, **args):
        if op == "fixture_counts":
            return counts.copy()
        return await handle(op, **args)

    scope["handle"] = instrumented
    asyncio.run(scope["main"]())


if __name__ == "__main__":
    run_pipe(Path(sys.argv[1]).resolve())
