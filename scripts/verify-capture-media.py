import base64
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / "src"))
png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=")
gif = base64.b64decode("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==")


class Image:
    def save(self, file, format, **options):
        if format == "GIF":
            assert options["save_all"] and options["loop"] == 0 and not options["optimize"]
        file.write(gif if format == "GIF" else png)


sys.modules["PIL"] = SimpleNamespace(Image=Image, ImageDraw=None)
sys.modules["mss"] = SimpleNamespace(mss=nullcontext)
import live_media

def masks():
    rects = iter([{(0, 0, 1, 1)}, {(2, 0, 3, 1)}])
    shot = SimpleNamespace(size=(3, 1), raw=bytearray([100] * 12))
    with patch.object(sys, 'platform', 'win32'), patch.dict(sys.modules, {
        'live_windows': SimpleNamespace(private_rects=lambda box: next(rects))
    }):
        result = live_media.protected_grab(SimpleNamespace(grab=lambda box: shot), dict(width=3, height=1))
        assert result.raw == bytes([0, 0, 0, 255] + [100] * 4 + [0, 0, 0, 255])
    print('PASS privacy masks before and after grab, unchanged public pixels')


masks()
live_media.grab = lambda sct, box: Image()
geometry = dict(left=0, top=0, width=1, height=1, frameWidth=1, frameHeight=1, scale=1)
region = dict(x=0, y=0, width=1, height=1)
box = live_media.region_box(geometry, region)
create = tempfile.NamedTemporaryFile


def capture(save=True):
    return live_media.LiveMedia.capture(geometry, region, save)


def record(cancel=False):
    media = live_media.LiveMedia()
    if cancel:
        media.stop()
    with patch.object(live_media.time, "monotonic", return_value=0), patch.object(
        media.cancel, "wait", return_value=cancel
    ):
        media._record(geometry, box, 1, 1)
    return media.status()


def inject(mode):
    class CloseFailure:
        def __init__(self, file):
            self.file = file

        def __enter__(self):
            return self

        def __exit__(self, *args):
            self.close()

        def __getattr__(self, name):
            return getattr(self.file, name)

        def close(self):
            self.file.close()
            raise OSError("close failed")

    def factory(**kwargs):
        file = create(**kwargs)
        write = file.write

        def broken_write(data):
            write(data[:1])
            if mode == "short":
                return 1
            raise OSError("write failed")

        if mode in ("write", "both", "short"):
            file.write = broken_write
        if mode in ("close", "both"):
            return CloseFailure(file)
        return file

    return factory


def verify(directory):
    existing = [directory / ("freefall-keep." + ext) for ext in ("png", "gif")]
    for path in existing:
        path.write_bytes(b"keep")
    meta = dict(region=region, geometry=geometry, pixels=box)
    assert capture(False) == dict(meta, png=base64.b64encode(png).decode("ascii"))
    assert record(True) == {"state": "cancelled"}
    assert set(directory.iterdir()) == set(existing)
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(capture, [True] * 8))
    paths = {Path(result["path"]) for result in results}
    assert len(paths) == 8
    for result in results:
        path = Path(result["path"])
        assert path.parent == directory and path.suffix == ".png" and path.read_bytes() == png
        assert result == dict(meta, path=str(path))
    status = record()
    assert status["state"] == "done" and status["durationMs"] == 10
    path = Path(status["path"])
    assert path.parent == directory and path.suffix == ".gif" and path.read_bytes() == gif
    before = set(directory.iterdir())
    print("PASS inline PNG, 8 concurrent saves, GIF and cancellation")
    failures = []
    for ext, operation in [("png", capture), ("gif", record)]:
        for mode in ["write", "close", "both"] + (["short"] if ext == "png" else []):
            with patch.object(tempfile, "NamedTemporaryFile", inject(mode)):
                try:
                    result = operation()
                    error = result.get("error")
                    if ext == "gif" and result["state"] != "error":
                        failures.append((ext, mode))
                except OSError as exc:
                    error = str(exc)
            remaining = set(directory.iterdir()) - before
            print(ext, mode, "error=", error, "residue=", len(remaining))
            expected = "close failed" if mode == "close" else "write failed"
            if mode == "short":
                expected = "Incomplete PNG write"
            if remaining or error != expected or set(directory.iterdir()) != before:
                failures.append((ext, mode))
            before.update(remaining)
    assert all(path.read_bytes() == b"keep" for path in existing)
    assert not failures, failures


dist = root / "dist"
dist.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(dir=dist, prefix="verify-capture-") as directory:
    with patch.object(tempfile, "tempdir", directory):
        verify(Path(directory))
