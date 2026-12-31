"use strict";

/**
 * Detector worker — runs inside `worker_threads.Worker`.
 *
 * Loads ONNX Runtime + sharp once, holds the model in memory, and answers
 * inference requests from the main thread:
 *
 *   in   { kind: "infer", jobId, camId, frameSeq, jpeg: ArrayBuffer,
 *          confidence, motionGate, motionThreshold, force, trackMotion }
 *   out  { kind: "result", jobId, camId, frameSeq, detections, blobs,
 *          latencyMs, skipped }
 *        `blobs` is the tick's pixel-motion blobs (motion-tracker.js) when
 *        the job carried `trackMotion`, else null. It is present on skipped
 *        results too — following the motion is the point of the exercise.
 *   out  { kind: "error",  jobId, message }
 *
 * ============================================================================
 *  The motion gate
 * ============================================================================
 *
 * Most frames from a doorway camera are of an empty doorway. Running a neural
 * net over them is the single largest source of idle CPU on the hub.
 *
 * The gate lives here rather than on the main thread because of how the costs
 * split: decoding the JPEG runs ~15 ms, the model runs ~150 ms. We have to
 * decode either way to compare pixels, so doing the check here skips the part
 * that actually hurts, and the main thread never has to touch image data.
 *
 * The signature is a 32x32 grayscale reduction of the frame we already resized
 * for the model — no second decode.
 *
 * `force` is essential and not an optimisation switch: a person standing
 * perfectly still produces no motion, so a naive gate would lose them and end
 * the recording while they were still at the door. The main thread sets `force`
 * whenever a session is active, and periodically regardless.
 *
 * ============================================================================
 *  The processed view (`processedView`)
 * ============================================================================
 *
 * The camera's own fisheye correction is only partial — it is tuned so the
 * whole peephole circle stays in frame for a human watching, which leaves
 * people small, bent by the lens, and standing inside a bright round disc
 * that the model, at low confidence thresholds, reads as a person in its own
 * right (measured on the Door camera: an empty hallway scoring a 0.98 x 0.99
 * "person" at 0.123). When a job carries `processedView`, the frame first
 * goes through a second, stronger dewarp — the same fisheye model the camera
 * uses (camera_node/imaging.py), pushed further — and the model runs on
 * that. People come out larger and upright; measured on recorded Door
 * frames, real passes the published view scored at 0.06-0.12 (or missed
 * outright) score 0.1-0.6 dewarped, and empty frames stay empty.
 *
 * Detections are mapped back into published-frame coordinates before the
 * result leaves the worker, so every consumer (zones, overlays, thumbnails)
 * keeps working in the one coordinate space it already assumes. The mapping
 * reuses the dewarp's own ray function on the box's corners and edge
 * midpoints and takes the enclosing box — exact at the sampled points,
 * conservative between them.
 */

const { parentPort, workerData } = require("node:worker_threads");
const { FrameDiffer } = require("./motion-tracker");

// Lazy-required so a missing dep produces a clean message to the main thread
// instead of killing the worker before it can report anything.
let ort;
let sharp;

const INPUT_W = 320;
const INPUT_H = 320;
const NUM_CANDIDATES = 2100;       // YOLOv8 at 320x320: (40^2 + 20^2 + 10^2) grid cells
const PERSON_CLASS_INDEX = 0;
const MAX_DETECTIONS = 8;
const NMS_IOU_THRESHOLD = 0.45;

// Motion signature grid. 32x32 is coarse enough to ignore sensor noise and
// fine enough that a person at the far end of a driveway still registers.
const SIG_SIZE = 32;
const SIG_CELLS = SIG_SIZE * SIG_SIZE;
const SIG_NOISE_FLOOR = 12;        // per-cell gray delta below this is sensor noise

let session;
let inputTensor;
let inputBuffer;
const signatures = new Map();      // camId -> Uint8Array(SIG_CELLS)
// Per-camera pixel-motion differs (motion-tracker.js). Fed the same frame
// the gate sees, on every live tick — including ticks the gate skips — so
// the session layer can follow the moving patch itself when the model
// recognises nobody. Only live ticks carry `trackMotion`; out-of-band jobs
// (clip re-examination) must not disturb the reference frame.
const motionDiffers = new Map();   // camId -> FrameDiffer

