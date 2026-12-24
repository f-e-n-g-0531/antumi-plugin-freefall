"""Exercise the packaged adapter and window helper with zero real backends."""
import asyncio
from contextlib import asynccontextmanager
import ctypes
import importlib.util
import os
from pathlib import Path
import subprocess
import sys
from types import ModuleType, SimpleNamespace as NS


def provide(name, **attrs):
    module = ModuleType(name)
    module.__dict__.update(attrs)
    sys.modules[name] = module


class Windows:
    def __init__(self):
        self.rows = []
        self.untitled = set()
        self.fail = False

    def install(self):
        def enumerate_windows(callback, _):
            if self.fail:
                return False
            return all(callback(i, 0) for i in range(1, len(self.rows) + 1))

        def title(hwnd, buffer, _):
            buffer.value = "" if hwnd in self.untitled else "Fixture"
            return len(buffer.value)

        def pid(hwnd, output):
            output._obj.value = self.rows[hwnd - 1][0]
            return 1

        def image_name(handle, _flags, buffer, _size):
            name = next(name for pid, name, _ in self.rows if pid == handle)
            if not name:
                return False
            buffer.value = "X:\\fixture\\" + name + ".exe"
            return True

        user = NS(EnumWindows=enumerate_windows, GetWindowTextW=title, GetWindowThreadProcessId=pid,
                  IsWindowVisible=lambda _: True, IsIconic=lambda hwnd: self.rows[hwnd - 1][2],
                  GetWindowRect=lambda *_: True, GetForegroundWindow=lambda: 0)
        kernel = NS(OpenProcess=lambda _access, _inherit, pid: pid, CloseHandle=lambda _: True,
                    QueryFullProcessImageNameW=image_name)
        ctypes.WinDLL = {"user32": user, "kernel32": kernel}.__getitem__
        ctypes.WINFUNCTYPE = lambda *_: lambda callback: callback


class FakeCli:
    def __init__(self, block):
        self.block = block
        self.returncode = None
        self.terminated = False
        self.waited = False

    async def communicate(self):
        if self.block:
            await asyncio.Event().wait()
        self.returncode = 0
        return b"fixture report", None

    def terminate(self):
        self.terminated = True

    async def wait(self):
        self.waited = True
        self.returncode = -1


async def main(path):
    assert sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode
    assert "live_windows" not in sys.modules and str(path.parent) not in sys.path
    windows = Windows()
    windows.install()
    spawned = []
    hub_depth = 0
    launched = asyncio.Event()
    block_cli = False
    before_launch = None

    @asynccontextmanager
    async def serve(_ws, host, port, *, max_size, origins, logger):
        nonlocal hub_depth
        assert (host, port, origins, max_size, logger) == ("127.0.0.1", 0, [None], 8 << 20, "fixture")
        hub_depth += 1
        try:
            if before_launch:
                before_launch()
            yield NS(sockets=[NS(getsockname=lambda: ("127.0.0.1", 1234))])
        finally:
            hub_depth -= 1

    async def spawn(*argv, **kwargs):
        assert hub_depth == 1
        cli = FakeCli(block_cli)
        spawned.append((argv, kwargs, cli))
        launched.set()
        return cli

    def forbidden(*_, **__):
        raise AssertionError("unexpected real subprocess or backend")

    asyncio.create_subprocess_exec = spawn
    subprocess.Popen = forbidden
    provide("freefall.config", load_config=forbidden)
    provide("freefall.mcp", build=forbidden)
    provide("freefall.server", Hub=lambda _cfg, **_: NS(websocket="fixture"), ws_logger=lambda: "fixture")
    provide("websockets.asyncio.server", serve=serve)
    spec = importlib.util.spec_from_file_location("fixture_adapter", path)
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    adapter.CLIENT = "fake-client-do-not-execute"
    adapter.resolve_config = lambda _: path.with_name("fake-config-do-not-read")
    adapter.adapter_checks = lambda _: {}
    adapter.os = NS(environ={})
    adapter.secrets = NS(token_hex=lambda _: "fixture-token")

    def private_config(_):
        adapter.os.environ[adapter.KEY_NAME] = "fixture-key"
        return NS(provider="fixture", reasoning_effort="fixture"), "https://example.invalid"

    adapter.private_config = private_config
    call = adapter.freefall_windows_task

    async def reject(error, **kwargs):
        count = len(spawned)
        try:
            await call("Editor", "fixture task", **{"pid": 123, **kwargs})
        except (ValueError, RuntimeError) as exc:
            assert error in str(exc), str(exc)
        else:
            raise AssertionError("unsafe task succeeded")
        assert len(spawned) == count

    def swap():
        windows.rows = [(456, "Editor", False)]

    windows.rows = [(123, "Editor", False)]
    before_launch = swap
    await reject("PID changed")
    before_launch = None
    for rows, error in (
        ([], "No available"),
        ([(123, "Editor", True)], "No available"),
        ([(123, "Editor", False), (456, "EDITOR", True)], "multiple processes"),
        ([(123, "Editor", False), (456, "", False)], "Cannot verify"),
    ):
        windows.rows = rows
        await reject(error)
    windows.rows = [(123, "Editor", False), (456, "Editor", False)]
    windows.untitled = {2}
    assert [w["pid"] for w in sys.modules["live_windows"].windows()] == [123]
    await reject("multiple processes")
    windows.untitled = {1, 2}
    await reject("No available")
    windows.untitled.clear()
    print("PASS untitled same-name PID blocks launch without changing discovery")
    windows.fail = True
    await reject("Cannot enumerate")
    windows.fail = False
    for pid in (0, -1, True, "123"):
        await reject("verified target PID", pid=pid)
    assert not spawned and not adapter.os.environ and hub_depth == 0
    assert Path(sys.modules["live_windows"].__file__).parent == path.parent
    assert str(path.parent) not in sys.path
    print("PASS late PID swap, gone, minimized, ambiguous, unreadable, enumeration failure, invalid PID")

    windows.rows = [(123, "Editor", True), (123, "editor", False), (456, "Other", False)]
    report = await call("Editor", "fixture task", 123, "background", 12)
    assert report["output"] == "fixture report" and report["mode"] == "background"
    argv, kwargs, _ = spawned[0]
    url = "ws://127.0.0.1:1234/v1/session"
    assert argv == (adapter.CLIENT, "--brain", url, "--private", "Editor", "--mode", "background",
                    "--text", "fixture task", "--seconds", "12", "--yes")
    assert kwargs == dict(cwd=str(path.parent), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, env=dict(FREEFALL_OWNER_BRAIN=url,
                          FREEFALL_OWNER_TOKEN="fixture-token", FREEFALL_OPENAI_COMPATIBLE_BASE_URL="https://example.invalid"))
    assert not adapter.os.environ and hub_depth == 0
    print("PASS same PID multiple windows, packaged import under -I, CLI and channel arguments")

    launched.clear()
    block_cli = True
    pending = asyncio.create_task(call("Editor", "fixture task", 123))
    await asyncio.wait_for(launched.wait(), 2)
    await reject("already running")
    pending.cancel()
    assert isinstance((await asyncio.gather(pending, return_exceptions=True))[0], asyncio.CancelledError)
    assert spawned[-1][2].terminated and spawned[-1][2].waited
    assert not adapter.os.environ and hub_depth == 0 and not adapter.lock.locked()
    block_cli = False
    assert (await call("Editor", "fixture task", 123))["mode"] == "dry-run"
    assert len(spawned) == 3
    print("PASS adapter mutual exclusion, cancellation cleanup, reuse")


asyncio.run(main(Path(sys.argv[1]).resolve(strict=True)))
