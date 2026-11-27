"""NeoPixel door light.

Drives a WS281x strip attached to the camera Pi. The hub decides *what to
convey* (a stage, 0-4); this module decides how it looks frame by frame.

Why the split: the strip is on the camera Pi, so animating from the hub would
mean streaming pixel data over WiFi and every dropped packet would show up as a
visible stutter on someone's porch. The hub sends a stage; the animation runs
locally at a steady 50 fps regardless of the network.

PWM on GPIO18 (changed 2026-11-15)
------------
The strip's data wire is SOLDERED to GPIO18 / physical pin 12 on this camera,
so the code drives that pin via ``rpi_ws281x`` (through the ``neopixel``
library) instead of the original SPI design (GPIO10 / pin 19).

  * ``rpi_ws281x`` on a PWM pin needs root, so on this camera camera-node
    runs as root via the systemd drop-in ``10-gpio18-root.conf``. That is a
    deliberate trade on a home-LAN device; the wire cannot be moved.
  * Do NOT lock ``core_freq`` in config.txt on this Pi to stabilise LED
    timing: a ``core_freq=500`` lock added for the old SPI design stopped
    the SDIO WiFi from ever starting at boot (2026-11-14 outage, ~10.5h).

Power
-----
Eight LEDs at full white draw roughly 480 mA. That is more than the Pi Zero's
5V rail wants to supply while a PiSugar is also charging, which is why the hub
caps brightness at 40% by default. Anything brighter should be fed from a
separate 5V supply with a common ground.

Degradation
-----------
Every hardware dependency is imported behind a guard. On a camera with no strip,
no SPI enabled, or no Adafruit libraries installed, this becomes a no-op that
logs once — the camera keeps streaming exactly as before. A door light is a
nice-to-have; a camera is not.
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Optional, Sequence

log = logging.getLogger(__name__)

FRAME_INTERVAL = 1.0 / 50           # 50 fps is smooth and costs ~1% CPU
DEFAULT_LED_COUNT = 8
IDLE_FADE_SECONDS = 0.8             # how long the fade to idle takes on TTL expiry

Color = tuple[int, int, int, int]          # one frame pixel: (R, G, B, W)
WireColor = tuple[int, int, int]           # a colour as sent by the hub: (R, G, B)


@dataclass
class LedCommand:
    """A stage as sent by the hub."""

    pattern: str = "off"
    color: WireColor = (0, 0, 0)
    brightness: float = 0.0
    period_ms: int = 0
    stage: int = 0
    ttl_ms: int = 0
    received_at: float = field(default_factory=time.monotonic)

    @property
    def expired(self) -> bool:
        """
        True once the hub has stopped refreshing this command.

        This is a dead-man's switch, and it is the whole reason ``ttl_ms``
        exists. If the hub crashes mid-event or WiFi drops while someone is
        standing at the door, the failure mode has to be "the light goes out",
        not "the light stays on all night".
        """
        if self.ttl_ms <= 0:
            return False
        return (time.monotonic() - self.received_at) * 1000.0 > self.ttl_ms

    @classmethod
    def from_message(cls, msg: dict[str, Any]) -> "LedCommand":
        raw_color = msg.get("color") or [0, 0, 0]
        try:
            color = (
                int(raw_color[0]) & 0xFF,
                int(raw_color[1]) & 0xFF,
                int(raw_color[2]) & 0xFF,
            )
        except (TypeError, ValueError, IndexError):
            color = (0, 0, 0)
        return cls(
            pattern=str(msg.get("pattern", "off")),
            color=color,
            brightness=_clamp01(msg.get("brightness", 0.0)),
            period_ms=_safe_int(msg.get("periodMs"), 0),
            stage=_safe_int(msg.get("stage"), 0),
            ttl_ms=_safe_int(msg.get("ttlMs"), 0),
        )


class LedController:
    """Owns the strip and the animation loop."""

    def __init__(
        self,
        count: int = DEFAULT_LED_COUNT,
        enabled: bool = False,
        max_brightness: float = 0.4,
    ) -> None:
        self.count = max(1, int(count))
        self.enabled = bool(enabled)
        self.max_brightness = _clamp01(max_brightness)

        self._pixels: Optional[Any] = None
        self._spi: Optional[Any] = None
        self._available = False
        self._init_error: Optional[str] = None
        self._command = LedCommand()
        self._task: Optional[asyncio.Task] = None
        self._fade_from: Optional[Sequence[Color]] = None
        self._fade_started: float = 0.0

    # -- lifecycle ---------------------------------------------------

    @property
    def available(self) -> bool:
        """Whether real hardware is behind this controller."""
        return self._available

    def setup(self) -> bool:
        """
        Initialise the strip. Safe to call repeatedly.

        Never raises: a missing library, a disabled SPI bus, or a wiring fault
        must not stop the camera from streaming.
        """
        if not self.enabled:
            return False
        if self._available:
            return True

        try:
            import board  # type: ignore
            import neopixel  # type: ignore
        except Exception as exc:  # noqa: BLE001 - Blinka raises RuntimeError for missing deps
            self._fail(
                f"NeoPixel libraries not installed ({exc}). "
                "Install with: pip install adafruit-circuitpython-neopixel rpi_ws281x"
            )
            return False

        try:
            self._pixels = neopixel.NeoPixel(
                board.D18,
                self.count,
                pixel_order=neopixel.GRBW,  # RGBW strip (SK6812): 4 bytes/pixel, as in Chronos LEDService.py
                auto_write=False,
                brightness=1.0,   # scaling happens in software so the hub's cap is exact
            )
            self._pixels.fill((0, 0, 0, 0))
            self._pixels.show()
        except Exception as exc:  # noqa: BLE001 - hardware init fails in many ways
            self._fail(
                f"could not initialise the LED strip ({exc}). "
                "The strip's data line is soldered to GPIO18 / physical pin 12, "
                "and the PWM driver needs root (systemd drop-in 10-gpio18-root.conf)."
            )
            return False

        self._available = True
        self._init_error = None
        log.info("NeoPixel strip ready: %d LEDs on GPIO18 / physical pin 12 (max brightness %.0f%%)",
                 self.count, self.max_brightness * 100)
        return True

    def _fail(self, message: str) -> None:
        # Log once. A camera without a strip should not fill the journal.
        if self._init_error != message:
            log.warning("Door light disabled: %s", message)
        self._init_error = message
        self._available = False

    def apply_config(self, msg: dict[str, Any]) -> None:
        """Handle a ``led_config`` message from the hub."""
        was_enabled = self.enabled
        self.enabled = bool(msg.get("enabled", False))
        new_count = _safe_int(msg.get("count"), self.count)
        self.max_brightness = _clamp01(msg.get("maxBrightness", self.max_brightness))

        if new_count != self.count:
            self.count = max(1, new_count)
            self.teardown()

        if self.enabled and not was_enabled:
            self.setup()
        elif not self.enabled and was_enabled:
            self.teardown()

    def submit(self, msg: dict[str, Any]) -> None:
        """Handle a ``led`` message from the hub."""
        if not self.enabled:
            return
        if not self._available and not self.setup():
            return

        command = LedCommand.from_message(msg)
        # Capture the current frame so a change of stage cross-fades rather than
        # snapping, which reads as a glitch on a strip this small.
        if command.stage != self._command.stage:
            self._fade_from = self._render(self._command, time.monotonic())
            self._fade_started = time.monotonic()
        self._command = command

    def start(self) -> None:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
            self._task = None
        self.teardown()

    def teardown(self) -> None:
        """Blank the strip and release the pin."""
        if self._pixels is not None:
            try:
                self._pixels.fill((0, 0, 0, 0))
                self._pixels.show()
            except Exception:  # noqa: BLE001
                pass
            try:
                self._pixels.deinit()
            except Exception:  # noqa: BLE001
                pass
        self._pixels = None
        self._available = False

    # -- animation ---------------------------------------------------

    async def _run(self) -> None:
        """Render frames until cancelled."""
        while True:
            try:
                if self._available:
                    self._draw()
            except Exception as exc:  # noqa: BLE001
                # A transient SPI error must not kill the loop; drop the strip
                # and let the next command re-initialise it.
                log.warning("LED render failed: %s", exc)
                self._available = False
            await asyncio.sleep(FRAME_INTERVAL)

    def _draw(self) -> None:
        now = time.monotonic()
        command = self._command

        # TTL expiry: the hub has gone quiet, so decay to idle.
        if command.expired:
            if command.stage != 0:
                log.info("Door light command expired (hub went quiet); fading to idle")
                self._fade_from = self._render(command, now)
                self._fade_started = now
                self._command = LedCommand()
                command = self._command
            else:
                command = self._command

        frame = self._render(command, now)

        # Cross-fade out of the previous stage.
        if self._fade_from is not None:
            elapsed = now - self._fade_started
            if elapsed >= IDLE_FADE_SECONDS:
                self._fade_from = None
            else:
                ratio = elapsed / IDLE_FADE_SECONDS
                frame = [
                    _blend(old, new, ratio)
                    for old, new in zip(self._fade_from, frame)
                ]

        for i, color in enumerate(frame):
            self._pixels[i] = color
        self._pixels.show()

    def _render(self, command: LedCommand, now: float) -> list[Color]:
        """Compute one frame for a command. Pure — no hardware access."""
        brightness = min(command.brightness, self.max_brightness)
        if command.pattern == "off" or brightness <= 0:
            return [(0, 0, 0, 0)] * self.count

        # The strip is RGBW, but the hub sends RGB, so frames are built
        # as RGBW with the white channel dark. An earlier version moved
        # the common component of each colour into W, which made warm
        # colours read too white and too bright - Jared preferred the
        # original warm tone (2026-11-15), so colours stay on the
        # coloured channels exactly as the hub sent them.
        base = _to_rgbw(command.color)
        period = max(0.15, command.period_ms / 1000.0) if command.period_ms else 1.0

        if command.pattern == "solid":
            return [_scale(base, brightness)] * self.count

        if command.pattern == "breathe":
            # Sine eased to spend longer near the bottom, which reads as calm
            # breathing rather than a throb.
            phase = (math.sin(2 * math.pi * (now % period) / period) + 1) / 2
            level = brightness * (0.25 + 0.75 * phase ** 1.6)
            return [_scale(base, level)] * self.count

        if command.pattern == "pulse":
            phase = (math.sin(2 * math.pi * (now % period) / period) + 1) / 2
            level = brightness * (0.45 + 0.55 * phase)
            return [_scale(base, level)] * self.count

        if command.pattern in ("sweep", "sweep_down"):
            # A single lit comet running the length of the strip.
            # "sweep" runs from pixel 0 to the last pixel, "sweep_down"
            # the same comet in reverse; the hub picks between them for
            # the passing stage from the direction the person is walking
            # (see hub led.js stage 1).
            travel = ((now % period) / period) * (self.count + 3) - 1.5
            pos = travel if command.pattern == "sweep" else self.count - travel
            frame = []
            for i in range(self.count):
                distance = abs(i - pos)
                level = brightness * max(0.0, 1.0 - distance / 1.8)
                frame.append(_scale(base, level))
            return frame

        if command.pattern == "chase":
            # Two opposed dots — deliberately busier than the lower stages so
            # the top alert level is distinguishable at a glance.
            pos = ((now % period) / period) * self.count
            frame = []
            for i in range(self.count):
                d1 = min(abs(i - pos), self.count - abs(i - pos))
                d2 = min(abs(i - (pos + self.count / 2) % self.count),
                         self.count - abs(i - (pos + self.count / 2) % self.count))
                level = brightness * max(0.0, 1.0 - min(d1, d2) / 1.5)
                frame.append(_scale(base, max(level, brightness * 0.12)))
            return frame

        if command.pattern == "pre_flash":
            # Copied from Chronos (the original camera) LEDService
            # pre_flash: pairs [3,4], [2,5], [1,6], [0,7] fade in from
            # the centre outward, pair i starting at i * 0.05s, each
            # pair taking 0.3s to come up, so the fades overlap; the
            # pass takes 0.45s. Chronos plays it once, handing off to
            # the photo flash; looped here with a short hold and a
            # uniform fade-out so it can run as a stage animation. One
            # colour throughout - the hub colour as sent.
            t = now % period
            frame = []
            for i in range(self.count):
                dist = abs(i - (self.count - 1) / 2)
                level = max(0, math.ceil(dist - 0.5))
                start = level * 0.05
                if t < 0.45:            # the Chronos pass
                    if t < start:
                        ratio = 0.0
                    else:
                        ratio = min((t - start) / 0.3, 1.0)
                elif t < 0.75:          # hold, fully lit
                    ratio = 1.0
                elif t < 1.05:          # fade out together
                    ratio = 1.0 - (t - 0.75) / 0.3
                else:                   # rest, dark
                    ratio = 0.0
                frame.append(_scale(base, brightness * ratio))
            return frame

        if command.pattern == "upload":
            # Copied from Chronos (the original camera) LEDService
            # upload_animation, with one change at Jared's direction
            # (2026-11-16): the fade-in travels from the centre outward
            # the same way the fade-out does, instead of the whole strip
            # coming up together. Both halves use the Chronos pair timing:
            # pairs [3,4], [2,5], [1,6], [0,7] start 0.05s apart, each
            # taking 0.5s, so each half runs 0.65s; then dark for the
            # rest of the loop. The hub period is the loop length; the
            # hub colour is used as-is, one colour throughout, brightness
            # doing all the shaping.
            t = now % period
            frame = []
            for i in range(self.count):
                dist = abs(i - (self.count - 1) / 2)
                level = max(0, math.ceil(dist - 0.5))
                start = level * 0.05
                if t < 0.65:            # fade in, centre first
                    if t < start:
                        ratio = 0.0
                    else:
                        ratio = min((t - start) / 0.5, 1.0)
                else:                   # fade out, centre first
                    t2 = t - 0.65
                    if t2 >= 0.65:
                        ratio = 0.0
                    elif t2 < start:
                        ratio = 1.0
                    else:
                        ratio = 1.0 - min((t2 - start) / 0.5, 1.0)
                frame.append(_scale(base, brightness * ratio))
            return frame

        if command.pattern == "center_pulse":
            # Copied from Chronos Headless (LEDService.wake_up_animation):
            # the strip fills symmetrically from the middle outwards, the
            # lit region brightening as it grows, then holds full. Chronos
            # ran it once, in amber, around a 16-LED ring; here it loops on
            # the straight 8-LED stick (fill, hold, fade, rest - the hub
            # period is the whole loop). One colour throughout - the stage
            # colour as sent - with brightness doing the shaping: full at
            # the centre, dimmer with each step out, and the whole loop
            # starts bright then fades out (Jared's direction, 2026-11-16).
            # The frame renderer is stateless, so the copied step sequence
            # is expressed as phases of the period rather than the
            # original's blocking sleeps.
            phase = (now % period) / period
            max_level = max(1, (self.count - 1) // 2)
            if phase < 0.22:            # fill, centre first
                step = min(max_level,
                           int(phase / 0.22 * (max_level + 1)))
                lit_up_to = step
                level_scale = 0.01 + 0.99 * (step / max_level)
            elif phase < 0.56:          # hold, fully lit
                lit_up_to = max_level
                level_scale = 1.0
            elif phase < 0.82:          # fade out
                lit_up_to = max_level
                level_scale = 1.0 - (phase - 0.56) / 0.26
            else:                       # rest, dark
                return [(0, 0, 0, 0)] * self.count
            frame = []
            for i in range(self.count):
                dist = abs(i - (self.count - 1) / 2)
                level = max(0, math.ceil(dist - 0.5))
                if level > lit_up_to:
                    frame.append((0, 0, 0, 0))
                    continue
                falloff = 0.6 ** level
                frame.append(_scale(base, brightness * level_scale * falloff))
            return frame

        # Unknown pattern: solid, so a future hub sending something new still
        # produces light rather than darkness.
        return [_scale(base, brightness)] * self.count

    def status(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "available": self._available,
            "count": self.count,
            "stage": self._command.stage,
            "error": self._init_error,
        }


def _to_rgbw(color: WireColor) -> Color:
    """Convert a hub RGB colour to a frame RGBW colour.

    The white channel stays dark: this strip's white LED is cool, and
    mixing it into warm colours washed them out (too white, too
    bright) for the person who has to look at the door. Colours are
    reproduced on R/G/B exactly as sent.
    """
    return (color[0], color[1], color[2], 0)


def _scale(color: Color, level: float) -> Color:
    level = _clamp01(level)
    return (
        int(color[0] * level),
        int(color[1] * level),
        int(color[2] * level),
        int(color[3] * level),
    )


def _blend(a: Color, b: Color, ratio: float) -> Color:
    ratio = _clamp01(ratio)
    return (
        int(a[0] + (b[0] - a[0]) * ratio),
        int(a[1] + (b[1] - a[1]) * ratio),
        int(a[2] + (b[2] - a[2]) * ratio),
        int(a[3] + (b[3] - a[3]) * ratio),
    )


def _clamp01(value: Any) -> float:
    try:
        n = float(value)
    except (TypeError, ValueError):
        return 0.0
    if not math.isfinite(n):
        return 0.0
    return max(0.0, min(1.0, n))


def _safe_int(value: Any, fallback: int) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback
