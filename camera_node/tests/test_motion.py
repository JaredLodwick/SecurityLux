"""Tests for on-camera motion detection and adaptive stream-rate choice."""

from __future__ import annotations

import numpy as np

from camera_node.motion import MotionDetector, target_fps


def _blank(value: int = 40) -> np.ndarray:
    return np.full((480, 640, 3), value, dtype=np.uint8)


def _with_person() -> np.ndarray:
    frame = _blank()
    frame[100:380, 220:420] = 220  # a large bright figure in the doorway
    return frame


def _detector(now: list[float]) -> MotionDetector:
    return MotionDetector(threshold=3.5, clock=lambda: now[0])


def test_first_frame_is_never_motion():
    now = [100.0]
    det = _detector(now)
    assert det.observe(_blank()) == 0.0
    assert det.seconds_since_motion() == float("inf")


def test_still_scene_never_counts_as_motion():
    now = [100.0]
    det = _detector(now)
    for _ in range(30):
        now[0] += 1 / 15
        det.observe(_blank())
    assert det.seconds_since_motion() == float("inf")


def test_sensor_noise_stays_below_threshold():
    rng = np.random.default_rng(7)
    now = [100.0]
    det = _detector(now)
    det.observe(_blank())
    for _ in range(30):
        now[0] += 1 / 15
        noisy = np.clip(
            _blank().astype(int) + rng.integers(-2, 3, size=(480, 640, 3)),
            0,
            255,
        ).astype(np.uint8)
        det.observe(noisy)
    assert det.seconds_since_motion() == float("inf")


def test_person_entering_counts_as_motion():
    now = [100.0]
    det = _detector(now)
    det.observe(_blank())
    now[0] += 0.5
    score = det.observe(_with_person())
    assert score >= 3.5
    assert det.seconds_since_motion() == 0.0
    now[0] += 4.0
    assert det.seconds_since_motion() == 4.0


def test_edge_entry_trips_on_area_even_when_mean_is_low():
    # A small patch changing strongly - someone just stepping into the
    # frame's edge. The whole-frame mean stays far below the mean
    # threshold, but the strongly-changed area crosses the area trip.
    now = [100.0]
    det = _detector(now)
    det.observe(_blank())
    now[0] += 0.125
    frame = _blank()
    frame[0:60, 0:60] = 110
    score = det.observe(frame)
    assert score < 3.5
    assert det.seconds_since_motion() == 0.0


def test_target_fps_full_within_hold_idle_after():
    assert target_fps(0.0, full_fps=15, idle_fps=1.0, hold_seconds=15) == 15
    assert target_fps(15.0, full_fps=15, idle_fps=1.0, hold_seconds=15) == 15
    assert target_fps(15.1, full_fps=15, idle_fps=1.0, hold_seconds=15) == 1.0
    assert target_fps(float("inf"), full_fps=15, idle_fps=1.0, hold_seconds=15) == 1.0