function differFor(camId) {
    let differ = motionDiffers.get(camId);
    if (!differ) {
        differ = new FrameDiffer();
        motionDiffers.set(camId, differ);
    }
    return differ;
}

async function init() {
    try {
        // eslint-disable-next-line global-require
        ort = require("onnxruntime-node");
        // eslint-disable-next-line global-require
        sharp = require("sharp");
    } catch (err) {
        parentPort.postMessage({
            kind: "error",
            fatal: true,
            message: `Missing dep (${err.message}). Install: npm install onnxruntime-node sharp.`
        });
        return;
    }

    try {
        session = await ort.InferenceSession.create(workerData.modelPath, {
            executionProviders: ["xnnpack", "cpu"],
            graphOptimizationLevel: "all"
        });
    } catch (err) {
        parentPort.postMessage({
            kind: "error",
            fatal: true,
            message: `Failed to load model at ${workerData.modelPath}: ${err.message}`
        });
        return;
    }

    inputBuffer = new Float32Array(1 * 3 * INPUT_H * INPUT_W);
    inputTensor = new ort.Tensor("float32", inputBuffer, [1, 3, INPUT_H, INPUT_W]);

    parentPort.postMessage({
        kind: "ready",
        inputName: session.inputNames[0],
        outputName: session.outputNames[0]
    });
}

async function infer(msg) {
    const t0 = Date.now();
    try {
        const jpeg = Buffer.from(msg.jpeg);
        const processed = !!(msg.processedView && msg.processedStrength > 0);
        let data;
        let frameW = 0;
        let frameH = 0;
        let strength = 0;
        if (processed) {
            // Decode at native size: the dewarp samples the real pixels, and
            // its geometry is defined on the frame's own dimensions.
            const decoded = await sharp(jpeg)
                .removeAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true });
            frameW = decoded.info.width;
            frameH = decoded.info.height;
            strength = clampStrength(msg.processedStrength);
            data = sampleProcessedFrame(
                decoded.data, frameW, frameH, decoded.info.channels, strength
            );
        } else {
            ({ data } = await sharp(jpeg)
                .resize(INPUT_W, INPUT_H, { fit: "fill" })
                .removeAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true }));
        }

        // Pixel-motion blobs for this tick, computed before the gate so a
        // gate-skipped tick still reports what moved. Note the frame here is
        // the one the gate sees: when the processed (dewarped) view is in
        // use the blobs are in that view's coordinates, unlike detections,
        // which are mapped back before leaving the worker.
        const blobs = msg.trackMotion
            ? differFor(msg.camId).blobsFor(data, INPUT_W, INPUT_H)
            : null;

        if (msg.motionGate && !msg.force) {
            const moved = checkMotion(msg.camId, data, msg.motionThreshold);
            if (!moved) {
                parentPort.postMessage({
                    kind: "result",
                    jobId: msg.jobId,
                    camId: msg.camId,
                    frameSeq: msg.frameSeq,
                    detections: [],
                    blobs,
                    skipped: true,
                    latencyMs: Date.now() - t0
                });
                return;
            }
        } else if (msg.motionGate) {
            // Keep the reference current even on forced frames, so the gate
            // doesn't fire spuriously on the first unforced frame afterwards.
            updateSignature(msg.camId, data);
        }

        // sharp gives HWC uint8; YOLO wants CHW float32 normalized to [0, 1].
        const hwSize = INPUT_H * INPUT_W;
        for (let i = 0; i < hwSize; i += 1) {
            const src = i * 3;
            inputBuffer[i] = data[src] / 255;
            inputBuffer[hwSize + i] = data[src + 1] / 255;
            inputBuffer[2 * hwSize + i] = data[src + 2] / 255;
        }

        const feeds = { [session.inputNames[0]]: inputTensor };
        const out = await session.run(feeds);
        const outTensor = out[session.outputNames[0]];
        let detections = decodeYolo(outTensor.data, msg.confidence);
        if (processed) {
            // The worker's contract is that detections are always in the
            // published frame's coordinates, whichever view the model saw.
            detections = detections.map((d) => ({
                ...d,
                bbox: mapProcessedBox(d.bbox, frameW, frameH, strength)
            }));
        }

        parentPort.postMessage({
            kind: "result",
            jobId: msg.jobId,
            camId: msg.camId,
            frameSeq: msg.frameSeq,
            detections,
            blobs,
            skipped: false,
            latencyMs: Date.now() - t0
        });
    } catch (err) {
        parentPort.postMessage({
            kind: "error",
            jobId: msg.jobId,
            message: err && err.message
        });
    }
}

