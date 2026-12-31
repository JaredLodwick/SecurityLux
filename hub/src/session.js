"use strict";

/**
 * Per-camera session state machine.
 *
 *   idle   --(person detected)-----> active   { row inserted, recorder spawned }
 *   active --(person detected)----> active    { grace reset, track extended }
 *   active --(no person)----------> active    { grace counting down }
 *   active --(grace expired)------> idle      { row finalized, post-roll runs on }
 *   active --(max length hit)-----> idle      { split into a new clip }
 *   active --(forceEnd)-----------> idle      { finalized or dropped }
 *
 * ============================================================================
 *  What changed from the original
 * ============================================================================
 *
 * 1. Sessions no longer end the recorder. `_endSession` finalizes the event row
 *    immediately and hands the recorder to `beginPostRoll()`, which keeps
 *    writing for a few more seconds. Separating "the event is over" from "stop
 *    writing video" is what lets a clip show someone walking away, and it stops
 *    the DB write from waiting on ffmpeg.
 *
 * 2. Observations are now a list of boxes, not a boolean. They go through a
 *    Tracker so we can tell someone walking past from someone standing still,
 *    and through the camera's zones so we can say *where*.
 *
 * 3. Behaviour is re-classified on every tick, not just at the end, because the
 *    door light has to escalate live while someone is still standing there.
 *
 * Sessions shorter than `minClipSeconds` are dropped so a single-frame false
 * positive doesn't litter the log.
 *
 * ============================================================================
 *  Motion sessions
 * ============================================================================
 *
 * A second way in: `observeMotion` feeds the pixel-motion tracks
 * (motion-tracker.js). When a track qualifies — sustained, person-sized,
 * actually travelling — and no session is active, a session of type
 * "motion" opens through the same recorder/store machinery. It is the
 * release valve for the model's blind spots on a soft peephole image: the
 * pass is in the log with a clip, labelled as movement rather than as a
 * recognised person, and it never drives the door light or the webhook.
 * If the model recognises someone while a motion session is open, the
 * session converts in place to a person session — same row, same recorder,
 * same start — rather than splitting one pass into two events.
 */

const { Tracker, classifyTrack, ledStageFor } = require("./tracker");
const { MotionTracker } = require("./motion-tracker");
const { isIgnored, primaryZone } = require("./zones");
const { describeEvent, describeMotion } = require("./describe");

class SessionManager {
    /**
     * @param {object} opts
     * @param {object} opts.store
     * @param {object} opts.settings                SettingsService.
     * @param {string} opts.clipsRoot
     * @param {Function} opts.recorderFactory       `(cam, opts) => Recorder` (injected for tests).
     * @param {Function} opts.getCam                `(camId) => cam record`.
     * @param {Function} [opts.getZones]            `(camId) => zone[]`.
     * @param {object} [opts.storage]               StorageManager; gates recording when disk is low.
     * @param {Function} [opts.onBehaviorChange]    `(camId, state)` — drives the door light.
     * @param {Function} [opts.onEventFinalized]    `(event)` — drives the webhook.
     * @param {Function} [opts.onClipFinalized]     `(rowId)` — the clip file is
     *   complete on disk (post-roll done); drives the clip-direction pass.
     * @param {object} [opts.logger]
     * @param {Function} [opts.now]                 Time source override (tests).
     */
    constructor({
        store, settings, clipsRoot, recorderFactory, getCam, getZones,
        storage, onBehaviorChange, onEventFinalized, onClipFinalized, logger, now
    }) {
        if (!store) throw new Error("SessionManager: store is required");
        if (!settings) throw new Error("SessionManager: settings is required");
        if (typeof recorderFactory !== "function") throw new Error("SessionManager: recorderFactory is required");
        if (typeof getCam !== "function") throw new Error("SessionManager: getCam is required");

        this.store = store;
        this.settings = settings;
        this.clipsRoot = clipsRoot;
        this.recorderFactory = recorderFactory;
        this.getCam = getCam;
        this.getZones = getZones || (() => []);
        this.storage = storage || null;
        this.onBehaviorChange = onBehaviorChange || (() => {});
        this.onEventFinalized = onEventFinalized || (() => {});
        this.onClipFinalized = onClipFinalized || (() => {});
        this.log = logger || console;
        this.now = now || Date.now;

        this.sessions = new Map();     // camId -> session state
        this.trackers = new Map();     // camId -> Tracker
        this.motionTrackers = new Map(); // camId -> MotionTracker
        this.behaviors = new Map();    // camId -> last emitted behavior state

        // Ends triggered by the grace window fire from inside `observe()`,
        // which is synchronous — so their async tail (stopping the recorder,
        // unlinking a discarded clip, finalizing the row) has no caller to
        // await it. Tracking them here means `drain()` can, which matters on
        // shutdown: otherwise the hub can exit part-way through cleanup.
        this._pendingEnds = new Set();
    }

