"""Software auto-brightness for cameras with no auto exposure of their own.

Why this exists: plenty of cheap UVC webcams - the door camera included -
expose only fixed manual image controls (brightness, contrast, gamma) and
no auto exposure, no gain, nothing that reacts when the light changes. A
gamma tuned for a bright afternoon leaves the night picture murky; tuned
for the night, noon washes out. The hub stores one fixed set of values, so
without help the picture is only right at one time of day.

The help is a slow feedback loop. The capture loop feeds every
processed frame to :meth:`AutoBrightness.observe` - the framed picture
(rotation, zoom, dewarp applied) that the hub records and the viewer
watches - which keeps a running average of its brightness (luma),
measured on the same tiny thumbnail the motion detector uses, so the
measurement is effectively free. The one part of the frame left out is
the black surround outside the fisheye circle: those pixels are black
at every hour and every gamma, so counting them would drag the average
down by a fixed lie. A circular mask meters everything the lens
actually delivers - doorway, hallway walls and all - and nothing it
doesn't.

What gets fed in matters more than the mask. This loop originally
metered the RAW frame, and that was the deeper bug (diagnosed
2026-11-25, from frame histograms, after Jared insisted the midday
washout "didn't used to be like this" - it didn't; a September frame
measures like a hand-tuned one from the same test). The delivered view
is a 2.2x zoom into the bright centre of the fisheye, while the raw
frame's average is dragged down by the dark periphery - so a loop
satisfied with the raw average held gamma around 150-200 in full sun,
50+ points too high for the picture anyone actually sees. High gamma
does not clip this camera (0.0% of pixels sit at 255 even in the worst
frame; the ISP ceiling is ~242) - it fogs it: blacks lift (1st
percentile 96 instead of ~15), everything compresses under the
ceiling, and the hallway looks like it is behind frosted glass.
Metering the delivered frame, a hand-check at gamma 100 at peak sun
measured mean 164 with the black floor back at 15 - the September
baseline (163 / 30) again.

A controller thread wakes every few seconds and, if the average has sat
outside a deadband around the target for two evaluations running,
nudges the camera's hardware ``gamma`` control a few points toward the
target.

The loop also watches for clipped highlights - pixels blown to near
white. A plain average cannot see them: a night scene can average dark
while the lit wall beside the door is already blown out, and raising
gamma to fix the average makes the wall worse. So when too much of the
view is clipped while the average is still below target, the loop steps
gamma down instead. Properly illuminated means the bright parts keep
their detail, not just that the average is met.

Why gamma: of the controls these cameras do expose, gamma is the one that
reshapes the whole tonal curve - raising it lifts shadows and midtones
(the night problem) without the hard clipping a brightness offset causes.
It is also a hardware control, so once set it costs zero CPU per frame;
the only recurring cost is one v4l2-ctl call per adjustment, and
adjustments stop once the picture sits inside the deadband.

Why slow and gated: a security camera must not chase transients. Someone
standing in dark clothes, a car's headlights sweeping the doorway, a
cloud - all move the average for a few seconds. Requiring the average to
stay out of band across two evaluations (~8 seconds) means the loop only
tracks real light changes: dusk, dawn, a porch light switching. Each
adjustment also resets the motion detector's baseline (via the
``on_adjusted`` callback), because a gamma step changes every pixel at
once and would otherwise read as one frame of huge "motion".
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Callable, Optional

import cv2  # type: ignore[import-untyped]
import numpy as np

from .controls import CameraControls
from .motion import THUMB_HEIGHT, THUMB_WIDTH

log = logging.getLogger(__name__)

# How often the controller thread compares the average brightness against
# the target. Light worth reacting to changes over minutes, not seconds,
# and a slow cadence is what keeps the loop from hunting.
EVAL_INTERVAL_S = 4.0

# The average has to sit outside the deadband for this many evaluations in
# a row before anything is adjusted (see module docstring).
REQUIRED_CONSECUTIVE = 2

# Brightness averages within this many gray levels (0-255 scale) of the
# target count as right - no adjustment, no v4l2-ctl call.
DEADBAND = 8.0

# Gamma points to move per gray level of error, and the most one
# adjustment may move. Small steps converge over ~30 seconds instead of
# swinging the picture in one visible jump.
STEP_GAIN = 0.6
MAX_STEP = 10

# Gamma bounds for the loop. The driver allows 100-300 on the door camera;
# the top is held at 260 because beyond that the picture washes out faster
# than it gains usable detail.
GAMMA_MIN = 100
GAMMA_MAX = 260

# Per-frame weight of the running brightness average. At the 15 fps
# capture rate this is a ~1.5 second time constant: fast enough to follow
# a light change, slow enough that one bright or dark frame means nothing.
EMA_ALPHA = 0.04

def _view_mask(width: int, height: int) -> np.ndarray:
    """Boolean mask of the fisheye circle in a thumbnail of this size.

    The view is a circle centred in the frame with a diameter of about
    the frame height; everything outside it is the black surround of the
    lens, excluded from metering (see module docstring). Pixel centres
    within the radius count as in view.
    """
    yy, xx = np.mgrid[0:height, 0:width]
    cx, cy = (width - 1) / 2.0, (height - 1) / 2.0
    radius = min(width, height) / 2.0 - 0.5
    return (xx - cx) ** 2 + (yy - cy) ** 2 <= radius * radius


# Precomputed for the shared thumbnail size: observe() runs per frame.
_VIEW_MASK = _view_mask(THUMB_WIDTH, THUMB_HEIGHT)

# A pixel at or above this gray level counts as clipped (blown out).
HIGHLIGHT_LEVEL = 245
# If more than this percentage of the metered region is clipped while the
# average is still below target, the loop steps gamma down by this much
# instead of up: the bright parts are already losing detail, and meeting
# the average is not worth washing them out.
HIGHLIGHT_MAX_PCT = 4.0
HIGHLIGHT_STEP = 8


def gamma_adjustment(
    luma: float,
    target: float,
    current_gamma: int,
    *,
    highlight_pct: float = 0.0,
    deadband: float = DEADBAND,
    gain: float = STEP_GAIN,
    max_step: int = MAX_STEP,
    gamma_min: int = GAMMA_MIN,
    gamma_max: int = GAMMA_MAX,
    highlight_max_pct: float = HIGHLIGHT_MAX_PCT,
    highlight_step: int = HIGHLIGHT_STEP,
) -> Optional[int]:
    """The gamma to set for this brightness error, or None to leave it.

    Pure function - the controller's whole decision, testable without a
    camera. Positive error (picture darker than target) raises gamma;
    negative lowers it. The step is proportional to the error, capped, and
    the result is clamped to the loop's gamma bounds; if clamping lands
    back on the current value there is nothing to do.

    Highlight protection comes first: if too much of the metered region
    is clipped while the average is still below target, gamma steps down
    - the bright parts are already blown, and brightening the average
    would only blow them further. (When the average is above target the
    normal path already lowers gamma, so the guard need not fire.)
    """
    if highlight_pct > highlight_max_pct and float(luma) < float(target):
        new_gamma = max(gamma_min, int(current_gamma) - highlight_step)
        return new_gamma if new_gamma != int(current_gamma) else None
    error = float(target) - float(luma)
    if abs(error) <= deadband:
        return None
    step = int(round(error * gain))
    step = max(-max_step, min(max_step, step))
    if step == 0:
        return None
    new_gamma = int(current_gamma) + step
    new_gamma = max(gamma_min, min(gamma_max, new_gamma))
    if new_gamma == int(current_gamma):
        return None
    return new_gamma


class AutoBrightness:
    """Running brightness average plus the slow gamma feedback loop.

    The capture thread calls :meth:`observe` with every raw frame.
    :meth:`start` runs the evaluation loop on its own thread (the v4l2-ctl
    calls it makes take ~100ms and must never stall capture); :meth:`stop`
    ends it. Both are safe to call repeatedly.
    """

    def __init__(
        self,
        controls: CameraControls,
        target: float = 115.0,
        on_adjusted: Optional[Callable[[], None]] = None,
    ) -> None:
        self._controls = controls
        self._target = float(target)
        self._on_adjusted = on_adjusted
        self._luma_ema: Optional[float] = None
        self._highlight_ema: Optional[float] = None
        self._gamma: Optional[int] = None
        self._consecutive_out = 0
        self._supported: Optional[bool] = None
        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()

    # -- sampling (capture thread) ------------------------------------

    def observe(self, frame: np.ndarray) -> None:
        """Fold one raw frame's metered brightness into the running averages.

        Meters the whole circular view (see module docstring): its mean
        brightness, and the percentage of it clipped to near white.
        """
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        thumb = cv2.resize(
            gray, (THUMB_WIDTH, THUMB_HEIGHT), interpolation=cv2.INTER_AREA
        )
        region = thumb[_VIEW_MASK]
        luma = float(region.mean())
        highlight_pct = float((region >= HIGHLIGHT_LEVEL).mean()) * 100.0
        if self._luma_ema is None:
            self._luma_ema = luma
            self._highlight_ema = highlight_pct
        else:
            self._luma_ema += EMA_ALPHA * (luma - self._luma_ema)
            self._highlight_ema += EMA_ALPHA * (highlight_pct - self._highlight_ema)

    @property
    def luma(self) -> Optional[float]:
        """Current smoothed metered brightness (0-255), None before frames."""
        return self._luma_ema

    @property
    def highlight_pct(self) -> Optional[float]:
        """Current smoothed clipped-highlight percentage of the metered region."""
        return self._highlight_ema

    @property
    def gamma(self) -> Optional[int]:
        """The gamma the loop last read or set; None until first evaluation."""
        return self._gamma

    def state(self) -> dict:
        """Snapshot for the publisher's status payload."""
        return {
            "enabled": True,
            "target": self._target,
            "luma": None if self._luma_ema is None else round(self._luma_ema, 1),
            "highlight_pct": (
                None if self._highlight_ema is None else round(self._highlight_ema, 1)
            ),
            "gamma": self._gamma,
        }

    # -- control loop (own thread) -------------------------------------

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(
            target=self._run, name="camera-node-auto-brightness", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=EVAL_INTERVAL_S + 1.0)
        self._thread = None

    def _run(self) -> None:
        while not self._stop_event.wait(EVAL_INTERVAL_S):
            try:
                self.evaluate_once()
            except Exception:
                log.exception("Auto-brightness evaluation failed; continuing")

    def evaluate_once(self) -> Optional[int]:
        """One control decision. Returns the gamma set, or None.

        Split out from the thread loop so tests can drive it directly.
        Reads the camera's current gamma fresh each time: the hub can push
        a new value at any connect, and the loop should adopt it as its
        starting point rather than fight back to a stale one.
        """
        if self._supported is False:
            return None
        luma = self._luma_ema
        if luma is None:
            return None

        current = self._read_gamma()
        if current is None:
            # No gamma control (or no v4l2-ctl): nothing this loop can
            # steer. Say so once and go quiet.
            self._supported = False
            log.warning(
                "Auto-brightness: this camera exposes no gamma control; "
                "the loop is disabled"
            )
            return None
        self._supported = True
        self._gamma = current

        new_gamma = gamma_adjustment(
            luma,
            self._target,
            current,
            highlight_pct=self._highlight_ema or 0.0,
        )
        if new_gamma is None:
            self._consecutive_out = 0
            return None

        self._consecutive_out += 1
        if self._consecutive_out < REQUIRED_CONSECUTIVE:
            return None
        self._consecutive_out = 0

        result = self._controls.set("gamma", new_gamma)
        if not result.get("ok"):
            log.warning(
                "Auto-brightness: gamma adjustment rejected: %s",
                result.get("error", "unknown error"),
            )
            return None
        self._gamma = new_gamma
        log.info(
            "Auto-brightness: luma %.0f vs target %.0f, highlights %.1f%%, "
            "gamma %d -> %d",
            luma, self._target, self._highlight_ema or 0.0, current, new_gamma,
        )
        if self._on_adjusted is not None:
            self._on_adjusted()
        return new_gamma

    def _read_gamma(self) -> Optional[int]:
        for control in self._controls.list_controls():
            if control.id == "gamma" and control.value is not None:
                return int(control.value)
        return None
