"""On-camera motion detection and adaptive stream-rate choice.

Why this exists: the door camera's WiFi chip (BCM43430, brcmfmac over SDIO)
has a kernel bug that wedges the whole network path under sustained streaming
traffic - on 2026-11-15 the Pi crashed every 2-7 minutes while streaming, then
ran 9.5 hours perfectly stable with the camera service stopped. The fix on the
application side is to not stream an empty doorway at full rate: detect motion
on the camera itself (cheap frame-differencing on a tiny thumbnail), stream at
full rate while the scene is active plus a hold window, and drop to a low
idle rate while it is still. Events keep full quality; the buggy bus sees a
fraction of the traffic.

The detector works on raw frames before any geometry adjustments, so zoom,
rotation and dewarp settings never affect sensitivity.
"""

from __future__ import annotations

import logging
import time
from typing import Callable, Optional

import cv2  # type: ignore[import-untyped]
import numpy as np

log = logging.getLogger(__name__)

# Thumbnail the differencing runs on. Small enough that a per-frame diff at
# full capture rate is negligible CPU on a Pi Zero 2 W, large enough that a
# person anywhere in the frame moves many pixels.
THUMB_WIDTH = 64
THUMB_HEIGHT = 48

# A pixel counts as "strongly changed" when it moves by more than this many
# gray levels between frames. Sensor noise and slow light drift move pixels
# by a few levels; a person crossing the picture moves the pixels they cover
# by tens of levels.
STRONG_PIXEL_DELTA = 25


class MotionDetector:
    """Frame-difference motion detector over downscaled grayscale frames.

    Feed every captured frame to :meth:`observe`. Two measures trip it:

    * the mean absolute difference across the whole frame crosses
      ``threshold`` (something big moved), or
    * at least ``area_percent`` percent of the frame's pixels changed
      strongly (see STRONG_PIXEL_DELTA) - a person just entering at the
      frame's edge covers a small area but changes it completely, and a
      passerby is only in frame for a couple of seconds, so that first
      partial frame has to count. On a still scene the strongly-changed
      area measures 0.00%, so the area trip has a wide noise margin.

    :meth:`observe` returns the mean score; the time of the last trip by
    either measure is what :meth:`seconds_since_motion` reports.
    """

    def __init__(
        self,
        threshold: float = 3.5,
        area_percent: float = 1.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._threshold = float(threshold)
        self._area_percent = float(area_percent)
        self._clock = clock
        self._prev_thumb: Optional[np.ndarray] = None
        self._last_motion_at: Optional[float] = None
        self._last_score: float = 0.0

    @property
    def threshold(self) -> float:
        return self._threshold

    @property
    def last_score(self) -> float:
        return self._last_score

    def reset(self) -> None:
        """Forget the reference frame, so the next frame scores 0.

        For when the picture changes globally for a non-motion reason -
        the auto-brightness loop stepping gamma, say - where the whole
        frame shifting at once would otherwise read as one huge motion
        score. The last-motion timestamp is kept: resetting the baseline
        must not extend or shorten an active event's hold window.
        """
        self._prev_thumb = None
        self._last_score = 0.0

    def observe(self, frame: np.ndarray) -> float:
        """Score one raw frame; remember it if it shows motion."""
        thumb = self._thumbnail(frame)
        if self._prev_thumb is None or thumb.shape != self._prev_thumb.shape:
            self._prev_thumb = thumb
            self._last_score = 0.0
            return 0.0
        diff = cv2.absdiff(thumb, self._prev_thumb)
        self._prev_thumb = thumb
        score = float(diff.mean())
        self._last_score = score
        strong_area = float((diff > STRONG_PIXEL_DELTA).mean()) * 100.0
        if score >= self._threshold or strong_area >= self._area_percent:
            was_quiet = self.seconds_since_motion() > 1.0
            self._last_motion_at = self._clock()
            if was_quiet:
                log.info(
                    "Motion detected (score %.1f, strong area %.1f%%)",
                    score, strong_area,
                )
        return score

    def seconds_since_motion(self, now: Optional[float] = None) -> float:
        """Seconds since the last above-threshold frame; inf if none yet."""
        if self._last_motion_at is None:
            return float("inf")
        return (self._clock() if now is None else now) - self._last_motion_at

    @staticmethod
    def _thumbnail(frame: np.ndarray) -> np.ndarray:
        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
        return cv2.resize(
            gray, (THUMB_WIDTH, THUMB_HEIGHT), interpolation=cv2.INTER_AREA
        )


def target_fps(
    seconds_since_motion: float,
    full_fps: float,
    idle_fps: float,
    hold_seconds: float,
) -> float:
    """The stream rate to use right now.

    Full rate while motion was seen within the hold window (so the tail of an
    event - someone pausing at the door - stays smooth), idle rate otherwise.
    """
    if seconds_since_motion <= hold_seconds:
        return float(full_fps)
    return float(idle_fps)
