"""Native-resolution regions on the live display. Only requested files leave memory."""
import base64
import io
import tempfile
import threading
import sys
import time
from contextlib import contextmanager, suppress
from pathlib import Path

import mss
from PIL import Image, ImageDraw


def region_box(geometry, region):
    x, y, w, h = (region[k] for k in ("x", "y", "width", "height"))
    fw, fh = geometry["frameWidth"], geometry["frameHeight"]
    if min(x, y) < 0 or min(w, h) < 1 or x + w > fw or y + h > fh:
        raise ValueError(f"Region outside live frame {fw}x{fh}")
    sx, sy = geometry["width"] / fw, geometry["height"] / fh
    return dict(left=geometry["left"] + round(x * sx), top=geometry["top"] + round(y * sy),
                width=round((x + w) * sx) - round(x * sx),
                height=round((y + h) * sy) - round(y * sy))


def protected_grab(sct, box):
    if sys.platform != 'win32':
        return sct.grab(box)
    from live_windows import private_rects
    masks = private_rects(box)
    shot = sct.grab(box)
    masks.update(private_rects(box))
    if masks:
        if shot.size != (box['width'], box['height']) or not isinstance(shot.raw, bytearray):
            raise RuntimeError('Cannot mask capture')
        stride = 4 * box['width']
        for left, top, right, bottom in masks:
            row = b'\0\0\0\xff' * (right - left)
            for y in range(top, bottom):
                start = y * stride + 4 * left
                shot.raw[start:start + len(row)] = row
    return shot


def grab(sct, box):
    shot = protected_grab(sct, box)
    return Image.frombytes("RGB", shot.size, shot.bgra, "raw", "BGRX")


@contextmanager
def _media_file(suffix):
    file = tempfile.NamedTemporaryFile(prefix="freefall-", suffix=suffix, delete=False)
    try:
        yield file
        file.close()
    except BaseException:
        # Release the Windows handle before unlinking and preserve the first error.
        with suppress(Exception):
            file.close()
        with suppress(OSError):
            Path(file.name).unlink(missing_ok=True)
        raise


class LiveMedia:
    def __init__(self):
        self.cancel = threading.Event()
        self.state = {"state": "idle"}
        self.marker = None

    @staticmethod
    def geometry(display, fw, fh):
        left, top, width, height, d = display
        return dict(left=left, top=top, width=width, height=height,
                    display=str(d.display_id), scale=d.scale, frameWidth=fw, frameHeight=fh)

    @staticmethod
    def capture(geometry, region, save=False):
        box = region_box(geometry, region)
        if box["width"] * box["height"] * geometry["scale"] ** 2 > 8_500_000:
            raise ValueError("Choose a smaller region")
        with mss.mss() as sct:
            image = grab(sct, box)
        buf = io.BytesIO()
        image.save(buf, "PNG")
        result = dict(region=region, pixels=box, geometry=geometry)
        if save:
            with _media_file(".png") as file:
                if file.write(buf.getvalue()) != buf.tell():
                    raise OSError("Incomplete PNG write")
            result["path"] = file.name
        else:
            if buf.tell() > 3_000_000:
                raise ValueError("Image too large for MCP. Use save=true or a smaller region.")
            result["png"] = base64.b64encode(buf.getvalue()).decode("ascii")
        return result

    def mark(self, cmd):
        if self.state["state"] == "recording" and self.state["highlight"] and cmd.verb in ("click", "double"):
            self.marker = (cmd.args["x"], cmd.args["y"], time.monotonic() + 0.4)

    def start(self, geometry, region, seconds, fps, highlight=True):
        if self.state["state"] in ("recording", "encoding"):
            raise ValueError("Recording already active")
        box = region_box(geometry, region)
        if not (1 <= seconds <= 15 and 1 <= fps <= 20):
            raise ValueError("Expected 1-15 seconds and 1-20 fps")
        if box["width"] * box["height"] * geometry["scale"] ** 2 * seconds * fps > 48_000_000:
            raise ValueError("Recording exceeds 48 MP total. Reduce region, seconds or fps.")
        self.cancel.clear()
        self.marker = None
        self.state = dict(state="recording", region=region, pixels=box, frames=0,
                          fps=fps, seconds=seconds, highlight=highlight)
        threading.Thread(target=self._record, args=(geometry, box, seconds, fps), daemon=False).start()
        return self.status()

    def _record(self, geometry, box, seconds, fps):
        frames, times = [], []
        try:
            with mss.mss() as sct:
                start = time.monotonic()
                for i in range(seconds * fps):
                    if self.cancel.wait(max(0, start + i / fps - time.monotonic())):
                        break
                    if time.monotonic() >= start + seconds:
                        break
                    times.append(time.monotonic())
                    image = grab(sct, box)
                    marker = self.marker
                    if marker and marker[2] > times[-1]:
                        x = round((marker[0] + 0.5) * geometry["width"] / geometry["frameWidth"]) + geometry["left"] - box["left"]
                        y = round((marker[1] + 0.5) * geometry["height"] / geometry["frameHeight"]) + geometry["top"] - box["top"]
                        x = round(x * image.width / box["width"])
                        y = round(y * image.height / box["height"])
                        if 0 <= x < image.width and 0 <= y < image.height:
                            ImageDraw.Draw(image).ellipse((x-12, y-12, x+12, y+12), outline="#ffc641", width=3)
                    frames.append(image)
                    self.state["frames"] = len(frames)
                self.cancel.wait(max(0, start + seconds - time.monotonic()))
                times.append(time.monotonic())
            if not frames:
                self.state.update(state="cancelled")
                return
            self.state.update(state="encoding")
            durations = [max(10, round((b - a) * 100) * 10) for a, b in zip(times, times[1:])]
            with _media_file(".gif") as file:
                frames[0].save(file, format="GIF", save_all=True, append_images=frames[1:],
                               duration=durations, loop=0, optimize=False)
            self.state.update(state="done", path=file.name, durationMs=sum(durations))
        except Exception as exc:
            self.state.update(state="error", error=str(exc)[:160])

    def status(self):
        return self.state.copy()

    def stop(self):
        self.cancel.set()
        return self.status()
