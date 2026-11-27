"use strict";

/**
 * Which way did they cross? - worked out from the finished clip.
 *
 * The live tracker can only report a direction when it catches the same
 * person on several detector ticks, and a passerby at the door is often
 * caught exactly once: they're in frame for about two seconds, the
 * detector runs at 2 Hz, and their confidence hovers near the threshold,
 * so most ticks miss. Measured on 2026-11-24, 40 of the last 42 passing
 * events had no live direction at all - an event log full of "Someone
 * passed by the Door." with no way to tell going out from coming in.
 *
 * The clip, though, contains the whole crossing (pre-roll, the event
 * itself, post-roll). So once post-roll finishes and the file is complete,
 * this pass re-examines the event's window of the clip two ways:
 *
 *   1. Person sightings. Sample frames densely across the window and run
 *      each through the same detector the live path uses; compare where
 *      the person first appears with where they last appear.
 *   2. Motion drift. If the detector still can't hold the person (at the
 *      fisheye edges of the door camera's view it often can't), fall back
 *      to frame differencing: the centroid of what changed, early in the
 *      window versus late. A crossing body drags that centroid with it.
 *
 * Both readings are deliberately conservative - minimum travel, and the
 * two halves of the evidence must drift the same way the endpoints claim -
 * because a wrong "coming in" is worse than an unlabelled pass-by.
 *
 * Runs once per passing event, off the live path, only when the live
 * tracker didn't already establish a left/right direction. On success it
 * updates the stored track and redescribes the event, so the log line the
 * mirror shows gains its "going out" / "coming in" (see describe.js).
 */

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { redescribeEvent } = require("./event-log");

// YOLO sampling step within the event window, and the most samples one
// pass may run - a passerby is only detectable for a fraction of a second
// around mid-crossing on this camera, so sparse sampling misses them.
const SAMPLE_STEP_S = 0.25;
const MAX_SAMPLES = 20;
// Net sideways travel, as a fraction of frame width, that counts as a
// crossing rather than someone shifting their weight at the door.
const MIN_TRAVEL = 0.10;

// Motion-drift pass geometry: the same tiny thumbnail the camera's own
// motion detector uses, and the same strong-change delta.
const THUMB_W = 64;
const THUMB_H = 48;
const THUMB_FPS = 7;
const STRONG_DELTA = 25;
const MIN_CHANGED_FRACTION = 0.005;   // of the thumbnail's pixels, per frame pair
const MIN_MOTION_TRAVEL = 0.12;

const inFlight = new Set();

/** Fire-and-forget entry point, called when an event's clip is complete. */
function onClipFinalized(hub, rowId) {
    if (!rowId || inFlight.has(rowId)) return;
    inFlight.add(rowId);
    analyze(hub, rowId)
        .catch((err) => hub.log.warn(
            `[hub] clip direction failed for event ${rowId}: ${err && err.message}`
        ))
        .finally(() => inFlight.delete(rowId));
}

async function analyze(hub, rowId) {
    if (!hub.store || !hub.detector || !hub.storage) return null;
    const event = hub.store.getEvent(rowId);
    if (!event || event.type !== "person" || !event.clip_path) return null;
    if (event.behavior !== "passing") return null;
    if (event.track && (event.track.direction === "left" || event.track.direction === "right")) {
        return null;      // the live tracker already knows - first-hand beats re-analysis
    }

    const abs = hub.storage.resolveClipPath(event.clip_path);
    if (!abs || !fs.existsSync(abs)) return null;

    const durationS = await probeDurationS(abs);
    if (!durationS || durationS < 0.5) return null;

    const { w0, w1 } = eventWindow(hub, event, durationS);

    let verdict = await sightingPass(hub, event, abs, w0, w1);
    let source = "clip";
    if (!verdict) {
        verdict = await motionPass(abs, w0, w1);
        source = "clip-motion";
    }
    if (!verdict) {
        hub.log.info(`[hub] clip direction: event ${rowId} inconclusive`);
        return null;
    }

    const track = { ...(event.track || {}) };
    track.direction = verdict.direction;
    track.directionSource = source;
    if (verdict.first) track.from = { x: round3(verdict.first.x), y: round3(verdict.first.y) };
    if (verdict.last) track.to = { x: round3(verdict.last.x), y: round3(verdict.last.y) };
    hub.store.setTrack(rowId, track);
    redescribeEvent(hub, rowId);
    hub.log.info(
        `[hub] clip direction: event ${rowId} ${verdict.direction} via ${source} ` +
        `(dx=${verdict.dx.toFixed(2)})`
    );
    return verdict.direction;
}

