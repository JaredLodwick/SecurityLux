"""Tests for the software auto-brightness loop (gamma steering)."""

from __future__ import annotations

import numpy as np

from camera_node.auto_brightness import (
    GAMMA_MAX,
    GAMMA_MIN,
    MAX_STEP,
    AutoBrightness,
    gamma_adjustment,
)
from camera_node.controls import Control
from camera_node.motion import MotionDetector


def _frame(value: int) -> np.ndarray:
    return np.full((480, 640, 3), value, dtype=np.uint8)


# -- the pure decision ---------------------------------------------------


def test_inside_deadband_leaves_gamma_alone():
    assert gamma_adjustment(luma=112.0, target=115.0, current_gamma=148) is None
    assert gamma_adjustment(luma=120.0, target=115.0, current_gamma=148) is None


def test_dark_picture_raises_gamma_by_capped_step():
    # Error 85 -> proportional step 51, capped to MAX_STEP.
    assert gamma_adjustment(luma=30.0, target=115.0, current_gamma=148) == 148 + MAX_STEP


def test_bright_picture_lowers_gamma():
    assert gamma_adjustment(luma=200.0, target=115.0, current_gamma=148) == 148 - MAX_STEP


def test_small_error_moves_small_step():
    # Error 20 -> step 12, capped to 10. Error 10 (just outside the 8-wide
    # deadband) -> step 6.
    assert gamma_adjustment(luma=95.0, target=115.0, current_gamma=148) == 158
    assert gamma_adjustment(luma=105.0, target=115.0, current_gamma=148) == 154


def test_gamma_never_exceeds_loop_bounds():
    assert gamma_adjustment(luma=10.0, target=115.0, current_gamma=GAMMA_MAX - 4) == GAMMA_MAX
    assert gamma_adjustment(luma=250.0, target=115.0, current_gamma=GAMMA_MIN + 4) == GAMMA_MIN


def test_at_bound_with_more_error_is_noop():
    assert gamma_adjustment(luma=10.0, target=115.0, current_gamma=GAMMA_MAX) is None
    assert gamma_adjustment(luma=250.0, target=115.0, current_gamma=GAMMA_MIN) is None


def test_highlight_guard_steps_down_despite_dark_average():
    # Mean below target would normally raise gamma - but with this much
    # of the picture already clipped, the bright parts win.
    assert gamma_adjustment(
        luma=70.0, target=115.0, current_gamma=200, highlight_pct=9.0
    ) == 192


def test_highlight_guard_quiet_when_highlights_are_few():
    assert gamma_adjustment(
        luma=30.0, target=115.0, current_gamma=148, highlight_pct=2.0
    ) == 148 + MAX_STEP


def test_highlight_guard_quiet_when_average_already_bright():
    # Above target, the normal path lowers gamma proportionally anyway.
    assert gamma_adjustment(
        luma=200.0, target=115.0, current_gamma=148, highlight_pct=9.0
    ) == 148 - MAX_STEP


# -- the controller --------------------------------------------------------


class FakeControls:
    """Stands in for CameraControls: one gamma control, settable value."""

    def __init__(self, gamma: int | None = 148) -> None:
        self.gamma = gamma
        self.set_calls: list[tuple[str, int]] = []

    def list_controls(self) -> list[Control]:
        if self.gamma is None:
            return []
        return [
            Control(
                id="gamma", name="gamma", label="Gamma", kind="int",
                min=100, max=300, step=1, default=200, value=self.gamma,
            )
        ]

    def set(self, control_id: str, value: int) -> dict:
        assert control_id == "gamma"
        self.set_calls.append((control_id, value))
        self.gamma = value
        return {"ok": True, "id": control_id, "value": value}


def test_no_frames_no_adjustment():
    controls = FakeControls()
    loop = AutoBrightness(controls, target=115.0)
    assert loop.evaluate_once() is None
    assert controls.set_calls == []


