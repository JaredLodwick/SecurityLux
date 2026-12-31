# Motion-track events — build notes (2026-12-30)

Pixel-motion tracks can now open their own events. Built after the person
model missed two clear passes on the Door camera (three people ~20:12, one
person ~20:13 on 2026-12-30): the frames were in the continuous recording,
the motion gate saw the pixels move, and the evidence was discarded because
a session could only start on a person detection. Not deployed — Apollo
reviews and deploys.

## How it works

- The detector worker diffs every live tick's 320x320 frame against the
  previous one (grid of 40x30 cells; a cell counts as changed when >= 30% of
  its pixels move by more than 12 luma levels — the motion gate's own noise
  floor). Changed cells cluster into blobs, which ride back on the result
  message **including gate-skipped results**.
- The session layer threads blobs into tracks (same greedy association and
  track shape as the person tracker, so `classifyTrack` and
  `summarizeTrack` work on them unchanged). A track qualifies when it has
  lasted >= `motionMinSeconds`, its peak area is within
  [`motionMinArea`, `motionMaxArea`] of the frame, and it actually travelled
  (displacement >= `motionMinTravel`, or path >= 2.5x that). Ignore zones
  filter blobs exactly as they filter detections.
- A qualifying track opens a session of type **"motion"** through the usual
  recorder/store machinery (pre-roll, thumbnail, post-roll, min-clip drop,
  grace and max-length ends). Continued motion refreshes its grace. If the
  model recognises someone mid-pass, the session **converts in place** to a
  person session (same row, same recorder, same start; the store row's type
  flips via a new `store.setType`; finalize metadata records
  `startedAs: "motion"`).
- Motion event content: type `motion`, description "Movement at the Door."
  / "Movement by the <zone>." (`describeMotion`), behaviour from
  `classifyTrack`, metadata `{ reason: "motion-track", endReason,
  peakAreaFraction, pathLength, displacement, durationMs }`.
- **Alerts:** motion events never reach the webhook. `event-log.js`'s
  `onEventFinalized` returns early for type `motion` (the webhook is the
  only push path; person/door/offline are unaffected, and a converted event
  notifies as a person event). Motion events are also excluded from
  redescribe, so their wording can't be rewritten into a person sentence.

## Files changed

| File | Change |
|---|---|
| `src/motion-tracker.js` | NEW. `computeChangedGrid`, `extractBlobs`, `FrameDiffer`, `MotionTracker`, `qualifiesMotionTrack`. Pure, no I/O. |
| `src/detector.worker.js` | Per-camera `FrameDiffer`; computes blobs before the gate on `trackMotion` jobs and includes them on skipped and normal results; `forget` clears the differ. |
| `src/detector.js` | Optional `onMotion` callback; tick jobs carry `trackMotion` (out-of-band `inferJpeg` jobs never do); forwards `{camId, blobs, frameSeq, ts}` per tick. |
| `src/server.js` | Wires `onMotion` -> `sessionManager.observeMotion` (with the usual clock sanity guard). |
| `src/session.js` | `observeMotion`, `_startMotionSession`, `_convertMotionSession`, motion-aware `_endSession` finalize, motion branch in `observe` (max-length only when no person), motion tracker flush in `forceEnd`. |
| `src/settings.js` | Five new `detection.*` entries (below). |
| `src/describe.js` | `describeMotion`. |
| `src/store.js` | `setType(id, type)` (for conversion). Type column is free text — no enum to update; the events API serializes `motion` unchanged. |
| `src/event-log.js` | Webhook skip for `motion`; redescribe skips for `motion`. |
| `tests/motion-tracker.test.js` | NEW. 11 unit tests. |

## Settings (group "detection", scope "both")

