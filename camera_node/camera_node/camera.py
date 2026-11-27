"""Camera capture layer — real USB webcam plus a mock fallback for dev.

The capture abstraction exposes a single ``CameraManager`` instance that the
publisher can ask for the latest JPEG frame. The manager owns a background
thread which reads frames at a soft fps cap, encodes them to JPEG, and stores
only the most recent one under a lock (last-writer-wins — no per-client
queueing, no backpressure).

If OpenCV can't open the configured V4L2 device (e.g. during laptop
development) the manager transparently falls back to a synthetic source that
renders a dark-gray frame with a live timestamp and a frame counter. This lets
the publisher and SecurityLuxHub be developed without any hardware.
"""

from __future__ import annotations

import logging
import threading
import time
from dataclasses import dataclass
from datetime import datetime
from typing import Optional

import cv2  # type: ignore[import-untyped]
import numpy as np

from . import imaging
from .auto_brightness import AutoBrightness
from .controls import CameraControls
from .imaging import ImageSettings
from .motion import MotionDetector
from .state import CameraState, StateValue

log = logging.getLogger(__name__)


@dataclass
class CameraConfig:
    device: str = "/dev/video0"
    width: int = 640
    height: int = 480
    fps: int = 15
    jpeg_quality: int = 70
    # Adaptive streaming: while the scene is still, the publisher drops to
    # `idle_fps` instead of pushing full-rate frames of an empty doorway.
    # Sustained full-rate traffic is what trips the WiFi chip's kernel bug
    # (see motion.py), so this is a stability feature, not just bandwidth.
    adaptive_streaming: bool = True
    idle_fps: float = 1.0
    # Cap on the publisher's send rate while the scene is active. Capture
    # and motion scoring still run at full `fps` on every frame, so
    # detection speed is unchanged; only the WiFi send load drops.
    active_fps: float = 6.0
    # Keep streaming at full rate this long after the last motion, so the
    # tail of an event stays smooth.
    motion_hold_seconds: float = 15.0
    # Frame-difference score (0-255 mean) at which a frame counts as motion.
    motion_threshold: float = 3.5
    # Or: percentage of the frame that must change strongly in one step for
    # the frame to count as motion. Catches someone just entering at the
    # frame's edge, whose whole-frame average is still low.
    motion_area_percent: float = 1.0
    # Software auto-brightness (see auto_brightness.py): a slow loop that
    # steers the hardware gamma control toward `auto_brightness_target`
    # mean frame brightness. For cameras like the door camera that expose
    # no auto exposure of their own. Off by default.
    auto_brightness: bool = False
    auto_brightness_target: float = 115.0


# How often to re-log while the device is stuck (so a wedged webcam doesn't
# spam the log every ~50ms forever, but also doesn't stay silent).
STALL_LOG_INTERVAL_S = 2.0
# How long a real device gets to recover on its own before we release and
# reopen the handle. A wedged USB webcam often only comes back with a fresh
# handle — retrying reads on the same one can spin forever with nothing to
# show for it.
DEVICE_REOPEN_AFTER_S = 5.0
# Backoff between reopen attempts once one has been tried, so a device stuck
# in a bad state doesn't get hammered with open/close calls every iteration.
DEVICE_REOPEN_RETRY_S = 10.0


