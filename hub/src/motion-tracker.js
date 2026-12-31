"use strict";

/**
 * Pixel-motion tracking: follow the moving patch itself, not the model.
 *
 * The person model is the only thing that can open a session, and on a soft
 * peephole image it sometimes recognises nobody in a pass that is plainly
 * there — dark clothes against a dark doorway, motion blur, a bad angle.
 * The pixel evidence for those passes exists (the motion gate saw it and
 * threw it away), so this module keeps it: diff each detector frame against
 * the previous one, cluster the changed cells into blobs, thread the blobs
 * into tracks with the same discipline tracker.js applies to model boxes,
 * and report when a track looks like something person-sized moving through
 * the scene. The session layer turns a qualifying track into a "motion"
 * event — a clip and a log line, honestly labelled as movement rather than
 * a recognised person.
 *
 * ============================================================================
 *  Pipeline
 * ============================================================================
 *
 *   RGB frame (the detector's 320x320 working frame)
 *     -> computeChangedGrid: per-pixel luma delta vs the previous frame,
 *        reduced to a 40x30 grid of changed / unchanged cells
 *     -> extractBlobs: 8-connected components over the grid, each with a
 *        normalized bbox, an area fraction, and a bottom-centre anchor
 *     -> MotionTracker: greedy nearest-anchor association across ticks,
 *        accumulating path / displacement / peak area per track
 *     -> qualifiesMotionTrack: sustained + person-sized + actually travelled
 *
 * The per-pixel delta (12 gray levels) is the motion gate's own noise floor
 * (SIG_NOISE_FLOOR in detector.worker.js), so "changed" means the same thing
 * in both places: the gate asks "did enough of the frame change to wake the
 * model", this asks "where, and did it keep moving like a subject".
 *
 * Everything here is pure — frames and timestamps in, tracks out, no I/O and
 * no timers — so the unit tests and the recorded-footage replay drive the
 * exact code the worker runs.
 */

const GRID_COLS = 40;
const GRID_ROWS = 30;
const GRID_CELLS = GRID_COLS * GRID_ROWS;

// Per-pixel luma delta that counts as change. Matches the motion gate's
// SIG_NOISE_FLOOR (detector.worker.js) so sensor noise reads the same way.
const PIXEL_DELTA = 12;

// A cell counts as changed when at least this fraction of its pixels moved.
// One cell is 8x~11 px of the 320x320 working frame; a real subject edge
// crossing a cell moves most of it, while noise and compression shimmer move
// a scattered few percent.
const DEFAULT_CELL_FRACTION = 0.3;

const DEFAULT_THRESHOLDS = {
    minSeconds: 1.2,    // shorter than this and it might be a glitch
    minArea: 0.004,     // ~5 grid cells: below this it's a speck
    maxArea: 0.45,      // bigger than this is a lighting change, not a subject
    minTravel: 0.08     // frame-widths of net travel (or 2.5x that in path)
};

// Association constants mirror tracker.js: at 2 Hz a walking subject moves a
// few percent of the frame per tick, so a time-scaled radius with a hard
// ceiling associates them without gluing strangers together.
const DEFAULT_MAX_SPEED = 1.2;           // frame-widths per second
const DEFAULT_MAX_MATCH_DISTANCE = 0.75;
const DEFAULT_MAX_MISSED_TICKS = 4;
const MAX_TRACK_POINTS = 240;            // 2 min at 2 Hz, as in tracker.js

let nextTrackId = 1;