/** Average an RGB block down to one gray value per signature cell. */
function buildSignature(rgb) {
    const sig = new Uint8Array(SIG_CELLS);
    const block = INPUT_W / SIG_SIZE;      // 320 / 32 = 10
    for (let cy = 0; cy < SIG_SIZE; cy += 1) {
        for (let cx = 0; cx < SIG_SIZE; cx += 1) {
            let acc = 0;
            for (let y = 0; y < block; y += 1) {
                const row = (cy * block + y) * INPUT_W;
                for (let x = 0; x < block; x += 1) {
                    const src = (row + cx * block + x) * 3;
                    // Rec. 601 luma, integer-weighted.
                    acc += (rgb[src] * 77 + rgb[src + 1] * 150 + rgb[src + 2] * 29) >> 8;
                }
            }
            sig[cy * SIG_SIZE + cx] = acc / (block * block);
        }
    }
    return sig;
}

function updateSignature(camId, rgb) {
    signatures.set(camId, buildSignature(rgb));
}

/**
 * True when enough of the frame changed to be worth running the model.
 *
 * The reference is replaced on every call, so a slow lighting change (dusk,
 * a cloud) never accumulates into a false trigger — only frame-to-frame
 * movement counts.
 */
function checkMotion(camId, rgb, threshold) {
    const sig = buildSignature(rgb);
    const prev = signatures.get(camId);
    signatures.set(camId, sig);

    // First frame from this camera: nothing to compare against, so let it
    // through rather than blinding ourselves for one tick.
    if (!prev) return true;

    let changed = 0;
    for (let i = 0; i < SIG_CELLS; i += 1) {
        if (Math.abs(sig[i] - prev[i]) > SIG_NOISE_FLOOR) changed += 1;
    }
    const fraction = changed / SIG_CELLS;
    return fraction >= (threshold ?? 0.012);
}

/**
 * YOLOv8 head output is [1, 4 + numClasses, numCandidates] in channel-first
 * order: for candidate i, cx is at buf[0*stride+i], cy at buf[1*stride+i], and
 * the person score at buf[4*stride+i].
 *
 * Multiple people matter now — the tracker needs every box to tell one person
 * standing still apart from two people walking past — so this collects all
 * candidates over threshold and runs non-maximum suppression rather than
 * keeping only the best.
 */
function decodeYolo(buf, confidenceThreshold) {
    const stride = NUM_CANDIDATES;
    const personOffset = (4 + PERSON_CLASS_INDEX) * stride;
    const threshold = confidenceThreshold ?? 0.45;

    const candidates = [];
    for (let i = 0; i < NUM_CANDIDATES; i += 1) {
        const score = buf[personOffset + i];
        if (score < threshold) continue;
        candidates.push({
            confidence: score,
            // The preprocess resizes with `fit: "fill"`, so dividing by the
            // input dims gives normalized 0-1 coords that map directly onto
            // whatever size a browser renders the feed at.
            cx: buf[i] / INPUT_W,
            cy: buf[stride + i] / INPUT_H,
            w: buf[2 * stride + i] / INPUT_W,
            h: buf[3 * stride + i] / INPUT_H
        });
    }
    if (!candidates.length) return [];

    candidates.sort((a, b) => b.confidence - a.confidence);

    const kept = [];
    for (const cand of candidates) {
        if (kept.length >= MAX_DETECTIONS) break;
        let overlaps = false;
        for (const k of kept) {
            if (iou(cand, k) > NMS_IOU_THRESHOLD) { overlaps = true; break; }
        }
        if (!overlaps) kept.push(cand);
    }

    return kept.map((d) => ({
        cls: "person",
        confidence: d.confidence,
        bbox: { cx: d.cx, cy: d.cy, w: d.w, h: d.h }
    }));
}

