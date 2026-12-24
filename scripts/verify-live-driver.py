"""Deterministic races through the Python driver using the offline fixture."""
import asyncio
import base64
import importlib.util
import json
from pathlib import Path
import sys
from threading import Event
from types import SimpleNamespace as NS

spec = importlib.util.spec_from_file_location("live_fixture", Path(__file__).with_name("live-fixture.py"))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


class Clock:
    now = 100.0

    def monotonic(self):
        return self.now

    time = monotonic

    def sleep(self, seconds):
        self.now += seconds

    async def async_sleep(self, seconds):
        self.sleep(seconds)
        await asyncio.sleep(0)


def marker(value):
    return json.loads(base64.b64decode(value["jpeg"]))[2:]


async def scenario(path, test):
    scope = fixture.load_driver(path)
    driver = scope["DRIVER"]
    driver.session = driver.hub.session
    clock = Clock()
    scope["time"] = clock
    scope["asyncio"] = NS(**{**vars(asyncio), "sleep": clock.async_sleep})
    fixture.counts.update(dict.fromkeys(fixture.counts, 0))
    fixture.clock = clock
    for display in fixture.displays:
        display.width_pt = 120
    fixture.on_grab = fixture.on_post = None
    fixture.block_target = fixture.escape = False
    await driver.refresh()

    async def act(lines):
        values = []
        for line in lines:
            try:
                await asyncio.get_running_loop().run_in_executor(driver.input_worker, driver.inject, line)
                values.append("(ok)")
            except Exception as exc:
                driver.accept_input = False
                values.append(str(exc))
        return values

    driver.session.act = act
    handle = scope["handle"]
    try:
        await test(scope, driver, clock, handle)
    finally:
        driver.running = False
        driver.input_worker.shutdown(wait=True)
        scope["SCREEN"].worker.shutdown(wait=True)


async def default_feedback(_, driver, clock, handle):
    old = await handle("observe", image=True)
    result = await handle("act", lines=["click 5 5"], expectedMode="drive")
    assert result["ok"] and result["frameSeq"] == old["seq"] and fixture.counts["grabs"] == 1
    used = await handle("observe", image=True)
    assert used["seq"] > old["seq"], "default feedback returned old seq"
    assert marker(used) == [used["seq"], 2, 0]
    assert (await handle("observe"))["jpegLength"] == len(used["jpeg"])


async def unchanged_pixels(scope, driver, clock, handle):
    # Reuse and mutate the same backend buffer to detect aliasing. The fake
    # JPEG contains every source byte, including the last pixel.
    raw = bytearray(120 * 90 * 4)
    grabs = []

    def grab(box):
        grabs.append((box['left'], clock.now))
        return NS(size=(120, 90), raw=raw, bgra=bytes(raw))

    async def select(index):
        clock.sleep(0.01)  # Advance beyond the prior grab, including scenario setup.
        return await handle("select", index=index)

    scope["SCREEN"].sct = NS(grab=grab)
    encodes = fixture.counts["encodes"]
    first = await select(1)
    result = await handle("act", lines=["click 5 5"], expectedMode="drive", settleMs=60, returnFrame=True)
    assert result["ok"] and result["frameSeq"] > first["seq"] and result["jpeg"] == first["jpeg"]
    assert result["coordinateContext"] == first["coordinateContext"]
    assert len(grabs) == 2 and grabs[-1][1] >= grabs[0][1] + 0.06 and driver.frame.started == grabs[-1][1]
    assert fixture.counts["encodes"] == encodes + 1
    raw[-2] = 1
    changed = await select(1)
    assert changed["jpeg"] != first["jpeg"] and fixture.counts["encodes"] == encodes + 2
    switched = await select(2)
    assert switched["geometry"]["display"] == "2" and switched["coordinateContext"] != first["coordinateContext"]
    assert fixture.counts["encodes"] == encodes + 3 and grabs[-1][0] == 120
    scope["MAX_CACHED_RAW"] = len(raw) - 1
    for _ in range(2):
        await select(2)
    assert fixture.counts["encodes"] == encodes + 5 and scope["SCREEN"].last_encoded is None


