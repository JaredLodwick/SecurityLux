"use strict";

const test = require("node:test");
const assert = require("node:assert");

const { directionFromSightings, directionFromThumbs, THUMB_W, THUMB_H } = require("../src/clip-direction");

function sighting(cx) {
    return { t: 0, bbox: { cx, cy: 0.6, w: 0.2, h: 0.5 } };
}

test("left-to-right across the clip is a rightward crossing", () => {
    const verdict = directionFromSightings(
        [sighting(0.15), sighting(0.35), sighting(0.6), sighting(0.85)]
    );
    assert.strictEqual(verdict.direction, "right");
});

test("right-to-left across the clip is a leftward crossing", () => {
    const verdict = directionFromSightings(
        [sighting(0.85), sighting(0.6), sighting(0.35), sighting(0.15)]
    );
    assert.strictEqual(verdict.direction, "left");
});

test("a single sighting says nothing", () => {
    assert.strictEqual(directionFromSightings([sighting(0.5)]), null);
    assert.strictEqual(directionFromSightings([]), null);
});

test("standing at the door is not a crossing", () => {
    const verdict = directionFromSightings(
        [sighting(0.48), sighting(0.52), sighting(0.5), sighting(0.53)]
    );
    assert.strictEqual(verdict, null);
});

test("contradictory halves stay unlabelled", () => {
    // Endpoints claim rightward, but the back half sits left of the front
    // half - a second person or a glitch, not a crossing.
    const verdict = directionFromSightings(
        [sighting(0.2), sighting(0.25), sighting(0.7), sighting(0.3)]
    );
    assert.strictEqual(verdict, null);
});

/** A grayscale thumbnail with one bright block standing at column x. */
function thumbWithBlock(x) {
    const frame = new Uint8Array(THUMB_W * THUMB_H);
    for (let row = 8; row < 40; row += 1) {
        for (let col = x; col < x + 8; col += 1) {
            frame[row * THUMB_W + col] = 255;
        }
    }
    return frame;
}

test("motion drift follows a block crossing right", () => {
    const frames = [4, 12, 20, 28, 36, 44, 52].map(thumbWithBlock);
    const verdict = directionFromThumbs(frames);
    assert.strictEqual(verdict.direction, "right");
});

test("motion drift follows a block crossing left", () => {
    const frames = [52, 44, 36, 28, 20, 12, 4].map(thumbWithBlock);
    const verdict = directionFromThumbs(frames);
    assert.strictEqual(verdict.direction, "left");
});

test("motion drift ignores a still scene and an in-place flicker", () => {
    const still = [thumbWithBlock(28), thumbWithBlock(28), thumbWithBlock(28), thumbWithBlock(28)];
    assert.strictEqual(directionFromThumbs(still), null);

    const inPlace = [thumbWithBlock(28), thumbWithBlock(30), thumbWithBlock(28), thumbWithBlock(30)];
    assert.strictEqual(directionFromThumbs(inPlace), null);
});