function clamp01(n) {
    if (!isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
}

function distance(a, b) {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return Math.sqrt(dx * dx + dy * dy);
}

/** Rec. 601 luma, integer-weighted — the same weights buildSignature uses. */
function lumaAt(rgb, i) {
    return (rgb[i] * 77 + rgb[i + 1] * 150 + rgb[i + 2] * 29) >> 8;
}

/**
 * Diff two RGB frames into a grid of changed cells.
 *
 * @param {Uint8Array|Buffer} prevRgb  Previous frame, width*height*3 bytes.
 * @param {Uint8Array|Buffer} rgb      Current frame, same layout.
 * @param {number} width
 * @param {number} height
 * @param {object} [opts]
 * @param {number} [opts.pixelDelta]        Per-pixel luma delta (default 12).
 * @param {number} [opts.cellFraction]      Changed-pixel fraction per cell.
 * @param {number} [opts.cols] [opts.rows]  Grid size (default 40x30).
 * @returns {{changed: Uint8Array, fractions: Float32Array,
 *            cellAreas: Float32Array, cols: number, rows: number}}
 *   `changed[i]` is 1 when cell i moved enough to count; `fractions[i]` is
 *   the raw changed-pixel fraction (kept for tuning); `cellAreas[i]` is the
 *   cell's share of the frame's pixels, so blob areas are pixel-true even
 *   where grid rows don't divide the frame height evenly.
 */
function computeChangedGrid(prevRgb, rgb, width, height, opts = {}) {
    const cols = opts.cols || GRID_COLS;
    const rows = opts.rows || GRID_ROWS;
    const pixelDelta = opts.pixelDelta ?? PIXEL_DELTA;
    const cellFraction = opts.cellFraction ?? DEFAULT_CELL_FRACTION;
    const cells = cols * rows;

    const changed = new Uint8Array(cells);
    const fractions = new Float32Array(cells);
    const cellAreas = new Float32Array(cells);

    for (let row = 0; row < rows; row += 1) {
        const y0 = Math.floor((row * height) / rows);
        const y1 = Math.floor(((row + 1) * height) / rows);
        for (let col = 0; col < cols; col += 1) {
            const x0 = Math.floor((col * width) / cols);
            const x1 = Math.floor(((col + 1) * width) / cols);
            const total = Math.max(1, (x1 - x0) * (y1 - y0));
            let moved = 0;
            for (let y = y0; y < y1; y += 1) {
                let i = (y * width + x0) * 3;
                for (let x = x0; x < x1; x += 1, i += 3) {
                    const d = lumaAt(rgb, i) - lumaAt(prevRgb, i);
                    if (d > pixelDelta || d < -pixelDelta) moved += 1;
                }
            }
            const idx = row * cols + col;
            fractions[idx] = moved / total;
            cellAreas[idx] = total / (width * height);
            changed[idx] = fractions[idx] >= cellFraction ? 1 : 0;
        }
    }
    return { changed, fractions, cellAreas, cols, rows };
}

/**
 * Cluster changed cells into blobs (8-connected components).
 *
 * @param {Uint8Array} changed  Grid from computeChangedGrid.
 * @param {number} cols
 * @param {number} rows
 * @param {Float32Array} [cellAreas]  Per-cell frame-area shares; uniform
 *   cells are assumed when omitted.
 * @returns {Array<{bbox: {cx, cy, w, h}, areaFraction: number,
 *                  anchor: {x, y}, cellCount: number}>}
 *   Boxes are normalized centre-form, the same shape detections use, and the
 *   anchor is the box's bottom-centre — feet, matching zones.js.
 */
function extractBlobs(changed, cols, rows, cellAreas) {
    const cells = cols * rows;
    const seen = new Uint8Array(cells);
    const blobs = [];
    const stack = [];

    for (let start = 0; start < cells; start += 1) {
        if (!changed[start] || seen[start]) continue;

        let minCol = cols;
        let maxCol = -1;
        let minRow = rows;
        let maxRow = -1;
        let cellCount = 0;
        let area = 0;

        stack.length = 0;
        stack.push(start);
        seen[start] = 1;
        while (stack.length) {
            const idx = stack.pop();
            const col = idx % cols;
            const row = (idx - col) / cols;
            if (col < minCol) minCol = col;
            if (col > maxCol) maxCol = col;
            if (row < minRow) minRow = row;
            if (row > maxRow) maxRow = row;
            cellCount += 1;
            area += cellAreas ? cellAreas[idx] : 1 / cells;

            for (let dr = -1; dr <= 1; dr += 1) {
                const nr = row + dr;
                if (nr < 0 || nr >= rows) continue;
                for (let dc = -1; dc <= 1; dc += 1) {
                    if (dr === 0 && dc === 0) continue;
                    const nc = col + dc;
                    if (nc < 0 || nc >= cols) continue;
                    const nIdx = nr * cols + nc;
                    if (changed[nIdx] && !seen[nIdx]) {
                        seen[nIdx] = 1;
                        stack.push(nIdx);
                    }
                }
            }
        }

        const x1 = minCol / cols;
        const x2 = (maxCol + 1) / cols;
        const y1 = minRow / rows;
        const y2 = (maxRow + 1) / rows;
        const bbox = {
            cx: (x1 + x2) / 2,
            cy: (y1 + y2) / 2,
            w: x2 - x1,
            h: y2 - y1
        };
        blobs.push({
            bbox,
            areaFraction: area,
            anchor: { x: clamp01(bbox.cx), y: clamp01(bbox.cy + bbox.h / 2) },
            cellCount
        });
    }
    return blobs;
}

/**
 * Stateful per-camera differ: holds the previous frame and returns the
 * current frame's blobs. The detector worker keeps one per camera; the
 * first frame after construction (or a size change) yields no blobs,
 * exactly like the motion gate's first-frame rule.
 */
class FrameDiffer {
    constructor(opts = {}) {
        this.opts = opts;
        this.prev = null;
        this.width = 0;
        this.height = 0;
    }

    reset() {
        this.prev = null;
    }

    /**
     * @param {Uint8Array|Buffer} rgb  width*height*3 bytes.
     * @returns {Array} blobs (see extractBlobs); [] on the first frame.
     */
    blobsFor(rgb, width, height) {
        if (!rgb || rgb.length < width * height * 3) return [];
        if (!this.prev || this.width !== width || this.height !== height) {
            this.prev = Uint8Array.from(rgb.subarray(0, width * height * 3));
            this.width = width;
            this.height = height;
            return [];
        }
        const { changed, cellAreas, cols, rows } = computeChangedGrid(
            this.prev, rgb, width, height, this.opts
        );
        this.prev = Uint8Array.from(rgb.subarray(0, width * height * 3));
        return extractBlobs(changed, cols, rows, cellAreas);
    }
}

/**
 * Does this track look like a subject moving through the scene?
 *
 * Sustained (at least minSeconds), person-sized at its peak (between
 * minArea and maxArea of the frame), and it actually went somewhere:
 * either its net displacement clears minTravel, or its path — pacing,
 * approaching, a curved route — is at least 2.5x that. A stationary flicker
 * (a light switching, a shadow edge shimmering) satisfies the first two and
 * fails the third, which is the whole point of tracking instead of gating.
 */
function qualifiesMotionTrack(track, thresholds, asOf) {
    const cfg = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
    if (!track) return false;
    const end = (typeof asOf === "number" && isFinite(asOf)) ? asOf : track.lastSeenAt;
    if (end - track.firstSeenAt < cfg.minSeconds * 1000) return false;
    if (track.peakAreaFraction < cfg.minArea) return false;
    if (track.peakAreaFraction > cfg.maxArea) return false;
    const displacement = distance(track.firstAnchor, track.lastAnchor);
    return displacement >= cfg.minTravel || track.pathLength >= 2.5 * cfg.minTravel;
}

/**
 * Threads per-tick blobs into tracks. Deliberately shaped like tracker.js's
 * Tracker — same greedy association, same track fields — so a motion track
 * can go through classifyTrack and summarizeTrack unchanged.
 */
class MotionTracker {
    /**
     * @param {object} [opts]
     * @param {number} [opts.maxMissedTicks]
     * @param {number} [opts.maxSpeed]          Frame-widths per second.
     * @param {number} [opts.maxMatchDistance]
     * @param {Function} [opts.now]             Time source override (tests).
     */
    constructor({ maxMissedTicks, maxSpeed, maxMatchDistance, now } = {}) {
        this.maxMissedTicks = maxMissedTicks ?? DEFAULT_MAX_MISSED_TICKS;
        this.maxSpeed = maxSpeed ?? DEFAULT_MAX_SPEED;
        this.maxMatchDistance = maxMatchDistance ?? DEFAULT_MAX_MATCH_DISTANCE;
        this.now = now || Date.now;
        this.tracks = new Map();     // trackId -> track
    }

    _matchRadius(track, t) {
        const elapsedSec = Math.max(0.05, (t - track.lastSeenAt) / 1000);
        return Math.min(this.maxSpeed * elapsedSec, this.maxMatchDistance);
    }

    /**
     * Feed one tick's blobs.
     *
     * @param {Array} blobs        From extractBlobs / FrameDiffer.
     * @param {number} [ts]
     * @param {object} [thresholds]  Qualification thresholds (settings-driven).
     * @returns {{active: object[], ended: object[], qualified: object[]}}
     *   `qualified` holds tracks that crossed qualification on this tick and
     *   have never been reported — each track is reported exactly once.
     */
    update(blobs, ts, thresholds) {
        const t = (typeof ts === "number" && isFinite(ts)) ? ts : this.now();
        const list = (blobs || []).filter((b) => b && b.bbox && b.anchor);

        const unmatchedTracks = new Set(this.tracks.keys());
        const unmatchedBlobs = new Set(list.map((_, i) => i));

        const pairs = [];
        for (const trackId of unmatchedTracks) {
            const track = this.tracks.get(trackId);
            const radius = this._matchRadius(track, t);
            for (const idx of unmatchedBlobs) {
                const d = distance(track.lastAnchor, list[idx].anchor);
                if (d <= radius) pairs.push({ trackId, idx, d });
            }
        }
        pairs.sort((a, b) => a.d - b.d);

        for (const pair of pairs) {
            if (!unmatchedTracks.has(pair.trackId) || !unmatchedBlobs.has(pair.idx)) continue;
            unmatchedTracks.delete(pair.trackId);
            unmatchedBlobs.delete(pair.idx);
            this._extend(this.tracks.get(pair.trackId), list[pair.idx], t);
        }

        for (const idx of unmatchedBlobs) this._begin(list[idx], t);

        const ended = [];
        for (const trackId of unmatchedTracks) {
            const track = this.tracks.get(trackId);
            track.missedTicks += 1;
            if (track.missedTicks > this.maxMissedTicks) {
                this.tracks.delete(trackId);
                ended.push(track);
            }
        }

        const qualified = [];
        for (const track of this.tracks.values()) {
            if (!track.qualified && qualifiesMotionTrack(track, thresholds, t)) {
                track.qualified = true;
                qualified.push(track);
            }
        }

        return { active: [...this.tracks.values()], ended, qualified };
    }

    /** Close every open track — camera disconnected, session forced to end. */
    flush() {
        const all = [...this.tracks.values()];
        this.tracks.clear();
        return all;
    }

    /** The track that best represents what's happening: longest-lived. */
    primary() {
        let best = null;
        for (const track of this.tracks.values()) {
            if (!best || track.firstSeenAt < best.firstSeenAt) best = track;
        }
        return best;
    }

    get activeCount() {
        return this.tracks.size;
    }

    _begin(blob, t) {
        const area = blob.areaFraction || 0;
        const track = {
            id: nextTrackId++,
            firstSeenAt: t,
            lastSeenAt: t,
            missedTicks: 0,
            points: [{ x: blob.anchor.x, y: blob.anchor.y, t }],
            lastAnchor: { ...blob.anchor },
            firstAnchor: { ...blob.anchor },
            firstArea: area,
            lastArea: area,
            maxArea: area,
            peakAreaFraction: area,
            maxConfidence: 0,
            detectionCount: 1,
            pathLength: 0,
            bbox: blob.bbox,
            zoneVisits: [],
            qualified: false
        };
        this.tracks.set(track.id, track);
        return track;
    }

    _extend(track, blob, t) {
        track.pathLength += distance(track.lastAnchor, blob.anchor);
        track.lastAnchor = { ...blob.anchor };
        track.lastSeenAt = t;
        track.missedTicks = 0;
        track.detectionCount += 1;
        track.bbox = blob.bbox;
        const area = blob.areaFraction || 0;
        track.lastArea = area;
        if (area > track.maxArea) track.maxArea = area;
        if (area > track.peakAreaFraction) track.peakAreaFraction = area;

        track.points.push({ x: blob.anchor.x, y: blob.anchor.y, t });
        if (track.points.length > MAX_TRACK_POINTS) {
            track.points.splice(Math.floor(track.points.length / 2), 1);
        }
    }
}

module.exports = {
    GRID_COLS,
    GRID_ROWS,
    PIXEL_DELTA,
    DEFAULT_CELL_FRACTION,
    DEFAULT_THRESHOLDS,
    computeChangedGrid,
    extractBlobs,
    FrameDiffer,
    MotionTracker,
    qualifiesMotionTrack
};