async def visual_effect(scope, driver, clock, handle):
    args = dict(lines=['click 5 5'], expectedMode='drive', verifyEffect='visual-change', returnFrame=True)
    raw = bytearray(16)
    scope['SCREEN'].sct = NS(grab=lambda _: NS(size=(120, 90), raw=raw))
    clock.sleep(0.01)
    start = clock.now
    same = await handle('act', **args, settleMs=100, effectTimeoutMs=400)
    assert same['ok'] and same['verifyBeforeRetry'] and same['effect']['status'] == 'unchanged', same
    assert same['frameSeq'] == same['effect']['afterSeq'] > same['effect']['beforeSeq']
    assert clock.now >= start + 0.5 and driver.frame.started >= start + 0.5
    fixture.on_post = lambda ev: raw.__setitem__(1, 255)
    start = clock.now
    changed = await handle('act', **args, settleMs=50, effectTimeoutMs=800)
    assert changed['effect']['status'] == 'changed' and changed['ok']
    assert start + 0.05 <= driver.frame.started < start + 0.8
    assert changed['frameSeq'] == changed['effect']['afterSeq'] and changed['jpeg'] != same['jpeg']
    assert fixture.counts['posts'] == 4
    simulated = await handle('act', **args, mode='dry-run')
    assert simulated['effect']['status'] == 'unchecked' and fixture.counts['posts'] == 4
    for extra in ({'effectRegion': dict(x=119, y=0, width=2, height=1)}, {'effectTimeoutMs': 0},
                  {'effectTimeoutMs': True}, {'effectTimeoutMs': 3001}):
        await rejected(handle('act', **{**args, 'expectedMode': 'dry-run', 'mode': 'drive', **extra}), 'effect')
        assert driver.session.mode == 'dry-run' and fixture.counts['posts'] == 4


async def failed_effect(scope, driver, clock, handle):
    def mutate(ev):
        fixture.displays[0].width_pt = 121
    fixture.on_post = mutate
    result = await handle('act', lines=['click 5 5'], expectedMode='drive', verifyEffect='visual-change')
    assert not result['ok'] and result['effect']['status'] == 'unchecked' and result['completed'] == 1
    assert result['reason'] == 'feedback_unavailable' and result['verifyBeforeRetry']
    assert fixture.counts['posts'] == 2


async def skipped_release(scope, driver, clock, handle):
    driver.posted.keys.append('unmapped')
    scope['release_all'] = lambda pending: []
    assert not driver.release() and not driver.running and driver.release_failed


async def inflight_and_settle(scope, driver, clock, handle):
    entered, finish = Event(), Event()
    started = []

    def screen():
        started.append(clock.now)
        if len(started) == 1:
            entered.set()
            assert finish.wait(2)

    fixture.on_grab = screen
    clock.sleep(0.3)
    # The feeder's 250 ms refresh policy is tighter than the action's mapping age.
    async def feed():
        if hasattr(driver, "frame"):
            return await driver.refresh(max_age=0.25)
        return await driver.refresh()
    pending = asyncio.create_task(feed())
    assert await asyncio.to_thread(entered.wait, 2)
    try:
        a = await handle("act", lines=["click 5 5"], expectedMode="drive")
        assert a["ok"]
        ended = clock.now
        clock.sleep(0.05)
    finally:
        finish.set()
        await pending
    after = await handle("observe", image=True)
    assert started[0] < ended < clock.now, "fixture did not overlap capture and input"
    assert marker(after)[1] == 2, "capture that started before input was reused"
    assert len(started) == 2, "compatible refreshed frame was captured twice"
    # Use drive so the fixture delivers the explicit wait to the input backend.
    at = clock.now
    result = await handle("act", lines=["click 6 6", "wait 40", "click 9 9"], expectedMode="drive",
                          settleMs=60, returnFrame=True)
    assert result["ok"] and result["completed"] == 3, result
    assert started[-2] >= at + 0.04 and started[-1] >= started[-2] + 0.06, (started, at)
    assert marker(result)[1:] == [6, 0], marker(result)
    assert marker(result)[0] == fixture.counts["grabs"], (marker(result), fixture.counts)
    assert result["geometry"]["frameWidth"] == 120


