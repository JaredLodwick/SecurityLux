"use strict";

/**
 * Continuous recorder stall recovery.
 *
 * The failure these guard (2026-11-25): the door camera stalled for more
 * than DROPOUT_GRACE_MS at 02:11 and then recovered on its own, socket
 * still open. The recorder stopped on the stall - correctly - but its
 * only restart triggers were camera connect/disconnect events, which
 * never fired, so the timeline reel stayed dead for eleven hours behind
 * a healthy camera. A stall-stop must schedule its own re-check, the
 * re-check must stay gated on the camera actually being available, and
 * a restart against a still-stalled camera must not write fabricated
 * (repeated stale) frames.
 *
 * The 2026-11-26 hardening adds: a dropout grace long enough to ride
 * through the camera's routine 10-40s WiFi micro-wedges without stopping
 * at all, and a watchdog that restarts a recorder found stopped with no
 * restart pending while its camera is connected and producing frames.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
    ContinuousRecorder, DROPOUT_GRACE_MS, WATCHDOG_STOPPED_MS
} = require("../src/continuous");

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

function makeSettings() {
    const values = {
        "continuous.enabled": true,
        "continuous.fps": 8,
        "continuous.crf": 32,
        "continuous.segmentMinutes": 5
    };
    return { get: (key) => values[key] };
}

function makeCam() {
    return {
        id: "Door",
        connected: true,
        desiredState: "on",
        lastJpeg: Buffer.from("a-jpeg-frame"),
        frameSeq: 1,
        lastJpegAt: Date.now()
    };
}

/** A recorder wired to a fake ffmpeg (a script that eats stdin) in a tmp dir. */
function makeRecorder(t, logger) {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "lux-fakebin-"));
    const ffmpegPath = path.join(binDir, "ffmpeg");
    fs.writeFileSync(ffmpegPath, "#!/bin/sh\nexec cat > /dev/null\n");
    fs.chmodSync(ffmpegPath, 0o755);
    const clipsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lux-clips-"));

    const oldPath = process.env.PATH;
    process.env.PATH = `${binDir}:${oldPath}`;
    t.after(() => { process.env.PATH = oldPath; });

    const cam = makeCam();
    const recorder = new ContinuousRecorder({
        cam,
        settings: makeSettings(),
        store: null,
        clipsRoot,
        logger: logger || silentLog
    });
    t.after(async () => {
        if (recorder._restartTimer) {
            clearTimeout(recorder._restartTimer);
            recorder._restartTimer = null;
        }
        if (recorder._watchdogTimer) {
            clearInterval(recorder._watchdogTimer);
            recorder._watchdogTimer = null;
        }
        await recorder.stop("test cleanup").catch(() => {});
    });
    return { recorder, cam };
}

async function until(fn, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fn()) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return fn();
}

/** Fire a pending restart timer the way the timer itself would. */
function fireRestart(recorder) {
    assert.ok(recorder._restartTimer, "expected a restart to be scheduled");
    clearTimeout(recorder._restartTimer);
    recorder._restartTimer = null;
    recorder.sync();
}

test("a stall-stop schedules its own recovery, and sync resumes when frames return", async (t) => {
    const { recorder, cam } = makeRecorder(t);
    recorder.start();
    assert.equal(recorder.running, true);

    // The camera stops sending (frameSeq frozen) past the grace period.
    recorder.lastRealFrameAt = Date.now() - DROPOUT_GRACE_MS - 5000;
    recorder._pump();

    assert.equal(await until(() => !recorder.running), true, "stall should stop the recorder");
    assert.equal(
        await until(() => recorder._restartTimer !== null), true,
        "stall-stop must schedule a restart check - nothing else ever will"
    );

    // The camera recovers behind its still-open socket: fresh frame.
    cam.lastJpeg = Buffer.from("a-fresh-frame");
    cam.frameSeq = 2;
    cam.lastJpegAt = Date.now();

    fireRestart(recorder);
    assert.equal(recorder.running, true, "recorder should resume once frames are back");
});

test("the recovery stays gated: no restart while the camera is gone", async (t) => {
    const { recorder, cam } = makeRecorder(t);
    recorder.start();
    recorder.lastRealFrameAt = Date.now() - DROPOUT_GRACE_MS - 5000;
    recorder._pump();
    assert.equal(await until(() => recorder._restartTimer !== null), true);

    cam.connected = false;
    fireRestart(recorder);
    assert.equal(recorder.running, false, "sync must not resurrect a disconnected camera's reel");
});

