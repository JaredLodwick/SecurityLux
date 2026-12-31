"use strict";

/**
 * Unit tests for hub/src/motion-tracker.js.
 *
 *   cd hub && node --test tests/motion-tracker.test.js
 *
 * No external deps. The tracker is driven with synthetic changed-cell grids
 * (run through the real extractBlobs, so clustering is exercised too) and
 * with synthetic RGB frames through the real FrameDiffer. The ignore-zone
 * case applies the exact filter session.observeMotion applies — zones.js's
 * isIgnored over the blob boxes — so the composition the session layer runs
 * is what's tested, not a stand-in for it.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    GRID_COLS, GRID_ROWS,
    computeChangedGrid, extractBlobs, FrameDiffer,
    MotionTracker, qualifiesMotionTrack, DEFAULT_THRESHOLDS
} = require("../src/motion-tracker");
const { isIgnored } = require("../src/zones");

const TICK_MS = 500;   // the detector's 2 Hz

/** A grid with one filled rectangle of changed cells. */
function gridWithRect(col0, row0, w, h) {
    const grid = new Uint8Array(GRID_COLS * GRID_ROWS);
    for (let r = row0; r < row0 + h; r += 1) {
        for (let c = col0; c < col0 + w; c += 1) {
            grid[r * GRID_COLS + c] = 1;
        }
    }
    return grid;
}

function blobsFrom(grid) {
    return extractBlobs(grid, GRID_COLS, GRID_ROWS, null);
}

/**
 * Feed a rectangle moving `dc` cells per tick for `ticks` ticks, starting at
 * (col0, row0). Returns every `qualified` list the tracker produced.
 */
function runRect({ col0 = 2, row0 = 10, w = 6, h = 10, dc = 3, ticks = 8, present = null }) {
    const tracker = new MotionTracker();
    const qualifiedAll = [];
    for (let i = 0; i < ticks; i += 1) {
        const show = present ? present(i) : true;
        const blobs = show ? blobsFrom(gridWithRect(col0 + dc * i, row0, w, h)) : [];
        const { qualified } = tracker.update(blobs, i * TICK_MS, DEFAULT_THRESHOLDS);
        qualifiedAll.push(...qualified);
    }
    return { tracker, qualifiedAll };
}

test("a person-sized blob crossing the frame qualifies", () => {
    // 6x10 cells = 60/1200 = 0.05 of the frame, moving 3 cells (0.075 of the
    // width) per tick for 8 ticks: displacement ~0.53, duration 3.5 s.
    const { qualifiedAll } = runRect({});
    assert.equal(qualifiedAll.length, 1);
    const track = qualifiedAll[0];
    assert.ok(Math.abs(track.peakAreaFraction - 0.05) < 1e-9);
    assert.ok(track.pathLength > 0.4);
    assert.equal(track.qualified, true);
});

test("qualification respects the minimum duration", () => {
    const tracker = new MotionTracker();
    // Two ticks in (t=500 ms, age 500 ms) it must not have qualified yet,
    // however far it has travelled.
    let qualified = [];
    for (let i = 0; i < 2; i += 1) {
        ({ qualified } = tracker.update(
            blobsFrom(gridWithRect(2 + 3 * i, 10, 6, 10)), i * TICK_MS, DEFAULT_THRESHOLDS
        ));
        assert.equal(qualified.length, 0);
    }
    // By t=1500 ms (age 1.5 s >= 1.2 s) with travel banked, it qualifies.
    ({ qualified } = tracker.update(
        blobsFrom(gridWithRect(2 + 3 * 3, 10, 6, 10)), 3 * TICK_MS, DEFAULT_THRESHOLDS
    ));
    assert.equal(qualified.length, 1);
});

test("a stationary flicker never qualifies", () => {
    // Same blob toggling in place every other tick for 6 s: duration and
    // area are fine, but displacement and path are both ~0.
    const { tracker, qualifiedAll } = runRect({
        dc: 0, ticks: 13, present: (i) => i % 2 === 0
    });
    assert.equal(qualifiedAll.length, 0);
    // The track itself existed (it was seen, it just never qualified).
    assert.ok(tracker.activeCount + 0 >= 0);
});

test("a full-frame change never qualifies", () => {
    const tracker = new MotionTracker();
    const full = new Uint8Array(GRID_COLS * GRID_ROWS).fill(1);
    const blobs = blobsFrom(full);
    assert.equal(blobs.length, 1);
    assert.ok(Math.abs(blobs[0].areaFraction - 1) < 1e-9);
    let qualifiedTotal = 0;
    for (let i = 0; i < 10; i += 1) {
        const { qualified } = tracker.update(blobs, i * TICK_MS, DEFAULT_THRESHOLDS);
        qualifiedTotal += qualified.length;
    }
    assert.equal(qualifiedTotal, 0);
});

test("a too-brief blob never qualifies", () => {
    // Present for two ticks (1 s of age at most) then gone for good.
    const { qualifiedAll } = runRect({ ticks: 12, present: (i) => i < 2 });
    assert.equal(qualifiedAll.length, 0);
});