async def partial_feedback(_, driver, clock, handle):
    def backend(event):
        if event.kind == "mouse_down" and fixture.counts["posts"] == 2:
            raise RuntimeError("fixture partially executed")

    fixture.on_post = backend
    old = (await handle("observe", image=True))["seq"]
    result = await handle("act", lines=["click 5 5", "click 7 7"], expectedMode="drive",
                          settleMs=100, returnFrame=True)
    assert not result["ok"] and result["completed"] == 1 and result["failedLine"] == 2
    assert result["frameSeq"] > old and marker(result) == [result["frameSeq"], 3, 0], "no post-failure image"
    assert driver.frame.started >= 100.1


async def paired_feedback(_, driver, clock, handle):
    call = driver.session.call
    raced = []

    async def observe_then_publish(op, **kwargs):
        state = await call(op, **kwargs)
        if op == "observe":
            clock.sleep(1)
            fixture.displays[0].width_pt += 1
            await driver.refresh()
            raced.append((state["seq"], driver.frame.frame.seq))
        return state

    driver.session.call = observe_then_publish
    result = await handle("act", lines=["click 5 5"], expectedMode="drive", returnFrame=True)
    assert len(raced) == 1 and raced[0][1] > raced[0][0], "observe race was not injected through returnFrame"
    if result["ok"]:
        size = json.loads(base64.b64decode(result["jpeg"]))[:2]
        assert marker(result)[0] == result["frameSeq"] and size == [
            result["geometry"]["frameWidth"], result["geometry"]["frameHeight"]]
    else:
        assert result["reason"] == "feedback_unavailable" and "jpeg" not in result
        assert result["completed"] == 1 and result["verifyBeforeRetry"]
    print(f"  returnFrame observe seq {raced[0][0]} -> {raced[0][1]}, ok={result['ok']}")


async def act_timeout(_, driver, clock, handle):
    async def timeout(_lines):
        raise TimeoutError()

    driver.session.act = timeout
    result = await handle("act", lines=["click 5 5"], expectedMode="drive", returnFrame=True)
    assert result.get("outcomeUnknown") and result["verifyBeforeRetry"] and "jpeg" not in result, "timeout was not marked unknown"
    assert not driver.running and not driver.accept_input


async def contexts(scope, driver, clock, handle):
    first = await handle("observe", image=True)
    assert "coordinateContext" in first, "frame has no coordinate context"
    ctx = first["coordinateContext"]
    assert (await handle("displays"))["coordinateContext"] == ctx
    clock.sleep(1)
    assert (await handle("observe"))["coordinateContext"] == ctx
    same = await handle("select", index=1)
    assert same["coordinateContext"] == ctx and same["seq"] > first["seq"]
    b = await handle("select", index=2)
    a = await handle("select", index=1)
    assert b["geometry"]["display"] == "2" and a["geometry"]["display"] == "1"
    assert a["coordinateContext"] != ctx and marker(b)[2] == 120 and marker(a)[2] == 0
    for stale in (ctx, b["coordinateContext"], "another-session:0", a["coordinateContext"]):
        if stale == a["coordinateContext"]:
            fixture.displays[0].width_pt += 1
        try:
            await handle("act", lines=["click 5 5"], expectedMode="drive", coordinateContext=stale)
        except ValueError as exc:
            assert "stale_coordinate_context" in str(exc)
        else:
            raise AssertionError("stale coordinate context was accepted")
        assert fixture.counts["posts"] == 0
    assert (await handle("act", lines=["click 5 5"], expectedMode="drive"))["ok"]


async def guards(_, driver, clock, handle):
    fixture.block_target = True
    result = await handle("act", lines=["click 5 5"], expectedMode="drive")
    assert result["reason"] == "target_changed" and fixture.counts["posts"] == 0
    fixture.block_target, fixture.escape = False, True
    result = await handle("act", lines=["click 5 5"], expectedMode="drive")
    assert result["reason"] == "user_interrupted" and fixture.counts["posts"] == 0
    fixture.escape = False
    assert (await handle("act", lines=["click 5 5"], expectedMode="drive"))["ok"]


async def release_failure(_, driver, clock, handle):
    def backend(event):
        if event.kind in ("mouse_up", "key_up"):
            raise RuntimeError("fixture release failure")

    fixture.on_post = backend
    result = await handle("act", lines=["hold ctrl", "release ctrl"], expectedMode="drive")
    assert result.get("outcomeUnknown") and result["reason"] == "input_release_failed", "release exception was swallowed"
    assert not driver.running and not driver.release()


