"""Host telemetry: facts about the Pi itself, read best-effort.

Currently just the SoC temperature, from the kernel thermal sysfs. Like
the PiSugar readings this is telemetry, not a critical path: any failure
to read returns None rather than raising, so callers never have to wrap
the call.
"""

from __future__ import annotations

import logging
from typing import Optional

log = logging.getLogger(__name__)

THERMAL_ZONE_PATH = "/sys/class/thermal/thermal_zone0/temp"


def read_cpu_temp_c(path: str = THERMAL_ZONE_PATH) -> Optional[float]:
    """SoC temperature in degrees C, or None if it cannot be read.

    The sysfs file holds millidegrees (e.g. "84400" for 84.4C).
    """
    try:
        with open(path, "r", encoding="ascii") as fh:
            raw = fh.read().strip()
        return int(raw) / 1000.0
    except (OSError, ValueError) as exc:
        log.debug("CPU temp unreadable at %s (%s)", path, exc)
        return None
