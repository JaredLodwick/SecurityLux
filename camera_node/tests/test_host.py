"""Tests for host telemetry (CPU temperature from thermal sysfs)."""

from __future__ import annotations

from camera_node.host import read_cpu_temp_c


def test_reads_millidegrees(tmp_path):
    zone = tmp_path / "temp"
    zone.write_text("84400\n")
    assert read_cpu_temp_c(str(zone)) == 84.4


def test_missing_file_returns_none(tmp_path):
    assert read_cpu_temp_c(str(tmp_path / "nope")) is None


def test_garbage_returns_none(tmp_path):
    zone = tmp_path / "temp"
    zone.write_text("hot\n")
    assert read_cpu_temp_c(str(zone)) is None