/** Intersection over union for two centre-form boxes. */
function iou(a, b) {
    const ax1 = a.cx - a.w / 2;
    const ay1 = a.cy - a.h / 2;
    const ax2 = a.cx + a.w / 2;
    const ay2 = a.cy + a.h / 2;
    const bx1 = b.cx - b.w / 2;
    const by1 = b.cy - b.h / 2;
    const bx2 = b.cx + b.w / 2;
    const by2 = b.cy + b.h / 2;

    const ix = Math.max(0, Math.min(ax2, bx2) - Math.max(ax1, bx1));
    const iy = Math.max(0, Math.min(ay2, by2) - Math.max(ay1, by1));
    const inter = ix * iy;
    if (inter <= 0) return 0;

    const union = (ax2 - ax1) * (ay2 - ay1) + (bx2 - bx1) * (by2 - by1) - inter;
    return union > 0 ? inter / union : 0;
}

// ============================================================================
//  Processed view: a second, stronger dewarp for detection only
// ============================================================================
//
// The model mirrors camera_node/imaging.py so the two corrections compose
// predictably: assumed source focal length 0.45 x frame width, one fisheye
// coefficient k1 = -0.28 x strength, output focal length growing with
// strength (0.45 + 0.35 x strength) x width. The camera runs strength 0.6
// for the view people watch; detection adds its own pass on top (0.4
// measured best on the Door camera — see the header note).

const PROCESSED_SRC_FOCAL = 0.45;
const PROCESSED_CACHE_MAX = 4;
const processedSampleCache = new Map();    // "WxHxS" -> { sx, sy } Float32Arrays

/** Strength is a 0-1 slider; quantize so dragging it can't grow the cache. */
function clampStrength(strength) {
    const n = Number(strength);
    if (!isFinite(n)) return 0;
    return Math.round(Math.min(1, Math.max(0, n)) * 20) / 20;
}

/**
 * Where an undistorted-frame pixel (u, v) samples from in the published
 * frame, in published-frame pixel coordinates. This is the fisheye
 * rectification map: cast the output pixel's ray, push it through the
 * distortion model, project it into the source image.
 */
function processedPoint(u, v, width, height, strength) {
    const fSrc = width * PROCESSED_SRC_FOCAL;
    const fOut = width * (PROCESSED_SRC_FOCAL + 0.35 * strength);
    const k1 = -0.28 * strength;
    const cx = width / 2;
    const cy = height / 2;
    const x = (u - cx) / fOut;
    const y = (v - cy) / fOut;
    const r = Math.sqrt(x * x + y * y);
    if (r < 1e-9) return { x: cx, y: cy };
    const theta = Math.atan(r);
    const thetaD = theta * (1 + k1 * theta * theta);
    const scale = thetaD / r;
    return { x: fSrc * x * scale + cx, y: fSrc * y * scale + cy };
}

/**
 * Source sample coordinates for every model-input pixel, cached per
 * (frame size, strength). Model pixel (mx, my) corresponds to undistorted
 * frame pixel ((mx + 0.5) * W / INPUT_W, (my + 0.5) * H / INPUT_H) — the
 * same fill mapping the plain path's resize applies.
 */
function processedSamples(width, height, strength) {
    const key = `${width}x${height}x${strength}`;
    const cached = processedSampleCache.get(key);
    if (cached) return cached;

    const count = INPUT_W * INPUT_H;
    const sx = new Float32Array(count);
    const sy = new Float32Array(count);
    for (let my = 0; my < INPUT_H; my += 1) {
        for (let mx = 0; mx < INPUT_W; mx += 1) {
            const p = processedPoint(
                (mx + 0.5) * width / INPUT_W,
                (my + 0.5) * height / INPUT_H,
                width, height, strength
            );
            const i = my * INPUT_W + mx;
            sx[i] = p.x;
            sy[i] = p.y;
        }
    }

    if (processedSampleCache.size >= PROCESSED_CACHE_MAX) processedSampleCache.clear();
    const entry = { sx, sy };
    processedSampleCache.set(key, entry);
    return entry;
}

