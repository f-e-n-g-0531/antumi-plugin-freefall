"""Read a fresh window list without starting PowerShell or caching stale handles."""
import ctypes as c
import json
from ctypes import wintypes as w
from pathlib import PureWindowsPath

user = c.WinDLL("user32")
kernel = c.WinDLL("kernel32")
callback = c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)


def api(lib, name, result, *args):
    func = getattr(lib, name)
    func.argtypes, func.restype = args, result
    return func


enum = api(user, "EnumWindows", w.BOOL, callback, w.LPARAM)
visible = api(user, "IsWindowVisible", w.BOOL, w.HWND)
minimized = api(user, "IsIconic", w.BOOL, w.HWND)
rect = api(user, "GetWindowRect", w.BOOL, w.HWND, c.POINTER(w.RECT))
text = api(user, "GetWindowTextW", c.c_int, w.HWND, w.LPWSTR, c.c_int)
pid_for = api(user, "GetWindowThreadProcessId", w.DWORD, w.HWND, c.POINTER(w.DWORD))
foreground = api(user, "GetForegroundWindow", w.HWND)
open_process = api(kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
close = api(kernel, "CloseHandle", w.BOOL, w.HANDLE)
query_name = api(kernel, "QueryFullProcessImageNameW", w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR, c.POINTER(w.DWORD))


def process_name(pid):
    handle = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return ""
    try:
        size = w.DWORD(32768)
        buf = c.create_unicode_buffer(size.value)
        return PureWindowsPath(buf.value).stem if query_name(handle, 0, buf, c.byref(size)) else ""
    finally:
        close(handle)


def windows():
    handles, names, result = [], {}, []
    active = foreground()

    @callback
    def visit(hwnd, _):
        handles.append(hwnd)
        return True

    if not enum(visit, 0):
        raise RuntimeError("Cannot enumerate desktop windows")
    for hwnd in handles:
        if not visible(hwnd):
            continue
        title, pid, bounds = c.create_unicode_buffer(1024), w.DWORD(), w.RECT()
        if not text(hwnd, title, len(title)) or not rect(hwnd, c.byref(bounds)):
            continue
        if not pid_for(hwnd, c.byref(pid)):
            continue
        if pid.value not in names:
            names[pid.value] = process_name(pid.value)
        result.append(dict(hwnd=f"{hwnd:X}", pid=pid.value, processName=names[pid.value],
                           minimized=bool(minimized(hwnd)), foreground=hwnd == active,
                           title=title.value,
                           rect=f"({bounds.left},{bounds.top})-({bounds.right},{bounds.bottom})"))
    return result


if __name__ == "__main__":
    user.SetProcessDPIAware()
    print(json.dumps(windows()))
