"use strict";

/**
 * Unit tests for hub/src/door-state.js.
 *
 *   cd hub && node --test tests/door-state.test.js
 *
 * The signal and the state machine are pure, so they are tested directly.
 * The watcher is tested the way session.test.js tests the SessionManager:
 * an in-memory store stub, a recorder stub, an injected clock, and an
 * injected decoder that turns a test "frame" (a prebuilt grayscale grid)
 * into the sample the watcher would have computed from a real JPEG.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    DoorWatcher, DoorTracker, buildMask, relativeBrightness, GRID_W, GRID_H
} = require("../src/door-state");
const { rectZone } = require("../src/zones");
const { SCHEMA } = require("../src/settings");
const { describeDoorOpen } = require("../src/describe");

const THRESHOLDS = { openThreshold: 60, closeThreshold: 45, sustainMs: 2000 };

// A door zone over the left-centre of the frame, roughly the real Trash
// room zone's proportions.
const DOOR = { id: 6, ...rectZone("Trash room", "door", 0.2, 0.45, 0.38, 0.87) };

/** A uniform grid with the door zone's cells set to `zoneLuma`. */
function gridWith(zoneLuma, restLuma = 60) {
    const { mask } = buildMask(DOOR.points);
    const grid = new Uint8Array(GRID_W * GRID_H).fill(restLuma);
    for (let i = 0; i < grid.length; i += 1) {
        if (mask[i]) grid[i] = zoneLuma;
    }
    return grid;
}

// ======================================================================
//  Signal
// ======================================================================

test("mask rasterises the zone polygon onto the grid", () => {
    const { mask, count } = buildMask(DOOR.points);
    assert.equal(mask.length, GRID_W * GRID_H);
    // 0.18 x 0.42 of the frame is ~7.6% of 3072 cells.
    assert.ok(count > 180 && count < 280, `expected ~230 cells, got ${count}`);
    const centre = Math.floor(0.66 * GRID_H) * GRID_W + Math.floor(0.29 * GRID_W);
    assert.equal(mask[centre], 1, "zone centre is inside");
    assert.equal(mask[0], 0, "frame corner is outside");
});

test("relative brightness is zero for a uniform frame", () => {
    const { mask } = buildMask(DOOR.points);
    const grid = new Uint8Array(GRID_W * GRID_H).fill(120);
    const sig = relativeBrightness(grid, mask, mask);
    assert.equal(sig.value, 0);
    assert.equal(sig.zoneMean, 120);
    assert.equal(sig.restMean, 120);
});

test("relative brightness measures the zone against the rest", () => {
    const { mask } = buildMask(DOOR.points);
    const sig = relativeBrightness(gridWith(195, 83), mask, mask);
    assert.ok(Math.abs(sig.value - 112) < 1, `expected ~112, got ${sig.value}`);
});

test("the reference excludes every door zone, not just this one", () => {
    // Two door zones; zone A's reference must not include zone B's cells,
    // or B opening would drag A's baseline with it.
    const a = buildMask(rectZone("A", "door", 0, 0, 0.25, 1).points);
    const b = buildMask(rectZone("B", "door", 0.75, 0, 1, 1).points);
    const union = new Uint8Array(GRID_W * GRID_H);
    const grid = new Uint8Array(GRID_W * GRID_H).fill(50);
    for (let i = 0; i < grid.length; i += 1) {
        if (a.mask[i]) grid[i] = 50;
        if (b.mask[i]) { grid[i] = 250; union[i] = 1; }
        if (a.mask[i]) union[i] = 1;
    }
    const sig = relativeBrightness(grid, a.mask, union);
    assert.equal(sig.value, 0, "B's brightness must not leak into A's reading");
});

// ======================================================================
//  State machine
// ======================================================================

function feed(tracker, values, startAt = 0, stepMs = 500) {
    const flips = [];
    values.forEach((v, i) => {
        const flip = tracker.observe(v, startAt + i * stepMs, THRESHOLDS);
        if (flip) flips.push(flip);
    });
    return flips;
}