/**
 * Build the model's 320x320 RGB input by sampling the published frame
 * through the dewarp. Bilinear, matching the camera's own interpolation.
 *
 * @param {Buffer|Uint8Array} raw  Native-size decoded frame, RGB(A) row-major.
 * @returns {Uint8Array} INPUT_W x INPUT_H x 3 bytes.
 */
function sampleProcessedFrame(raw, width, height, channels, strength) {
    const { sx, sy } = processedSamples(width, height, strength);
    const out = new Uint8Array(INPUT_W * INPUT_H * 3);
    for (let i = 0; i < INPUT_W * INPUT_H; i += 1) {
        const x = sx[i];
        const y = sy[i];
        const dst = i * 3;
        if (x < 0 || x > width - 1 || y < 0 || y > height - 1) continue;   // black
        const x0 = Math.floor(x);
        const y0 = Math.floor(y);
        const x1 = Math.min(x0 + 1, width - 1);
        const y1 = Math.min(y0 + 1, height - 1);
        const fx = x - x0;
        const fy = y - y0;
        for (let ch = 0; ch < 3; ch += 1) {
            const p00 = raw[(y0 * width + x0) * channels + ch];
            const p10 = raw[(y0 * width + x1) * channels + ch];
            const p01 = raw[(y1 * width + x0) * channels + ch];
            const p11 = raw[(y1 * width + x1) * channels + ch];
            out[dst + ch] = (p00 * (1 - fx) + p10 * fx) * (1 - fy)
                + (p01 * (1 - fx) + p11 * fx) * fy;
        }
    }
    return out;
}

/**
 * Map a detection box from processed-view coordinates back into
 * published-frame coordinates. The transform bows straight edges, so the
 * box's corners and edge midpoints are pushed through the same ray function
 * the sampler uses and the enclosing axis-aligned box is returned — the
 * published-space box that fully contains the subject the model saw.
 */
function mapProcessedBox(bbox, width, height, strength) {
    if (!bbox) return bbox;
    const x1 = bbox.cx - bbox.w / 2;
    const x2 = bbox.cx + bbox.w / 2;
    const y1 = bbox.cy - bbox.h / 2;
    const y2 = bbox.cy + bbox.h / 2;
    const points = [
        [x1, y1], [bbox.cx, y1], [x2, y1],
        [x1, bbox.cy], [x2, bbox.cy],
        [x1, y2], [bbox.cx, y2], [x2, y2]
    ];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [fx, fy] of points) {
        const p = processedPoint(fx * width, fy * height, width, height, strength);
        const nx = p.x / width;
        const ny = p.y / height;
        if (nx < minX) minX = nx;
        if (nx > maxX) maxX = nx;
        if (ny < minY) minY = ny;
        if (ny > maxY) maxY = ny;
    }
    const clamp01 = (n) => Math.min(1, Math.max(0, n));
    minX = clamp01(minX);
    maxX = clamp01(maxX);
    minY = clamp01(minY);
    maxY = clamp01(maxY);
    return {
        cx: (minX + maxX) / 2,
        cy: (minY + maxY) / 2,
        w: maxX - minX,
        h: maxY - minY
    };
}

// Guarded so the pure decode helpers below can be required directly by unit
// tests without a worker host — `parentPort` is null outside a Worker.
if (parentPort) {
    parentPort.on("message", async (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.kind === "infer") return infer(msg);
        if (msg.kind === "forget") {
            signatures.delete(msg.camId);
            motionDiffers.delete(msg.camId);
            return;
        }
        if (msg.kind === "shutdown") {
            try { if (session) await session.release(); } catch (_) { /* ignore */ }
            process.exit(0);
        }
    });

    init();
}

module.exports = {
    decodeYolo, iou, buildSignature, checkMotion,
    clampStrength, processedPoint, sampleProcessedFrame, mapProcessedBox
};
