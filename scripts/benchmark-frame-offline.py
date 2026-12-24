"""Compare Screen.grab with and without raw-buffer reuse; never read the desktop."""
import importlib.util
import json
from pathlib import Path
from statistics import median
import sys
from time import perf_counter_ns

from mss.screenshot import ScreenShot
import PIL
from PIL import Image


spec = importlib.util.spec_from_file_location("live_fixture", Path(__file__).with_name("live-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
scope = fixture.load_driver(Path(__file__).resolve().parents[1] / "src" / "driver.py")
# Keep the stubbed SDK and capture backends, but measure the actual Pillow path.
sys.modules["PIL"] = PIL
Image.init()


class SyntheticScreen:
    def __init__(self, w, h):
        self.shot = ScreenShot.from_size(bytearray(range(256)) * (w * h // 64), w, h)

    def grab(self, box):
        return self.shot


def measure(width, height, changing):
    screen = scope["SCREEN"]
    screen.sct = SyntheticScreen(width, height)
    geometry = (0, 0, width, height, screen.displays[0])
    limit = scope["MAX_CACHED_RAW"]
    samples = {"uncached": [], "candidate": []}
    cached = None
    for i in range(32):
        if changing:
            # Worst case for comparison: only the last pixel differs.
            screen.sct.shot.raw[-2] ^= 255
        frames = []
        for name in (list(samples) if i % 2 else reversed(samples)):
            scope["MAX_CACHED_RAW"] = limit if name == "candidate" else 0
            screen.last_encoded = cached if name == "candidate" else None
            start = perf_counter_ns()
            frames.append(screen.grab(geometry)[1:])
            elapsed = (perf_counter_ns() - start) / 1e6
            if name == "candidate":
                cached = screen.last_encoded
            if i >= 2:
                samples[name].append(elapsed)
        assert frames[0] == frames[1], "encoding changed"
    scope["MAX_CACHED_RAW"] = limit
    print(json.dumps(dict(size=[width, height], changing=changing, n=30,
                          p50_ms={k: round(median(v), 3) for k, v in samples.items()},
                          p95_ms={k: round(sorted(v)[28], 3) for k, v in samples.items()})))


for size in [(1920, 1080), (2560, 1440), (3840, 2160)]:
    for changing in (False, True):
        measure(*size, changing)