test("baseline is learned silently, whichever state the door starts in", () => {
    const closed = new DoorTracker();
    assert.deepEqual(feed(closed, [10, 12, 9, 11, 10]), []);
    assert.equal(closed.state, "closed");

    const open = new DoorTracker();
    assert.deepEqual(feed(open, [110, 108, 112, 109, 111]), []);
    assert.equal(open.state, "open");
});

test("an open flip fires once, timestamped at the first crossing sample", () => {
    const tracker = new DoorTracker();
    feed(tracker, [10, 10, 10, 10, 10]);                    // baseline closed at t=0..2000
    const flips = feed(tracker, [115, 118, 112, 116, 114], 2500);
    assert.equal(flips.length, 1);
    assert.equal(flips[0].type, "opened");
    assert.equal(flips[0].atMs, 2500, "the flip is stamped when the light first spilled, not when the sustain expired");
    assert.equal(tracker.state, "open");
    // Staying open produces no further flips.
    assert.deepEqual(feed(tracker, [110, 112, 111], 5000), []);
});

test("a spike shorter than the sustain window does not flip", () => {
    const tracker = new DoorTracker();
    feed(tracker, [10, 10, 10, 10, 10]);
    // 1.5 s above threshold, then back down: a passerby, not a door.
    const flips = feed(tracker, [120, 118, 121, 15, 12], 2500);
    assert.deepEqual(flips, []);
    assert.equal(tracker.state, "closed");
});

test("a deadband sample restarts the candidacy", () => {
    const tracker = new DoorTracker();
    feed(tracker, [10, 10, 10, 10, 10]);
    // Above threshold, one deadband sample (50), then above again. The
    // second run must sustain on its own — total time above threshold
    // across the gap must not add up to a flip early.
    const flips = feed(tracker, [115, 117, 50, 116, 118, 114, 115, 113], 2500);
    assert.equal(flips.length, 1);
    assert.equal(flips[0].atMs, 4000, "the winning run starts after the deadband sample");
});

test("closing flips back, and a baseline-open door reports its close", () => {
    const tracker = new DoorTracker();
    feed(tracker, [110, 110, 110, 110, 110]);               // learned open at boot
    assert.equal(tracker.state, "open");
    const flips = feed(tracker, [20, 18, 22, 19, 21], 2500);
    assert.equal(flips.length, 1);
    assert.equal(flips[0].type, "closed");
    assert.equal(tracker.state, "closed");
});

test("hysteresis: hovering between the thresholds changes nothing", () => {
    const tracker = new DoorTracker();
    feed(tracker, [10, 10, 10, 10, 10]);
    assert.deepEqual(feed(tracker, [50, 55, 48, 58, 52, 50], 2500), []);
    assert.equal(tracker.state, "closed");
});

// ======================================================================
//  Description
// ======================================================================

test("door descriptions use the zone's own name", () => {
    assert.equal(describeDoorOpen({ zoneName: "Trash room" }), "The Trash room door opened.");
    assert.equal(describeDoorOpen({ zoneName: "Front door" }), "The Front door opened.");
    assert.equal(describeDoorOpen({ zoneName: "trash room door" }), "The trash room door opened.");
    assert.equal(describeDoorOpen({ zoneName: "" }), "The door opened.");
});

// ======================================================================
//  Watcher — sessions through a stub store/recorder
// ======================================================================

function makeStubStore() {
    const rows = new Map();
    let nextId = 1;
    return {
        rows,
        insertSession({ camId, type, startedAtMs, metadata }) {
            const id = nextId;
            nextId += 1;
            rows.set(id, { id, cam_id: camId, type, started_at_ms: startedAtMs, metadata });
            return id;
        },
        finalizeSession(args) {
            const row = rows.get(args.id);
            if (!row) return false;
            Object.assign(row, {
                ended_at_ms: args.endedAtMs,
                duration_ms: args.endedAtMs - row.started_at_ms,
                detection_count: args.detectionCount,
                max_confidence: args.maxConfidence,
                clip_path: args.clipPath,
                thumb_path: args.thumbPath,
                description: args.description,
                behavior: args.behavior,
                zones: args.zones,
                final_metadata: args.metadata
            });
            return true;
        },
        finalizeClipStats() { return true; },
        setThumb(id, thumbPath) {
            const row = rows.get(id);
            if (row) row.thumb_path = thumbPath;
        },
        deleteSession(id) { return rows.delete(id); },
        getEvent(id) { return rows.get(id) || null; }
    };
}