| Key | Default | Meaning |
|---|---|---|
| `detection.motionTracks` | true | Master switch for motion-track events. |
| `detection.motionMinSeconds` | 1.2 | Minimum track duration to qualify. |
| `detection.motionMinArea` | 0.004 | Minimum peak blob area (frame fraction). |
| `detection.motionMaxArea` | 0.45 | Maximum peak blob area — bigger is a lighting change. |
| `detection.motionMinTravel` | 0.08 | Minimum displacement (frame widths), or 2.5x in path. |

## Tests

**Unit** (`node --test tests/motion-tracker.test.js`): 11/11 pass. Crossing
blob qualifies; stationary flicker, full-frame change, ignore-zone blob, and
too-brief blob do not; pacing qualifies on path alone; grid/differ basics.

**Session wiring** (throwaway stub harness, not committed): motion-only pass
finalizes as a `motion` event ("Movement at the Door.", metadata reason
`motion-track`); person appearing mid-pass converts the same row to a person
event with `startedAs: "motion"`; motion during a person session opens
nothing; `detection.motionTracks: false` opens nothing. All pass. (The
harness caught one real bug during development: grace was refreshed by
tracks merely coasting through missed ticks; refresh now requires the track
to have been seen in the current tick, mirroring `observe`'s presence rule.)

**Replay** (acceptance test, run on the mirror against the repo's module;
ffmpeg decodes segments to 320x320 RGB at 2 Hz, same diff/blob/track path):

| Segment | Result |
|---|---|
| `20-12-02` (both missed passes) | **PASS.** Qualifying tracks overlap both passes: pass 1 (~offset 12 s) — track 11.0–21.5 s, peakArea 0.183, displacement 0.365, path 1.554 (plus a companion track 15–20.5 s). Pass 2 (~offset 58 s) — tracks 48.5–60.5 s (peakArea 0.057, path 2.417), 49–60 s (peakArea 0.155), 56.5–60.5 s, 57.5–58 s. 10 qualifying tracks in the segment. |
| `20-17-02` (quiet, no events) | **PASS.** 0 qualifying tracks, 0 tracks of any kind. |
| `20-22-02` (quiet, 150 s, no events) | **PASS.** 0 qualifying tracks, 0 tracks. |
| `20-07-02` (control; model caught a pass at offset ~20 s) | Qualifying tracks blanket offsets 8–25.5 s around the caught pass (20 total in the segment), plus a small cluster at ~201–211 s — real pixel motion the model never evented on (review-tier working as intended). |

No threshold tuning was needed: the design defaults
(cell fraction 0.3, delta 12, qualification defaults as specced) passed as
written. An empty hallway produces literally zero blobs at these settings.

**Regression:** the full suite was run on the mirror in a /tmp layout against
both this code and pristine live source. Identical results (183 pass, 7
fail) — the 7 failures are layout artifacts (tests reading `web/` and
sibling-repo paths absent from the /tmp copy) and pre-date this change;
with `web/` present, `tests/settings.test.js` is 18/18 green with the new
schema entries. Locally, all dependency-free suites pass (101 tests) plus
the 11 new ones.

## Known wrinkles

- One physical pass usually fragments into several motion tracks (the blob
  splits as the subject crosses the unevenly lit peephole view). The session
  layer absorbs this: the first qualifying track opens the session, and any
  motion track seen in a tick refreshes it, so a pass is one event.
- Qualification is evaluated as a track grows and reported at first
  crossing. A track that qualifies at person size and then grows past
  `motionMaxArea` (subject walking up to the lens — the 20:07 control pass
  peaked at 0.569) keeps its event. `motionMaxArea` still rejects changes
  that *start* oversized, which is the lighting-change case it exists for.
- A converted session's clip keeps its spawn-time filename
  (`..._Door_motion.mp4`) even though the event is a person event — the
  recorder fixes its path at spawn. Cosmetic only.
- When `detection.useProcessedView` is on, blobs are computed on the
  dewarped frame the gate sees, so blob boxes are in processed-view
  coordinates (detections, by contrast, are mapped back). The Door camera
  runs with the processed view off; zones/attribution for motion would be
  skewed on a camera that enables it.