test("a restart against a still-stalled camera writes no fabricated frames", async (t) => {
    const { recorder, cam } = makeRecorder(t);
    // The camera's last frame is a minute old and no new one is coming.
    cam.lastJpegAt = Date.now() - 60_000;
    recorder.start();
    assert.equal(
        recorder.lastRealFrameAt, cam.lastJpegAt,
        "start must seed frame age from the camera's true last-frame time"
    );

    recorder._pump();
    assert.equal(await until(() => !recorder.running), true, "stale camera should stall-stop at once");
    assert.equal(recorder.framesWritten, 0, "no repeated stale frames may be written");
});

test("a dropout inside the grace is ridden through with repeated frames", async (t) => {
    const { recorder } = makeRecorder(t);
    recorder.start();
    assert.equal(recorder.running, true);

    // 20 seconds of silence: a routine WiFi micro-wedge at the camera's
    // 1 fps idle rate, well inside the 45s grace. The pump must repeat the
    // last frame and keep the segment alive rather than stall-stopping.
    recorder.lastRealFrameAt = Date.now() - 20_000;
    recorder._pump();
    assert.equal(recorder.running, true, "a sub-grace dropout must not end the segment");
    assert.ok(recorder.framesWritten > 0, "the pump should repeat the last frame through the gap");

    // Past the grace the same silence is a real dropout and still stops.
    recorder.lastRealFrameAt = Date.now() - DROPOUT_GRACE_MS - 5000;
    recorder._pump();
    assert.equal(await until(() => !recorder.running), true, "a post-grace dropout must stall-stop");
});

test("the watchdog restarts a recorder stopped with no restart pending", async (t) => {
    const warnings = [];
    const log = { info() {}, error() {}, debug() {}, warn: (m) => warnings.push(m) };
    const { recorder, cam } = makeRecorder(t, log);
    recorder.start();
    assert.equal(recorder.running, true);

    // A stop that scheduled no recovery (the residue the watchdog exists
    // for): direct stop, no restart timer.
    await recorder.stop("unexplained stop");
    assert.equal(recorder.running, false);
    assert.equal(recorder._restartTimer, null);

    // Stopped only briefly: the watchdog must leave it alone.
    recorder._watchdog();
    assert.equal(recorder.running, false, "watchdog must not fire before the stopped threshold");

    // Stopped past the threshold, camera connected and frames fresh: fire.
    recorder._stoppedSince = Date.now() - WATCHDOG_STOPPED_MS - 5000;
    cam.lastJpegAt = Date.now();
    recorder._watchdog();
    assert.equal(recorder.running, true, "watchdog should restart the reel");
    assert.ok(
        warnings.some((m) => m.includes("watchdog")),
        "the watchdog restart must be logged distinctly"
    );
});

test("the watchdog stays out of the way of the normal recovery paths", async (t) => {
    const { recorder, cam } = makeRecorder(t);
    recorder.start();

    // Stall-stop: a restart is already pending, however old the stop is.
    recorder.lastRealFrameAt = Date.now() - DROPOUT_GRACE_MS - 5000;
    recorder._pump();
    assert.equal(await until(() => recorder._restartTimer !== null), true);
    recorder._stoppedSince = Date.now() - WATCHDOG_STOPPED_MS - 5000;
    cam.lastJpegAt = Date.now();
    recorder._watchdog();
    assert.equal(recorder.running, false, "watchdog must not pre-empt a pending restart");

    // Camera gone: not the watchdog's business.
    clearTimeout(recorder._restartTimer);
    recorder._restartTimer = null;
    cam.connected = false;
    recorder._watchdog();
    assert.equal(recorder.running, false, "watchdog must not restart for a disconnected camera");

    // Camera connected but its frames are stale: the stall path owns it.
    cam.connected = true;
    cam.lastJpegAt = Date.now() - DROPOUT_GRACE_MS - 60_000;
    recorder._watchdog();
    assert.equal(recorder.running, false, "watchdog must not spawn ffmpeg against a stalled camera");
});