    /**
     * Resolve once every in-flight session teardown has finished.
     * Called by `forceEndAll`, and useful for deterministic tests.
     */
    async drain() {
        while (this._pendingEnds.size) {
            await Promise.allSettled([...this._pendingEnds]);
        }
    }

    /** Run an end and keep hold of it until it settles. */
    _trackEnd(promise) {
        this._pendingEnds.add(promise);
        promise
            .catch(this._logEndError.bind(this))
            .finally(() => this._pendingEnds.delete(promise));
        return promise;
    }

    _tracker(camId) {
        let tracker = this.trackers.get(camId);
        if (!tracker) {
            tracker = new Tracker({ now: this.now });
            this.trackers.set(camId, tracker);
        }
        return tracker;
    }

    _motionTracker(camId) {
        let tracker = this.motionTrackers.get(camId);
        if (!tracker) {
            tracker = new MotionTracker({ now: this.now });
            this.motionTrackers.set(camId, tracker);
        }
        return tracker;
    }

    /** Motion-track qualification thresholds, resolved per camera. */
    _motionThresholds(camId) {
        return {
            minSeconds: this.settings.get("detection.motionMinSeconds", camId),
            minArea: this.settings.get("detection.motionMinArea", camId),
            maxArea: this.settings.get("detection.motionMaxArea", camId),
            minTravel: this.settings.get("detection.motionMinTravel", camId)
        };
    }

    /** Behaviour thresholds, resolved per camera. Shared with the door light. */
    _thresholds(camId) {
        return {
            passingSeconds: this.settings.get("led.passingSeconds", camId),
            dwellSeconds: this.settings.get("led.dwellSeconds", camId),
            loiterSeconds: this.settings.get("led.loiterSeconds", camId)
        };
    }

    /**
     * Feed one detector tick.
     *
     * Called on *every* tick, including empty ones — the empty ticks are what
     * drive the grace countdown and let the light de-escalate.
     *
     * @param {string} camId
     * @param {Array<{bbox: object, confidence: number}>} detections
     */
    observe(camId, detections) {
        const t = this.now();
        const zones = this.getZones(camId) || [];

        // Drop anything anchored solely inside an `ignore` zone before it can
        // start a session. This is the release valve for the recurring false
        // positive — a swaying branch, a neighbour's window, passing traffic.
        const kept = (detections || []).filter((d) => d && d.bbox && !isIgnored(zones, d.bbox));

        const tracker = this._tracker(camId);
        const { active } = tracker.update(kept, t);

        // Attribute each track to a zone so the description can say where.
        for (const track of active) {
            tracker.noteZone(track, primaryZone(zones, track.bbox), t);
        }

        const primary = tracker.primary();
        const state = primary
            ? classifyTrack(primary, this._thresholds(camId), t)
            : null;

        // Presence is "did we see someone in *this* frame", not "is a track
        // still open". Tracks deliberately survive a few missed ticks so a
        // momentary detector miss doesn't split one person into two — but
        // treating that as presence would refresh the grace timer on every
        // empty tick, and the session would only ever end by hitting the
        // maximum clip length.
        const hasPerson = kept.length > 0;

        this._emitBehavior(camId, hasPerson ? state : null, kept.length);

        const sess = this.sessions.get(camId);
        if (!sess) {
            if (hasPerson) this._startSession(camId, t, primary, active.length);
            return;
        }

        if (sess.type === "motion") {
            if (!hasPerson) {
                // A motion session's grace and classification are driven by
                // observeMotion; the only duty left here is the length cap.
                const maxClipMs = this.settings.get("recording.maxClipSeconds", camId) * 1000;
                if (t - sess.startedAt >= maxClipMs) {
                    this._trackEnd(this._endSession(camId, t, "max-length"));
                }
                return;
            }
            // The model caught up with a pass the pixels saw first: the
            // motion session becomes a person session in place, then the
            // normal person handling below takes over.
            this._convertMotionSession(camId, sess, t);
        }

        if (hasPerson) {
            sess.lastPersonAt = t;
            sess.detectionCount += 1;
            sess.peakPersonCount = Math.max(sess.peakPersonCount, active.length);
            if (primary) {
                sess.track = primary;
                sess.classification = state;
                if (state && primary.maxConfidence > sess.maxConfidence) {
                    sess.maxConfidence = primary.maxConfidence;
                }
            }
        }

        const maxClipMs = this.settings.get("recording.maxClipSeconds", camId) * 1000;
        if (t - sess.startedAt >= maxClipMs) {
            this._trackEnd(this._endSession(camId, t, "max-length"));
            return;
        }

        const graceMs = this.settings.get("recording.graceMs", camId);
        if (t - sess.lastPersonAt >= graceMs) {
            this._trackEnd(this._endSession(camId, t, "grace-expired"));
        }
    }