async def feedback_and_media(_, driver, clock, handle):
    old = (await handle("observe", image=True))["seq"]
    clock.sleep(1)
    results = await asyncio.gather(*(handle("observe", image=True) for _ in range(5)))
    assert {value["seq"] for value in results} == {old + 1}, "overlapping observes did not share one capture"
    assert all(marker(value)[0] == value["seq"] for value in results)
    assert fixture.counts["grabs"] == 2
    observed = fixture.counts["observes"]
    freshness = fixture.counts["freshness"]
    await handle("capture")
    await handle("record")
    assert fixture.counts["observes"] == observed + 2, "capture/record bypassed the SDK observe contract"
    assert fixture.counts["freshness"] == freshness + 2
    assert not fixture.counts["conversions"]


async def sdk_observe_refusal(_, driver, clock, handle):
    call = driver.session.call

    async def refuse(op, **kwargs):
        if op == "observe":
            raise RuntimeError("fixture SDK observe refused")
        return await call(op, **kwargs)

    driver.session.call = refuse
    for operation in ("capture", "record"):
        await rejected(handle(operation), "fixture SDK observe refused")
    assert not driver.media.captures and not driver.media.recordings
    result = await handle("act", lines=["click 5 5"], expectedMode="drive", returnFrame=True)
    assert not result["ok"] and result["reason"] == "feedback_unavailable"
    assert result["completed"] == 1 and result["verifyBeforeRetry"] and "jpeg" not in result


async def rejected(awaitable, message):
    try:
        await awaitable
    except Exception as exc:
        assert message in str(exc), repr(exc)
    else:
        raise AssertionError(f"expected failure: {message}")


async def switch_failure(scope, driver, clock, handle, fault):
    screen = scope["SCREEN"]
    first = await handle("observe", image=True)
    call = driver.session.call
    injected = []

    async def observe_fault(op, **kwargs):
        state = await call(op, **kwargs)
        if op == "observe" and screen.current == 1 and not injected:
            injected.append((state["seq"], driver.frame.context))
            assert marker(state)[2] == 120, "B first frame was not published"
            if fault == "exception":
                raise RuntimeError("fixture B observe exception")
            clock.sleep(1)
            await driver.refresh()
            assert driver.frame.frame.seq > state["seq"]
        return state

    driver.session.call = observe_fault
    await rejected(handle("select", index=2), "fixture B observe exception" if fault == "exception" else "frame changed")
    assert len(injected) == 1
    displays = await handle("displays")
    assert displays["selected"] == 1, f"{fault}: failed select left the screen on B"
    assert displays["coordinateContext"] not in (first["coordinateContext"], injected[0][1])
    restored = await handle("observe", image=True)
    assert restored["seq"] > injected[0][0] and marker(restored) == [restored["seq"], 0, 0]
    assert (await handle("capture"))["geometry"] == restored["geometry"]
    assert (await handle("record"))["state"] == "recording"
    assert driver.media.recordings == [restored["geometry"]]
    await rejected(handle("select", index=2), "stop recording")
    assert (await handle("recordStop"))["state"] == "encoding"
    await rejected(handle("select", index=2), "stop recording")
    mappings = []
    scope["check_target"] = lambda _pid, _cmd, mapping, _hwnd: mappings.append(mapping.origin_x)
    assert (await handle("act", lines=["click 5 5"], expectedMode="drive"))["ok"]
    assert mappings and set(mappings) == {0}, mappings
    await rejected(handle("act", lines=["click 5 5"], expectedMode="drive", coordinateContext=injected[0][1]),
                   "stale_coordinate_context")
    print(f"  {fault}: B seq {injected[0][0]}, restored A seq {restored['seq']} with A-only media and input")


async def switch_observe_exception(scope, driver, clock, handle):
    await switch_failure(scope, driver, clock, handle, "exception")


async def switch_observe_race(scope, driver, clock, handle):
    await switch_failure(scope, driver, clock, handle, "sequence")