/**
 * The slice of the clip the event actually occupies. The recorder writes
 * pre-roll frames before the first detection and post-roll after the last,
 * so the crossing sits between them; sampling outside that window only
 * dilutes the evidence with empty doorway. Falls back to the whole clip
 * when the row doesn't carry the frame counts.
 */
function eventWindow(hub, event, durationS) {
    const meta = event.metadata || {};
    const recFps = (hub.settings && Number(hub.settings.get("recording.fps", event.cam_id))) || 15;
    if (meta.preRollFrames && recFps > 0) {
        const preS = meta.preRollFrames / recFps;
        const w0 = Math.max(0, preS - 0.4);
        const w1 = Math.min(durationS, preS + (event.duration_ms || 0) / 1000 + 0.6);
        if (w1 - w0 >= 0.8) return { w0, w1 };
    }
    return { w0: 0, w1: durationS };
}

/** Pass 1: dense person-detector samples across the window. */
async function sightingPass(hub, event, abs, w0, w1) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slux-dir-"));
    try {
        const sightings = [];
        const steps = Math.min(
            MAX_SAMPLES, Math.max(2, Math.floor((w1 - w0) / SAMPLE_STEP_S) + 1)
        );
        for (let i = 0; i < steps; i += 1) {
            const t = steps === 1 ? w0 : w0 + (w1 - w0) * (i / (steps - 1));
            const framePath = path.join(dir, `f${i}.jpg`);
            if (!(await extractFrame(abs, t, framePath))) continue;
            const detections = await hub.detector.inferJpeg(
                event.cam_id, fs.readFileSync(framePath)
            );
            const person = bestDetection(detections);
            if (person) sightings.push({ t, bbox: person.bbox });
        }
        return directionFromSightings(sightings);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/** The strongest person in a frame (the detector only returns people). */
function bestDetection(detections) {
    if (!Array.isArray(detections) || !detections.length) return null;
    return detections.reduce(
        (best, d) => ((d.confidence || 0) > (best.confidence || 0) ? d : best),
        detections[0]
    );
}

/** Bottom-centre anchor, matching the tracker's convention in tracker.js. */
function anchorOf(bbox) {
    return {
        x: clamp01(bbox.cx),
        y: clamp01(bbox.cy + (bbox.h || 0) / 2)
    };
}

/**
 * First-to-last direction over the sightings, or null when the evidence
 * is thin or self-contradictory. Pure, so it can be unit-tested directly.
 */
function directionFromSightings(sightings) {
    if (!Array.isArray(sightings) || sightings.length < 2) return null;
    const first = sightings[0];
    const last = sightings[sightings.length - 1];
    const dx = last.bbox.cx - first.bbox.cx;
    if (Math.abs(dx) < MIN_TRAVEL) return null;

    // Consistency: the back half's mean position must sit on the same side
    // of the front half's mean as the endpoints claim.
    const mid = Math.floor(sightings.length / 2);
    const meanCx = (arr) => arr.reduce((s, p) => s + p.bbox.cx, 0) / arr.length;
    const drift = meanCx(sightings.slice(mid)) - meanCx(sightings.slice(0, mid));
    if (Math.sign(drift) !== Math.sign(dx)) return null;

    return {
        direction: dx > 0 ? "right" : "left",
        dx,
        first: anchorOf(first.bbox),
        last: anchorOf(last.bbox)
    };
}

/** Pass 2: frame-difference motion drift across the window. */
async function motionPass(abs, w0, w1) {
    const thumbs = await extractThumbs(abs, w0, w1);
    if (!thumbs) return null;
    return directionFromThumbs(thumbs);
}

/**
 * Direction from a run of grayscale thumbnails (THUMB_W x THUMB_H each),
 * or null. For each consecutive pair, the centroid of strongly changed
 * pixels marks where the movement is; a crossing drags that centroid
 * from one side to the other. Pure, so it can be unit-tested directly.
 *
 * @param {Array<Uint8Array>} thumbs
 */
function directionFromThumbs(thumbs) {
    if (!Array.isArray(thumbs) || thumbs.length < 3) return null;
    const pixels = THUMB_W * THUMB_H;
    const centroids = [];
    for (let i = 1; i < thumbs.length; i += 1) {
        const prev = thumbs[i - 1];
        const cur = thumbs[i];
        let sumX = 0;
        let count = 0;
        for (let p = 0; p < pixels; p += 1) {
            if (Math.abs(cur[p] - prev[p]) > STRONG_DELTA) {
                sumX += p % THUMB_W;
                count += 1;
            }
        }
        if (count >= MIN_CHANGED_FRACTION * pixels) {
            centroids.push(sumX / count / (THUMB_W - 1));
        }
    }
    if (centroids.length < 3) return null;

    const first = centroids[0];
    const last = centroids[centroids.length - 1];
    const dx = last - first;
    if (Math.abs(dx) < MIN_MOTION_TRAVEL) return null;

    const mid = Math.floor(centroids.length / 2);
    const mean = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const drift = mean(centroids.slice(mid)) - mean(centroids.slice(0, mid));
    if (Math.sign(drift) !== Math.sign(dx)) return null;

    return { direction: dx > 0 ? "right" : "left", dx, first: null, last: null };
}

/** One ffmpeg pass producing the whole thumbnail run as raw gray frames. */
function extractThumbs(absPath, w0, w1) {
    return new Promise((resolve) => {
        execFile(
            "ffmpeg",
            ["-v", "error", "-ss", String(w0), "-i", absPath, "-t", String(w1 - w0),
                "-vf", `fps=${THUMB_FPS},scale=${THUMB_W}:${THUMB_H},format=gray`,
                "-f", "rawvideo", "-"],
            { maxBuffer: 16 * 1024 * 1024, encoding: "buffer" },
            (err, stdout) => {
                try {
                    if (err || !stdout || stdout.length < THUMB_W * THUMB_H * 3) {
                        return resolve(null);
                    }
                    const size = THUMB_W * THUMB_H;
                    const frames = [];
                    for (let off = 0; off + size <= stdout.length; off += size) {
                        frames.push(new Uint8Array(stdout.subarray(off, off + size)));
                    }
                    resolve(frames);
                } catch (_) {
                    resolve(null);
                }
            }
        );
    });
}

function probeDurationS(absPath) {
    return new Promise((resolve) => {
        execFile(
            "ffprobe",
            ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", absPath],
            (err, stdout) => {
                if (err) return resolve(null);
                const d = parseFloat(stdout);
                resolve(isFinite(d) ? d : null);
            }
        );
    });
}

function extractFrame(absPath, atSeconds, outPath) {
    return new Promise((resolve) => {
        execFile(
            "ffmpeg",
            ["-v", "error", "-ss", String(atSeconds), "-i", absPath,
                "-frames:v", "1", "-q:v", "3", "-y", outPath],
            (err) => resolve(!err && fs.existsSync(outPath))
        );
    });
}

function clamp01(n) {
    if (!isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
}

function round3(n) {
    return typeof n === "number" && isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

module.exports = {
    onClipFinalized,
    analyze,
    directionFromSightings,
    directionFromThumbs,
    THUMB_W,
    THUMB_H
};
