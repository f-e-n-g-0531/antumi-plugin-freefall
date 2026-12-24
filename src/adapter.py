"""Bundled Antumi MCP adapter and one-shot Windows vision client for Freefall.

Configuration is external by design: pass --config <file.toml> or rely on the
Freefall default ~/.config/freefall/config.toml. Nothing machine specific is
bundled. See config.example.toml for the expected keys and the security
checks the adapter runs on it.
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tomllib
from typing import Literal
from urllib.parse import urlsplit

from freefall.config import load_config
from freefall.mcp import build
from freefall.server import Hub, ws_logger
from websockets.asyncio.server import serve

CONFIG = None  # resolved in resolve_config()
CLIENT = Path(sys.executable).parents[2] / "bin" / "freefall-windows.exe"
KEY_NAME = "FREEFALL_PRIVATE_VISION_KEY"
lock = asyncio.Lock()


def check_target_window(app: str, pid: int):
    # Python -I omits the script directory. Resolve the packaged helper, not the caller's cwd.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from live_windows import windows
    finally:
        sys.path.pop(0)

    matches = [window for window in windows(strict=True)
               if window["processName"].lower() == app.lower()]
    if not any(window["title"] and not window["minimized"] for window in matches):
        raise ValueError("No available target window; it may have closed or minimized.")
    if {window["pid"] for window in matches} != {pid}:
        raise ValueError("Target PID changed or the app has windows in multiple processes.")


def resolve_config(explicit: str | None = None) -> Path:
    if explicit:
        p = Path(explicit).expanduser()
        if not p.is_file():
            raise FileNotFoundError(f"config not found: {p}")
        return p
    from_env = os.environ.get("FREEFALL_ADAPTER_CONFIG")
    if from_env:
        p = Path(from_env).expanduser()
        if not p.is_file():
            raise FileNotFoundError(f"FREEFALL_ADAPTER_CONFIG not found: {p}")
        return p
    default = Path.home() / ".config" / "freefall" / "config.toml"
    if default.is_file():
        return default
    raise FileNotFoundError(
        "no Freefall adapter config: set the plugin setting freefallConfig, "
        "pass --config <toml>, or create ~/.config/freefall/config.toml "
        "(see config.example.toml in the plugin)"
    )


def private_config(checks: dict):
    cfg = load_config(CONFIG)
    codex = Path.home() / ".codex"
    settings = tomllib.loads((codex / "config.toml").read_text(encoding="utf-8-sig"))
    account = settings["model_providers"][settings["model_provider"]]
    endpoint = checks["endpoint"].rstrip("/")
    if account["base_url"].rstrip("/") != endpoint or cfg.base_url("openai-compatible").rstrip("/") != endpoint:
        raise ValueError("The Codex and Freefall endpoints must match the approved service.")
    for key, expected in (
        ("provider", checks["provider"]),
        ("reasoning_effort", checks["effort"]),
        ("decider", checks["decider"]),
        ("stt", checks["stt"]),
    ):
        if str(cfg.__dict__.get(key)) != expected:
            raise ValueError(f"Unexpected Freefall {key}")
    auth = json.loads((codex / "auth.json").read_text(encoding="utf-8-sig"))
    if not auth.get("OPENAI_API_KEY"):
        raise ValueError("Codex has no API key for the approved service.")
    cfg.set_key_env("openai-compatible", KEY_NAME)
    os.environ[KEY_NAME] = auth["OPENAI_API_KEY"]
    return cfg, endpoint


class BeforeLaunch(ValueError):
    def __init__(self, reason, detail=None):
        super().__init__(detail or reason)
        self.reason = reason


class TaskEvents:
    """Observe the private session without retaining frames, prompts or command text."""
    def __init__(self):
        self.reason = None
        self.confirmation = False
        self.pending = set()
        self.acknowledged = 0
        self.stopped = False
        self.observed = False
        self.refused = False

    def record(self, raw, outgoing):
        if not isinstance(raw, str):  # binary media
            return
        try:
            # Skip large AX tables, pointer updates and other unrelated messages.
            if not outgoing and '"computer.command.results"' not in raw:
                return
            event = json.loads(raw)
            kind, data = event["type"], event["data"]
            if not outgoing:
                if kind == "computer.command.results":
                    for item in data["results"]:
                        key = item["cmd_id"]
                        if key in self.pending:
                            self.pending.remove(key)
                            if item.get("ok") is True:
                                self.acknowledged += 1
                            else:
                                self.refused = True
                return
            if kind == "session.created":
                self.observed = True
            elif kind == "computer.commands":
                self.pending.update(item["cmd_id"] for item in data["cmds"])
            elif kind == "confirm.request":
                self.confirmation = True  # Windows runner denies by default
            elif kind == "task.updated" and data.get("state") == "stopped":
                self.stopped = True
            elif kind == "error":
                code = data.get("code")
                message = data.get("message", "")
                if code == "stuck" and message.startswith("Stopped: every planned line was refused "):
                    self.reason = "all_refused"
                elif code == "instant":
                    # 0.3.1 uses the same code for both. Match only SDK-owned suffixes.
                    from freefall.server.session import Session
                    reasons = getattr(Session, "SCROLL_NOT_SEEN", {})
                    self.reason = next((name for name in ("no_change", "unchecked")
                                        if reasons.get(name) and message.endswith(": " + reasons[name])), "instant_failed")
                elif code in ("stuck", "timeout", "unverified", "max_turns", "stopped", "missing_key",
                              "agent_acting", "acting_lock", "dry_run_only", "error", "task", "bad_config"):
                    self.reason = {"bad_config": "invalid_config", "error": "task_failed",
                                   "task": "task_failed"}.get(code, code)
        except (ValueError, TypeError, KeyError, AttributeError, ImportError, RecursionError):
            # Observation is never a substitute for Hub validation.
            return

    def result(self, exit_code):
        reason = self.reason
        if self.confirmation and reason in (None, "stopped", "instant_failed", "task_failed"):
            reason = "confirmation_required"
        if not reason and (exit_code or self.stopped or self.pending or self.refused):
            reason = ("outcome_unknown" if self.pending else "command_failed" if self.refused
                      else "stopped" if self.stopped else "client_failed")
        return {"reason": reason, "acknowledgedCommands": self.acknowledged if self.observed else None,
                "outcomeUnknown": bool(self.pending) or reason in ("client_failed", "timeout", "outcome_unknown")}


class ObservedSocket:
    """Only wrap the post-handshake stream; Hub still authenticates and owns the connection."""
    def __init__(self, ws, events):
        self.ws = ws
        self.events = events
        self.active = False

    def __getattr__(self, name):
        return getattr(self.ws, name)

    async def send(self, raw):
        # The first send may be a rejection on an unauthenticated connection.
        if not self.active and isinstance(raw, str):
            self.active = json.loads(raw).get("type") == "session.created"
        if self.active:
            self.events.record(raw, True)
        await self.ws.send(raw)

    async def __aiter__(self):
        async for raw in self.ws:
            if self.active:
                self.events.record(raw, False)
            yield raw


async def freefall_windows_task(
    app: str,
    text: str,
    pid: int,
    mode: Literal["dry-run", "background"] = "dry-run",
    seconds: int = 60,
    config: str | None = None,
) -> dict:
    app = app.strip()
    if (not 1 <= len(app) <= 160 or app.startswith("-")
            or any(c in '\\/:*?"<>|' or ord(c) < 32 for c in app)):
        raise ValueError("Provide the executable name of a running app.")
    if type(pid) is not int or pid <= 0:
        raise ValueError("Provide the verified target PID.")
    if not text.strip() or not 1 <= seconds <= 300:
        raise ValueError("A task and a timeout between 1 and 300 seconds are required.")
    if lock.locked():
        raise RuntimeError("A task is already running.")
    async with lock:
        global CONFIG
        try:
            try:
                CONFIG = resolve_config(config)
                checks = adapter_checks(CONFIG)
                cfg, endpoint = private_config(checks)
            except Exception as exc:
                raise BeforeLaunch("invalid_config") from exc
            token = secrets.token_hex(32)
            hub = Hub(cfg, owner_token=token)
            events = TaskEvents()

            async def session(ws):
                await hub.websocket(ObservedSocket(ws, events))

            async with serve(
                session, "127.0.0.1", 0, max_size=8 << 20,
                origins=[None], logger=ws_logger(),
            ) as server:
                port = server.sockets[0].getsockname()[1]
                url = f"ws://127.0.0.1:{port}/v1/session"
                env = os.environ.copy()
                env.pop(KEY_NAME)
                env.update(FREEFALL_OWNER_BRAIN=url, FREEFALL_OWNER_TOKEN=token,
                           FREEFALL_OPENAI_COMPATIBLE_BASE_URL=endpoint)
                # The CLI still resolves by name. Recheck at the last possible point before spawning it.
                try:
                    check_target_window(app, pid)
                except (ValueError, RuntimeError, OSError) as exc:
                    raise BeforeLaunch("target_changed", str(exc)) from exc
                process = await asyncio.create_subprocess_exec(
                    str(CLIENT), "--brain", url, "--private", app, "--mode", mode,
                    "--text", text, "--seconds", str(seconds), "--yes",
                    cwd=str(CONFIG.parent), env=env,
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                )
                try:
                    output, _ = await asyncio.wait_for(process.communicate(), seconds + 20)
                finally:
                    if process.returncode is None:
                        process.terminate()
                        await process.wait()
            report = output.decode("utf-8", errors="replace").strip()
            return {"model": cfg.provider, "effort": cfg.reasoning_effort, "mode": mode,
                    "output": report, "control": events.result(process.returncode)}
        finally:
            os.environ.pop(KEY_NAME, None)
            CONFIG = None


def adapter_checks(path: Path) -> dict:
    """[adapter] table of the config names the values the adapter must see.

    Endpoint, provider, effort, decider and stt are all pinned there so a
    config cannot silently point the vision client at another service.
    """
    raw = tomllib.loads(path.read_text(encoding="utf-8-sig"))
    a = raw.get("adapter")
    if not isinstance(a, dict):
        raise ValueError("config needs an [adapter] table: endpoint/provider/effort/decider/stt")
    missing = [k for k in ("endpoint", "provider", "effort", "decider", "stt") if not a.get(k)]
    if missing:
        raise ValueError("adapter table missing keys: " + ", ".join(missing))
    checks = {k: str(a[k]) for k in ("endpoint", "provider", "effort", "decider", "stt")}
    endpoint = checks["endpoint"].rstrip("/")
    parsed = urlsplit(endpoint)
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None or
            parsed.query or parsed.fragment or "\\" in endpoint or any(c.isspace() for c in endpoint)):
        raise ValueError("Expected a credential-free HTTPS endpoint")
    if not checks["provider"].startswith("openai-compatible:") or checks["decider"] != "local" or checks["stt"] != "off":
        raise ValueError("Expected openai-compatible with local decider and STT off")
    model = checks["provider"].partition(":")[2].strip()
    if not model or model == "<model-name>" or raw.get("provider", checks["provider"]) != checks["provider"]:
        raise ValueError("Expected matching provider with a model name")
    from freefall import providers
    problem = getattr(providers, "spec_problem", None)  # added in 0.3.1
    if problem and problem(checks["provider"]):
        raise ValueError("Invalid provider")
    if any(raw.get(k, checks[v]) != checks[v] for k, v in (
            ("reasoning_effort", "effort"), ("decider", "decider"), ("stt", "stt"))):
        raise ValueError("Adapter configuration mismatch")
    if raw.get("base_urls", {}).get("openai-compatible", "").rstrip("/") != endpoint:
        raise ValueError("Configured base URL must match the adapter endpoint")
    from_env = os.environ.get("FREEFALL_ADAPTER_ENDPOINT")
    if from_env and from_env.strip().rstrip("/") != endpoint:
        raise ValueError("Plugin and adapter endpoints must match")
    return checks


def freefall_preflight() -> dict:
    """Static Freefall TOML checks only. No credentials, client, screen or provider requests."""
    try:
        adapter_checks(resolve_config())
    except FileNotFoundError:
        return {"config": "missing"}
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        return {"config": "invalid"}
    return {"config": "valid"}


async def task_report(app: str, text: str, pid: int, mode: Literal["dry-run", "background"] = "dry-run",
                      seconds: int = 60) -> dict:
    # Keep failure details out of MCP exception strings and reports. Never
    # infer that no input ran from an exception after the client launched.
    try:
        report = await freefall_windows_task(app, text, pid, mode, seconds)
    except BeforeLaunch as exc:
        return {"control": {"reason": exc.reason, "outcomeUnknown": False, "acknowledgedCommands": 0}}
    except TimeoutError:
        return {"control": {"reason": "timeout", "outcomeUnknown": True, "acknowledgedCommands": None}}
    except Exception:
        return {"control": {"reason": "outcome_unknown", "outcomeUnknown": True, "acknowledgedCommands": None}}
    if report["control"]["reason"]:
        return {"control": report["control"]}
    return report


if __name__ == "__main__":
    if sys.argv[1:] == ["mcp"]:
        server = build()
        server.tool()(freefall_preflight)
        server.tool(name="freefall_windows_task")(task_report)
        server.run()
    else:
        parser = argparse.ArgumentParser(description=freefall_windows_task.__doc__)
        parser.add_argument("--private", dest="app", required=True)
        parser.add_argument("--pid", type=int, required=True, help="target PID to verify before launch")
        parser.add_argument("--text", required=True)
        parser.add_argument("--mode", choices=["dry-run", "background"], default="dry-run")
        parser.add_argument("--seconds", type=int, default=60)
        parser.add_argument("--config", help="path to the Freefall adapter config.toml")
        result = asyncio.run(freefall_windows_task(**vars(parser.parse_args())))
        if result["control"]["reason"]:
            sys.exit(result["control"]["reason"])
        print(result["output"])