async def waiting_before_switch(scope, driver, clock, handle, *, fail, phase):
    entered, resume = asyncio.Event(), asyncio.Event()
    waiters = set()
    ops = ("observe", "capture", "record")

    async def pause():
        task = asyncio.current_task()
        if task in pending:
            waiters.add(task)
            if len(waiters) == len(ops):
                entered.set()
            await resume.wait()

    next_frame = scope["next_frame"]
    call = driver.session.call
    async def next_with_pause(**kwargs):
        if phase == "refresh":
            await pause()
        return await next_frame(**kwargs)

    async def call_with_pause(op, **kwargs):
        if op == "observe":
            if phase == "sdk":
                await pause()
            if fail and asyncio.current_task() not in pending and scope["SCREEN"].current == 1:
                raise RuntimeError("fixture B observe exception")
        return await call(op, **kwargs)

    scope["next_frame"] = next_with_pause
    driver.session.call = call_with_pause
    pending = [asyncio.create_task(handle(op, image=True) if op == "observe" else handle(op)) for op in ops]
    try:
        await asyncio.wait_for(entered.wait(), 2)
        if fail:
            await rejected(handle("select", index=2), "fixture B observe exception")
        else:
            selected = await handle("select", index=2)
            size = json.loads(base64.b64decode(selected["jpeg"]))[:2]
            geometry = selected["geometry"]
            assert geometry["display"] == "2" and marker(selected) == [selected["seq"], 0, 120]
            assert size == [geometry["frameWidth"], geometry["frameHeight"]]
            assert (await handle("displays"))["coordinateContext"] == selected["coordinateContext"]
    finally:
        resume.set()
        results = await asyncio.gather(*pending, return_exceptions=True)
    escaped = [op for op, result in zip(ops, results) if not isinstance(result, ValueError)]
    assert not escaped, f"{phase}: requests waiting before select escaped: {', '.join(escaped)}"
    assert not driver.media.captures and not driver.media.recordings
    print(f"  {phase}, select {'failed' if fail else 'succeeded'}: rejected all three pending requests")


async def waiting_during_failed_switch(scope, driver, clock, handle):
    for phase in ("refresh", "sdk"):
        await waiting_before_switch(scope, driver, clock, handle, fail=True, phase=phase)


async def waiting_during_successful_switch(scope, driver, clock, handle):
    await waiting_before_switch(scope, driver, clock, handle, fail=False, phase="refresh")
    await handle("select", index=1)
    await waiting_before_switch(scope, driver, clock, handle, fail=False, phase="sdk")


async def switch_restore_unconfirmed(scope, driver, clock, handle):
    call = driver.session.call
    replies = []
    scope["send_reply"] = lambda **reply: replies.append(reply)

    def fail_grab():
        raise RuntimeError("fixture A restore grab failed")

    async def fail_observe(op, **kwargs):
        if op == "observe" and scope["SCREEN"].current == 1:
            fixture.on_grab = fail_grab
            raise RuntimeError("fixture B observe exception")
        return await call(op, **kwargs)

    driver.session.call = fail_observe
    await scope["control"](b'{"id":1,"op":"select","index":2}')
    assert replies[-1].get("outcomeUnknown"), f"restore failed without unknown status: {replies[-1]}"
    assert not driver.running and not driver.accept_input
    await scope["control"](b'{"id":2,"op":"act","lines":["click 5 5"],"expectedMode":"drive"}')
    assert "error" in replies[-1] and fixture.counts["act_calls"] == fixture.counts["posts"] == 0
    print(f"  restore failure isolated session: {replies[0]['error']}")


async def key_pairs(_, driver, clock, handle):
    await handle("set_mode", mode="dry-run")
    for lines, error in (
        (["click 5 5", "release ctrl"], "release without hold"),
        (["hold ctrl", "release ctrl", "release ctrl"], "release without hold"),
        (["hold ctrl", "hold ctrl", "release ctrl"], "duplicate hold"),
        (["hold ctrl", "release all", "release ctrl"], "release without hold"),
    ):
        await rejected(handle("act", lines=lines, expectedMode="dry-run", mode="drive"), error)
        assert driver.session.mode == "dry-run" and driver.session.mode_changes == 1
        assert fixture.counts["act_calls"] == fixture.counts["posts"] == 0
    events = []
    fixture.on_post = lambda event: events.append((event.kind, event.key))
    for lines in (["hold ctrl", "wait 40", "release ctrl"],
                  ["hold ctrl", "hold shift", "release all", "release all"]):
        before = fixture.counts["act_calls"]
        result = await handle("act", lines=lines, expectedMode=driver.session.mode, mode="drive")
        assert result["ok"] and result["completed"] == len(lines)
        assert fixture.counts["act_calls"] == before + 1 and not driver.posted.keys
    assert events == [("key_down", "ctrl"), ("key_up", "ctrl"),
                      ("key_down", "ctrl"), ("key_down", "shift"), ("key_up", "ctrl"), ("key_up", "shift")]
    print("  four invalid batches: 0 deliveries, 0 posts, mode stayed dry-run")


