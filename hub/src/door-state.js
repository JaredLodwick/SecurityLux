"use strict";

/**
 * Door open/closed state tracking for zones of kind "door".
 *
 * ============================================================================
 *  Why this exists
 * ============================================================================
 *
 * Events are person-shaped: a session starts when the model sees someone.
 * But some facts worth logging have no person in them — most obviously a
 * door opening. The trash room door on the door camera is the case that
 * motivated this: someone walks up, opens it, and stands *silhouetted
 * inside the lit doorway*, which is exactly the pose the person model is
 * worst at (measured 2026-11-26: the clearest frame of that person scored
 * 0.064 against a 0.20 threshold, and the doorway frames scored nothing at
 * all). The event was missed even though the door itself announced it as
 * loudly as anything in the scene: a black rectangle turning bright white.
 *
 * So door zones get their own watcher. It is deliberately *not* part of the
 * SessionManager — person sessions and door sessions are independent facts
 * that routinely overlap (someone opens the door while a person event is
 * already recording), and forcing them through one per-camera session slot
 * would put the proven person path at risk for a new feature's sake.
 *
 * ============================================================================
 *  The signal
 * ============================================================================
 *
 * Each sample reduces the newest frame to a small grayscale grid (the same
 * 64x48 the clip-direction pass uses) and computes:
 *
 *     value = mean luma inside the door zone − mean luma everywhere else
 *
 * Relative, not absolute, on purpose: the hallway's sunlight swings and the
 * camera's auto-brightness gamma steps move the whole frame together, so
 * they cancel in the difference. What survives is the door itself changing
 * against its surroundings. Calibrated 2026-11-26 on real footage with the
 * Trash room zone: closed reads +8..+34, open reads +105 — a wide, clean
 * gap with room for a hysteresis deadband between the two thresholds.
 *
 * A flip is only believed once the new reading has held for
 * `doors.sustainSeconds`. The replay of that same morning shows why the
 * sustain matters as much as the thresholds: the 07:42 passerby, moving
 * around close to the camera in front of the doors, lit the zone in bursts
 * peaking at +125 — *above* the real opening's +114 — but no burst lasted
 * longer than ~1.5 s, while the real opening held for ~14 s. The 3 s
 * default sustain sits between those two numbers.
 *
 * ============================================================================
 *  Baseline learning
 * ============================================================================
 *
 * A watcher that boots while the door is already open must not fire an
 * "opened" event for a door it never saw open. So each zone starts
 * "unknown": the first reading that holds for the sustain window becomes
 * the baseline state, silently. Only flips *away from an established
 * baseline* create events. Symmetrically, a door learned open at boot that
 * later closes produces no event either — the close flip is reported by
 * the tracker but the watcher has no session to end, and ignores it.
 *
 * ============================================================================
 *  Cost
 * ============================================================================
 *
 * Hub-side only, on frames the hub already receives — the camera Pi and its
 * fragile WiFi see no extra load at all. One small sharp decode per sample
 * (~10 ms) at 2 samples/second per camera with door zones, against the
 * detector's ~150 ms neural net at the same rate. The state machine and
 * signal maths are pure and exported, so the whole thing can be replayed
 * over recorded footage in tests before it is trusted live.
 */

const { pointInPolygon } = require("./zones");
const { describeDoorOpen } = require("./describe");

// Sample grid. 64x48 matches the clip-direction pass's thumbnails: coarse
// enough that a decode costs almost nothing, fine enough that a doorway
// still covers a few hundred cells.
const GRID_W = 64;
const GRID_H = 48;

// How often each camera with door zones is sampled. Door swings take about
// a second and the sustain window is measured in wall-clock time, so 2 Hz
// is plenty; sampling faster would only decode more identical frames.
const SAMPLE_MS = 500;

// A frame older than this is not evidence about the door *now* — the camera
// has stalled or disconnected, and its last frame must not keep the state
// machine fed. Matches the detector's STALE_FRAME_MS.
const STALE_FRAME_MS = 5_000;