function makeSettings(overrides = {}) {
    return {
        get(key) {
            if (key in overrides) return overrides[key];
            if (!(key in SCHEMA)) throw new Error(`test settings stub: unknown key ${key}`);
            return SCHEMA[key].default;
        }
    };
}

class StubRecorder {
    constructor(cam, opts) {
        this.cam = cam;
        this.opts = opts;
        this.started = false;
        this.stopped = false;
        this.postRollBegan = false;
        this.absPath = `/tmp/${cam.id}-door-fake.mp4`;
        this.relPath = `${cam.id}/fake-door.mp4`;
        this.thumbRelPath = null;
    }
    start() { this.started = true; }
    async writeThumbnail() {
        this.thumbRelPath = `${this.cam.id}/fake-door.jpg`;
        return this.thumbRelPath;
    }
    async beginPostRoll() {
        this.postRollBegan = true;
        return this.stop();
    }
    async stop() {
        this.stopped = true;
        return {
            absPath: this.absPath, relPath: this.relPath,
            thumbRelPath: this.thumbRelPath,
            framesWritten: 90, preRollFrames: 30, bytes: 2048, exitCode: 0
        };
    }
}

const CLOSED_GRID = () => gridWith(50, 60);      // value ~ -10
const OPEN_GRID = () => gridWith(195, 83);       // value ~ +112

function setup({ settings = {}, zones = [DOOR], now = () => 0 } = {}) {
    const store = makeStubStore();
    const recorders = [];
    const finalized = [];
    const watcher = new DoorWatcher({
        store,
        settings: makeSettings(settings),
        clipsRoot: "/tmp/clips",
        recorderFactory: (cam, opts) => {
            const recorder = new StubRecorder(cam, opts);
            recorders.push(recorder);
            return recorder;
        },
        getCam: (camId) => ({ id: camId, frameBuffer: null }),
        getZones: () => zones,
        onEventFinalized: (event) => finalized.push(event),
        decode: async (grid) => grid,          // test "frames" are grids already
        logger: { info() {}, warn() {}, error() {} },
        now
    });
    watcher.attachCam({ id: "Door", connected: true, desiredState: "on", frameBuffer: null });
    return { store, recorders, finalized, watcher };
}

/** Feed `n` samples of `grid` at 500 ms spacing starting at `t0`. The
 *  default 7 samples span 3 s — just past the default sustain window. */
async function feedGrids(watcher, grid, t0, n = 7) {
    for (let i = 0; i < n; i += 1) {
        await watcher.sampleFrame("Door", grid, t0 + i * 500);
    }
}

test("watcher: baseline is silent, then an opening becomes a door event", async () => {
    const { store, recorders, finalized, watcher } = setup();

    await feedGrids(watcher, CLOSED_GRID(), 0);                 // learn closed
    assert.equal(store.rows.size, 0);
    assert.equal(recorders.length, 0);

    await feedGrids(watcher, OPEN_GRID(), 3500);                // door opens at 3500
    assert.equal(store.rows.size, 1);
    const row = [...store.rows.values()][0];
    assert.equal(row.type, "door");
    assert.equal(row.started_at_ms, 3500);
    assert.equal(recorders.length, 1);
    assert.equal(recorders[0].opts.eventType, "door");
    assert.equal(watcher.isOpen("Door", DOOR.id), true);

    await feedGrids(watcher, CLOSED_GRID(), 13_500);            // door closes at 13_500
    assert.equal(watcher.isOpen("Door", DOOR.id), false);
    assert.equal(row.ended_at_ms, 13_500);
    assert.equal(row.duration_ms, 10_000);
    assert.equal(row.description, "The Trash room door opened.");
    assert.equal(row.behavior, "opened");
    assert.equal(row.clip_path, "Door/fake-door.mp4");
    assert.equal(row.detection_count, 0);
    assert.equal(row.max_confidence, null);
    assert.deepEqual(row.zones, [{
        name: "Trash room", kind: "door", enteredAt: 3500, leftAt: 13_500
    }]);
    assert.equal(row.final_metadata.zoneName, "Trash room");
    assert.equal(finalized.length, 1, "the finalized webhook fires once");
});

