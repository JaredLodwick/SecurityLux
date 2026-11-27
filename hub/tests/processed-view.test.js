"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
    clampStrength, processedPoint, sampleProcessedFrame, mapProcessedBox
} = require("../src/detector.worker");
const { rectZone, zonesForBox, anchorOf } = require("../src/zones");
const { SettingsService } = require("../src/settings");

const W = 640;
const H = 480;

test("the frame centre is a fixed point of the dewarp", () => {
    const p = processedPoint(W / 2, H / 2, W, H, 0.4);
    assert.equal(p.x, W / 2);
    assert.equal(p.y, H / 2);
});

test("the dewarp samples toward the centre — that is what undistorting means", () => {
    // An output pixel near the left edge reads a source pixel closer to the
    // middle: the correction spends the frame's pixels on the centre of the
    // scene, which is where the doorway is.
    const p = processedPoint(64, H / 2, W, H, 0.4);
    assert.ok(p.x > 64 && p.x < W / 2, `expected 64 < ${p.x} < ${W / 2}`);
    assert.equal(p.y, H / 2);
});

test("the map is symmetric about the centre", () => {
    const left = processedPoint(W / 2 - 200, H / 2, W, H, 0.4);
    const right = processedPoint(W / 2 + 200, H / 2, W, H, 0.4);
    assert.ok(Math.abs((left.x - W / 2) + (right.x - W / 2)) < 1e-9);
});

test("a stronger correction samples closer to the centre still", () => {
    const mild = processedPoint(32, H / 2, W, H, 0.4);
    const strong = processedPoint(32, H / 2, W, H, 0.6);
    assert.ok(Math.abs(strong.x - W / 2) < Math.abs(mild.x - W / 2));
});

test("strength is clamped and quantized for the sample cache", () => {
    assert.equal(clampStrength(0.43), 0.45);
    assert.equal(clampStrength(2), 1);
    assert.equal(clampStrength(-1), 0);
    assert.equal(clampStrength("junk"), 0);
});

test("a mapped-back box lands on the person in published coordinates", () => {
    // Measured 2026-11-26 on a recorded frame: the person the published view
    // missed entirely (a silhouette in the bright trash-room doorway) scores
    // 0.106 in the dewarped view with this box, in dewarped coordinates.
    const dewarpedBox = { cx: 0.26, cy: 0.76, w: 0.10, h: 0.36 };
    const mapped = mapProcessedBox(dewarpedBox, W, H, 0.4);

    // In the published frame the silhouette stands at roughly
    // x 0.30-0.42, y 0.42-0.72. The mapped box must overlap that figure…
    assert.ok(mapped.cx > 0.28 && mapped.cx < 0.45, `cx ${mapped.cx}`);
    assert.ok(mapped.cy + mapped.h / 2 > 0.6, "feet reach the doorway floor");

    // …and its feet anchor must land in the Trash room zone the user drew
    // over that doorway (bounds x 0.198-0.376, y 0.447-0.868), exactly as a
    // box from the old path would have to for the event to be attributed.
    const trashRoom = rectZone("Trash room", "door", 0.198, 0.447, 0.376, 0.868);
    const hits = zonesForBox([trashRoom], mapped);
    assert.equal(hits.length, 1, `anchor ${JSON.stringify(anchorOf(mapped))} should be in the Trash room zone`);
});

test("a large close-up box maps back to the same person, not the whole frame", () => {
    // The 07:42 passer-by, close to the door: dewarped box is huge (the
    // dewarp stretches the centre), published box must come back human-sized
    // and overlapping the box the old path produced for the same frame
    // (cx 0.55, cy 0.65, w 0.37, h 0.73).
    const mapped = mapProcessedBox({ cx: 0.60, cy: 0.57, w: 0.60, h: 0.86 }, W, H, 0.4);
    const old = { cx: 0.55, cy: 0.65, w: 0.37, h: 0.73 };
    const ix = Math.max(0, Math.min(mapped.cx + mapped.w / 2, old.cx + old.w / 2)
        - Math.max(mapped.cx - mapped.w / 2, old.cx - old.w / 2));
    const iy = Math.max(0, Math.min(mapped.cy + mapped.h / 2, old.cy + old.h / 2)
        - Math.max(mapped.cy - mapped.h / 2, old.cy - old.h / 2));
    const inter = ix * iy;
    assert.ok(inter / (mapped.w * mapped.h) > 0.5,
        `mapped ${JSON.stringify(mapped)} should mostly overlap the old box`);
    assert.ok(mapped.w * mapped.h < 0.5, "mapped box must not balloon to the whole frame");
});

test("sampling a uniform frame gives a uniform model input", () => {
    const raw = new Uint8Array(W * H * 3).fill(120);
    const out = sampleProcessedFrame(raw, W, H, 3, 0.4);
    assert.equal(out.length, 320 * 320 * 3);
    assert.ok(out.every((v) => v === 120));
});

test("sampling keeps the centre bright and the far corner dark", () => {
    const raw = new Uint8Array(W * H * 3);
    // White block around the centre.
    for (let y = H / 2 - 10; y < H / 2 + 10; y += 1) {
        for (let x = W / 2 - 10; x < W / 2 + 10; x += 1) {
            const i = (y * W + x) * 3;
            raw[i] = raw[i + 1] = raw[i + 2] = 255;
        }
    }
    const out = sampleProcessedFrame(raw, W, H, 3, 0.4);
    const centre = (160 * 320 + 160) * 3;
    assert.ok(out[centre] > 200, `centre ${out[centre]}`);
    assert.equal(out[0], 0, "corner stays black");
});

/** In-memory stand-in for the settings tables in Store (as in settings.test.js). */
function makeStore() {
    const rows = new Map();
    return {
        allSettings() {
            return [...rows.entries()].map(([composite, value]) => {
                const [scope, key] = composite.split("\n");
                return { scope, key, value };
            });
        },
        putSetting(scope, key, value) { rows.set(`${scope}\n${key}`, value); },
        deleteSetting(scope, key) { rows.delete(`${scope}\n${key}`); }
    };
}

const quiet = { info() {}, warn() {}, error() {} };

test("the processed view is off by default and overridable per camera", () => {
    const settings = new SettingsService({ store: makeStore(), fileCfg: {}, logger: quiet });
    assert.equal(settings.get("detection.useProcessedView"), false);
    assert.equal(settings.get("detection.useProcessedView", "Door"), false);
    assert.equal(settings.get("detection.processedStrength", "Door"), 0.4);

    const res = settings.set({ "detection.useProcessedView": true }, "Door");
    assert.equal(res.ok, true);
    assert.equal(settings.get("detection.useProcessedView", "Door"), true);
    assert.equal(settings.get("detection.useProcessedView", "Other"), false,
        "one camera's switch must not leak to others");
    assert.equal(settings.get("detection.useProcessedView"), false);
});