// ======================================================================
//  Signal (pure)
// ======================================================================

/**
 * Rasterise a zone polygon onto the sample grid.
 *
 * Cell centres decide membership, using the same point-in-polygon the zone
 * system uses for detection anchors, so the region measured here is the
 * region the user drew.
 *
 * @param {Array<{x: number, y: number}>} points  Normalized 0-1 polygon.
 * @returns {{ mask: Uint8Array, count: number }}
 */
function buildMask(points, gridW = GRID_W, gridH = GRID_H) {
    const mask = new Uint8Array(gridW * gridH);
    let count = 0;
    if (!Array.isArray(points) || points.length < 3) return { mask, count };
    for (let cy = 0; cy < gridH; cy += 1) {
        const y = (cy + 0.5) / gridH;
        for (let cx = 0; cx < gridW; cx += 1) {
            const x = (cx + 0.5) / gridW;
            if (pointInPolygon(points, x, y)) {
                mask[cy * gridW + cx] = 1;
                count += 1;
            }
        }
    }
    return { mask, count };
}

/**
 * The door signal for one frame: how much brighter the zone is than the
 * rest of the view, in luma points (0-255 scale).
 *
 * The reference excludes *every* door zone on the camera (pass the union
 * mask), not just this one — otherwise two doors would pollute each
 * other's baseline, and a door would partly be compared against itself.
 *
 * @param {Uint8Array} grid        GRID_W*GRID_H grayscale cells.
 * @param {Uint8Array} zoneMask    This zone's cells.
 * @param {Uint8Array} excludeMask Union of all door-zone cells on the cam.
 * @returns {{ value: number, zoneMean: number, restMean: number } | null}
 *   Null when either side has no cells to average.
 */
function relativeBrightness(grid, zoneMask, excludeMask) {
    if (!grid || !zoneMask) return null;
    let zoneSum = 0;
    let zoneCount = 0;
    let restSum = 0;
    let restCount = 0;
    for (let i = 0; i < grid.length; i += 1) {
        if (zoneMask[i]) {
            zoneSum += grid[i];
            zoneCount += 1;
        } else if (!excludeMask || !excludeMask[i]) {
            restSum += grid[i];
            restCount += 1;
        }
    }
    if (zoneCount === 0 || restCount === 0) return null;
    const zoneMean = zoneSum / zoneCount;
    const restMean = restSum / restCount;
    return { value: zoneMean - restMean, zoneMean, restMean };
}

// ======================================================================
//  State machine (pure)
// ======================================================================

/**
 * One door zone's open/closed state, with hysteresis and sustain.
 *
 * Readings classify three ways against the thresholds: "open" (>= open
 * threshold), "closed" (<= close threshold), or deadband (between them —
 * no opinion). A flip needs the *same* opposing reading on every sample
 * for the whole sustain window; a deadband or same-side sample restarts
 * the candidacy. That strictness is the point: the cost of a missed beat
 * is a second's delay, the cost of a flicker is a false event in a
 * security log.
 *
 * The flip is timestamped at the *first* sample of the winning run, not
 * the moment the sustain expired — the door started opening when the
 * light first spilled, and the event's start (and its clip's pre-roll
 * anchor) should say so.
 */
class DoorTracker {
    constructor() {
        this.state = "unknown";        // "unknown" | "closed" | "open"
        this.candidate = null;         // { to, since } | null
        this.lastValue = null;
    }

    /**
     * @param {number} value   Relative brightness for this sample.
     * @param {number} t       Sample time (ms).
     * @param {object} opts    { openThreshold, closeThreshold, sustainMs }
     * @returns {{ type: "opened" | "closed", atMs: number } | null}
     *   A flip *away from an established baseline*. Baseline learning
     *   returns null — callers can distinguish via `tracker.state`.
     */
    observe(value, t, { openThreshold, closeThreshold, sustainMs }) {
        this.lastValue = value;
        const reading = value >= openThreshold ? "open"
            : value <= closeThreshold ? "closed"
            : null;

        if (reading === null || reading === this.state) {
            this.candidate = null;
            return null;
        }

        if (!this.candidate || this.candidate.to !== reading) {
            this.candidate = { to: reading, since: t };
        }
        if (t - this.candidate.since < sustainMs) return null;

        const atMs = this.candidate.since;
        const wasKnown = this.state !== "unknown";
        this.state = reading;
        this.candidate = null;
        if (!wasKnown) return null;    // baseline learned — silence, by design
        return { type: reading === "open" ? "opened" : "closed", atMs };
    }
}