def test_adjustment_needs_two_consecutive_out_of_band_evals():
    controls = FakeControls(gamma=148)
    adjusted: list[bool] = []
    loop = AutoBrightness(
        controls, target=115.0, on_adjusted=lambda: adjusted.append(True)
    )
    loop.observe(_frame(30))  # dark scene, luma ~30

    assert loop.evaluate_once() is None  # first sighting: not yet
    assert controls.set_calls == []

    assert loop.evaluate_once() == 158  # sustained: adjust, capped step
    assert controls.set_calls == [("gamma", 158)]
    assert adjusted == [True]  # motion baseline reset was requested


def test_transient_dip_never_adjusts():
    controls = FakeControls(gamma=148)
    loop = AutoBrightness(controls, target=115.0)
    loop.observe(_frame(30))
    assert loop.evaluate_once() is None  # out of band once...
    # ...then the scene recovers (porch light back on) before the next look.
    for _ in range(200):
        loop.observe(_frame(115))
    assert loop.evaluate_once() is None
    assert controls.set_calls == []


def test_loop_adopts_externally_changed_gamma():
    controls = FakeControls(gamma=148)
    loop = AutoBrightness(controls, target=115.0)
    loop.observe(_frame(30))
    loop.evaluate_once()
    controls.gamma = 200  # the hub pushed a new value meanwhile
    # The next adjustment must build on 200, not on the stale 148.
    assert loop.evaluate_once() == 210


def test_camera_without_gamma_disables_loop_quietly():
    controls = FakeControls(gamma=None)
    loop = AutoBrightness(controls, target=115.0)
    loop.observe(_frame(30))
    assert loop.evaluate_once() is None
    assert loop.evaluate_once() is None
    assert controls.set_calls == []


def _circle_frame(inside: int, outside: int = 0) -> np.ndarray:
    """A frame that looks like the fisheye view: a filled circle of one
    brightness on a surround of another."""
    import cv2

    frame = np.full((480, 640, 3), outside, dtype=np.uint8)
    cv2.circle(frame, (320, 240), 235, (inside, inside, inside), thickness=-1)
    return frame


def test_metering_ignores_the_black_surround_outside_the_view():
    controls = FakeControls()
    loop = AutoBrightness(controls, target=115.0)
    loop.observe(_circle_frame(120))
    # The corners are pure black; if they counted, the average would sit
    # far below the 120 the lens actually sees.
    assert loop.luma is not None and abs(loop.luma - 120.0) < 6.0


def test_metering_sees_the_bright_surround_not_just_the_doorway():
    # The midday failure this metering replaced: a dark doorway in the
    # middle meters fine while the sunlit walls around it are blown out.
    # Center-only metering read this scene as dark and calm; the whole
    # view must read it as bright and heavily clipped.
    controls = FakeControls()
    loop = AutoBrightness(controls, target=115.0)
    frame = _circle_frame(255)         # the whole view sunlit...
    frame[170:310, 260:380] = 40       # ...except the dark doorway
    loop.observe(frame)
    assert loop.luma is not None and loop.luma > 180.0
    assert loop.highlight_pct is not None and loop.highlight_pct > 50.0


def test_clipped_highlights_pull_gamma_down():
    controls = FakeControls(gamma=200)
    loop = AutoBrightness(controls, target=115.0)
    frame = _frame(30)
    frame[180:300, 240:400] = 255      # a blown-out patch in the middle
    loop.observe(frame)
    assert loop.evaluate_once() is None
    # The average is dark, but a quarter of the middle is clipped: down.
    assert loop.evaluate_once() == 192
    assert controls.set_calls == [("gamma", 192)]


def test_state_reports_luma_and_gamma():
    controls = FakeControls(gamma=148)
    loop = AutoBrightness(controls, target=115.0)
    loop.observe(_frame(60))
    loop.evaluate_once()
    state = loop.state()
    assert state["enabled"] is True
    assert state["luma"] == 60.0
    assert state["gamma"] == 148


# -- the motion baseline reset the loop relies on --------------------------


def test_motion_reset_rebaselines_next_frame():
    now = [100.0]
    det = MotionDetector(threshold=3.5, clock=lambda: now[0])
    det.observe(_frame(40))
    # A global brightness step (gamma change) would score as huge motion...
    assert det.observe(_frame(120)) >= 3.5
    # ...unless the baseline is reset first.
    det.reset()
    assert det.observe(_frame(120)) == 0.0
