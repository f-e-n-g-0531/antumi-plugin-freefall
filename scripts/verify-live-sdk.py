"""Run with Freefall's bundled python -I -B. No desktop, model or real input."""
import asyncio
import base64
from contextlib import redirect_stdout
import io
from pathlib import Path
import runpy
import sys
from types import SimpleNamespace as NS
from unittest.mock import patch

import freefall
import freefall.act.backend
import freefall.capture.displays
from freefall.server import ws_logger
import mss
from mss.screenshot import ScreenShot
from PIL import Image
import websockets


class Screen:
    def grab(self, box):
        color = bytes([box['left'], 20, 40, 255])
        raw = bytearray(color) * 120 * 90
        if getattr(self, 'light', False):
            for y in range(24):
                raw[y * 480:y * 480 + 96] = b'\xff' * 96
        return ScreenShot.from_size(raw, 120, 90)


def verify_adapter(adapter):
    import json
    from freefall.server.session import Session
    example = Path(adapter['__file__']).with_name('config.example.toml').read_text(encoding='utf-8')
    for name, expected in [('<model-name>', 'invalid'), ('', 'invalid'), ('offline', 'valid')]:
        fake = NS(read_text=lambda **kw: example.replace('<model-name>', name))
        with patch.dict(adapter['freefall_preflight'].__globals__, resolve_config=lambda: fake), \
             patch.dict('os.environ', FREEFALL_ADAPTER_ENDPOINT=''):
            assert adapter['freefall_preflight']() == {'config': expected}
    for code, message, expected in [('bad_config', '', 'invalid_config'), ('stuck', 'repeated input', 'stuck'),
                                    ('stuck', 'Stopped: every planned line was refused for several turns', 'all_refused'),
                                    ('timeout', '', 'timeout'), ('stopped', '', 'stopped')]+[
        ('instant', 'fixture: '+message, key) for key,message in getattr(Session, 'SCROLL_NOT_SEEN', {}).items()]:
        observer = adapter['TaskEvents']()
        observer.record(json.dumps(dict(type='error', data=dict(code=code, message=message))), True)
        assert observer.result(1)['reason'] == expected
    print('PASS adapter TOML preflight, SDK failure classes')


async def verify(scope, events):
    driver, handle = scope['DRIVER'], scope['handle']
    adapter = runpy.run_path(str(Path(scope['__file__']).with_name('adapter.py')))
    verify_adapter(adapter)
    observer = adapter['TaskEvents']()
    async def observed(ws):
        await driver.hub.websocket(adapter['ObservedSocket'](ws, observer))
    server = await websockets.serve(observed, '127.0.0.1', 0, origins=[None], logger=ws_logger())
    url = 'ws://127.0.0.1:%d/v1/session' % server.sockets[0].getsockname()[1]
    client = asyncio.create_task(scope['client'](url))
    try:
        async with asyncio.timeout(15):
            while not driver.frame:
                if client.done():
                    await client
                    raise RuntimeError('client ended before first frame')
                await asyncio.sleep(0.01)
            first = await handle('observe', image=True)
            assert first['mode'] == 'drive'
            result = await handle('act', expectedMode='drive', mode='dry-run', lines=['move 5 5', 'click 6 6'],
                                  coordinateContext=first['coordinateContext'], returnFrame=True)
            assert result['ok'] and result['completed'] == 2 and not events, result.get('reason')
            assert result['frameSeq'] > first['seq'] and result['jpeg'] == first['jpeg']
            assert Image.open(io.BytesIO(base64.b64decode(result['jpeg']))).size == (120, 90)
            second = await handle('select', index=2)
            assert second['geometry']['display'] == '2' and second['jpeg'] != first['jpeg']
            try:
                await handle('act', expectedMode='dry-run', mode='drive', lines=['click 5 5'],
                             coordinateContext=first['coordinateContext'])
            except ValueError as exc:
                assert 'stale_coordinate_context' in str(exc)
            else:
                raise AssertionError('old display accepted')
            denied = await handle('act', expectedMode='dry-run', mode='drive', lines=['press enter'])
            assert denied.get('reason') == 'confirmation_required' and not events, denied
            result = await handle('act', expectedMode='drive', lines=['hold ctrl', 'release ctrl', 'click 5 5'],
                                  coordinateContext=second['coordinateContext'])
            assert result['ok'] and result['completed'] == 3, result
            assert [e.kind for e in events if e.kind != 'mouse_move'] == ['key_down', 'key_up', 'mouse_down', 'mouse_up']
            assert not driver.posted.keys and driver.posted.button is None and not driver.session.state['held']
            screen = scope['SCREEN'].sct
            def post(ev):
                events.append(ev)
                if ev.kind == 'mouse_up':
                    screen.light = not getattr(screen, 'light', False)
            driver.backend.post = post
            for x, expected in [(0, 'changed'), (80, 'unchanged')]:
                result = await handle('act', expectedMode='drive', lines=['click 5 5'], returnFrame=True,
                                      verifyEffect='visual-change', effectTimeoutMs=100,
                                      effectRegion=dict(x=x, y=0, width=16, height=16))
                assert result['ok'] and result['effect']['status'] == expected, result.get('reason')
                assert result['frameSeq'] == result['effect']['afterSeq'] > result['effect']['beforeSeq']
                assert bool(result.get('verifyBeforeRetry')) == (expected == 'unchanged')
            assert sum(e.kind == 'mouse_down' for e in events) == 3
            assert observer.observed and observer.confirmation and observer.acknowledged >= 5 and not observer.pending
            assert observer.result(1)['reason'] == 'confirmation_required'
            print('PASS real SDK ROI inside/outside change, ACK count and input state')
    finally:
        driver.stop_input()
        client.cancel()
        await asyncio.gather(client, return_exceptions=True)
        server.close()
        await server.wait_closed()
        driver.input_worker.shutdown()
        scope['SCREEN'].worker.shutdown()


def main():
    assert sys.flags.isolated and sys.dont_write_bytecode and __debug__
    assert freefall.__version__ == sys.argv[1], 'unexpected bundled Freefall version'
    path = Path(__file__).resolve().parents[1] / 'dist' / 'plugin' / 'driver.py'
    displays = [NS(x=i * 120, y=0, width_pt=120, height_pt=90, display_id=i + 1, scale=1) for i in range(2)]
    events = []
    backend = NS(post=events.append)
    with (patch.object(freefall.act.backend, 'live_backend', lambda: backend),
          patch.object(freefall.capture.displays, 'list_displays', lambda: displays),
          patch.object(mss, 'mss', Screen),
          patch.dict(sys.modules, {'live_windows': NS(private_rects=lambda box: set())})):
        # Load the packaged driver without starting its stdin reader or its server.
        argv = [str(path), str(Path(freefall.__file__).resolve().parents[1])]
        with patch.object(sys, 'argv', argv), patch.object(asyncio, 'run', lambda c: c.close()), redirect_stdout(io.StringIO()):
            scope = runpy.run_path(str(path))
        scope['handle'].__globals__['escape_pressed'] = lambda: False
        if scope['DRIVER'].backend is not backend:
            raise RuntimeError('input backend was not replaced')
        asyncio.run(verify(scope, events))
    print('PASS Freefall', freefall.__version__, 'SDK: feedback, switch, stale coordinates, refusal, key and mouse release')


if __name__ == '__main__':
    main()