class CameraManager:
    """Owns the capture thread and exposes the latest JPEG frame.

    Usage:
        manager = CameraManager(cfg, state)
        manager.start_if_on()  # attach to state changes; opens device if on
        jpeg_bytes = manager.get_latest_jpeg()  # None until first frame ready
    """

    def __init__(
        self,
        cfg: CameraConfig,
        state: CameraState,
        image_settings: Optional[ImageSettings] = None,
    ) -> None:
        self._cfg = cfg
        self._state = state

        self._lock = threading.Lock()
        self._latest_jpeg: Optional[bytes] = None
        self._frame_condition = threading.Condition(self._lock)

        self._thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()

        # When True, the capture loop is in mock mode (no real device).
        self._using_mock = False
        self._mock_frame_counter = 0

        # Geometry adjustments. Held as an immutable object and swapped
        # wholesale, so the capture thread always reads a coherent set rather
        # than catching a half-updated one mid-frame. No lock needed for the
        # read — rebinding a reference is atomic under the GIL.
        self._image = image_settings or ImageSettings()

        # Hardware (V4L2) controls. Probed lazily on first use; a camera or host
        # without v4l2-ctl simply reports no controls.
        self._controls = CameraControls(cfg.device)

        # Motion detection for adaptive streaming rates (see motion.py). Fed
        # every raw captured frame by the capture loop; the publisher reads
        # `seconds_since_motion()` to choose its send rate. None when adaptive
        # streaming is disabled in config.
        self._motion: Optional[MotionDetector] = (
            MotionDetector(
                threshold=cfg.motion_threshold,
                area_percent=cfg.motion_area_percent,
            )
            if cfg.adaptive_streaming
            else None
        )

        # Software auto-brightness (see auto_brightness.py). Fed every
        # processed frame by the capture loop - the framed picture the
        # hub and the viewer actually get, NOT the raw frame: the raw
        # fisheye's dark periphery averages far below the zoomed-in view,
        # so metering raw held gamma dozens of points too high in sun
        # and fogged the delivered picture (diagnosed 2026-11-25). Its
        # control thread steers the hardware gamma. When it adjusts, it
        # asks for the motion baseline to be reset (a gamma step shifts
        # every pixel at once, which the differencer would read as
        # motion) - the capture loop performs the reset between frames.
        self._motion_reset_event = threading.Event()
        self._auto_brightness: Optional[AutoBrightness] = (
            AutoBrightness(
                self._controls,
                target=cfg.auto_brightness_target,
                on_adjusted=self._motion_reset_event.set,
            )
            if cfg.auto_brightness
            else None
        )

        # Hook state transitions so the hardware is released when feed goes off
        # and re-opened when it goes back on.
        state.on_change(self._on_state_change)

    # ------------------------------------------------------------------ public

    def start_if_on(self) -> None:
        """Open the capture thread if initial state is 'on'. Idempotent."""
        if self._state.get() == "on":
            self._start_capture()

    def shutdown(self) -> None:
        """Stop the capture thread and release hardware. Safe to call repeatedly."""
        self._stop_capture()

    def get_latest_jpeg(self, wait_seconds: float = 1.0) -> Optional[bytes]:
        """Return the most recent encoded JPEG, or None if none is ready yet.

        Blocks up to ``wait_seconds`` for the first frame to arrive after a
        cold start. Non-blocking once frames are flowing.
        """
        with self._frame_condition:
            if self._latest_jpeg is not None:
                return self._latest_jpeg
            self._frame_condition.wait(timeout=wait_seconds)
            return self._latest_jpeg

    def is_available(self) -> bool:
        """True if the capture thread is running (real or mock)."""
        return self._thread is not None and self._thread.is_alive()

    def auto_brightness_state(self) -> Optional[dict]:
        """Auto-brightness snapshot for the status payload; None when off."""
        if self._auto_brightness is None:
            return None
        return self._auto_brightness.state()

    def seconds_since_motion(self) -> float:
        """Seconds since the capture loop last saw motion.

        Returns 0.0 when adaptive streaming is off (no detector), which the
        publisher's rate choice reads as "always active" - full rate.
        """
        if self._motion is None:
            return 0.0
        return self._motion.seconds_since_motion()

    def using_mock(self) -> bool:
        return self._using_mock

    @property
    def resolution_str(self) -> str:
        """Effective resolution — 90/270 rotation swaps the axes."""
        width, height = imaging.output_size(
            self._cfg.width, self._cfg.height, self._image
        )
        return f"{width}x{height}"

    # -- image adjustments --------------------------------------------

    @property
    def image_settings(self) -> ImageSettings:
        return self._image

    def apply_image_settings(self, msg: dict) -> ImageSettings:
        """
        Merge a partial `image_config` payload into the current geometry.

        Takes effect on the very next captured frame — there is no need to
        reopen the device, which is what makes dragging a slider feel live.
        """
        updated = ImageSettings.from_message(msg, base=self._image)
        if updated != self._image:
            log.info("Image geometry updated: %s", updated.to_dict())
        self._image = updated
        return updated

    def list_hardware_controls(self) -> list[dict]:
        """Controls this specific camera supports, ready to render as a UI."""
        return [control.to_dict() for control in self._controls.list_controls()]

    def apply_hardware_controls(self, values: dict) -> dict:
        """Apply V4L2 controls. Returns `{applied, errors}` per control."""
        return self._controls.apply(values or {})

    def reset_hardware_controls(self) -> dict:
        """Restore every hardware control to the driver's own default."""
        return self._controls.reset()

    @property
    def hardware_controls_available(self) -> bool:
        return self._controls.available

    # ------------------------------------------------------------------ internals

    def _on_state_change(self, new_state: StateValue) -> None:
        if new_state == "on":
            self._start_capture()
        else:
            self._stop_capture()

    def _start_capture(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        with self._frame_condition:
            self._latest_jpeg = None
        self._thread = threading.Thread(
            target=self._capture_loop, name="camera-node-capture", daemon=True
        )
        self._thread.start()
        if self._auto_brightness is not None:
            self._auto_brightness.start()

    def _stop_capture(self) -> None:
        if self._auto_brightness is not None:
            self._auto_brightness.stop()
        self._stop_event.set()
        thread = self._thread
        if thread is not None:
            thread.join(timeout=2.0)
        self._thread = None

    def _capture_loop(self) -> None:
        """Thread target. Opens device (or mock), captures, encodes, stores."""
        capture = self._open_device()
        # Whether this run was ever backed by real hardware, as opposed to
        # the dev-machine "no /dev/video0 at all" case — only the former is
        # worth periodically retrying forever. The latter is expected and
        # would otherwise retry-and-log pointlessly on every laptop dev run.
        expect_real_device = capture is not None
        self._using_mock = not expect_real_device
        if self._using_mock:
            log.warning("Using mock camera")

        frame_interval = 1.0 / max(self._cfg.fps, 1)
        last_frame_at = time.monotonic()
        last_stall_log_at = 0.0
        next_reopen_at = 0.0

        try:
            while not self._stop_event.is_set():
                loop_start = time.monotonic()

                # `capture` can be None here if a previous reopen attempt
                # failed (see `_reopen_device`) — keep trying, on a backoff,
                # rather than falling back to the mock frame permanently.
                if expect_real_device and capture is None and loop_start >= next_reopen_at:
                    capture = self._reopen_device(capture)
                    next_reopen_at = loop_start + DEVICE_REOPEN_RETRY_S
                    if capture is not None:
                        last_frame_at = loop_start

                frame = self._grab_frame(capture)
                if frame is None:
                    # `_grab_frame` only returns None for a real device that
                    # failed to read a frame — the mock source always
                    # succeeds — so this means the hardware is stuck, not
                    # just "no frame ready yet". This used to retry silently
                    # forever with nothing in the log to show for it.
                    stalled_for = loop_start - last_frame_at
                    if stalled_for >= STALL_LOG_INTERVAL_S \
                            and loop_start - last_stall_log_at >= STALL_LOG_INTERVAL_S:
                        log.warning(
                            "No frame from %s for %.1fs (device read failing)",
                            self._cfg.device, stalled_for,
                        )
                        last_stall_log_at = loop_start
                    if stalled_for >= DEVICE_REOPEN_AFTER_S and loop_start >= next_reopen_at:
                        capture = self._reopen_device(capture)
                        next_reopen_at = loop_start + DEVICE_REOPEN_RETRY_S
                        last_frame_at = loop_start
                    time.sleep(0.05)
                    continue

                last_frame_at = loop_start

                # Motion scoring runs on the raw frame, before adjustments,
                # so framing settings never change sensitivity. Cheap: a
                # 64x48 grayscale diff per frame.
                if self._motion is not None:
                    if self._motion_reset_event.is_set():
                        # The auto-brightness loop just stepped gamma; the
                        # global shift is not motion. Re-baseline instead of
                        # scoring this frame against the pre-step one.
                        self._motion.reset()
                        self._motion_reset_event.clear()
                    try:
                        self._motion.observe(frame)
                    except Exception:
                        log.exception("Motion scoring failed; continuing")

                # Adjustments happen here, before the encode, so the live feed,
                # the hub's recordings, and the detector all see the same
                # corrected image. `apply` short-circuits when nothing is set,
                # so an unadjusted camera pays nothing.
                #
                # Both of these are wrapped: an exception here used to escape
                # the loop entirely and silently kill the capture thread —
                # `is_available()` would then report the camera as gone, with
                # nothing logged beyond Python's own unraisable-thread-exception
                # printout, and no further attempt to recover.
                try:
                    frame = imaging.apply(frame, self._image)
                    # Brightness sampling for the auto-brightness loop,
                    # on the framed frame: this is the picture whose
                    # brightness the loop is responsible for (see the
                    # constructor note on why raw metering misled it).
                    if self._auto_brightness is not None:
                        try:
                            self._auto_brightness.observe(frame)
                        except Exception:
                            log.exception("Brightness sampling failed; continuing")
                    ok, buf = cv2.imencode(
                        ".jpg",
                        frame,
                        [int(cv2.IMWRITE_JPEG_QUALITY), int(self._cfg.jpeg_quality)],
                    )
                except Exception:
                    log.exception("Frame processing failed; skipping this frame")
                    continue
                if not ok:
                    log.warning("cv2.imencode failed; skipping frame")
                    continue
                jpeg = buf.tobytes()
                with self._frame_condition:
                    self._latest_jpeg = jpeg
                    self._frame_condition.notify_all()

                elapsed = time.monotonic() - loop_start
                remaining = frame_interval - elapsed
                if remaining > 0:
                    # Use stop_event.wait so shutdown is responsive.
                    if self._stop_event.wait(timeout=remaining):
                        break
        finally:
            if capture is not None:
                try:
                    capture.release()
                except Exception:  # pragma: no cover
                    log.exception("Error releasing VideoCapture")
            with self._frame_condition:
                self._latest_jpeg = None
                self._frame_condition.notify_all()

    def _open_device(self):
        """Try to open the configured V4L2 device. Return capture or None."""
        try:
            cap = cv2.VideoCapture(self._cfg.device, cv2.CAP_V4L2)
        except Exception:  # pragma: no cover - defensive
            log.exception("cv2.VideoCapture raised")
            return None
        if not cap or not cap.isOpened():
            if cap is not None:
                try:
                    cap.release()
                except Exception:  # pragma: no cover
                    pass
            return None
        cap.set(cv2.CAP_PROP_FRAME_WIDTH, self._cfg.width)
        cap.set(cv2.CAP_PROP_FRAME_HEIGHT, self._cfg.height)
        cap.set(cv2.CAP_PROP_FPS, self._cfg.fps)
        return cap

    def _reopen_device(self, capture):
        """Release and reopen the V4L2 device after it stops returning frames.

        Falls back to the mock frame source (which visibly labels itself, so
        the hardware problem stays obvious on the live feed rather than
        looking like a healthy but frozen picture) if the reopen itself
        fails; the caller keeps retrying on a backoff either way.
        """
        if capture is not None:
            try:
                capture.release()
            except Exception:  # pragma: no cover
                log.exception("Error releasing VideoCapture before reopen")

        new_capture = self._open_device()
        if new_capture is None:
            log.error(
                "Failed to reopen %s; serving the mock frame until it recovers",
                self._cfg.device,
            )
        else:
            log.info("Reopened %s successfully", self._cfg.device)
        self._using_mock = new_capture is None
        return new_capture

    def _grab_frame(self, capture) -> Optional[np.ndarray]:
        if capture is None:
            return self._build_mock_frame()
        ok, frame = capture.read()
        if not ok or frame is None:
            return None
        return frame

    def _build_mock_frame(self) -> np.ndarray:
        """Generate a dark-gray frame with a timestamp and frame counter."""
        self._mock_frame_counter += 1
        frame = np.full(
            (self._cfg.height, self._cfg.width, 3), 40, dtype=np.uint8
        )
        label = "MOCK CAMERA"
        timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        counter_text = f"frame {self._mock_frame_counter}"
        font = cv2.FONT_HERSHEY_SIMPLEX
        cv2.putText(frame, label, (20, 60), font, 1.2, (220, 220, 220), 2, cv2.LINE_AA)
        cv2.putText(frame, timestamp, (20, 110), font, 0.7, (180, 180, 180), 1, cv2.LINE_AA)
        cv2.putText(frame, counter_text, (20, 140), font, 0.7, (180, 180, 180), 1, cv2.LINE_AA)
        return frame