// ======================================================================
//  Frame decoding
// ======================================================================

/**
 * Reduce a camera JPEG to the sample grid. Mirrors the recorder's
 * thumbnail path: sharp on the main thread, lazy-required so a missing
 * native module degrades door tracking instead of hub boot.
 *
 * @param {Buffer} jpeg
 * @returns {Promise<Uint8Array>} GRID_W*GRID_H grayscale cells.
 */
async function decodeGrid(jpeg) {
    // eslint-disable-next-line global-require
    const sharp = require("sharp");
    const { data } = await sharp(jpeg)
        .resize(GRID_W, GRID_H, { fit: "fill" })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

// ======================================================================
//  Watcher
// ======================================================================

/**
 * Owns the per-camera sample loops and the door event sessions.
 *
 * A door session mirrors a person session's shape — recorder with pre-roll,
 * a store row inserted at the start and finalized at the end, a thumbnail,
 * the finalized-event webhook — but its lifecycle is driven by the door
 * state machine rather than the tracker: it opens when the door does and
 * ends when the door closes, so the row's duration is the true open time.
 * One deliberate deviation from the person path: `recording.maxClipSeconds`
 * caps the *clip* (the recorder is post-rolled and released) without
 * ending the *event*, so a door left open all afternoon is one event with
 * a five-minute clip, not a string of split events.
 */
class DoorWatcher {
    /**
     * @param {object} opts
     * @param {object} opts.store
     * @param {object} opts.settings                SettingsService.
     * @param {string} opts.clipsRoot
     * @param {Function} opts.recorderFactory       `(cam, opts) => Recorder` (same factory SessionManager gets).
     * @param {Function} opts.getCam                `(camId) => cam record`.
     * @param {Function} [opts.getZones]            `(camId) => zone[]`.
     * @param {object} [opts.storage]               StorageManager; gates recording when disk is low.
     * @param {Function} [opts.onEventFinalized]    `(event)` — drives the webhook.
     * @param {Function} [opts.onClipFinalized]     `(rowId)` — clip complete on disk.
     * @param {Function} [opts.isClockSane]         `() => boolean`; events are not written while the clock is wrong.
     * @param {Function} [opts.decode]              `(jpeg) => Promise<Uint8Array>` — tests/replay inject this.
     * @param {object} [opts.logger]
     * @param {Function} [opts.now]                 Time source override (tests/replay).
     */
    constructor({
        store, settings, clipsRoot, recorderFactory, getCam, getZones,
        storage, onEventFinalized, onClipFinalized, isClockSane, decode, logger, now
    }) {
        if (!store) throw new Error("DoorWatcher: store is required");
        if (!settings) throw new Error("DoorWatcher: settings is required");
        if (typeof recorderFactory !== "function") throw new Error("DoorWatcher: recorderFactory is required");
        if (typeof getCam !== "function") throw new Error("DoorWatcher: getCam is required");

        this.store = store;
        this.settings = settings;
        this.clipsRoot = clipsRoot;
        this.recorderFactory = recorderFactory;
        this.getCam = getCam;
        this.getZones = getZones || (() => []);
        this.storage = storage || null;
        this.onEventFinalized = onEventFinalized || (() => {});
        this.onClipFinalized = onClipFinalized || (() => {});
        this.isClockSane = isClockSane || (() => true);
        this.decode = decode || decodeGrid;
        this.log = logger || console;
        this.now = now || Date.now;

        this.cams = new Map();         // camId -> { cam, timer, lastSeq, pending, trackers, masksKey, masks }
        this.sessions = new Map();     // `${camId}:${zoneId}` -> door session
        this._pendingEnds = new Set();
    }

    // ---- lifecycle ---------------------------------------------------

    attachCam(cam) {
        if (!cam || !cam.id) return;
        if (this.cams.has(cam.id)) return;
        this.cams.set(cam.id, {
            cam, timer: null, lastSeq: -1, pending: false,
            trackers: new Map(), masksKey: null, masks: null
        });
        this._schedule(cam.id);
    }

    /** Stop every sample loop. Open sessions are the caller's to end first (forceEndAll). */
    stop() {
        for (const entry of this.cams.values()) {
            if (entry.timer) clearTimeout(entry.timer);
        }
        this.cams.clear();
    }

    /** Resolve once every in-flight session teardown has finished. */
    async drain() {
        while (this._pendingEnds.size) {
            await Promise.allSettled([...this._pendingEnds]);
        }
    }

    _trackEnd(promise) {
        this._pendingEnds.add(promise);
        promise
            .catch((err) => this.log.warn(`[hub] door session end error: ${err && err.message}`))
            .finally(() => this._pendingEnds.delete(promise));
        return promise;
    }

    /** End any open door session on this camera (disconnect, shutdown). */
    async forceEnd(camId, reason) {
        const t = this.now();
        const ends = [];
        for (const [key, sess] of this.sessions) {
            if (sess.camId !== camId) continue;
            ends.push(this._trackEnd(this._endSession(key, t, reason || "force-end")));
        }
        await Promise.allSettled(ends);
        await this.drain();
        return ends.length;
    }

    async forceEndAll(reason) {
        const camIds = [...new Set([...this.sessions.values()].map((s) => s.camId))];
        await Promise.all(camIds.map((id) => this.forceEnd(id, reason)));
        await this.drain();
    }

    /** Live door states for one camera — powers the status endpoint. */
    statesFor(camId) {
        const entry = this.cams.get(camId);
        if (!entry) return [];
        const out = [];
        for (const [zoneId, tracked] of entry.trackers) {
            out.push({ zone_id: zoneId, name: tracked.zone.name, state: tracked.tracker.state });
        }
        return out;
    }

    isOpen(camId, zoneId) {
        return this.sessions.has(`${camId}:${zoneId}`);
    }

    // ---- sampling ------------------------------------------------------

    _schedule(camId) {
        const entry = this.cams.get(camId);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
            this._tick(camId).catch((err) => {
                this.log.warn(`[hub] door watcher tick error: ${err && err.message}`);
            });
        }, SAMPLE_MS);
        if (typeof entry.timer.unref === "function") entry.timer.unref();
    }

    async _tick(camId) {
        const entry = this.cams.get(camId);
        if (!entry) return;
        try {
            if (entry.pending) return;
            const { cam } = entry;
            if (!cam.connected || cam.desiredState !== "on") return;
            if (!this.isClockSane()) return;

            if (!this.settings.get("doors.enabled", camId)) {
                // Switched off: close out anything open and forget all
                // baselines, so re-enabling relearns silently rather than
                // firing on a state that predates the switch.
                if (this._hasSessionsFor(camId)) {
                    await this.forceEnd(camId, "doors-disabled");
                }
                entry.trackers.clear();
                entry.masks = null;
                entry.masksKey = null;
                return;
            }

            const frame = cam.frameBuffer ? cam.frameBuffer.latest() : null;
            if (!frame || !frame.jpeg) return;
            if (frame.seq === entry.lastSeq) return;
            if (this.now() - frame.ts > STALE_FRAME_MS) return;
            entry.lastSeq = frame.seq;

            entry.pending = true;
            try {
                await this.sampleFrame(camId, frame.jpeg, frame.ts);
            } finally {
                entry.pending = false;
            }
        } finally {
            this._schedule(camId);
        }
    }

    /**
     * Run one frame through the state machines. The tick calls this with
     * the newest buffered frame; tests and the offline replay call it
     * directly with recorded frames and their true timestamps.
     *
     * @param {string} camId
     * @param {Buffer} jpeg
     * @param {number} t   Frame timestamp (ms).
     */
    async sampleFrame(camId, jpeg, t) {
        const entry = this.cams.get(camId);
        if (!entry) return;

        const zones = (this.getZones(camId) || []).filter((z) => z && z.kind === "door");

        // Zones that vanished (or stopped being doors) since the last
        // sample: end any open session they had and forget their state.
        for (const [zoneId, tracked] of entry.trackers) {
            if (zones.some((z) => z.id === zoneId)) continue;
            entry.trackers.delete(zoneId);
            if (this.sessions.has(`${camId}:${zoneId}`)) {
                await this._trackEnd(this._endSession(`${camId}:${zoneId}`, t, "zone-removed"));
            }
            this.log.info(`[hub] door zone "${tracked.zone.name}" on ${camId} is no longer tracked`);
        }
        if (!zones.length) return;

        let grid;
        try {
            grid = await this.decode(jpeg);
        } catch (err) {
            this.log.warn(`[hub] door watcher decode failed for ${camId}: ${err && err.message}`);
            return;
        }
        if (!grid || grid.length !== GRID_W * GRID_H) return;

        const masks = this._masksFor(entry, zones);
        const thresholds = {
            openThreshold: this.settings.get("doors.openThreshold", camId),
            closeThreshold: 0,
            sustainMs: this.settings.get("doors.sustainSeconds", camId) * 1000
        };
        // Hysteresis needs the close threshold strictly below the open one;
        // the schema bounds them apart, but a config file could still land
        // them crossed — clamp rather than wedge the state machine.
        thresholds.closeThreshold = Math.min(
            this.settings.get("doors.closeThreshold", camId),
            thresholds.openThreshold - 1
        );

        for (const zone of zones) {
            const built = masks.get(zone.id);
            if (!built || built.count === 0) continue;
            const signal = relativeBrightness(grid, built.mask, masks.union);
            if (!signal) continue;

            let tracked = entry.trackers.get(zone.id);
            if (!tracked) {
                tracked = { zone, tracker: new DoorTracker() };
                entry.trackers.set(zone.id, tracked);
            }
            tracked.zone = zone;

            const sess = this.sessions.get(`${camId}:${zone.id}`);
            if (sess && signal.value > sess.peakSignal) sess.peakSignal = signal.value;

            const flip = tracked.tracker.observe(signal.value, t, thresholds);
            if (!flip) continue;
            if (flip.type === "opened") {
                this._startSession(camId, zone, flip.atMs, signal.value);
            } else {
                await this._trackEnd(this._endSession(`${camId}:${zone.id}`, flip.atMs, "door-closed"));
            }
        }

        this._capRecordings(camId, t);
    }

    /** Rasterised masks per zone plus their union, rebuilt when zones change. */
    _masksFor(entry, zones) {
        const key = zones.map((z) => `${z.id}:${JSON.stringify(z.points)}`).join("|");
        if (entry.masksKey === key && entry.masks) return entry.masks;

        const perZone = new Map();
        const union = new Uint8Array(GRID_W * GRID_H);
        for (const zone of zones) {
            const built = buildMask(zone.points);
            perZone.set(zone.id, built);
            for (let i = 0; i < union.length; i += 1) {
                if (built.mask[i]) union[i] = 1;
            }
        }
        const masks = { get: (id) => perZone.get(id), union };
        entry.masks = masks;
        entry.masksKey = key;
        return masks;
    }

    // ---- sessions --------------------------------------------------------

    _hasSessionsFor(camId) {
        for (const sess of this.sessions.values()) {
            if (sess.camId === camId) return true;
        }
        return false;
    }

    _startSession(camId, zone, t, signalValue) {
        const cam = this.getCam(camId);
        if (!cam) return;
        const key = `${camId}:${zone.id}`;
        if (this.sessions.has(key)) return;      // tracker said open; already recording it

        const recordingOn = this.settings.get("recording.enabled", camId);
        const diskOk = !this.storage || this.storage.canRecord();

        let recorder = null;
        if (recordingOn && diskOk) {
            try {
                recorder = this.recorderFactory(cam, {
                    recordingCfg: this._recordingCfg(camId),
                    clipsRoot: this.clipsRoot,
                    frameBuffer: cam.frameBuffer || null,
                    startedAt: new Date(t),
                    eventType: "door",
                    logger: this.log
                });
                recorder.start();
            } catch (err) {
                this.log.warn(`[hub] door recorder failed to start for ${camId}: ${err && err.message}`);
                recorder = null;
            }
        }

        const skipReason = !recordingOn ? "recording-disabled"
            : !diskOk ? "storage-paused"
            : null;

        let rowId = null;
        try {
            rowId = this.store.insertSession({
                camId,
                type: "door",
                startedAtMs: t,
                metadata: {
                    zoneId: zone.id ?? null,
                    zoneName: zone.name,
                    ...(skipReason ? { clipSkipped: skipReason } : {})
                }
            });
        } catch (err) {
            this.log.warn(`[hub] store.insertSession (door) failed for ${camId}: ${err && err.message}`);
        }

        this.sessions.set(key, {
            camId,
            zoneId: zone.id,
            zoneName: zone.name,
            rowId,
            recorder,
            startedAt: t,
            peakSignal: signalValue,
            clipRelPath: null,       // set when the clip is capped at max length
            thumbRelPath: null
        });

        if (recorder && rowId) {
            recorder.writeThumbnail().then((rel) => {
                if (rel) {
                    try { this.store.setThumb(rowId, rel); } catch (_) { /* non-fatal */ }
                }
            }).catch(() => { /* logged inside */ });
        }

        this.log.info(
            `[hub] door opened cam=${camId} zone="${zone.name}" id=${rowId ?? "?"} ` +
            `signal=${signalValue.toFixed(1)}` + (skipReason ? ` (no clip: ${skipReason})` : "")
        );
    }

    async _endSession(key, t, reason) {
        const sess = this.sessions.get(key);
        if (!sess) return null;      // a close flip with no session: baseline was open
        this.sessions.delete(key);

        const { camId } = sess;
        const duration = t - sess.startedAt;
        const minClipMs = this.settings.get("recording.minClipSeconds", camId) * 1000;

        if (duration < minClipMs) {
            this.log.info(`[hub] door session dropped cam=${camId} zone="${sess.zoneName}" reason=below-min duration=${duration}ms`);
            if (sess.recorder) {
                try {
                    const res = await sess.recorder.stop();
                    await this._unlink(res.absPath);
                    await this._unlinkRel(res.thumbRelPath);
                } catch (_) { /* ignore */ }
            } else if (sess.clipRelPath) {
                await this._unlinkRel(sess.clipRelPath);
                await this._unlinkRel(sess.thumbRelPath);
            }
            if (sess.rowId) {
                try { this.store.deleteSession(sess.rowId); } catch (_) { /* ignore */ }
            }
            return null;
        }

        const description = describeDoorOpen({ zoneName: sess.zoneName });
        const clipPath = sess.recorder ? sess.recorder.relPath : sess.clipRelPath;
        const thumbPath = sess.recorder ? sess.recorder.thumbRelPath : sess.thumbRelPath;

        if (sess.rowId) {
            try {
                this.store.finalizeSession({
                    id: sess.rowId,
                    endedAtMs: t,
                    detectionCount: 0,
                    maxConfidence: null,
                    clipPath,
                    thumbPath,
                    clipBytes: null,
                    description,
                    behavior: "opened",
                    zones: [{
                        name: sess.zoneName, kind: "door",
                        enteredAt: sess.startedAt, leftAt: t
                    }],
                    track: null,
                    metadata: {
                        reason,
                        zoneId: sess.zoneId ?? null,
                        zoneName: sess.zoneName,
                        peakSignal: Math.round(sess.peakSignal * 10) / 10
                    }
                });
            } catch (err) {
                this.log.warn(`[hub] store.finalizeSession (door) failed for ${camId}: ${err && err.message}`);
            }
        }

        this.log.info(
            `[hub] door closed cam=${camId} zone="${sess.zoneName}" id=${sess.rowId ?? "?"} ` +
            `duration=${duration}ms reason=${reason}`
        );

        // Post-roll runs unawaited, exactly as on the person path: the event
        // is already visible, and the clip's size is patched in afterwards.
        // A session whose clip was already capped has nothing left to roll.
        if (sess.recorder) {
            const recorder = sess.recorder;
            recorder.beginPostRoll()
                .then(async (res) => {
                    await this._afterClip(sess.rowId, res);
                    if (sess.rowId) {
                        try { this.onClipFinalized(sess.rowId); } catch (_) { /* non-fatal */ }
                    }
                })
                .catch((err) => this.log.warn(`[hub] door post-roll failed: ${err && err.message}`));
        }

        if (sess.rowId) {
            try {
                const event = this.store.getEvent(sess.rowId);
                if (event) this.onEventFinalized(event);
            } catch (_) { /* non-fatal */ }
        }

        return { rowId: sess.rowId, duration, description };
    }

    /**
     * Release recorders that hit the max clip length while their door is
     * still open. The event stays open (its duration is the door's, not the
     * clip's); only the recording is capped, mirroring how the continuous
     * reel treats a camera that never goes quiet.
     */
    _capRecordings(camId, t) {
        const maxClipMs = this.settings.get("recording.maxClipSeconds", camId) * 1000;
        for (const sess of this.sessions.values()) {
            if (sess.camId !== camId || !sess.recorder) continue;
            if (t - sess.startedAt < maxClipMs) continue;
            const recorder = sess.recorder;
            sess.recorder = null;
            sess.clipRelPath = recorder.relPath;
            sess.thumbRelPath = recorder.thumbRelPath;
            this.log.info(
                `[hub] door clip capped at max length cam=${camId} zone="${sess.zoneName}" id=${sess.rowId ?? "?"} (door still open)`
            );
            recorder.beginPostRoll()
                .then(async (res) => {
                    await this._afterClip(sess.rowId, res);
                    if (sess.rowId) {
                        try { this.onClipFinalized(sess.rowId); } catch (_) { /* non-fatal */ }
                    }
                })
                .catch((err) => this.log.warn(`[hub] door cap post-roll failed: ${err && err.message}`));
        }
    }

    _recordingCfg(camId) {
        return {
            codec: this.settings.get("recording.codec", camId),
            crf: this.settings.get("recording.crf", camId),
            fps: this.settings.get("recording.fps", camId),
            preRollSeconds: this.settings.get("recording.preRollSeconds", camId),
            postRollSeconds: this.settings.get("recording.postRollSeconds", camId),
            thumbnails: this.settings.get("recording.thumbnails", camId)
        };
    }

    /** Patch the real file size in once ffmpeg has finalized the container. */
    async _afterClip(rowId, result) {
        if (!rowId || !result) return;
        try {
            this.store.finalizeClipStats(rowId, {
                clipBytes: result.bytes,
                framesWritten: result.framesWritten,
                preRollFrames: result.preRollFrames
            });
        } catch (err) {
            this.log.warn(`[hub] door clip stats update failed: ${err && err.message}`);
        }
        if (this.storage) {
            this.storage.sweep().catch(() => { /* logged inside */ });
        }
    }

    async _unlink(absPath) {
        if (!absPath) return;
        try {
            // eslint-disable-next-line global-require
            await require("node:fs/promises").unlink(absPath);
        } catch (_) { /* already gone */ }
    }

    async _unlinkRel(relPath) {
        if (!relPath || !this.storage) return;
        const abs = this.storage.resolveClipPath(relPath);
        await this._unlink(abs);
    }
}

module.exports = {
    DoorWatcher,
    DoorTracker,
    buildMask,
    relativeBrightness,
    decodeGrid,
    GRID_W,
    GRID_H,
    SAMPLE_MS
};