    /**
     * Feed one tick's pixel-motion blobs.
     *
     * Called on every detector tick alongside `observe` — the ticks the
     * motion gate skipped for the model are the ones that matter most here.
     * Maintains the camera's motion tracks and opens a "motion" session
     * when a track qualifies and the camera is idle. While a person session
     * is active this changes nothing (the tracks are flushed so motion seen
     * during the session can't be stitched to motion after it); while a
     * motion session is active, continued qualified motion is what refreshes
     * its grace.
     *
     * @param {string} camId
     * @param {Array<{bbox: object, areaFraction: number, anchor: object}>} blobs
     */
    observeMotion(camId, blobs) {
        const t = this.now();
        const sess = this.sessions.get(camId);

        if (sess && sess.type !== "motion") {
            const stale = this.motionTrackers.get(camId);
            if (stale) stale.flush();
            return;
        }

        if (this.settings.get("detection.motionTracks", camId)) {
            const zones = this.getZones(camId) || [];
            // Same release valve as detections: a blob anchored solely inside
            // an ignore zone never reaches the tracker.
            const kept = (blobs || []).filter((b) => b && b.bbox && !isIgnored(zones, b.bbox));
            const mtracker = this._motionTracker(camId);
            const { active, qualified } = mtracker.update(kept, t, this._motionThresholds(camId));

            // Zone visits, noted exactly as person tracks note them (the
            // Tracker's noteZone is track-shape-only), so a motion event
            // can say where the movement was.
            const tracker = this._tracker(camId);
            for (const track of active) {
                tracker.noteZone(track, primaryZone(zones, track.bbox), t);
            }

            if (sess && sess.type === "motion") {
                // Presence is "seen in *this* tick", not "track still open"
                // — the same rule observe() applies to people. A track
                // coasting through its missed-tick allowance must not keep
                // the session's grace refreshed, or every motion event
                // would run long by the full allowance.
                const seenNow = active.filter((tr) => tr.lastSeenAt === t);
                const bound = seenNow.find((tr) => tr.id === sess.motionTrackId)
                    || seenNow[0]
                    || null;
                if (bound) {
                    sess.lastMotionAt = t;
                    sess.motionTrack = bound;
                    sess.motionTrackId = bound.id;
                    sess.classification = classifyTrack(bound, this._thresholds(camId), t);
                }
            } else if (!sess && qualified.length) {
                this._startMotionSession(camId, t, qualified[0]);
                return;
            }
        }

        // End checks for an active motion session. They live here as well as
        // in observe() so a session whose feature was toggled off mid-pass
        // still ends on its grace instead of waiting for the length cap.
        const cur = this.sessions.get(camId);
        if (cur && cur.type === "motion") {
            const maxClipMs = this.settings.get("recording.maxClipSeconds", camId) * 1000;
            if (t - cur.startedAt >= maxClipMs) {
                this._trackEnd(this._endSession(camId, t, "max-length"));
                return;
            }
            const graceMs = this.settings.get("recording.graceMs", camId);
            if (t - cur.lastMotionAt >= graceMs) {
                this._trackEnd(this._endSession(camId, t, "grace-expired"));
            }
        }
    }