async def mode_outcome(scope, driver, clock, handle, fault):
    await handle("set_mode", mode="dry-run")
    replies = []
    scope["send_reply"] = lambda **reply: replies.append(reply)
    call = driver.session.call

    async def fail_mode(op, **kwargs):
        if op == "set_mode":
            await call(op, **kwargs)
            if fault == "exception":
                raise RuntimeError("fixture SDK details")
            return None
        if op == "observe" and fault == "missing":
            return None
        return await call(op, **kwargs)

    driver.session.call = fail_mode
    await scope["control"](b'{"id":1,"op":"act","lines":["click 5 5"],"expectedMode":"dry-run","mode":"drive"}')
    assert driver.session.mode == "drive", "mode fault did not occur after the SDK switched"
    assert replies[-1].get("outcomeUnknown"), f"{fault}: mode was reported confirmed: {replies[-1]}"
    assert "fixture SDK details" not in replies[-1]["error"]
    assert not driver.running and not driver.accept_input
    await scope["control"](b'{"id":2,"op":"act","lines":["click 5 5"],"expectedMode":"drive"}')
    assert "error" in replies[-1] and fixture.counts["act_calls"] == fixture.counts["posts"] == 0
    print(f"  {fault}: transition isolated with no input")


async def mode_exception(scope, driver, clock, handle):
    await mode_outcome(scope, driver, clock, handle, "exception")


async def mode_missing(scope, driver, clock, handle):
    await mode_outcome(scope, driver, clock, handle, "missing")


async def repeated_mode(scope, driver, clock, handle):
    for mode in ("drive", "dry-run"):
        if mode != driver.session.mode:
            await handle("set_mode", mode=mode)
        before = fixture.counts.copy()
        assert await handle("set_mode", mode=mode) == {"mode": mode}
        assert fixture.counts["modes"] == before["modes"]
        assert fixture.counts["observes"] == before["observes"] + 1
        assert fixture.counts["base64"] == before["base64"] + 1
        assert fixture.counts["posts"] == 0

    async def invalid_observation(op, **args):
        assert op == "observe"
        return {"mode": "drive"}

    replies = []
    scope["send_reply"] = lambda **reply: replies.append(reply)
    driver.session.call = invalid_observation
    await scope["control"](b'{"id":1,"op":"set_mode","mode":"dry-run"}')
    assert replies[-1].get("outcomeUnknown") and not driver.running and not driver.accept_input
    await scope["control"](b'{"id":2,"op":"act","lines":["click 5 5"],"expectedMode":"dry-run"}')
    assert "error" in replies[-1] and fixture.counts["act_calls"] == fixture.counts["posts"] == 0


async def main():
    path = Path(sys.argv[1]).resolve()
    for test in (default_feedback, unchanged_pixels, visual_effect, failed_effect, skipped_release,
                 inflight_and_settle, partial_feedback, paired_feedback, contexts, guards,
                 release_failure, act_timeout, feedback_and_media, sdk_observe_refusal, switch_observe_exception, switch_observe_race,
                 waiting_during_failed_switch, waiting_during_successful_switch, switch_restore_unconfirmed,
                 key_pairs, mode_exception, mode_missing, repeated_mode):
        try:
            await scenario(path, test)
        except Exception as exc:
            print(f"FAIL {test.__name__}: {type(exc).__name__}: {exc}")
            failures.append(test.__name__)
        else:
            print(f"PASS {test.__name__}")


failures = []
asyncio.run(main())
sys.exit(bool(failures))
