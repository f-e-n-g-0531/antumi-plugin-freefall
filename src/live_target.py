"""Optional Windows foreground and hit-test guard for interactive drive input."""
import ctypes
from ctypes import wintypes
import sys


def escape_pressed():
    """Only the current Escape state is needed. No keyboard hook or history."""
    if sys.platform == "win32":
        return bool(ctypes.windll.user32.GetAsyncKeyState(0x1B) & 0x8000)
    import Quartz
    return bool(Quartz.CGEventSourceKeyState(Quartz.kCGEventSourceStateCombinedSessionState, 53))


def check_target(pid, cmd, mapping, hwnd=None):
    if pid is None or cmd.verb in ("wait", "release"):
        return
    user = ctypes.windll.user32
    user.WindowFromPoint.argtypes = [wintypes.POINT]
    user.WindowFromPoint.restype = wintypes.HWND
    user.GetForegroundWindow.restype = wintypes.HWND
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetAncestor.restype = wintypes.HWND
    expected = int(hwnd, 16) if hwnd else None

    def check(hwnd):
        actual = wintypes.DWORD()
        if hwnd:
            user.GetWindowThreadProcessId(hwnd, ctypes.byref(actual))
        if actual.value != pid or (expected and user.GetAncestor(hwnd, 2) != expected):
            raise ValueError("target_changed")

    if cmd.verb in ("move", "click", "double", "drag", "scroll"):
        for suffix in (("1", "2") if cmd.verb == "drag" else ("",)):
            x, y = mapping.to_global(cmd.args["x" + suffix], cmd.args["y" + suffix])
            check(user.WindowFromPoint(wintypes.POINT(round(x), round(y))))
    else:
        check(user.GetForegroundWindow())
        if cmd.verb == "hold" and cmd.args.get("key") == "mouse":
            point = wintypes.POINT()
            if not user.GetCursorPos(ctypes.byref(point)):
                raise ValueError("target_changed")
            check(user.WindowFromPoint(point))