    /** Open a session on pixel motion alone. Mirrors _startSession. */
    _startMotionSession(camId, t, motionTrack) {
        const cam = this.getCam(camId);
        if (!cam) return;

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
                    eventType: "motion",
                    logger: this.log
                });
                recorder.start();
            } catch (err) {
                this.log.warn(`[hub] motion recorder failed to start for ${camId}: ${err && err.message}`);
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
                type: "motion",
                startedAtMs: t,
                metadata: skipReason ? { clipSkipped: skipReason } : null
            });
        } catch (err) {
            this.log.warn(`[hub] store.insertSession (motion) failed for ${camId}: ${err && err.message}`);
        }

        this.sessions.set(camId, {
            type: "motion",
            rowId,
            recorder,
            startedAt: t,
            lastPersonAt: t,
            lastMotionAt: t,
            detectionCount: 0,
            peakPersonCount: 0,
            maxConfidence: 0,
            track: null,
            motionTrack,
            motionTrackId: motionTrack ? motionTrack.id : null,
            classification: motionTrack
                ? classifyTrack(motionTrack, this._thresholds(camId), t)
                : null
        });

        if (recorder && rowId) {
            recorder.writeThumbnail().then((rel) => {
                if (rel) {
                    try { this.store.setThumb(rowId, rel); } catch (_) { /* non-fatal */ }
                }
            }).catch(() => { /* logged inside */ });
        }

        this.log.info(
            `[hub] motion session started cam=${camId} id=${rowId ?? "?"}` +
            (skipReason ? ` (no clip: ${skipReason})` : "")
        );
    }

    /**
     * Turn an open motion session into a person session, in place: the row's
     * type flips, the recorder and the start time carry over, and the caller
     * (observe) goes on to attach the person track as usual. The clip file
     * keeps the name it was spawned with — "_motion" — since the recorder
     * determines its path at spawn; the event itself is a person event.
     */
    _convertMotionSession(camId, sess, t) {
        sess.type = "person";
        sess.startedAsMotion = true;
        sess.lastPersonAt = t;
        if (sess.rowId) {
            try { this.store.setType(sess.rowId, "person"); } catch (_) { /* non-fatal */ }
        }
        this.log.info(`[hub] motion session converted to person cam=${camId} id=${sess.rowId ?? "?"}`);
    }

    /**
     * Notify the door light when the escalation stage changes.
     *
     * Stage rather than raw behaviour, and only on change, so a camera watching
     * someone stand still for four minutes sends one message instead of 480.
     */
    _emitBehavior(camId, state, personCount) {
        const stage = state ? ledStageFor(state.behavior) : 0;
        const prev = this.behaviors.get(camId);
        if (prev && prev.stage === stage) return;

        const next = {
            stage,
            behavior: state ? state.behavior : "idle",
            direction: state ? state.direction : null,
            personCount: personCount || 0,
            at: this.now()
        };
        this.behaviors.set(camId, next);
        try {
            this.onBehaviorChange(camId, next);
        } catch (err) {
            this.log.warn(`[hub] onBehaviorChange threw: ${err && err.message}`);
        }
    }

    /** End any active session immediately (camera disconnect, shutdown). */
    async forceEnd(camId, reason) {
        const tracker = this.trackers.get(camId);
        if (tracker) tracker.flush();
        const motionTracker = this.motionTrackers.get(camId);
        if (motionTracker) motionTracker.flush();
        this._emitBehavior(camId, null, 0);
        if (!this.sessions.has(camId)) {
            // Nothing open, but an earlier grace-triggered end may still be
            // finishing its cleanup — wait for it so callers get a settled state.
            await this.drain();
            return null;
        }
        const result = await this._trackEnd(
            this._endSession(camId, this.now(), reason || "force-end")
        );
        await this.drain();
        return result;
    }

    async forceEndAll(reason) {
        const ids = [...this.sessions.keys()];
        await Promise.all(ids.map((id) => this.forceEnd(id, reason)));
        await this.drain();
    }

    isActive(camId) {
        return this.sessions.has(camId);
    }

    /** Live behaviour, for the status endpoint and the dashboard. */
    behaviorFor(camId) {
        return this.behaviors.get(camId) || null;
    }

    _startSession(camId, t, track, personCount) {
        const cam = this.getCam(camId);
        if (!cam) return;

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
                    eventType: "person",
                    logger: this.log
                });
                recorder.start();
            } catch (err) {
                this.log.warn(`[hub] recorder failed to start for ${camId}: ${err && err.message}`);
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
                type: "person",
                startedAtMs: t,
                metadata: skipReason ? { clipSkipped: skipReason } : null
            });
        } catch (err) {
            this.log.warn(`[hub] store.insertSession failed for ${camId}: ${err && err.message}`);
        }

        this.sessions.set(camId, {
            type: "person",
            rowId,
            recorder,
            startedAt: t,
            lastPersonAt: t,
            detectionCount: 1,
            peakPersonCount: personCount || 1,
            maxConfidence: track ? track.maxConfidence : 0,
            track: track || null,
            classification: null
        });

        // Thumbnails are written from the pre-roll buffer, so this can happen
        // the moment the session opens rather than waiting for the clip.
        if (recorder && rowId) {
            recorder.writeThumbnail().then((rel) => {
                if (rel) {
                    try { this.store.setThumb(rowId, rel); } catch (_) { /* non-fatal */ }
                }
            }).catch(() => { /* logged inside */ });
        }

        this.log.info(
            `[hub] session started cam=${camId} id=${rowId ?? "?"}` +
            (skipReason ? ` (no clip: ${skipReason})` : "")
        );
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

    async _endSession(camId, t, reason) {
        const sess = this.sessions.get(camId);
        if (!sess) return null;
        // Remove first so a concurrent observe() can't re-trigger the end.
        this.sessions.delete(camId);

        const duration = t - sess.startedAt;
        const minClipMs = this.settings.get("recording.minClipSeconds", camId) * 1000;

        if (duration < minClipMs) {
            this.log.info(`[hub] session dropped cam=${camId} reason=below-min duration=${duration}ms`);
            if (sess.recorder) {
                // Stop hard — no post-roll on something we're about to delete.
                try {
                    const res = await sess.recorder.stop();
                    await this._unlink(res.absPath);
                    await this._unlinkRel(res.thumbRelPath);
                } catch (_) { /* ignore */ }
            }
            if (sess.rowId) {
                try { this.store.deleteSession(sess.rowId); } catch (_) { /* ignore */ }
            }
            return null;
        }

        const isMotion = sess.type === "motion";
        const endTrack = isMotion ? sess.motionTrack : sess.track;
        const classification = sess.classification
            || (endTrack ? classifyTrack(endTrack, this._thresholds(camId), t) : null);
        const description = isMotion
            ? this._describeMotion(camId, sess)
            : this._describe(camId, sess, classification, duration);

        // Finalize the row now, with what we know. The clip path is already
        // determined at spawn time, so waiting for ffmpeg would delay the event
        // appearing in the UI for no benefit.
        if (sess.rowId) {
            try {
                this.store.finalizeSession({
                    id: sess.rowId,
                    endedAtMs: t,
                    detectionCount: sess.detectionCount,
                    maxConfidence: isMotion ? null : sess.maxConfidence,
                    clipPath: sess.recorder ? sess.recorder.relPath : null,
                    thumbPath: sess.recorder ? sess.recorder.thumbRelPath : null,
                    clipBytes: null,
                    description,
                    behavior: classification ? classification.behavior : null,
                    zones: endTrack ? endTrack.zoneVisits : null,
                    track: endTrack ? summarizeTrack(endTrack, classification) : null,
                    metadata: isMotion
                        ? {
                            reason: "motion-track",
                            endReason: reason,
                            peakAreaFraction: round3(sess.motionTrack
                                ? sess.motionTrack.peakAreaFraction : null),
                            pathLength: round3(sess.motionTrack
                                ? sess.motionTrack.pathLength : null),
                            displacement: classification
                                ? round3(classification.displacement) : null,
                            durationMs: duration
                        }
                        : {
                            reason,
                            peakPersonCount: sess.peakPersonCount,
                            ...(sess.startedAsMotion ? { startedAs: "motion" } : {})
                        }
                });
            } catch (err) {
                this.log.warn(`[hub] store.finalizeSession failed for ${camId}: ${err && err.message}`);
            }
        }

        this.log.info(
            `[hub] session ended cam=${camId} id=${sess.rowId ?? "?"} duration=${duration}ms ` +
            `behavior=${classification ? classification.behavior : "?"} reason=${reason}`
        );

        // Post-roll runs unawaited: the event is already visible in the UI, and
        // the clip's true byte size gets patched in when ffmpeg finishes.
        if (sess.recorder) {
            sess.recorder.beginPostRoll()
                .then(async (res) => {
                    await this._afterClip(sess.rowId, res);
                    // Only now is the clip a complete file on disk - the
                    // moment anything that wants to re-read it (the
                    // clip-direction pass) can safely do so.
                    if (sess.rowId) {
                        try { this.onClipFinalized(sess.rowId); } catch (_) { /* non-fatal */ }
                    }
                })
                .catch((err) => this.log.warn(`[hub] post-roll failed: ${err && err.message}`));
        }

        if (sess.rowId) {
            try {
                const event = this.store.getEvent(sess.rowId);
                if (event) this.onEventFinalized(event);
            } catch (_) { /* non-fatal */ }
        }

        return { rowId: sess.rowId, duration, description, behavior: classification?.behavior };
    }

    _describe(camId, sess, classification, duration) {
        try {
            return describeEvent({
                camId,
                friendlyName: this.settings.get("events.friendlyName", camId) || null,
                behavior: classification ? classification.behavior : "present",
                durationMs: duration,
                startedAtMs: sess.startedAt,
                zoneVisits: sess.track ? sess.track.zoneVisits : [],
                direction: classification ? classification.direction : null,
                personCount: sess.peakPersonCount,
                latitude: this.settings.get("system.latitude"),
                longitude: this.settings.get("system.longitude")
            });
        } catch (err) {
            this.log.warn(`[hub] describe failed for ${camId}: ${err && err.message}`);
            return null;
        }
    }

    _describeMotion(camId, sess) {
        try {
            return describeMotion({
                camId,
                friendlyName: this.settings.get("events.friendlyName", camId) || null,
                zoneVisits: sess.motionTrack ? sess.motionTrack.zoneVisits : []
            });
        } catch (err) {
            this.log.warn(`[hub] describe (motion) failed for ${camId}: ${err && err.message}`);
            return null;
        }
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
            this.log.warn(`[hub] clip stats update failed: ${err && err.message}`);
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

    _logEndError(err) {
        this.log.warn(`[hub] session end error: ${err && err.message}`);
    }
}

/** Compact track summary for the event row — enough to redescribe later. */
function summarizeTrack(track, classification) {
    return {
        id: track.id,
        firstSeenAt: track.firstSeenAt,
        lastSeenAt: track.lastSeenAt,
        detectionCount: track.detectionCount,
        pathLength: round3(track.pathLength),
        from: { x: round3(track.firstAnchor.x), y: round3(track.firstAnchor.y) },
        to: { x: round3(track.lastAnchor.x), y: round3(track.lastAnchor.y) },
        direction: classification ? classification.direction : null,
        displacement: classification ? round3(classification.displacement) : null,
        spread: classification ? round3(classification.spread) : null
    };
}

function round3(n) {
    return typeof n === "number" && isFinite(n) ? Math.round(n * 1000) / 1000 : null;
}

module.exports = { SessionManager, summarizeTrack };
