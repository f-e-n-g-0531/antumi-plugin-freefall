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


async def freefall_windows_task(
    app: str,
    text: str,
    mode: Literal["dry-run", "background"] = "dry-run",
    seconds: int = 60,
    config: str | None = None,
) -> dict:
    app = app.strip()
    if not app or app.startswith("-") or any(c in app for c in '/:*?"<>|\r\n\x00'):
        raise ValueError("Provide the executable name of a running app.")
    if not text.strip() or not 1 <= seconds <= 300:
        raise ValueError("A task and a timeout between 1 and 300 seconds are required.")
    if lock.locked():
        raise RuntimeError("A task is already running.")
    async with lock:
        global CONFIG
        try:
            CONFIG = resolve_config(config)
            checks = adapter_checks(CONFIG)
            cfg, endpoint = private_config(checks)
            token = secrets.token_hex(32)
            hub = Hub(cfg, owner_token=token)
            async with serve(
                hub.websocket, "127.0.0.1", 0, max_size=8 << 20,
                origins=[None], logger=ws_logger(),
            ) as server:
                port = server.sockets[0].getsockname()[1]
                url = f"ws://127.0.0.1:{port}/v1/session"
                env = os.environ.copy()
                env.pop(KEY_NAME)
                env.update(FREEFALL_OWNER_BRAIN=url, FREEFALL_OWNER_TOKEN=token,
                           FREEFALL_OPENAI_COMPATIBLE_BASE_URL=endpoint)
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
            if process.returncode:
                raise RuntimeError(f"Freefall exited {process.returncode}: {report}")
            return {"model": cfg.provider, "effort": cfg.reasoning_effort, "mode": mode, "output": report}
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
    if raw.get("base_urls", {}).get("openai-compatible", "").rstrip("/") != endpoint:
        raise ValueError("Configured base URL must match the adapter endpoint")
    from_env = os.environ.get("FREEFALL_ADAPTER_ENDPOINT")
    if from_env and from_env.strip().rstrip("/") != endpoint:
        raise ValueError("Plugin and adapter endpoints must match")
    return checks


if __name__ == "__main__":
    if sys.argv[1:] == ["mcp"]:
        server = build()
        server.tool()(freefall_windows_task)
        server.run()
    else:
        parser = argparse.ArgumentParser(description=freefall_windows_task.__doc__)
        parser.add_argument("--private", dest="app", required=True)
        parser.add_argument("--text", required=True)
        parser.add_argument("--mode", choices=["dry-run", "background"], default="dry-run")
        parser.add_argument("--seconds", type=int, default=60)
        parser.add_argument("--config", help="path to the Freefall adapter config.toml")
        result = asyncio.run(freefall_windows_task(**vars(parser.parse_args())))
        print(result["output"])