test("watcher: a door already open at startup produces no event when it closes", async () => {
    const { store, watcher } = setup();
    await feedGrids(watcher, OPEN_GRID(), 0);                   // baseline: open
    await feedGrids(watcher, CLOSED_GRID(), 3500);              // it closes
    assert.equal(store.rows.size, 0, "we never saw it open, so there is nothing to log");
});

test("watcher: a brief bright spike is not an opening", async () => {
    const { store, recorders, watcher } = setup();
    await feedGrids(watcher, CLOSED_GRID(), 0);
    await feedGrids(watcher, OPEN_GRID(), 3500, 3);             // 1 s of bright
    await feedGrids(watcher, CLOSED_GRID(), 5000);
    assert.equal(store.rows.size, 0);
    assert.equal(recorders.length, 0);
});

test("watcher: an opening shorter than the minimum clip length is dropped", async () => {
    // Sustain is 3 s on both flips, so the shortest real event is ~3 s;
    // shrink the sustain and raise the minimum to exercise the drop path.
    const { store, watcher } = setup({
        settings: {
            "doors.sustainSeconds": 0.5,
            "recording.minClipSeconds": 5
        }
    });
    await feedGrids(watcher, CLOSED_GRID(), 0);
    await feedGrids(watcher, OPEN_GRID(), 2500, 2);             // opens at 2500
    assert.equal(store.rows.size, 1);
    await feedGrids(watcher, CLOSED_GRID(), 3500, 2);           // closes at 3500 (1 s open)
    assert.equal(store.rows.size, 0, "below-minimum door events are discarded like person events");
});

test("watcher: doors.enabled off means no tracking and no events", async () => {
    const { store, watcher } = setup({ settings: { "doors.enabled": false } });
    // sampleFrame is the tick's inner step; the enabled check lives in the
    // tick, so drive it through the tracker's state instead: with the tick
    // gated, attach + manual frames still flow — assert the tick path.
    const entry = watcher.cams.get("Door");
    entry.cam.frameBuffer = { latest: () => ({ jpeg: OPEN_GRID(), ts: 1000, seq: 1 }) };
    await watcher._tick("Door");
    assert.equal(entry.trackers.size, 0);
    assert.equal(store.rows.size, 0);
});

test("watcher: forceEnd closes an open door event", async () => {
    const { store, watcher } = setup({ now: () => 20_000 });
    await feedGrids(watcher, CLOSED_GRID(), 0);
    await feedGrids(watcher, OPEN_GRID(), 3500);
    assert.equal(store.rows.size, 1);
    await watcher.forceEnd("Door", "cam-disconnected");
    const row = [...store.rows.values()][0];
    assert.ok(row.ended_at_ms !== undefined, "the row is finalized, not orphaned");
    assert.equal(row.final_metadata.reason, "cam-disconnected");
    assert.equal(watcher.isOpen("Door", DOOR.id), false);
});

test("watcher: statesFor reports the learned state", async () => {
    const { watcher } = setup();
    await feedGrids(watcher, CLOSED_GRID(), 0);
    assert.deepEqual(watcher.statesFor("Door"), [
        { zone_id: DOOR.id, name: "Trash room", state: "closed" }
    ]);
    await feedGrids(watcher, OPEN_GRID(), 3500);
    assert.equal(watcher.statesFor("Door")[0].state, "open");
});