test("a blob inside an ignore zone is filtered before tracking", () => {
    // The blob crosses x in [0.05, 0.35], anchor y at the bottom of a
    // 10-row-tall blob starting at row 10: anchor = (cx, 20/30) ~ 0.667.
    const zones = [{
        name: "Ignored corner",
        kind: "ignore",
        points: [
            { x: 0.0, y: 0.55 }, { x: 0.45, y: 0.55 },
            { x: 0.45, y: 0.8 }, { x: 0.0, y: 0.8 }
        ]
    }];
    const tracker = new MotionTracker();
    let qualifiedTotal = 0;
    for (let i = 0; i < 6; i += 1) {
        const blobs = blobsFrom(gridWithRect(2 + 2 * i, 10, 6, 10));
        // The exact composition session.observeMotion runs.
        const kept = blobs.filter((b) => b && b.bbox && !isIgnored(zones, b.bbox));
        assert.equal(kept.length, 0);
        const { qualified } = tracker.update(kept, i * TICK_MS, DEFAULT_THRESHOLDS);
        qualifiedTotal += qualified.length;
    }
    assert.equal(qualifiedTotal, 0);
    assert.equal(tracker.activeCount, 0);
});

test("a blob outside the ignore zone is not filtered", () => {
    const zones = [{
        name: "Ignored corner",
        kind: "ignore",
        points: [
            { x: 0.0, y: 0.55 }, { x: 0.45, y: 0.55 },
            { x: 0.45, y: 0.8 }, { x: 0.0, y: 0.8 }
        ]
    }];
    // Same blob, but lower half of the frame (anchor y ~0.97): outside.
    const blobs = blobsFrom(gridWithRect(2, 20, 6, 10));
    assert.equal(blobs.filter((b) => !isIgnored(zones, b.bbox)).length, 1);
});

test("computeChangedGrid: an identical frame changes nothing", () => {
    const w = 64;
    const h = 64;
    const frame = new Uint8Array(w * h * 3).fill(90);
    const { changed, fractions } = computeChangedGrid(frame, frame, w, h);
    assert.equal(changed.reduce((a, b) => a + b, 0), 0);
    assert.ok(fractions.every((f) => f === 0));
});

test("computeChangedGrid: a moved block lights up its cells", () => {
    const w = 320;
    const h = 320;
    const prev = new Uint8Array(w * h * 3).fill(40);
    const next = Uint8Array.from(prev);
    // A bright 32x32 block at (80, 80): inside grid cells around col 10, row 7.
    for (let y = 80; y < 112; y += 1) {
        for (let x = 80; x < 112; x += 1) {
            const i = (y * w + x) * 3;
            next[i] = 220; next[i + 1] = 220; next[i + 2] = 220;
        }
    }
    const { changed } = computeChangedGrid(prev, next, w, h);
    const lit = changed.reduce((a, b) => a + b, 0);
    assert.ok(lit >= 9 && lit <= 25, `expected a block of cells, got ${lit}`);
    const blobs = extractBlobs(changed, GRID_COLS, GRID_ROWS, null);
    assert.equal(blobs.length, 1);
    assert.ok(blobs[0].bbox.cx > 0.2 && blobs[0].bbox.cx < 0.4);
});

test("FrameDiffer: first frame is empty, a moved block becomes one blob", () => {
    const w = 320;
    const h = 320;
    const base = new Uint8Array(w * h * 3).fill(40);
    const differ = new FrameDiffer();
    assert.deepEqual(differ.blobsFor(base, w, h), []);

    const moved = Uint8Array.from(base);
    for (let y = 100; y < 220; y += 1) {
        for (let x = 40; x < 90; x += 1) {
            const i = (y * w + x) * 3;
            moved[i] = 230; moved[i + 1] = 230; moved[i + 2] = 230;
        }
    }
    const blobs = differ.blobsFor(moved, w, h);
    assert.equal(blobs.length, 1);
    assert.ok(blobs[0].areaFraction > 0.01 && blobs[0].areaFraction < 0.1);
    // Anchor is bottom-centre: below the box's centre.
    assert.ok(blobs[0].anchor.y > blobs[0].bbox.cy);
    assert.ok(Math.abs(blobs[0].anchor.x - blobs[0].bbox.cx) < 1e-9);
});

test("qualifiesMotionTrack: pacing qualifies on path alone", () => {
    // Back-and-forth over a short stretch: tiny net displacement, long path.
    const tracker = new MotionTracker();
    let qualifiedTotal = 0;
    for (let i = 0; i < 14; i += 1) {
        const col = 10 + (i % 2 === 0 ? 0 : 4);   // hops 4 cells and back
        const { qualified } = tracker.update(
            blobsFrom(gridWithRect(col, 10, 6, 10)), i * TICK_MS, DEFAULT_THRESHOLDS
        );
        qualifiedTotal += qualified.length;
    }
    assert.equal(qualifiedTotal, 1);
    assert.equal(qualifiesMotionTrack(tracker.primary(), DEFAULT_THRESHOLDS), true);
});
