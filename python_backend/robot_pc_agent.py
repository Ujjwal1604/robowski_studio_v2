#!/usr/bin/env python3
"""
Robowski Studio — Tiny Robot PC Background Helper
=================================================
Run this single file on the ROBOT PC (just double-click start_robot_helper_windows.bat).

Required 1-time setup files (save next to this script):
  - `server_url.txt`  : Your Personal Lab PC backend URL (e.g. https://your-pc.ts.net or http://192.168.1.50:8000)
  - `relay_token.txt` : A shared secret phrase (must match `relay_token.txt` / `ROBOWSKI_RELAY_TOKEN` on your Personal PC)
  - `robot_pin.txt`   : Optional on Robot PC if you unlock via Personal PC PIN + signed relay token;
                        keep `robot_pin.txt` on your Personal PC (6+ characters recommended).

How it finds your active Excel run:
  1. Automatically reads the exact `.xlsx` file Robowski itself just opened from `main_roboski2.log`
     (even if you saved that Excel file on your Desktop or anywhere else!).
  2. Also scans `ROBOCHEM_DATA_PATH` and any extra folders listed in an optional `watch_folders.txt` next to this file.
  3. Live buttons and tip-rack counts work completely fine even if there is no Excel file at all.
"""

from __future__ import annotations

import argparse
import ast
import base64
import copy
import hmac
import http.client
import inspect
import io
import json
import math
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

try:
    import openpyxl  # Already installed on Robowski PCs
except ImportError:
    openpyxl = None  # type: ignore

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from robot_safety import (  # noqa: E402
    ALLOWED_COMMANDS as _ALLOWED_COMMANDS,
    ALLOWED_SOLVENTS as _ALLOWED_SOLVENTS,
    COMMANDS_ALLOWED_WITHOUT_HOMING as _COMMANDS_ALLOWED_WITHOUT_HOMING,
    EXPECTED_ROBOT_AGENT_VERSION as AGENT_VERSION,
    MAX_CUSTOM_PRESETS as _MAX_CUSTOM_PRESETS,
    PinRateLimiter,
    apply_custom_xy_to_container as _apply_custom_xy_to_container,
    compute_preset_well_xy as _compute_preset_well_xy,
    default_deck_layout_for_robot as _default_deck_layout_for_robot,
    format_friendly_hardware_error as _format_friendly_hardware_error,
    format_well_name as _format_well_name,
    introspect_deck_layout as _introspect_deck_layout,
    is_protected_system_path as _is_protected_system_path,
    normalize_plate_preset as _normalize_plate_preset,
    read_config_text_file as _read_config_text_file_shared,
    read_config_text_file_with_source as _read_config_text_file_with_source,
    resolve_and_validate_tip_and_volume,
    validate_robot_command_params,
    validate_solvent,
    verify_relay_command,
)


def _config_search_dirs() -> List[Path]:
    return [SCRIPT_DIR, Path.cwd(), SCRIPT_DIR.parent]


def _read_optional_text_file(filename: str) -> str:
    return _read_config_text_file_shared(filename, _config_search_dirs())


def _normalize_server_url(raw: str) -> str:
    url = (raw or "").strip().strip('"').strip("'").strip().rstrip("/")
    if not url:
        return ""
    if "://" not in url:
        low = url.lower()
        is_local = (
            low.startswith("localhost")
            or low.startswith("127.")
            or low.startswith("10.")
            or low.startswith("192.168.")
            or re.match(r"^172\.(1[6-9]|2\d|3[0-1])\.", low) is not None
        )
        url = f"{'http' if is_local else 'https'}://{url}"
    return url.rstrip("/")


DEFAULT_BACKEND_URL = _normalize_server_url(
    os.environ.get("ROBOWSKI_BACKEND_URL", "").strip()
    or _read_optional_text_file("server_url.txt")
)

_VIAL_BOTTOM_Z = 2190.0
_VIAL_AREA_MM2 = 75.0  # 75.0 mm^2 (breadboard.py vial_2ml: OD 11.58mm, wall 0.93mm)
_BOTTLE_BOTTOM_Z = 2180.0
_BOTTLE_AREA_MM2 = (24.6 ** 2) * 3.14 / 4.0  # 475.0506 mm^2 (breadboard.py)
_JAR_BOTTOM_Z = 2120.0
_JAR_AREA_MM2 = 2122.0


_FALLBACK_LIQUID_CLASS: Dict[tuple[str, str], int] = {
    ("water", "50ul"): 0, ("water", "300ul"): 1, ("water", "1000ul"): 2,
    ("ethanol", "50ul"): 12, ("ethanol", "300ul"): 13, ("ethanol", "1000ul"): 14,
    ("glycerin", "50ul"): 15, ("glycerin", "300ul"): 16, ("glycerin", "1000ul"): 17,
    ("DMF", "50ul"): 24, ("DMF", "300ul"): 22, ("DMF", "1000ul"): 23,
    ("Dioxane", "50ul"): 27, ("Dioxane", "300ul"): 28, ("Dioxane", "1000ul"): 29,
    ("hbrhac1v1", "50ul"): 31, ("hbrhac1v1", "300ul"): 31, ("hbrhac1v1", "1000ul"): 31,
    ("DCE", "50ul"): 36, ("DCE", "300ul"): 37, ("DCE", "1000ul"): 38,
    ("MeCN", "50ul"): 39, ("MeCN", "300ul"): 40, ("MeCN", "1000ul"): 41,
    ("CHCl3", "50ul"): 12, ("CHCl3", "300ul"): 13, ("CHCl3", "1000ul"): 14,
    ("DMSO", "50ul"): 0, ("DMSO", "300ul"): 1, ("DMSO", "1000ul"): 2,
    ("TolueneMix", "50ul"): 46, ("TolueneMix", "300ul"): 47, ("TolueneMix", "1000ul"): 48,
    ("serum", "50ul"): 6, ("serum", "300ul"): 7, ("serum", "1000ul"): 8,
    ("waterft", "50ul"): 40, ("waterft", "300ul"): 41, ("waterft", "1000ul"): 42,
    ("ethanolft", "50ul"): 43, ("ethanolft", "300ul"): 44, ("ethanolft", "1000ul"): 45,
}


def _read_optional_folder_list(filename: str) -> List[Path]:
    p = SCRIPT_DIR / filename
    if not p.exists() or not p.is_file():
        return []
    folders: List[Path] = []
    try:
        for line in p.read_text(encoding="utf-8-sig", errors="replace").splitlines():
            clean = line.strip().strip('"').strip("'").strip()
            if not clean or clean.startswith("#"):
                continue
            cand = Path(clean).expanduser()
            if cand.exists() and cand.is_dir():
                folders.append(cand.resolve())
    except OSError:
        return []
    return folders


class _SimContainer:
    def __init__(
        self,
        x: float,
        y: float,
        bottom_z: int = 2180,
        name: str = "bottle_20ml",
        area: float = 475.1,
        volume_max: float = 40000.0,
    ) -> None:
        self.name = name
        self.xy = [round(x, 3), round(y, 3)]
        self.x = self.xy[0]
        self.y = self.xy[1]
        self.liquid_surface_height = 1900
        self.bottom_z = bottom_z
        self.bottomPosition = bottom_z
        self.area = area
        self.volume_max = volume_max
        self.containerGeometryTableIndex = 1


class _SimPlate:
    def __init__(
        self,
        count: int,
        origin_x: float,
        origin_y: float,
        cols: int,
        pitch: float,
        bottom_z: int,
        name: str = "vial_2ml",
        area: float = 75.0,
        volume_max: float = 2000.0,
    ) -> None:
        self.containers = [
            _SimContainer(
                origin_x + (i % cols) * pitch,
                origin_y - (i // cols) * pitch,
                bottom_z=bottom_z,
                name=name,
                area=area,
                volume_max=volume_max,
            )
            for i in range(count)
        ]


class _SimBreadboard:
    def __init__(self, robot_name: str = "Robowski#2") -> None:
        rn = (robot_name or "").strip().lower()
        is_robo1 = ("#1" in rn) or ("roboski1" in rn) or ("robowski1" in rn)
        if is_robo1:
            self.plate_list = [
                _SimPlate(54, -104.0, -235.5, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(54, -255.5, -235.0, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(54, -404.5, -234.5, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(0, -400.0, -232.0, 1, 1.0, 2190, "removed", 0.0, 0.0),
                _SimPlate(2, -92.0, -151.0, 2, 48.0, 2120, "jar_100ml", 2122.0, 100000.0),
                _SimPlate(8, -246.0, -153.0, 4, 29.0, 2180, "bottle_20ml", 475.1, 40000.0),
                _SimPlate(8, -385.0, -165.0, 4, 29.0, 2180, "bottle_20ml", 475.1, 40000.0),
                _SimPlate(2, -276.0, -156.0, 2, 48.0, 2120, "jar_100ml", 2122.0, 100000.0),
            ]
        else:
            self.plate_list = [
                _SimPlate(54, -264.0, -325.0, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(54, -129.0, -325.0, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(54, -264.0, -225.0, 9, 12.2, 2190, "vial_2ml", 75.0, 2000.0),
                _SimPlate(8, -124.0, -240.0, 4, 29.0, 2180, "bottle_20ml", 475.1, 40000.0),
                _SimPlate(8, -259.0, -140.0, 4, 29.0, 2180, "bottle_20ml", 475.1, 40000.0),
                _SimPlate(8, -124.0, -140.0, 4, 29.0, 2180, "bottle_20ml", 475.1, 40000.0),
                _SimPlate(2, -240.0, -61.0, 2, 48.0, 2120, "jar_100ml", 2122.0, 100000.0),
                _SimPlate(2, -105.0, -61.0, 2, 48.0, 2120, "jar_100ml", 2122.0, 100000.0),
            ]
        self.trash = _SimContainer(-380.0, -160.0)
        self.balance_location = _SimContainer(-335.0, -359.0)
        self.nanodrop_pedestal = _SimContainer(-335.0, -314.0)


class _SimZeus:
    ZeusTraversePosition = 880

    def __init__(self) -> None:
        self.pos = 880
        self.tip_on_zeus = ""
        self.emergency_stopped = False

    def getTipPresenceStatus(self) -> bool:
        return bool(self.tip_on_zeus)

    def setEmergencyStop(self, value: int) -> None:
        self.emergency_stopped = bool(value)

    def move_zeus_to_traverse_height(self) -> None:
        self.pos = self.ZeusTraversePosition

    def moveZDrive(self, z: int) -> None:
        z_int = int(z)
        if not (500 <= z_int <= 2200):
            raise RuntimeError(f"[SIM] Z={z_int} outside safe 500–2200 range.")
        self.pos = z_int

    def move_z(self, z: int) -> None:
        self.moveZDrive(z)

    def getAbsoluteZPosition(self) -> int:
        return int(self.pos)

    def getZPosition(self) -> int:
        return int(self.pos)

    def getErrorCode(self) -> str:
        return "00"


class _SimGantry:
    def __init__(self, zm: _SimZeus) -> None:
        self.zm = zm
        self.xy = [0.0, 0.0]
        self.max_x = -440.0
        self.max_y = -420.0
        self.arm_position = "out"

    def _check_safe_xy(
        self,
        x: float,
        y: float,
        ensure_traverse_height: bool = False,
        allow_low_z: bool = False,
    ) -> None:
        if ensure_traverse_height:
            self.zm.move_zeus_to_traverse_height()
        if not allow_low_z and self.zm.pos > 950:
            raise RuntimeError(
                f"[SIM] Sideways XY crash prevented: Z={self.zm.pos} is below safe traverse height (880). Lift arm first."
            )
        if not (-440.0 <= x <= 10.0 and -420.0 <= y <= 10.0):
            raise RuntimeError(f"[SIM] Target ({x:.1f}, {y:.1f} mm) is outside safe deck bounds.")

    def home_xy(self) -> None:
        self.zm.move_zeus_to_traverse_height()
        self.xy = [0.0, 0.0]

    def kill_alarm(self) -> None:
        self.zm.emergency_stopped = False

    def move_xy(self, xy: Any, ensure_traverse_height: bool = True) -> None:
        nx, ny = float(xy[0]), float(xy[1])
        self._check_safe_xy(nx, ny, ensure_traverse_height=ensure_traverse_height)
        self.xy = [round(nx, 3), round(ny, 3)]

    def move_to_xy(self, xy: Any) -> None:
        self.move_xy(xy, ensure_traverse_height=True)

    def move_xy_relative(self, dx: float, dy: float, allow_low_z: bool = False) -> None:
        nx, ny = self.xy[0] + float(dx), self.xy[1] + float(dy)
        safe_fine = bool(allow_low_z and abs(float(dx)) <= 10.0 and abs(float(dy)) <= 10.0)
        self._check_safe_xy(nx, ny, ensure_traverse_height=False, allow_low_z=safe_fine)
        self.xy = [round(nx, 3), round(ny, 3)]

    def move_xy_rel(self, delta: Any, allow_low_z: bool = False) -> None:
        self.move_xy_relative(float(delta[0]), float(delta[1]), allow_low_z=allow_low_z)

    def move_to_trash_bin(self) -> None:
        self.move_xy([-380.0, -160.0], ensure_traverse_height=True)
        self.arm_position = "out"

    def move_to_idle_position(self) -> None:
        self.move_xy([-300.0, -390.0], ensure_traverse_height=True)
        self.arm_position = "out"

    def get_xy(self) -> List[float]:
        return [self.xy[0], self.xy[1]]


class _SimPipetter:
    def __init__(self, zeus: _SimZeus, gantry: _SimGantry) -> None:
        self.zm = zeus
        self.gt = gantry
        self.balance = object()
        self.transfer_log: List[Dict[str, Any]] = []

    def pick_tip(self, tip_type: str) -> None:
        if self.zm.tip_on_zeus:
            raise RuntimeError(f"[SIM] Double tip-pick prevented: {self.zm.tip_on_zeus} tip already attached.")
        self.zm.move_zeus_to_traverse_height()
        self.zm.tip_on_zeus = tip_type

    def discard_tip(self) -> None:
        self.gt.move_to_trash_bin()
        self.zm.tip_on_zeus = ""

    def change_tip(self, tip_type: str) -> None:
        if self.zm.tip_on_zeus:
            self.discard_tip()
        self.pick_tip(tip_type)

    def move_to_container(self, container: Any) -> None:
        self.gt.move_xy(container.xy, ensure_traverse_height=True)

    def move_to_idle_position(self) -> None:
        self.gt.move_to_idle_position()

    def move_to_balance(self) -> None:
        self.gt.move_xy([-335.0, -359.0], ensure_traverse_height=True)
        self.gt.arm_position = "in_balance"

    def open_balance_door(self) -> None:
        pass

    def close_balance_door(self) -> None:
        pass

    def balance_tare(self) -> None:
        pass

    def balance_stable_value(self) -> float:
        return 0.000

    def transfer_liquid(self, transfer_event: Any, purpose: str = "reaction", use_calibration: bool = False) -> None:
        src = transfer_event.source_container
        dst = transfer_event.destination_container
        src_z = int(getattr(src, "liquid_surface_height", 1900))
        dst_z = int(getattr(dst, "liquid_surface_height", 2100))
        if src_z > int(getattr(src, "bottom_z", 2190)):
            raise RuntimeError("[SIM] Source Z exceeds container bottom floor.")
        if dst_z > int(getattr(dst, "bottom_z", 2190)):
            raise RuntimeError("[SIM] Destination Z exceeds container bottom floor.")
        self.gt.move_xy(src.xy, ensure_traverse_height=True)
        self.zm.moveZDrive(src_z)
        self.zm.move_zeus_to_traverse_height()
        self.gt.move_xy(dst.xy, ensure_traverse_height=True)
        self.zm.moveZDrive(dst_z)
        self.zm.move_zeus_to_traverse_height()
        self.transfer_log.append(
            {
                "purpose": str(purpose),
                "volume_ul": float(getattr(transfer_event, "transfer_volume", 0.0)),
                "same_container": bool(src is dst),
                "src_z": src_z,
                "dst_z": dst_z,
                "disp_mixCycles": int(getattr(transfer_event, "disp_mixCycles", 0)),
                "disp_mixVolume": int(getattr(transfer_event, "disp_mixVolume", 0)),
                "tip_type": str(getattr(transfer_event, "tip_type", "")),
            }
        )
        if len(self.transfer_log) > 500:
            del self.transfer_log[:-500]


class _SimNanoDrop:
    def __init__(self, nd_id: str = "nd_2000c") -> None:
        self.nd_id = nd_id
        self.serial = object()
        self.lid_closed = True

    def open_lid(self) -> None:
        self.lid_closed = False

    def close_lid(self) -> None:
        self.lid_closed = True

    def half_open_lid(self) -> None:
        self.lid_closed = False

    def flush(self) -> None:
        pass

    def dry(self) -> None:
        pass

    def close_all(self) -> None:
        self.lid_closed = True


class RobotPcAgent:
    def __init__(
        self,
        server_url: str,
        interval_sec: float = 1.0,
        enable_hardware: bool = False,
        repo_path: str = "",
        relay_token: str = "",
        control_pin: str = "",
        simulate: bool = False,
        read_only: bool = False,
    ) -> None:
        self.server_url = _normalize_server_url(
            (server_url or "").strip()
            or os.environ.get("ROBOWSKI_BACKEND_URL", "").strip()
            or _read_optional_text_file("server_url.txt")
        )
        self.interval_sec = max(0.5, float(interval_sec))
        self.simulate = bool(
            simulate or os.environ.get("ROBOWSKI_SIMULATE", "0").strip().lower() in {"1", "true", "yes"}
        )
        self.control_pin = (
            control_pin.strip()
            or os.environ.get("ROBOWSKI_CONTROL_PIN", "").strip()
            or _read_optional_text_file("robot_pin.txt")
        )
        self.relay_token = (
            relay_token.strip()
            or os.environ.get("ROBOWSKI_RELAY_TOKEN", "").strip()
            or _read_optional_text_file("relay_token.txt")
        )
        # Never allow unauthenticated live hardware control: requires either a relay_token
        # (for signed commands verified by the personal PC's PIN) or a local control_pin.
        # Once relay_token or control_pin is configured, unlock hardware control automatically
        # unless --read-only is explicitly requested.
        has_auth = bool(self.control_pin or self.relay_token)
        self.enable_hardware = bool(
            not read_only
            and has_auth
            and (enable_hardware or self.relay_token or self.control_pin or self.simulate)
        )
        self.repo_path = (
            repo_path.strip()
            or os.environ.get("ROBOWSKI_MAIN_FOLDER", "").strip()
            or os.environ.get("ROBOWSKI_REPO_PATH", "").strip()
            or _read_optional_text_file("robowski_folder.txt")
            or _read_optional_text_file("robowski_repo.txt")
            or _read_optional_text_file("main_folder.txt")
            or _read_optional_text_file("main_location.txt")
        ).strip('"').strip("'")
        self._zeus_dir_checked = False
        self._cached_zeus_dir: Optional[Path] = None
        base_name = os.environ.get("PIPETTER_NAME", "Robowski#2").strip() or "Robowski#2"
        self.robot_name = f"{base_name} (Dry-Run Simulator)" if self.simulate else base_name
        self.requested_run_path: Optional[str] = None
        self.extra_watch_folders: List[Path] = []
        self._extra_watch_raw: List[str] = []
        self._watch_folders_seq: int = 0
        self._preferred_watch_dir: Optional[Path] = None
        try:
            self.idle_release_sec = max(0, int(os.environ.get("ROBOWSKI_IDLE_RELEASE_SEC", "300").strip() or "300"))
        except ValueError:
            self.idle_release_sec = 300
        self._pin_limiter = PinRateLimiter(max_attempts=5, lockout_sec=300.0)
        self._hw_lock = threading.Lock()
        self._emergency_stop_flag = threading.Event()
        self._plate_transfer_stop = threading.Event()
        self._plate_transfer_pause = threading.Event()
        self._plate_transfer_thread: Optional[threading.Thread] = None
        self._native_dilution_stop = threading.Event()
        self._native_dilution_pause = threading.Event()
        self._native_dilution_thread: Optional[threading.Thread] = None
        self._native_reaction_stop = threading.Event()
        self._native_reaction_pause = threading.Event()
        self._native_reaction_skip_delay = threading.Event()
        self._native_reaction_error_event = threading.Event()
        self._native_reaction_error_action: Optional[str] = None
        self._native_reaction_thread: Optional[threading.Thread] = None
        self._checkpoints_dir = (SCRIPT_DIR / "checkpoints").resolve()
        self._checkpoint_lock = threading.Lock()
        self._script_lock = threading.Lock()
        self._script_proc: Optional[subprocess.Popen[str]] = None
        self._script_thread: Optional[threading.Thread] = None
        self._cmd_thread: Optional[threading.Thread] = None
        self._active_cmd_id: Optional[str] = None
        self._cached_deck_layout: Optional[List[Dict[str, Any]]] = None
        self._cached_deck_layout_brb_id: Optional[int] = None
        self._cached_calibrated_coords: Optional[Dict[str, Any]] = self._load_calibrated_deck_coords()
        self._presets_cache_key: Optional[Tuple[int, int]] = None
        self._presets_cache_val: List[Dict[str, Any]] = []
        self._checkpoints_cache_key: Optional[Tuple[Any, ...]] = None
        self._checkpoints_cache_val: List[Dict[str, Any]] = []
        self._xlsx_is_run_cache: Dict[str, Tuple[int, int, bool]] = {}
        self._logged_xlsx_cache: Optional[Tuple[str, int, int, Optional[Path]]] = None
        self._last_micro_push_mono: float = 0.0
        self._disk_scan_lock = threading.Lock()
        self._disk_scan_stop = threading.Event()
        self._disk_scan_wake = threading.Event()
        self._disk_scan_thread: Optional[threading.Thread] = None
        self._disk_scan_cache_mono: float = 0.0
        self._disk_scan_cache_req: Optional[str] = None
        self._disk_scan_cache: Optional[Dict[str, Any]] = None
        self._http_channels: Dict[str, Dict[str, Any]] = {
            "poll": {"lock": threading.Lock(), "conn": None, "target": None, "lastUsedMono": 0.0},
            "result": {"lock": threading.Lock(), "conn": None, "target": None, "lastUsedMono": 0.0},
        }
        self._ssl_ctx = ssl.create_default_context()
        self.hw: Dict[str, Any] = {
            "zm": None,
            "gt": None,
            "pt": None,
            "brb": None,
            "nd": None,
            "connected": False,
            "homed": False,
            "nanodropConnected": False,
            "nanodropId": "nd_2000c",
            "nanodropLidClosed": True,
            "busy": False,
            "currentTip": "",
            "currentPosition": "Unknown",
            "currentXY": None,
            "currentZ": None,
            "lastCommand": None,
            "lastCommandAt": None,
            "lastActivityMono": 0.0,
            "lastError": None,
            "plateTransfer": None,
            "nativeDilution": None,
            "nativeReaction": None,
            "scriptRun": None,
        }

    def _get_deck_layout(self) -> List[Dict[str, Any]]:
        brb = self.hw.get("brb")
        if brb is not None:
            brb_id = id(brb)
            if self._cached_deck_layout and self._cached_deck_layout_brb_id == brb_id:
                return self._cached_deck_layout
            live = _introspect_deck_layout(brb)
            if live:
                self._cached_deck_layout = live
                self._cached_deck_layout_brb_id = brb_id
                return live
        if self._cached_deck_layout:
            return self._cached_deck_layout
        return _default_deck_layout_for_robot(self.robot_name)

    def _calibration_cache_file(self) -> Path:
        return SCRIPT_DIR / "deck_calibration_cache.json"

    def _load_calibrated_deck_coords(self) -> Optional[Dict[str, Any]]:
        fp = self._calibration_cache_file()
        if not fp.exists() or not fp.is_file():
            return None
        try:
            raw = json.loads(fp.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("plates"), dict) and raw["plates"]:
                raw["source"] = "cached"
                return raw
        except Exception:
            pass
        return None

    @staticmethod
    def _extract_xy_pair(obj: Any) -> Optional[List[float]]:
        if obj is None:
            return None
        val = obj
        if not isinstance(val, (list, tuple)):
            val = getattr(obj, "xy", None)
        if isinstance(val, (list, tuple)) and len(val) >= 2:
            try:
                x, y = float(val[0]), float(val[1])
                if math.isfinite(x) and math.isfinite(y):
                    return [round(x, 3), round(y, 3)]
            except Exception:
                return None
        return None

    def _extract_and_cache_calibrated_deck_coords(self, brb: Any, gt: Any = None, pt: Any = None) -> Optional[Dict[str, Any]]:
        if brb is None:
            return None
        plates_out: Dict[str, Any] = {}
        plate_list = getattr(brb, "plate_list", None) or []
        for idx, plate in enumerate(plate_list):
            containers = getattr(plate, "containers", None) or []
            slots: List[List[float]] = []
            for c in containers:
                xy = self._extract_xy_pair(c)
                if xy is not None:
                    slots.append(xy)
            if slots:
                plates_out[str(idx)] = {
                    "count": len(slots),
                    "slots": slots,
                }
        if not plates_out:
            return None

        tip_racks_out: Dict[str, List[float]] = {}
        for attr_name in ("tip_racks", "tip_rack_dict", "tip_rack_map"):
            tr_map = getattr(brb, attr_name, None)
            if isinstance(tr_map, dict):
                for tt in ("50ul", "300ul", "1000ul"):
                    rack_obj = tr_map.get(tt)
                    if rack_obj is not None:
                        tips_list = getattr(rack_obj, "tips", None) or getattr(rack_obj, "containers", None) or []
                        xy = self._extract_xy_pair(tips_list[0]) if tips_list else self._extract_xy_pair(rack_obj)
                        if xy is not None:
                            tip_racks_out[tt] = xy
        for tt, attrs in (
            ("50ul", ("tip_rack_50ul", "tips_50ul")),
            ("300ul", ("tip_rack_300ul", "tips_300ul")),
            ("1000ul", ("tip_rack_1000ul", "tips_1000ul")),
        ):
            if tt in tip_racks_out:
                continue
            for an in attrs:
                rack_obj = getattr(brb, an, None)
                if rack_obj is not None:
                    tips_list = getattr(rack_obj, "tips", None) or getattr(rack_obj, "containers", None) or []
                    xy = self._extract_xy_pair(tips_list[0]) if tips_list else self._extract_xy_pair(rack_obj)
                    if xy is not None:
                        tip_racks_out[tt] = xy
                        break

        trash_xy = (
            self._extract_xy_pair(getattr(brb, "trash_bin", None))
            or self._extract_xy_pair(getattr(brb, "trash", None))
            or self._extract_xy_pair(getattr(gt, "trash_xy", None))
            or self._extract_xy_pair(getattr(gt, "trash_position", None))
        )
        idle_xy = (
            self._extract_xy_pair(getattr(gt, "idle_position", None))
            or self._extract_xy_pair(getattr(gt, "idle_xy", None))
            or self._extract_xy_pair(getattr(brb, "idle_position", None))
        )
        balance_xy = (
            self._extract_xy_pair(getattr(brb, "balance_location", None))
            or self._extract_xy_pair(getattr(brb, "balance", None))
            or self._extract_xy_pair(getattr(brb, "balance_cuvette", None))
            or self._extract_xy_pair(getattr(brb, "balance_position", None))
            or self._extract_xy_pair(getattr(pt, "balance_location", None))
            or self._extract_xy_pair(getattr(pt, "balance_position", None))
            or self._extract_xy_pair(getattr(pt, "balance_xy", None))
        )
        nanodrop_xy = (
            self._extract_xy_pair(getattr(brb, "nanodrop_pedestal", None))
            or self._extract_xy_pair(getattr(brb, "nanodrop", None))
            or self._extract_xy_pair(getattr(brb, "nanodrop_location", None))
        )

        payload: Dict[str, Any] = {
            "version": 1,
            "robotName": self.robot_name,
            "source": "live",
            "updatedAt": datetime.now(timezone.utc).isoformat(),
            "plates": plates_out,
            **({"tipRacks": tip_racks_out} if tip_racks_out else {}),
            **({"trash": trash_xy} if trash_xy else {}),
            **({"idle": idle_xy} if idle_xy else {}),
            **({"balance": balance_xy} if balance_xy else {}),
            **({"nanodrop": nanodrop_xy} if nanodrop_xy else {}),
        }
        self._cached_calibrated_coords = payload
        # Only persist real physical robot calibration to disk (never overwrite with --simulate coords)
        if not self.simulate:
            try:
                self._calibration_cache_file().write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            except OSError:
                pass
        return payload

    def _get_calibrated_deck_coords(self) -> Optional[Dict[str, Any]]:
        return self._cached_calibrated_coords

    def _push_micro_step(
        self,
        position_label: str,
        xy: Optional[List[float]] = None,
        z: Optional[int] = None,
        force: bool = False,
    ) -> None:
        """Non-blocking micro-step status update so the browser reflects live sub-actions without slowing pipetting."""
        if position_label:
            self.hw["currentPosition"] = position_label
        if xy is not None and len(xy) >= 2:
            self.hw["currentXY"] = [round(float(xy[0]), 3), round(float(xy[1]), 3)]
        if z is not None:
            self.hw["currentZ"] = int(z)
        self.hw["lastActivityMono"] = time.monotonic()
        now_m = time.monotonic()
        if not force and (now_m - self._last_micro_push_mono) < 0.45:
            return
        self._last_micro_push_mono = now_m
        threading.Thread(target=self._push_status_now, daemon=True).start()

    def _presets_file(self) -> Path:
        return SCRIPT_DIR / "custom_plates.json"

    def _load_plate_presets(self) -> List[Dict[str, Any]]:
        fp = self._presets_file()
        try:
            st = fp.stat()
            cache_key = (st.st_mtime_ns, st.st_size)
        except OSError:
            self._presets_cache_key = None
            self._presets_cache_val = []
            return []
        if self._presets_cache_key == cache_key:
            return self._presets_cache_val
        try:
            raw = json.loads(fp.read_text(encoding="utf-8"))
            items = raw.get("presets", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
            out: List[Dict[str, Any]] = []
            for item in items:
                if isinstance(item, dict) and item.get("id") and item.get("cornerA1"):
                    out.append(item)
            self._presets_cache_key = cache_key
            self._presets_cache_val = out
            return out
        except Exception:
            return []

    def _save_plate_presets(self, presets: List[Dict[str, Any]]) -> None:
        fp = self._presets_file()
        payload = {"version": 1, "presets": presets[:_MAX_CUSTOM_PRESETS]}
        fp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        self._presets_cache_key = None

    def _get_preset_by_id(self, preset_id: str) -> Optional[Dict[str, Any]]:
        pid = (preset_id or "").strip()
        if not pid or pid == "default_54":
            return None
        for p in self._load_plate_presets():
            if p.get("id") == pid:
                return p
        return None

    def _resolve_plate_container(
        self, brb: Any, plate_id: int, slot_id: int, preset_id: str = ""
    ) -> Tuple[Any, str, int, int, str]:
        plate_list = getattr(brb, "plate_list", None) or []
        if not (0 <= plate_id < len(plate_list)):
            raise RuntimeError(f"plate{plate_id} does not exist on this breadboard (0–{max(0, len(plate_list) - 1)}).")
        containers = getattr(plate_list[plate_id], "containers", None) or []
        if not containers:
            raise RuntimeError(f"plate{plate_id} has no containers defined in breadboard.py.")

        pid = (preset_id or "").strip()
        if pid and pid != "default_54":
            preset = self._get_preset_by_id(pid)
            if preset is None:
                raise RuntimeError(f"Plate preset '{pid}' was not found on the Robot PC.")
            if int(preset.get("plateSlot", -1)) != plate_id:
                raise RuntimeError(
                    f"Plate preset '{preset.get('name', pid)}' is calibrated for plate{preset.get('plateSlot')}, not plate{plate_id}."
                )
            rows = int(preset["rows"])
            cols = int(preset["cols"])
            xy = _compute_preset_well_xy(preset, slot_id)
            c = copy.deepcopy(containers[0])
            _apply_custom_xy_to_container(c, xy)
            return (c, f"{_format_well_name(slot_id, cols)} (#{slot_id})", rows, cols, str(preset["name"]))

        slot_count = len(containers)
        max_c = slot_count - 1
        if not (0 <= slot_id <= max_c):
            raise RuntimeError(f"Slot {slot_id} is out of range for plate{plate_id} (0–{max_c}).")
        c = copy.deepcopy(containers[slot_id])
        if slot_count == 54:
            return (c, f"{_format_well_name(slot_id, 9)} (#{slot_id})", 6, 9, "54-vial (6×9)")
        if slot_count == 96:
            return (c, f"{_format_well_name(slot_id, 12)} (#{slot_id})", 8, 12, "96-well (8×12)")
        return (c, f"pos {slot_id}", 1, slot_count, f"plate{plate_id}")

    def _read_gantry_xy(self, gt: Any) -> Optional[List[float]]:
        if gt is not None:
            for meth_name in ("get_xy", "get_position", "get_current_xy"):
                fn = getattr(gt, meth_name, None)
                if callable(fn):
                    try:
                        val = fn()
                        if isinstance(val, (list, tuple)) and len(val) >= 2:
                            x, y = float(val[0]), float(val[1])
                            if math.isfinite(x) and math.isfinite(y):
                                res = [round(x, 3), round(y, 3)]
                                self.hw["currentXY"] = res
                                return res
                    except Exception:
                        pass
            for attr_name in ("current_xy", "xy", "pos", "position", "current_pos"):
                val = getattr(gt, attr_name, None)
                if isinstance(val, (list, tuple)) and len(val) >= 2:
                    try:
                        x, y = float(val[0]), float(val[1])
                        if math.isfinite(x) and math.isfinite(y):
                            res = [round(x, 3), round(y, 3)]
                            self.hw["currentXY"] = res
                            return res
                    except Exception:
                        pass
        cur = self.hw.get("currentXY")
        if isinstance(cur, list) and len(cur) == 2:
            return [round(float(cur[0]), 3), round(float(cur[1]), 3)]
        return None

    def _data_dir(self) -> Optional[Path]:
        raw = os.environ.get("ROBOCHEM_DATA_PATH", "").strip()
        if not raw:
            return None
        p = Path(raw).expanduser()
        return p.resolve() if p.exists() and p.is_dir() else None

    def _watch_roots(self) -> List[Path]:
        roots: List[Path] = []
        seen: set[str] = set()

        def _add(p: Optional[Path]) -> None:
            if p is None:
                return
            try:
                resolved = p.resolve()
                if not resolved.exists() or not resolved.is_dir():
                    return
                key = str(resolved).lower()
                if key not in seen:
                    seen.add(key)
                    roots.append(resolved)
            except OSError:
                pass

        _add(self._data_dir())
        for extra in self.extra_watch_folders:
            _add(extra)
        # Only fall back to watch_folders.txt when the UI hasn't explicitly updated watchFolders in this session
        if self._watch_folders_seq == 0:
            for extra in _read_optional_folder_list("watch_folders.txt"):
                _add(extra)
        # Include custom default save folder if it already exists on disk
        try:
            raw_save = (
                os.environ.get("ROBOWSKI_SAVE_FOLDER", "").strip().strip('"').strip("'")
                or _read_optional_text_file("save_folder.txt")
            )
            if raw_save and not _is_protected_system_path(raw_save):
                _add(Path(raw_save).expanduser())
        except Exception:
            pass
        return roots

    def _sync_extra_watch_folders(
        self,
        raw_items: List[Any],
        seq: Optional[int] = None,
        preferred_raw: Optional[Any] = None,
    ) -> None:
        cleaned = [str(x).strip().strip('"').strip("'") for x in raw_items if isinstance(x, str) and str(x).strip()]
        next_seq = int(seq) if isinstance(seq, int) and seq >= 0 else self._watch_folders_seq
        pref_str = (
            str(preferred_raw).strip().strip('"').strip("'")
            if isinstance(preferred_raw, str) and str(preferred_raw).strip()
            else ""
        )
        prev_pref_str = str(self._preferred_watch_dir) if self._preferred_watch_dir is not None else ""
        if cleaned == self._extra_watch_raw and next_seq == self._watch_folders_seq and pref_str.lower() == prev_pref_str.lower():
            return
        self._extra_watch_raw = cleaned
        self._watch_folders_seq = next_seq
        resolved_dirs: List[Path] = []
        seen: set[str] = set()
        for item in cleaned:
            if _is_protected_system_path(item):
                continue
            try:
                cand = Path(item).expanduser().resolve()
                if _is_protected_system_path(str(cand)):
                    continue
                target_dir = cand.parent if cand.is_file() else cand
                if target_dir.exists() and target_dir.is_dir():
                    key = str(target_dir).lower()
                    if key not in seen:
                        seen.add(key)
                        resolved_dirs.append(target_dir)
            except OSError:
                continue
        self.extra_watch_folders = resolved_dirs
        pref_dir: Optional[Path] = None
        if pref_str and not _is_protected_system_path(pref_str):
            try:
                p_cand = Path(pref_str).expanduser().resolve()
                p_dir = p_cand.parent if p_cand.is_file() else p_cand
                if not _is_protected_system_path(str(p_dir)) and p_dir.exists() and p_dir.is_dir():
                    pref_dir = p_dir
            except OSError:
                pref_dir = None
        self._preferred_watch_dir = pref_dir or (resolved_dirs[0] if resolved_dirs else None)
        self._disk_scan_cache = None
        # Persist to watch_folders.txt next to this script when writable (e.g. USB stick).
        # When user explicitly edited folders in the UI (seq > 0), mirror the exact list so removals stick.
        if next_seq > 0:
            try:
                wf_path = SCRIPT_DIR / "watch_folders.txt"
                if resolved_dirs:
                    wf_path.write_text("\n".join(str(p) for p in resolved_dirs) + "\n", encoding="utf-8")
                elif wf_path.exists():
                    wf_path.write_text("", encoding="utf-8")
            except OSError:
                pass

    def _find_tip_rack_json(self, data_dir: Optional[Path]) -> Optional[Path]:
        sub = "roboski1" if "1" in self.robot_name else "roboski2"
        other = "roboski2" if sub == "roboski1" else "roboski1"
        candidates: List[Path] = []
        status_env = os.environ.get("ROBOWSKI_STATUS_PATH", "").strip()
        if status_env:
            candidates.append(Path(status_env).expanduser() / "tip_rack.json")
        if data_dir is not None:
            candidates.append(data_dir / "pipetter_files" / sub / "tip_rack.json")
            candidates.append(data_dir / "pipetter_files" / "tip_rack.json")
            candidates.append(data_dir / "pipetter_files" / other / "tip_rack.json")
            candidates.append(data_dir.parent / "pipetter_files" / sub / "tip_rack.json")
            candidates.append(data_dir.parent / "pipetter_files" / "tip_rack.json")
        zeus_dir = self._find_zeus_dir()
        if zeus_dir is not None:
            candidates.append(zeus_dir / "tip_rack.json")
        for c in candidates:
            if c.exists() and c.is_file():
                return c.resolve()
        return None

    def _find_log_file(self, data_dir: Optional[Path]) -> Optional[Path]:
        log_env = os.environ.get("ROBOWSKI_LOG_PATH", "").strip()
        if log_env:
            p = Path(log_env).expanduser()
            if p.exists() and p.is_file():
                return p.resolve()
        search_dirs: List[Path] = []
        if data_dir is not None:
            search_dirs.extend([data_dir / "pipetter_files", data_dir.parent / "pipetter_files"])
        zeus_dir = self._find_zeus_dir()
        if zeus_dir is not None:
            search_dirs.extend([zeus_dir, zeus_dir.parent / "pipetter_files"])

        # Match this robot's hood first (Roboski#1 -> main_roboski1.log, Robowski#2 -> main_roboski2.log)
        prefer_name = "main_roboski1.log" if "1" in self.robot_name else "main_roboski2.log"
        preferred_hits: List[Path] = []
        generic_hits: List[Path] = []
        other_hits: List[Path] = []
        seen: set[str] = set()
        for d in search_dirs:
            if not d.exists() or not d.is_dir():
                continue
            try:
                for lf in d.glob("*.log"):
                    if not lf.is_file():
                        continue
                    res = lf.resolve()
                    key = str(res).lower()
                    if key in seen:
                        continue
                    seen.add(key)
                    lname = res.name.lower()
                    if lname == prefer_name:
                        preferred_hits.append(res)
                    elif lname == "main.log":
                        generic_hits.append(res)
                    else:
                        other_hits.append(res)
            except OSError:
                continue

        def _newest(paths: List[Path]) -> Optional[Path]:
            best: Optional[Path] = None
            best_m = -1.0
            for p in paths:
                try:
                    m = p.stat().st_mtime
                    if m > best_m:
                        best_m = m
                        best = p
                except OSError:
                    continue
            return best

        return _newest(preferred_hits) or _newest(generic_hits) or _newest(other_hits)

    def _is_robowski_run_xlsx_cached(self, fp: Path) -> bool:
        """mtime/size-cached wrapper around _is_robowski_run_xlsx so unchanged workbooks are never re-opened as ZIPs."""
        try:
            st = fp.stat()
            mtime_ns = st.st_mtime_ns
            size = st.st_size
        except OSError:
            return False
        key = str(fp).lower()
        cached = self._xlsx_is_run_cache.get(key)
        if cached is not None and cached[0] == mtime_ns and cached[1] == size:
            return cached[2]
        res = self._is_robowski_run_xlsx(fp)
        if len(self._xlsx_is_run_cache) > 1000:
            self._xlsx_is_run_cache.clear()
        self._xlsx_is_run_cache[key] = (mtime_ns, size, res)
        return res

    @staticmethod
    def _is_robowski_run_xlsx(fp: Path) -> bool:
        """Fast (~0.3 ms) check whether an .xlsx workbook contains Robowski reaction run sheets."""
        try:
            with zipfile.ZipFile(fp, "r") as zf:
                if "xl/workbook.xml" not in zf.namelist():
                    return False
                xml_bytes = zf.read("xl/workbook.xml")
            return (
                b"reactions_with_run_info" in xml_bytes
                or b'name="reactions"' in xml_bytes
                or b"name='reactions'" in xml_bytes
            )
        except Exception:
            return False

    def _extract_logged_excel_path(
        self, log_file: Optional[Path], raw_log_lines: List[str]
    ) -> Optional[Path]:
        """Reads the exact Excel file path that Robowski's planner.py logged it is currently running.

        Scans up to the last 2 MB of the log file (not just the last 80 lines) so the active
        workbook is still detected hours into a 54-vial run after thousands of pipetting lines.
        """
        log_key: Optional[Tuple[str, int, int]] = None
        if log_file is not None:
            try:
                st = log_file.stat()
                log_key = (str(log_file).lower(), st.st_mtime_ns, st.st_size)
                if (
                    self._logged_xlsx_cache is not None
                    and self._logged_xlsx_cache[0] == log_key[0]
                    and self._logged_xlsx_cache[1] == log_key[1]
                    and self._logged_xlsx_cache[2] == log_key[2]
                ):
                    return self._logged_xlsx_cache[3]
            except OSError:
                log_key = None

        lines_to_scan: List[str] = list(raw_log_lines)
        if log_file is not None:
            try:
                with log_file.open("rb") as f:
                    f.seek(0, os.SEEK_END)
                    size = f.tell()
                    f.seek(max(0, size - 2 * 1024 * 1024), os.SEEK_SET)
                    chunk = f.read().decode("utf-8", errors="replace")
                lines_to_scan = [ln for ln in chunk.splitlines() if ln.strip()]
            except Exception:
                pass

        patterns = (
            r"Interpretating dataframe_filename from\s+(.+?\.xlsx)",
            r"dataframe_filename\s*[=:]\s*[\"']?(.+?\.xlsx)",
        )
        found_path: Optional[Path] = None
        for line in reversed(lines_to_scan):
            for pat in patterns:
                m = re.search(pat, line, re.IGNORECASE)
                if not m:
                    continue
                raw_path = m.group(1).strip().strip('"').strip("'")
                cand = Path(raw_path).expanduser()
                try:
                    resolved = cand.resolve()
                    if resolved.exists() and resolved.is_file() and resolved.suffix.lower() == ".xlsx":
                        found_path = resolved
                        break
                except OSError:
                    continue
            if found_path is not None:
                break
        if log_key is not None:
            self._logged_xlsx_cache = (log_key[0], log_key[1], log_key[2], found_path)
        return found_path

    def _read_tip_racks(self, data_dir: Optional[Path]) -> List[Dict[str, Any]]:
        path = self._find_tip_rack_json(data_dir)
        if path is None:
            return []
        try:
            data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
        except Exception:
            return []
        out: List[Dict[str, Any]] = []
        for tt in ("50ul", "300ul", "1000ul"):
            rack = data.get(tt)
            if not isinstance(rack, dict) or not isinstance(rack.get("tips"), list):
                continue
            tips = rack["tips"]
            total = len(tips)
            rem = sum(1 for t in tips if isinstance(t, dict) and t.get("exists") is True)
            out.append({"tipType": tt, "remaining": rem, "total": total, "used": max(0, total - rem)})
        return out

    def _list_recent_runs(
        self,
        roots: List[Path],
        logged_xlsx: Optional[Path],
        script_xlsx: Optional[Path] = None,
        requested_xlsx: Optional[Path] = None,
        limit: int = 40,
    ) -> List[Dict[str, Any]]:
        pinned: List[tuple[float, Path, Optional[Path]]] = []
        found: List[tuple[float, Path, Path]] = []
        seen_paths: set[str] = set()

        def _try_pin(fp: Optional[Path], boost: float) -> None:
            if fp is None:
                return
            try:
                res = fp.resolve()
                key = str(res).lower()
                if key in seen_paths or not res.is_file() or res.suffix.lower() != ".xlsx":
                    return
                seen_paths.add(key)
                base_match: Optional[Path] = None
                for r in roots:
                    try:
                        res.relative_to(r)
                        base_match = r
                        break
                    except ValueError:
                        continue
                pinned.append((res.stat().st_mtime + boost, res, base_match))
            except OSError:
                pass

        _try_pin(script_xlsx, 3.0)
        _try_pin(logged_xlsx, 2.0)
        _try_pin(requested_xlsx, 1.0)

        skip_dirs = {
            "__pycache__",
            "node_modules",
            ".git",
            ".venv",
            "venv",
            "backups",
            "$recycle.bin",
            "system volume information",
        }
        for root_dir in roots:
            root_depth = len(root_dir.parts)
            for root, dirs, files in os.walk(root_dir):
                cur = Path(root)
                if len(cur.parts) - root_depth > 8:
                    dirs[:] = []
                    continue
                dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in skip_dirs]
                for fname in files:
                    if not fname.lower().endswith(".xlsx") or fname.startswith("~$"):
                        continue
                    fp = (cur / fname).resolve()
                    key = str(fp).lower()
                    if key in seen_paths:
                        continue
                    try:
                        seen_paths.add(key)
                        found.append((fp.stat().st_mtime, fp, root_dir))
                    except OSError:
                        continue

        found.sort(key=lambda item: item[0], reverse=True)

        # Prioritize real Robowski run workbooks so unrelated Excel files don't crowd out runs
        robowski_runs: List[tuple[float, Path, Optional[Path]]] = []
        other_xlsx: List[tuple[float, Path, Optional[Path]]] = []
        for mtime, fp, base in found[:200]:
            if self._is_robowski_run_xlsx_cached(fp):
                robowski_runs.append((mtime, fp, base))
                if len(robowski_runs) >= limit:
                    break
            elif len(other_xlsx) < 12:
                other_xlsx.append((mtime, fp, base))

        combined: List[tuple[float, Path, Optional[Path]]] = list(pinned) + robowski_runs
        if len(combined) < 12:
            combined.extend(other_xlsx[: max(0, 12 - len(combined))])

        out: List[Dict[str, Any]] = []
        for _, fp, base in combined[:limit]:
            if base is not None:
                try:
                    rel = str(fp.relative_to(base)).replace("\\", "/")
                except ValueError:
                    rel = str(fp)
            else:
                rel = str(fp)
            try:
                mtime = fp.stat().st_mtime
            except OSError:
                continue
            out.append(
                {
                    "fileName": fp.name,
                    "relativePath": rel,
                    "fullPath": str(fp),
                    "updatedIso": datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(),
                }
            )
        return out

    def _resolve_allowed_xlsx(
        self,
        roots: List[Path],
        logged_xlsx: Optional[Path],
        rel_path: str,
        script_xlsx: Optional[Path] = None,
    ) -> Optional[Path]:
        if not rel_path or "\x00" in rel_path:
            return None
        cleaned = rel_path.strip().strip('"').strip("'")
        if logged_xlsx is not None and (cleaned == logged_xlsx.name or cleaned == str(logged_xlsx)):
            return logged_xlsx
        if script_xlsx is not None and (cleaned == script_xlsx.name or cleaned == str(script_xlsx)):
            return script_xlsx
        for base in roots:
            try:
                cand = (base / cleaned).resolve()
                root_str = str(base)
                cand_str = str(cand)
                if not (cand_str == root_str or cand_str.startswith(root_str + os.sep)):
                    continue
                if cand.exists() and cand.is_file() and cand.suffix.lower() == ".xlsx":
                    return cand
            except OSError:
                continue
        # Also allow explicit full .xlsx file paths pasted by the user (excluding OS system paths)
        if not _is_protected_system_path(cleaned):
            try:
                direct = Path(cleaned).expanduser().resolve()
                if (
                    not _is_protected_system_path(str(direct))
                    and direct.exists()
                    and direct.is_file()
                    and direct.suffix.lower() == ".xlsx"
                ):
                    return direct
            except OSError:
                pass
        return None

    @staticmethod
    def _parse_full_status_dict(raw_val: Any) -> Optional[Dict[str, Any]]:
        """Parses Robowski's full_status cell whether stored as JSON or a Python dict repr (single quotes, None, Timestamp, nan)."""
        if isinstance(raw_val, dict):
            return raw_val
        if raw_val is None:
            return None
        text = str(raw_val).strip()
        if not text or text.lower() in {"nan", "none", "null", "{}"}:
            return None
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
        try:
            parsed = ast.literal_eval(text)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
        # Handle pandas Timestamp('...'), datetime.datetime(...), np.float64(...), bare nan/NaN
        try:
            sanitized = re.sub(r"Timestamp\(([^)]*)\)", r"\1", text)
            sanitized = re.sub(r"datetime\.datetime\([^)]*\)", "'timestamp'", sanitized)
            sanitized = re.sub(r"np\.[a-zA-Z0-9_]+\(([^)]*)\)", r"\1", sanitized)
            sanitized = re.sub(r"\b(?:nan|NaN|NaT)\b", "None", sanitized)
            parsed = ast.literal_eval(sanitized)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
        return None

    @staticmethod
    def _classify_step_state(val: Any) -> str:
        """Normalizes a reagent/vial status value to 'completed' | 'in_progress' | 'skipped' | 'not_started'."""
        if isinstance(val, (list, tuple)):
            val = val[0] if val else ""
        if isinstance(val, dict):
            val = val.get("status") if "status" in val else val.get("state", "")
        if isinstance(val, bool):
            return "completed" if val else "not_started"
        s = str(val if val is not None else "").strip().lower()
        if s in {"completed", "complete", "done", "finished", "dispensed", "reacted", "ok", "success", "true", "1", "yes"}:
            return "completed"
        if s in {"skipped", "skip", "not_needed", "zero", "empty", "n/a", "na"}:
            return "skipped"
        if s in {
            "in_progress",
            "in progress",
            "running",
            "started",
            "partial",
            "pipetting",
            "aspirating",
            "dispensing",
            "working",
            "active",
            "ongoing",
        }:
            return "in_progress"
        return "not_started"

    def _parse_run_xlsx(self, xlsx_path: Path, base_dir: Optional[Path]) -> Optional[Dict[str, Any]]:
        if openpyxl is None:
            return None
        # Read bytes into memory with short retry so Windows never holds a file lock while main.py saves
        raw_bytes: Optional[bytes] = None
        for attempt in range(3):
            try:
                raw_bytes = xlsx_path.read_bytes()
                if raw_bytes:
                    break
            except OSError:
                if attempt < 2:
                    time.sleep(0.12)
        if not raw_bytes:
            return None
        try:
            wb = openpyxl.load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
        except Exception:
            # One retry in case main.py was mid-flush when we read bytes
            time.sleep(0.15)
            try:
                wb = openpyxl.load_workbook(io.BytesIO(xlsx_path.read_bytes()), read_only=True, data_only=True)
            except Exception:
                return None
        try:
            sheet_name = None
            for cand in ("reactions_with_run_info", "reactions"):
                if cand in wb.sheetnames:
                    sheet_name = cand
                    break
            if sheet_name is None:
                return None

            ws = wb[sheet_name]
            rows_iter = ws.iter_rows(values_only=True)
            header_row = next(rows_iter, None)
            if not header_row:
                return None
            headers = [str(h).strip() if h is not None else "" for h in header_row]
            h_idx = {h: i for i, h in enumerate(headers) if h}
            h_lower = {h.lower(): i for i, h in enumerate(headers) if h}
            vol_subs = [h[4:].strip() for h in headers if h.lower().startswith("vol#") and len(h) > 4]
            vol_col_by_sub = {h[4:].strip().lower(): i for i, h in enumerate(headers) if h.lower().startswith("vol#") and len(h) > 4}
            status_col_by_sub = {
                h.split("#", 1)[1].strip().lower(): i
                for i, h in enumerate(headers)
                if "#" in h and h.split("#", 1)[0].strip().lower() in {"status", "done", "state"}
            }
            canonical_sub_name = {s.lower(): s for s in vol_subs}

            status_col = next(
                (h_lower[k] for k in ("status", "reaction_status", "run_status", "pipetting_status", "state") if k in h_lower),
                None,
            )
            full_status_col = next(
                (h_lower[k] for k in ("full_status", "fullstatus", "detailed_status") if k in h_lower),
                None,
            )
            barcode_col = h_lower.get("plate_barcode")
            dil_barcode_col = h_lower.get("plate_barcodes_for_dilution")
            dur_col = h_lower.get("reaction_duration")

            total_vials = completed_vials = in_progress_vials = not_started_vials = 0
            reagent_steps_done = 0
            reagent_steps_total = 0
            well_states: List[str] = []
            well_details: List[str] = []
            well_recipes: List[List[Dict[str, Any]]] = []
            sub_done: Dict[str, int] = {s: 0 for s in vol_subs}
            sub_total: Dict[str, int] = {s: 0 for s in vol_subs}
            extra_sub_order: List[str] = []
            plate_barcode: Optional[str] = None
            dilution_barcodes: List[str] = []
            reaction_duration: Optional[float] = None
            any_full_status_found = False

            for row in rows_iter:
                if row is None or all(v is None or str(v).strip() == "" for v in row):
                    continue
                total_vials += 1

                if plate_barcode is None and barcode_col is not None and barcode_col < len(row):
                    val = row[barcode_col]
                    if val is not None and str(val).strip():
                        plate_barcode = str(val).strip()

                if not dilution_barcodes and dil_barcode_col is not None and dil_barcode_col < len(row):
                    if row[dil_barcode_col] is not None:
                        s_val = str(row[dil_barcode_col]).strip()
                        if s_val:
                            dilution_barcodes = [p.strip(" []'\"") for p in re.split(r"[,;|\s]+", s_val) if p.strip(" []'\"")]

                if reaction_duration is None and dur_col is not None and dur_col < len(row):
                    if row[dur_col] is not None:
                        try:
                            reaction_duration = float(row[dur_col])
                        except (TypeError, ValueError):
                            pass

                # Track expected non-zero reagent additions from vol# columns
                row_nonzero_subs: List[str] = []
                row_recipe: List[Dict[str, Any]] = []
                for s_name in vol_subs:
                    ci = vol_col_by_sub.get(s_name.lower())
                    if ci is not None and ci < len(row) and row[ci] is not None:
                        try:
                            vol_val = float(row[ci])
                            if vol_val > 0.0:
                                row_nonzero_subs.append(s_name)
                                row_recipe.append({"substance": s_name, "volumeUl": round(vol_val, 1)})
                        except (TypeError, ValueError):
                            pass
                well_recipes.append(row_recipe)

                raw_status_val = row[status_col] if (status_col is not None and status_col < len(row)) else None
                col_state = self._classify_step_state(raw_status_val)

                # Parse per-reagent progress from full_status (JSON or Python dict repr) or status#<sub_name>
                fs_raw = row[full_status_col] if (full_status_col is not None and full_status_col < len(row)) else None
                fs = self._parse_full_status_dict(fs_raw)

                done_here = 0
                active_here = 0
                req_here = 0
                done_names_here: List[str] = []

                if isinstance(fs, dict) and fs:
                    any_full_status_found = True
                    for raw_k, s_val in fs.items():
                        k_clean = str(raw_k).strip()
                        if k_clean.lower().startswith("vol#"):
                            k_clean = k_clean[4:].strip()
                        if not k_clean:
                            continue
                        canon = canonical_sub_name.get(k_clean.lower(), k_clean)
                        if canon not in sub_total:
                            sub_total[canon] = 0
                            sub_done[canon] = 0
                            extra_sub_order.append(canon)
                        st = self._classify_step_state(s_val)
                        if st == "skipped":
                            continue
                        req_here += 1
                        sub_total[canon] = sub_total.get(canon, 0) + 1
                        if st == "completed":
                            done_here += 1
                            sub_done[canon] = sub_done.get(canon, 0) + 1
                            done_names_here.append(canon)
                        elif st == "in_progress":
                            active_here += 1
                elif status_col_by_sub:
                    any_full_status_found = True
                    for sub_low, ci in status_col_by_sub.items():
                        if ci >= len(row) or row[ci] is None:
                            continue
                        canon = canonical_sub_name.get(sub_low, sub_low)
                        if canon not in sub_total:
                            sub_total[canon] = 0
                            sub_done[canon] = 0
                            extra_sub_order.append(canon)
                        st = self._classify_step_state(row[ci])
                        if st == "skipped":
                            continue
                        req_here += 1
                        sub_total[canon] = sub_total.get(canon, 0) + 1
                        if st == "completed":
                            done_here += 1
                            sub_done[canon] = sub_done.get(canon, 0) + 1
                            done_names_here.append(canon)
                        elif st == "in_progress":
                            active_here += 1
                else:
                    # No full_status populated on this row — count non-zero vol# totals and infer from row status if completed
                    for s_name in row_nonzero_subs:
                        sub_total[s_name] = sub_total.get(s_name, 0) + 1
                        if col_state == "completed":
                            sub_done[s_name] = sub_done.get(s_name, 0) + 1

                if req_here > 0:
                    reagent_steps_total += req_here
                    reagent_steps_done += done_here
                    if done_here >= req_here:
                        w_state = "completed"
                    elif done_here > 0 or active_here > 0:
                        w_state = "in_progress"
                    elif col_state in {"completed", "in_progress"}:
                        w_state = col_state
                    else:
                        w_state = "not_started"
                    detail_str = f"{done_here}/{req_here} reagents"
                    if done_names_here and done_here < req_here:
                        detail_str += f" ({', '.join(done_names_here[:4])})"
                    well_details.append(detail_str)
                else:
                    w_state = col_state if col_state in {"completed", "in_progress"} else "not_started"
                    well_details.append(
                        "Finished" if w_state == "completed" else ("In progress" if w_state == "in_progress" else "Waiting")
                    )

                if w_state == "completed":
                    completed_vials += 1
                elif w_state == "in_progress":
                    in_progress_vials += 1
                else:
                    not_started_vials += 1
                well_states.append(w_state)

            stocks_live: List[Dict[str, Any]] = []
            if "stock_solutions" in wb.sheetnames:
                sws = wb["stock_solutions"]
                s_iter = sws.iter_rows(values_only=True)
                sh_row = next(s_iter, None)
                if sh_row:
                    s_headers = [str(h).strip() if h is not None else "" for h in sh_row]
                    si = {h: i for i, h in enumerate(s_headers) if h}
                    for srow in s_iter:
                        if srow is None or all(v is None for v in srow):
                            continue
                        sub_name = (
                            str(srow[si["substance"]]).strip()
                            if "substance" in si and si["substance"] < len(srow) and srow[si["substance"]] is not None
                            else ""
                        )
                        if not sub_name:
                            continue
                        plate_num = int(float(srow[si["breadboard_plate_id"]])) if "breadboard_plate_id" in si and srow[si["breadboard_plate_id"]] is not None else 3
                        cont_id = int(float(srow[si["container_id"]])) if "container_id" in si and srow[si["container_id"]] is not None else 0
                        solvent = str(srow[si["solvent"]]).strip() if "solvent" in si and srow[si["solvent"]] is not None else ""
                        init_ul = float(srow[si["volume"]]) if "volume" in si and srow[si["volume"]] is not None else 0.0
                        surf_z: Optional[float] = None
                        if "liquid_surface_height" in si and si["liquid_surface_height"] < len(srow) and srow[si["liquid_surface_height"]] is not None:
                            try:
                                surf_z = float(srow[si["liquid_surface_height"]])
                            except (TypeError, ValueError):
                                surf_z = None
                        rem_ul = init_ul
                        if surf_z is not None and surf_z > 0:
                            is_jar = plate_num >= 6
                            bottom_z = _JAR_BOTTOM_Z if is_jar else _BOTTLE_BOTTOM_Z
                            area = _JAR_AREA_MM2 if is_jar else _BOTTLE_AREA_MM2
                            rem_ul = max(0.0, ((bottom_z - surf_z) / 10.0) * area)
                        pct_rem = round(min(100.0, max(0.0, (rem_ul / init_ul) * 100.0)), 1) if init_ul > 0 else 0.0
                        stocks_live.append(
                            {
                                "substance": sub_name,
                                "plate": plate_num,
                                "containerId": cont_id,
                                "solvent": solvent,
                                "initialVolumeUl": round(init_ul, 1),
                                "remainingVolumeUl": round(rem_ul, 1),
                                "surfaceHeightZ": round(surf_z, 1) if surf_z is not None else None,
                                "percentRemaining": pct_rem,
                            }
                        )

            substances = []
            ordered_subs = list(vol_subs) + [s for s in extra_sub_order if s not in vol_subs]
            for s_name in ordered_subs:
                tot = max(sub_total.get(s_name, 0), sub_done.get(s_name, 0))
                dn = sub_done.get(s_name, 0)
                if tot <= 0:
                    continue
                substances.append(
                    {"substance": s_name, "completed": dn, "total": tot, "percent": round((dn / tot) * 100.0, 1)}
                )

            if reagent_steps_total > 0:
                pct_complete = round(min(100.0, (reagent_steps_done / reagent_steps_total) * 100.0), 1)
            elif total_vials > 0:
                pct_complete = round(((completed_vials + 0.5 * in_progress_vials) / total_vials) * 100.0, 1)
            else:
                pct_complete = 0.0

            try:
                rel = str(xlsx_path.resolve().relative_to(base_dir.resolve())).replace("\\", "/") if base_dir else xlsx_path.name
            except ValueError:
                rel = xlsx_path.name
            st = xlsx_path.stat()
            mtime = st.st_mtime
            run_started_iso: Optional[str] = None
            try:
                created_dt = getattr(getattr(wb, "properties", None), "created", None)
                if isinstance(created_dt, datetime):
                    if created_dt.tzinfo is None:
                        created_dt = created_dt.replace(tzinfo=timezone.utc)
                    if created_dt.timestamp() <= mtime:
                        run_started_iso = created_dt.astimezone(timezone.utc).isoformat()
            except Exception:
                run_started_iso = None
            return {
                "fileName": xlsx_path.name,
                "relativePath": rel,
                "sheetName": sheet_name,
                "updatedIso": datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(),
                "runStartedIso": run_started_iso,
                "totalVials": total_vials,
                "completedVials": completed_vials,
                "inProgressVials": in_progress_vials,
                "notStartedVials": not_started_vials,
                "reagentStepsDone": reagent_steps_done,
                "reagentStepsTotal": reagent_steps_total,
                "hasStatusColumn": status_col is not None,
                "hasFullStatusColumn": (full_status_col is not None) or any_full_status_found,
                "percentComplete": pct_complete,
                "plateBarcode": plate_barcode,
                "dilutionBarcodes": dilution_barcodes,
                "reactionDurationHours": reaction_duration,
                "substances": substances,
                "wellStates": well_states[:384],
                "wellDetails": well_details[:384],
                "wellRecipes": well_recipes[:384],
                "stocks": stocks_live,
            }
        finally:
            wb.close()

    def _tail_log(self, log_file: Path, max_lines: int = 80) -> List[str]:
        try:
            with log_file.open("rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - 64 * 1024), os.SEEK_SET)
                raw = f.read().decode("utf-8", errors="replace")
            return [ln for ln in raw.splitlines() if ln.strip()][-max_lines:]
        except Exception:
            return []

    def _translate_log(self, raw: str) -> Dict[str, Any]:
        line = raw.strip()
        ts_match = re.match(r"^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})", line)
        timestamp = ts_match.group(1) if ts_match else ""
        lower = line.lower()
        level = "info"
        if any(tok in lower for tok in ("error", "zeuserror", "traceback", "exception", "failed")):
            level = "error"
        elif any(tok in lower for tok in ("warning", "empty", "reload", "short")):
            level = "warning"

        summary = line
        if "tip rack is empty" in lower or "beep_for_tip_changing" in lower:
            summary = "Tip rack is empty — waiting for you to reload a fresh rack"
            level = "warning"
        elif "gantry is homing" in lower:
            summary = "Moving pipetter arm back to home position"
        elif "gantry is homed" in lower:
            summary = "Pipetter arm homed and ready at (0, 0)"
        elif "now the tip on zeus is" in lower:
            m = re.search(r"(\d+ul)", line, re.IGNORECASE)
            summary = f"Picked up a fresh {m.group(1).replace('ul', ' µL')} tip" if m else "Picked up a fresh pipette tip"
        elif "prewetting tip with" in lower:
            m = re.search(r"prewetting tip with\s+([\d.]+)ul of\s+([^,]+)", line, re.IGNORECASE)
            summary = f"Pre-wetting tip with {m.group(1)} µL of {m.group(2).strip()}" if m else "Pre-wetting new tip"
        elif "prewet done" in lower:
            summary = "Tip pre-wet finished — continuing pipetting"
        elif "all reactions are done" in lower or "all events are completed" in lower:
            summary = "Run complete — all planned pipetting steps finished"
        elif "all dilution(s) are done" in lower or "all dilutions are done" in lower:
            summary = "All post-reaction plate dilutions are complete"
        else:
            parts = line.split(" - ")
            if len(parts) >= 4:
                summary = " - ".join(parts[3:]).strip()
        return {"timestamp": timestamp, "level": level, "summary": summary, "raw": line}

    def _disconnect_nanodrop(self) -> None:
        nd = self.hw.get("nd")
        if nd is not None:
            for fn in (
                lambda: nd.close_all() if hasattr(nd, "close_all") else None,
                lambda: nd.close_serial() if hasattr(nd, "close_serial") else None,
                lambda: nd.serial.close() if getattr(nd, "serial", None) is not None else None,
            ):
                try:
                    fn()
                except Exception:
                    pass
        self.hw["nd"] = None
        self.hw["nanodropConnected"] = False
        self.hw["nanodropLidClosed"] = True

    def _disconnect_hardware(self, position_label: str = "Disconnected (USB free for main.py)") -> None:
        self._disconnect_nanodrop()
        pt = self.hw.get("pt")
        gt = self.hw.get("gt")
        zm = self.hw.get("zm")
        # Close each port individually without calling pt.close_ports_and_zeus() (which crashes
        # when is_balance_involved=False and calls zm.switchOff() shutting down Zeus before main.py).
        # Closing gt.serial immediately also unblocks any hung send_to_xy_stage() readline loop.
        for fn in (
            lambda: pt.balance.close() if pt is not None and getattr(pt, "balance", None) is not None else None,
            lambda: gt.serial.close() if gt is not None and getattr(gt, "serial", None) is not None else None,
            lambda: zm.remoteFrameNotifier.stop() if zm is not None and getattr(zm, "remoteFrameNotifier", None) is not None else None,
            lambda: zm.CANBus.shutdown() if zm is not None and getattr(zm, "CANBus", None) is not None else None,
        ):
            try:
                fn()
            except Exception:
                pass
        self.hw.update(
            {
                "zm": None,
                "gt": None,
                "pt": None,
                "brb": None,
                "connected": False,
                "homed": False,
                "busy": False,
                "currentPosition": position_label,
                "lastActivityMono": 0.0,
                "lastError": None,
            }
        )

    def _check_idle_auto_release(self) -> None:
        any_connected = bool(self.hw.get("connected") or self.hw.get("nanodropConnected"))
        if not any_connected or self.hw.get("busy") or self.idle_release_sec <= 0:
            return
        last_mono = float(self.hw.get("lastActivityMono") or 0.0)
        if last_mono <= 0.0:
            return
        if (time.monotonic() - last_mono) >= self.idle_release_sec:
            mins = max(1, round(self.idle_release_sec / 60))
            self._disconnect_hardware(f"USB auto-released after {mins} min idle (ready for main.py)")
            self.hw["lastCommand"] = "auto_release_idle"
            self.hw["lastCommandAt"] = datetime.now(timezone.utc).isoformat()
            print(f"[Robowski Helper] Auto-released USB, CAN & NanoDrop ports after {mins} min idle — ready for main.py.")

    def _hardware_snapshot(self) -> Dict[str, Any]:
        idle_rem: Optional[int] = None
        if (self.hw.get("connected") or self.hw.get("nanodropConnected")) and self.idle_release_sec > 0:
            last_mono = float(self.hw.get("lastActivityMono") or 0.0)
            elapsed = max(0.0, time.monotonic() - last_mono) if last_mono > 0 else 0.0
            idle_rem = max(0, int(round(self.idle_release_sec - elapsed)))
        pt_job = self.hw.get("plateTransfer")
        pt_snap = copy.deepcopy(pt_job) if isinstance(pt_job, dict) else None
        nd_job = self.hw.get("nativeDilution")
        nd_snap = copy.deepcopy(nd_job) if isinstance(nd_job, dict) else None
        nr_job = self.hw.get("nativeReaction")
        nr_snap = copy.deepcopy(nr_job) if isinstance(nr_job, dict) else None
        sr_job = self.hw.get("scriptRun")
        sr_snap = copy.deepcopy(sr_job) if isinstance(sr_job, dict) else None
        return {
            "controlEnabled": self.enable_hardware,
            "simulated": self.simulate,
            "pinProtected": bool(self.control_pin or self.relay_token),
            "relayTokenConfigured": bool(self.relay_token),
            "connected": bool(self.hw["connected"]),
            "homed": bool(self.hw.get("homed", False)),
            "nanodropConnected": bool(self.hw.get("nanodropConnected")),
            "nanodropId": str(self.hw.get("nanodropId") or "nd_2000c"),
            "nanodropLidClosed": bool(self.hw.get("nanodropLidClosed", True)),
            "busy": bool(self.hw["busy"]),
            "currentTip": str(self.hw["currentTip"] or ""),
            "currentPosition": str(self.hw["currentPosition"] or "Unknown"),
            "currentXY": self.hw.get("currentXY"),
            "currentZ": self.hw.get("currentZ"),
            "lastCommand": self.hw["lastCommand"],
            "lastCommandAt": self.hw["lastCommandAt"],
            "lastError": self.hw["lastError"],
            "idleReleaseSeconds": self.idle_release_sec,
            "idleSecondsRemaining": idle_rem,
            "plateTransfer": pt_snap,
            "nativeDilution": nd_snap,
            "nativeReaction": nr_snap,
            "recoverableCheckpoints": self._load_recoverable_checkpoints(),
            "scriptRun": sr_snap,
            "defaultSaveFolder": str(self._default_save_dir()),
            "platePresets": self._load_plate_presets(),
            "deckLayout": self._get_deck_layout(),
            "deckLayoutLive": self.hw.get("brb") is not None,
            "calibratedDeckCoords": self._get_calibrated_deck_coords(),
        }

    def _refresh_disk_scan_cache(self, data_dir: Optional[Path] = None) -> Dict[str, Any]:
        """Refreshes watched-folder, log, tip-rack, and active Excel workbook snapshot (safe to run off the command poller thread)."""
        with self._disk_scan_lock:
            if data_dir is None:
                data_dir = self._data_dir()
            now_mono = time.monotonic()
            req_path = self.requested_run_path
            prev_cached = self._disk_scan_cache
            roots = self._watch_roots()
            watched_folders = [str(r) for r in roots]
            log_file = self._find_log_file(data_dir)
            tip_racks = self._read_tip_racks(data_dir)

            raw_tail = self._tail_log(log_file, max_lines=80) if log_file is not None else []
            logged_xlsx = self._extract_logged_excel_path(log_file, raw_tail)

            script_xlsx: Optional[Path] = None
            nr_cur = self.hw.get("nativeReaction")
            if isinstance(nr_cur, dict) and nr_cur.get("excelPath"):
                try:
                    nrc = Path(str(nr_cur["excelPath"])).expanduser().resolve()
                    if nrc.is_file() and nrc.suffix.lower() == ".xlsx":
                        script_xlsx = nrc
                except OSError:
                    pass
            sr_cur = self.hw.get("scriptRun")
            if script_xlsx is None and isinstance(sr_cur, dict) and sr_cur.get("excelPath"):
                try:
                    sc = Path(str(sr_cur["excelPath"])).expanduser().resolve()
                    if sc.is_file() and sc.suffix.lower() == ".xlsx":
                        script_xlsx = sc
                except OSError:
                    pass

            requested_xlsx: Optional[Path] = None
            if req_path:
                requested_xlsx = self._resolve_allowed_xlsx(
                    roots, logged_xlsx, req_path, script_xlsx=script_xlsx
                )

            available_runs = self._list_recent_runs(
                roots, logged_xlsx, script_xlsx=script_xlsx, requested_xlsx=requested_xlsx
            )

            active_run = None
            target: Optional[Path] = requested_xlsx
            if target is None and script_xlsx is not None and (
                (isinstance(nr_cur, dict) and nr_cur.get("active"))
                or (isinstance(sr_cur, dict) and sr_cur.get("active"))
            ):
                target = script_xlsx

            log_is_live = False
            if log_file is not None:
                try:
                    log_age = max(0.0, datetime.now(timezone.utc).timestamp() - log_file.stat().st_mtime)
                    log_is_live = log_age <= 180.0
                except OSError:
                    log_is_live = False

            def _safe_mtime(p: Optional[Path]) -> float:
                if p is None:
                    return -1.0
                try:
                    return p.stat().st_mtime
                except OSError:
                    return -1.0

            newest_overall: Optional[Path] = None
            newest_in_preferred: Optional[Path] = None
            pref_root = self._preferred_watch_dir
            if target is None and available_runs:
                for cand_run in available_runs:
                    cand_p = self._resolve_allowed_xlsx(
                        roots,
                        logged_xlsx,
                        cand_run.get("fullPath") or cand_run["relativePath"],
                        script_xlsx=script_xlsx,
                    )
                    if cand_p is None:
                        continue
                    is_run = self._is_robowski_run_xlsx_cached(cand_p)
                    if is_run and (newest_overall is None or _safe_mtime(cand_p) > _safe_mtime(newest_overall)):
                        newest_overall = cand_p
                    if pref_root is not None:
                        try:
                            cand_p.relative_to(pref_root)
                            if is_run and (newest_in_preferred is None or _safe_mtime(cand_p) > _safe_mtime(newest_in_preferred)):
                                newest_in_preferred = cand_p
                        except ValueError:
                            pass

            if target is None and log_is_live and logged_xlsx is not None:
                target = logged_xlsx
            if target is None and newest_in_preferred is not None:
                if logged_xlsx is not None and _safe_mtime(logged_xlsx) > _safe_mtime(newest_in_preferred):
                    target = logged_xlsx
                else:
                    target = newest_in_preferred
            if target is None and logged_xlsx is not None and (newest_overall is None or _safe_mtime(logged_xlsx) >= _safe_mtime(newest_overall)):
                target = logged_xlsx
            if target is None and newest_overall is not None:
                target = newest_overall
            if target is None and script_xlsx is not None:
                target = script_xlsx
            if target is None and available_runs:
                target = self._resolve_allowed_xlsx(
                    roots,
                    logged_xlsx,
                    available_runs[0].get("fullPath") or available_runs[0]["relativePath"],
                    script_xlsx=script_xlsx,
                )
            target_mtime: Optional[float] = None
            target_size: Optional[int] = None
            if target is not None:
                try:
                    t_st = target.stat()
                    target_mtime = t_st.st_mtime
                    target_size = t_st.st_size
                except OSError:
                    target_mtime = None
                    target_size = None
                # Reuse previously parsed openpyxl workbook when neither mtime nor size changed
                if (
                    isinstance(prev_cached, dict)
                    and prev_cached.get("target_path") == target
                    and prev_cached.get("target_mtime") == target_mtime
                    and prev_cached.get("target_size") == target_size
                    and prev_cached.get("active_run") is not None
                ):
                    active_run = prev_cached["active_run"]
                else:
                    active_run = self._parse_run_xlsx(target, data_dir)
                if (
                    active_run is None
                    and isinstance(prev_cached, dict)
                    and prev_cached.get("target_path") == target
                    and prev_cached.get("active_run") is not None
                ):
                    active_run = prev_cached["active_run"]
                if isinstance(active_run, dict) and raw_tail:
                    log_start_iso = self._extract_log_run_start_iso(raw_tail, target.name)
                    if log_start_iso:
                        active_run["runStartedIso"] = log_start_iso

            recent_activity = [self._translate_log(ln) for ln in raw_tail[-25:]][::-1]

            last_updated_iso = None
            seconds_ago = None
            log_mtime: Optional[float] = None
            if log_file is not None:
                try:
                    log_mtime = log_file.stat().st_mtime
                    last_updated_iso = datetime.fromtimestamp(log_mtime, tz=timezone.utc).isoformat()
                    seconds_ago = max(0, int(datetime.now(timezone.utc).timestamp() - log_mtime))
                except OSError:
                    pass

            snap = {
                "log_file": log_file,
                "log_mtime": log_mtime,
                "target_path": target,
                "target_mtime": target_mtime,
                "target_size": target_size,
                "tip_racks": tip_racks,
                "available_runs": available_runs,
                "active_run": active_run,
                "recent_activity": recent_activity,
                "raw_tail": raw_tail,
                "last_updated_iso": last_updated_iso,
                "seconds_ago": seconds_ago,
                "watched_folders": watched_folders,
            }
            self._disk_scan_cache = snap
            self._disk_scan_cache_req = req_path
            self._disk_scan_cache_mono = now_mono
            return snap

    def _disk_scan_loop(self) -> None:
        """Background daemon that keeps _disk_scan_cache fresh without ever blocking the instant command long-poll."""
        while not self._disk_scan_stop.is_set():
            try:
                self._refresh_disk_scan_cache()
            except Exception:
                pass
            sr_job_cur = self.hw.get("scriptRun")
            busy = bool(self._is_worker_busy() or (isinstance(sr_job_cur, dict) and sr_job_cur.get("active")))
            wait_sec = 0.6 if busy else 2.5
            self._disk_scan_wake.wait(timeout=wait_sec)
            self._disk_scan_wake.clear()

    def collect_status(self, allow_disk_scan: bool = True) -> Dict[str, Any]:
        self._check_idle_auto_release()
        data_dir = self._data_dir()
        now_mono = time.monotonic()
        sr_job_cur = self.hw.get("scriptRun")
        is_actively_running = bool(
            self._is_worker_busy()
            or (isinstance(sr_job_cur, dict) and sr_job_cur.get("active"))
        )
        cached = self._disk_scan_cache
        if allow_disk_scan:
            cache_ttl = 0.4 if is_actively_running else 2.0
            cache_valid = (
                cached is not None
                and self._disk_scan_cache_req == self.requested_run_path
                and (now_mono - self._disk_scan_cache_mono) < cache_ttl
            )
            if cache_valid and cached is not None:
                cached_t = cached.get("target_path")
                cached_tm = cached.get("target_mtime")
                if isinstance(cached_t, Path):
                    try:
                        if cached_t.stat().st_mtime != cached_tm:
                            cache_valid = False
                    except OSError:
                        cache_valid = False
                cached_lf = cached.get("log_file")
                cached_lm = cached.get("log_mtime")
                if cache_valid and isinstance(cached_lf, Path):
                    try:
                        if cached_lf.stat().st_mtime != cached_lm:
                            cache_valid = False
                    except OSError:
                        cache_valid = False
            if not cache_valid or cached is None:
                cached = self._refresh_disk_scan_cache(data_dir)
        elif cached is None:
            # Non-blocking fast path before the background scanner completes its first pass
            cached = {
                "log_file": None,
                "tip_racks": [],
                "available_runs": [],
                "active_run": None,
                "recent_activity": [],
                "raw_tail": [],
                "last_updated_iso": None,
                "seconds_ago": None,
                "watched_folders": [str(r) for r in self._watch_roots()],
            }

        log_file = cached["log_file"]
        tip_racks = cached["tip_racks"]
        available_runs = cached["available_runs"]
        active_run = cached["active_run"]
        recent_activity = cached["recent_activity"]
        raw_tail = cached["raw_tail"]
        last_updated_iso = cached["last_updated_iso"]
        seconds_ago = cached["seconds_ago"]
        watched_folders = cached["watched_folders"]

        state = "idle"
        headline = f"{self.robot_name} is idle and ready"
        detail = "No active pipetting job detected right now."

        sr_job = self.hw.get("scriptRun")
        sr_active = isinstance(sr_job, dict) and bool(sr_job.get("active"))
        if data_dir is None and log_file is None and not self.enable_hardware:
            state = "not_configured"
            headline = "ROBOCHEM_DATA_PATH was not found on this PC"
            detail = "Check that ROBOCHEM_DATA_PATH is set in Windows on the robot PC."
        elif sr_active and isinstance(sr_job, dict):
            state = "running"
            headline = f"{self.robot_name} is running {sr_job.get('scriptFile', 'script')}"
            detail = str(sr_job.get("message") or "Robowski script is executing on the Robot PC.")
        elif self.hw["busy"]:
            state = "running"
            headline = f"{self.robot_name} is moving ({self.hw['lastCommand'] or 'command'})"
            detail = "Waiting for the current hardware action to finish."
        elif recent_activity and seconds_ago is not None and seconds_ago <= 180:
            latest = recent_activity[0]
            if latest["level"] == "error":
                state = "error"
                headline = f"{self.robot_name} stopped with an error"
                detail = latest["summary"]
            elif "waiting for you" in latest["summary"].lower() or "empty" in latest["summary"].lower():
                state = "waiting_user"
                headline = f"{self.robot_name} needs your help"
                detail = latest["summary"]
            elif "complete" in latest["summary"].lower() or "finished" in latest["summary"].lower():
                state = "idle"
                headline = latest["summary"]
                detail = f"Last log update {seconds_ago}s ago."
            else:
                state = "running"
                if active_run and active_run["totalVials"] > 0 and active_run["completedVials"] < active_run["totalVials"]:
                    headline = (
                        f"{self.robot_name} is running — {active_run['completedVials']} of "
                        f"{active_run['totalVials']} vials done ({active_run['percentComplete']}%)"
                    )
                else:
                    headline = f"{self.robot_name} is actively working"
                detail = latest["summary"]
        elif active_run:
            if active_run["totalVials"] > 0 and active_run["completedVials"] >= active_run["totalVials"]:
                state = "idle"
                headline = f"Last run finished — all {active_run['totalVials']} vials completed"
                detail = f"Workbook: {active_run['fileName']}"
            elif active_run["completedVials"] > 0 or active_run["inProgressVials"] > 0:
                state = "waiting_user"
                headline = (
                    f"Run paused partway — {active_run['completedVials']} of {active_run['totalVials']} "
                    f"vials done ({active_run['percentComplete']}%)"
                )
                detail = f"Workbook {active_run['fileName']} can be resumed right where it left off."
            else:
                state = "idle"
                headline = f"{self.robot_name} is ready — {active_run['totalVials']} vials queued"
                detail = f"Latest workbook: {active_run['fileName']}"

        return {
            "ok": True,
            "robotName": self.robot_name,
            "agentVersion": AGENT_VERSION,
            "state": state,
            "headline": headline,
            "detail": detail,
            "lastUpdatedIso": last_updated_iso,
            "secondsAgo": seconds_ago,
            "dataPathConfigured": data_dir is not None,
            "logFileName": log_file.name if log_file is not None else None,
            "tipRacks": tip_racks,
            "activeRun": active_run,
            "availableRuns": available_runs,
            "watchedFolders": watched_folders,
            "recentActivity": recent_activity,
            "rawLogTail": raw_tail[-40:],
            "hardware": self._hardware_snapshot(),
        }

    @staticmethod
    def _extract_log_run_start_iso(raw_tail: List[str], xlsx_name: str) -> Optional[str]:
        """Finds the earliest timestamp in the current log tail for this run so mid-run ETA works immediately."""
        if not raw_tail:
            return None
        target_low = (xlsx_name or "").lower()
        first_ts: Optional[str] = None
        matched_ts: Optional[str] = None
        for ln in raw_tail:
            m = re.match(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})", ln.strip())
            if not m:
                continue
            ts_str = f"{m.group(1)}T{m.group(2)}"
            try:
                local_dt = datetime.fromisoformat(ts_str).astimezone()
                iso = local_dt.astimezone(timezone.utc).isoformat()
            except Exception:
                continue
            if first_ts is None:
                first_ts = iso
            if target_low and target_low in ln.lower():
                matched_ts = iso
                break
        return matched_ts or first_ts

    @staticmethod
    def _is_zeus_dir(folder: Path) -> bool:
        try:
            if not folder.is_dir():
                return False
            has_pipetter = (folder / "pipetter.py").is_file()
            has_zeus = (folder / "zeus.py").is_file()
            has_breadboard = (folder / "breadboard.py").is_file()
            return has_pipetter and (has_zeus or has_breadboard)
        except OSError:
            return False

    def _effective_repo_path(self) -> str:
        return (
            self.repo_path
            or os.environ.get("ROBOWSKI_MAIN_FOLDER", "").strip()
            or os.environ.get("ROBOWSKI_REPO_PATH", "").strip()
            or _read_optional_text_file("robowski_folder.txt")
            or _read_optional_text_file("robowski_repo.txt")
            or _read_optional_text_file("main_folder.txt")
            or _read_optional_text_file("main_location.txt")
        ).strip().strip('"').strip("'").strip()

    def _find_zeus_dir(self) -> Optional[Path]:
        if self._cached_zeus_dir is not None and self._is_zeus_dir(self._cached_zeus_dir):
            return self._cached_zeus_dir

        skip_names = {
            ".git", ".hg", ".svn", "__pycache__", "node_modules", ".venv", "venv",
            "appdata", "windows", "program files", "program files (x86)", "programdata",
            "$recycle.bin", "system volume information", "anaconda3", "miniconda3", "conda",
        }
        visited: set[str] = set()

        def _scan(root: Path, depth: int) -> Optional[Path]:
            if depth < 0:
                return None
            try:
                resolved = str(root.resolve())
            except OSError:
                return None
            if resolved in visited:
                return None
            visited.add(resolved)
            if self._is_zeus_dir(root):
                return root.resolve()
            if depth == 0:
                return None
            try:
                entries = list(root.iterdir())
            except OSError:
                return None
            # Prioritize folders whose name hints at robowski / zeus / pipetter
            dirs = [
                e for e in entries
                if e.is_dir() and not e.is_symlink() and e.name.lower() not in skip_names
            ]
            dirs.sort(
                key=lambda d: (
                    0 if any(k in d.name.lower() for k in ("zeus", "robowski", "roboski", "pipet")) else 1,
                    d.name.lower(),
                )
            )
            for child in dirs:
                found = _scan(child, depth - 1)
                if found is not None:
                    return found
            return None

        candidates: List[Path] = []
        configured_repo = self._effective_repo_path()
        if configured_repo:
            p = Path(configured_repo).expanduser()
            # Handle pasting the full path to main.py / pipetter.py OR its folder
            if p.suffix.lower() == ".py" or (p.exists() and p.is_file()):
                p = p.parent
            candidates.extend([p, p / "zeus-pipetter", p / "robowski" / "zeus-pipetter", p.parent / "zeus-pipetter"])
            for c in candidates:
                if self._is_zeus_dir(c):
                    self._cached_zeus_dir = c.resolve()
                    return self._cached_zeus_dir
            # Deep scan inside the user-specified folder (up to 4 levels) and its parent (2 levels)
            if p.exists() and p.is_dir():
                found_in_repo = _scan(p, 4)
                if found_in_repo is not None:
                    self._cached_zeus_dir = found_in_repo
                    return self._cached_zeus_dir
                if p.parent != p and p.parent.exists():
                    found_in_parent = _scan(p.parent, 2)
                    if found_in_parent is not None:
                        self._cached_zeus_dir = found_in_parent
                        return self._cached_zeus_dir

        # Check next to this script or its parent
        local_candidates: List[Path] = [
            SCRIPT_DIR / "zeus-pipetter",
            SCRIPT_DIR.parent / "zeus-pipetter",
            SCRIPT_DIR,
        ]

        # Check near ROBOCHEM_DATA_PATH if set
        data_dir = self._data_dir()
        if data_dir is not None:
            local_candidates.extend(
                [
                    data_dir / "zeus-pipetter",
                    data_dir.parent / "zeus-pipetter",
                    data_dir.parent / "robowski" / "zeus-pipetter",
                ]
            )

        for c in local_candidates:
            if self._is_zeus_dir(c):
                self._cached_zeus_dir = c.resolve()
                return self._cached_zeus_dir

        # Fast shallow auto-search in common user folders so the helper can live anywhere
        home = Path.home()
        search_roots: List[Path] = [
            home / "Desktop",
            home / "Documents",
            home / "PycharmProjects",
            home / "Projects",
            home / "GitHub",
            home / "source" / "repos",
            home / "Downloads",
            home / "OneDrive" / "Desktop",
            home / "OneDrive" / "Documents",
            home,
        ]
        if os.name == "nt":
            for drive in ("C:/", "D:/", "E:/"):
                dp = Path(drive)
                if dp.exists():
                    search_roots.append(dp)

        for root in search_roots:
            if not root.exists() or not root.is_dir():
                continue
            max_depth = 2 if root in (home, Path("C:/"), Path("D:/"), Path("E:/")) else 3
            found = _scan(root, max_depth)
            if found is not None:
                self._cached_zeus_dir = found
                return self._cached_zeus_dir

        return None

    def _connect_hardware_only(self) -> None:
        """
        Connects to Zeus, Gantry, and Pipetter WITHOUT automatically calling home_xy().
        Homing must be triggered explicitly via Connect & Home / Home XY after checking tip presence.
        """
        if self.hw["connected"] and self.hw["pt"] is not None:
            return
        if self.simulate:
            brb = _SimBreadboard(self.robot_name)
            zm = _SimZeus()
            gt = _SimGantry(zm=zm)
            pt = _SimPipetter(zeus=zm, gantry=gt)
            self.hw.update(
                {
                    "zm": zm,
                    "gt": gt,
                    "pt": pt,
                    "brb": brb,
                    "connected": True,
                    "homed": False,
                    "currentTip": "",
                    "currentPosition": "[SIM] Connected (not homed yet)",
                    "currentXY": [0.0, 0.0],
                    "currentZ": zm.pos,
                    "lastError": None,
                }
            )
            return

        configured_repo = self._effective_repo_path()
        zeus_dir = self._find_zeus_dir()
        if zeus_dir is None:
            if configured_repo:
                p = Path(configured_repo).expanduser()
                if not p.exists():
                    raise RuntimeError(
                        f"The folder set in ROBOWSKI_MAIN_FOLDER / robowski_folder.txt does not exist on this PC: '{configured_repo}'. "
                        "Check for typos or paste the exact folder containing pipetter.py and zeus.py."
                    )
                raise RuntimeError(
                    f"Checked '{configured_repo}' (and its subfolders) but did not find pipetter.py + zeus.py there. "
                    "Make sure ROBOWSKI_MAIN_FOLDER / robowski_folder.txt points to the folder that contains pipetter.py and zeus.py (usually zeus-pipetter)."
                )
            raise RuntimeError(
                "Could not find Robowski's pipetter.py / zeus.py folder automatically. "
                "Right-click start_robot_helper_windows.bat -> Edit, and paste the folder path of pipetter.py / main.py "
                "into ROBOWSKI_MAIN_FOLDER= (or save that folder path in robowski_folder.txt next to this script)."
            )

        # Add zeus_dir, its parent, and configured_repo to sys.path so sibling/package imports resolve cleanly
        paths_to_add = [str(zeus_dir)]
        if str(zeus_dir.parent) not in paths_to_add:
            paths_to_add.append(str(zeus_dir.parent))
        if configured_repo:
            cp = Path(configured_repo).expanduser()
            if cp.is_file():
                cp = cp.parent
            if cp.is_dir() and str(cp.resolve()) not in paths_to_add:
                paths_to_add.append(str(cp.resolve()))
        for path_str in reversed(paths_to_add):
            if path_str not in sys.path:
                sys.path.insert(0, path_str)

        work_dir = zeus_dir
        if not (zeus_dir / "config").is_dir() and (zeus_dir.parent / "config").is_dir():
            work_dir = zeus_dir.parent
        try:
            os.chdir(str(work_dir))
        except OSError:
            pass

        try:
            import breadboard as brb  # type: ignore
            import pipetter  # type: ignore
            import zeus  # type: ignore
        except ImportError as exc:
            missing = getattr(exc, "name", None) or str(exc)
            raise RuntimeError(
                f"Found Robowski code at '{zeus_dir}', but Python ({sys.executable}) could not import '{missing}' ({exc}). "
                "This usually means start_robot_helper_windows.bat picked the wrong Python environment. "
                "Right-click start_robot_helper_windows.bat -> Edit, and paste the Conda/venv python.exe you use to run main.py into PYTHON_EXE=."
            ) from exc
        except (ValueError, KeyError, FileNotFoundError) as exc:
            raise RuntimeError(
                f"Robowski configuration error while loading breadboard/pipetter: {exc}. "
                "Check that Windows environment variables PIPETTER_NAME (e.g. 'Robowski#2' or 'Roboski#1') "
                "and ROBOCHEM_DATA_PATH are set for this user account."
            ) from exc

        # Match main.py initiate_hardware() 1-to-1: Zeus and Arduino/GRBL MUST have
        # their 3-second boot waits after opening CAN/COM5 or GRBL drops $H during DTR reset
        # and pipetter.py's send_to_xy_stage() hangs forever waiting for 'ok'.
        # R4: Non-invasive pre-check of visible serial ports so busy/missing COM ports produce clear diagnostics.
        visible_ports: List[str] = []
        try:
            import serial.tools.list_ports as _list_ports  # type: ignore
            visible_ports = [str(p.device) for p in _list_ports.comports() if getattr(p, "device", None)]
        except Exception:
            visible_ports = []

        zm: Any = None
        gt: Any = None
        try:
            zm = zeus.ZeusModule(id=1)
            time.sleep(3)
            gt = pipetter.Gantry(zeus=zm)
            time.sleep(3)
            try:
                ser = getattr(gt, "serial", None)
                if ser is not None:
                    if hasattr(ser, "reset_input_buffer"):
                        ser.reset_input_buffer()
                    # Wake GRBL banner & verify port is responsive before any blocking send_to_xy_stage
                    ser.write(b"\r\n\r\n")
                    time.sleep(0.3)
                    if hasattr(ser, "reset_input_buffer"):
                        ser.reset_input_buffer()
            except Exception:
                pass
            pt = pipetter.Pipetter(zeus=zm, gantry=gt)
            time.sleep(1)
        except Exception as exc:
            # Never leak an open Zeus CAN bus or COM port if a later step (like busy COM5) fails!
            for fn in (
                lambda: gt.serial.close() if gt is not None and getattr(gt, "serial", None) is not None else None,
                lambda: zm.remoteFrameNotifier.stop() if zm is not None and getattr(zm, "remoteFrameNotifier", None) is not None else None,
                lambda: zm.CANBus.shutdown() if zm is not None and getattr(zm, "CANBus", None) is not None else None,
            ):
                try:
                    fn()
                except Exception:
                    pass
            low_err = str(exc).lower()
            if ("com" in low_err or "serial" in low_err or "port" in low_err) and visible_ports:
                ports_note = ", ".join(visible_ports[:8])
                raise RuntimeError(f"{exc} (Detected ports on Robot PC: {ports_note})") from exc
            raise
        self.hw.update(
            {
                "zm": zm,
                "gt": gt,
                "pt": pt,
                "brb": brb,
                "connected": True,
                "homed": False,
                "currentTip": getattr(zm, "tip_on_zeus", "") or "",
                "currentPosition": "Connected (not homed yet)",
                "currentZ": getattr(zm, "pos", getattr(zm, "ZeusTraversePosition", 880)),
                "lastError": None,
            }
        )
        # R1: Extract real calibrated XY deck coordinates and cache them for 1-to-1 simulation sync
        try:
            self._extract_and_cache_calibrated_deck_coords(brb, gt=gt, pt=pt)
        except Exception:
            pass

    def _safe_home_xy(self, zm: Any, gt: Any) -> None:
        """
        Raises Z to traverse height and verifies no pipette tip is attached before homing XY.
        """
        if hasattr(zm, "move_zeus_to_traverse_height"):
            zm.move_zeus_to_traverse_height()
        tip_present = False
        try:
            if hasattr(zm, "getTipPresenceStatus"):
                tip_present = bool(zm.getTipPresenceStatus())
        except Exception:
            tip_present = False
        if tip_present or bool(getattr(zm, "tip_on_zeus", "")):
            raise RuntimeError(
                "Cannot home while a pipette tip is attached! "
                "Click 'Drop Tip' first (or remove the tip manually), then click 'Connect & Home'."
            )
        try:
            ser = getattr(gt, "serial", None)
            if ser is not None and hasattr(ser, "reset_input_buffer"):
                ser.reset_input_buffer()
        except Exception:
            pass
        gt.home_xy()
        self.hw["homed"] = True
        self.hw["currentPosition"] = "Home (0, 0)"
        self.hw["currentXY"] = [0.0, 0.0]
        self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))

    def _assert_tip_available(self, tip_type: str, data_dir: Optional[Path] = None, min_needed: int = 1) -> None:
        """
        Pre-checks tip_rack.json BEFORE calling pt.pick_tip() / pt.change_tip().
        pipetter.py calls input('ERROR: The tip rack is empty...') when remaining == 0,
        which blocks forever under pythonw.exe (headless background mode).
        """
        if self.simulate:
            return
        racks = self._read_tip_racks(data_dir if data_dir is not None else self._data_dir())
        for rack in racks:
            if rack.get("tipType") == tip_type:
                rem = int(rack.get("remaining", 0))
                tot = int(rack.get("total", 96))
                if rem < min_needed:
                    lbl = tip_type.replace("ul", " µL")
                    raise RuntimeError(
                        f"The {lbl} tip rack has only {rem}/{tot} tip(s) left in tip_rack.json "
                        f"(need {min_needed}). Refill the physical {lbl} tip box on the deck and click "
                        f"'Reload Tip Rack' before picking tips."
                    )
                return

    @staticmethod
    def _tip_currently_attached(zm: Any) -> bool:
        if bool(getattr(zm, "tip_on_zeus", "") or ""):
            return True
        if hasattr(zm, "getTipPresenceStatus"):
            try:
                return bool(zm.getTipPresenceStatus())
            except Exception:
                pass
        return False

    def _safe_pick_tip(self, zm: Any, pt: Any, tip_type: str, data_dir: Optional[Path] = None) -> None:
        if self._tip_currently_attached(zm):
            raise RuntimeError(
                "A pipette tip is already attached on Zeus! "
                "Click 'Drop Tip' or 'Change Tip' instead so the arm does not double-pick into the rack."
            )
        self._assert_tip_available(tip_type, data_dir=data_dir)
        pt.pick_tip(tip_type)
        self._disk_scan_cache_mono = 0.0

    def _safe_change_tip(self, zm: Any, pt: Any, tip_type: str, data_dir: Optional[Path] = None) -> None:
        # Check availability BEFORE discarding the existing tip if rack is already empty
        self._assert_tip_available(tip_type, data_dir=data_dir)
        # If the physical tip sensor sees a tip even though zm.tip_on_zeus is blank (left over from an earlier run),
        # explicitly discard it first because pipetter.py's change_tip() only checks zm.tip_on_zeus != ''.
        if not (getattr(zm, "tip_on_zeus", "") or "") and self._tip_currently_attached(zm):
            pt.discard_tip()
        pt.change_tip(tip_type)
        self._disk_scan_cache_mono = 0.0

    @staticmethod
    def _route_out_of_instrument_zone(gt: Any) -> None:
        """
        pipetter.py's move_xy() calls input('Moving between Balance and Nanodrop...') and
        references a nonexistent self.idle_xy attribute if moving directly between balance
        and NanoDrop. Always park out to idle first when arm_position != 'out'.
        """
        pos_zone = str(getattr(gt, "arm_position", "out") or "out").strip().lower()
        if pos_zone != "out" and hasattr(gt, "move_to_idle_position"):
            gt.move_to_idle_position()

    def _ensure_balance(self, pt: Any) -> None:
        """
        robot_pc_agent connects Pipetter with is_balance_involved=False so hoods without a balance
        (like Roboski#1) connect cleanly. Open the balance serial port lazily on demand when a
        balance command is actually clicked.
        """
        if self.simulate:
            return
        if getattr(pt, "balance", None) is not None:
            return
        try:
            import serial  # type: ignore
            import config as robowski_cfg  # type: ignore
        except Exception as exc:
            raise RuntimeError(f"Could not load pyserial/config for balance control: {exc}") from exc

        cfg_dict = getattr(robowski_cfg, "config", None)
        port = None
        if isinstance(cfg_dict, dict):
            port = cfg_dict.get("balance_port") or (cfg_dict.get("balance") or {}).get("port")
        if not port:
            raise RuntimeError(
                f"No analytical balance serial port is configured for {self.robot_name} in config.py."
            )
        try:
            pt.balance = serial.Serial(port=str(port), baudrate=9600, timeout=1)
            time.sleep(0.5)
        except Exception as exc:
            raise RuntimeError(
                f"Could not open analytical balance on {port}: {exc}. "
                "Check the balance USB/RS-232 cable and verify no other script is using that port."
            ) from exc

    def _check_xy_soft_limits(self, gt: Any, dx: float, dy: float) -> None:
        """
        pipetter.py's move_xy_rel() skips soft-limit bounds checks. Verify the target stays inside
        [gt.max_x, 0] x [gt.max_y, 0] so an extra jog click never slams a physical limit switch.
        """
        cur_xy = self._read_gantry_xy(gt)
        if cur_xy is None:
            return
        max_x = getattr(gt, "max_x", None)
        max_y = getattr(gt, "max_y", None)
        if not isinstance(max_x, (int, float)) or not isinstance(max_y, (int, float)):
            return
        tx = round(float(cur_xy[0]) + dx, 3)
        ty = round(float(cur_xy[1]) + dy, 3)
        lo_x, hi_x = min(float(max_x), 0.0), max(float(max_x), 0.0)
        lo_y, hi_y = min(float(max_y), 0.0), max(float(max_y), 0.0)
        if not (lo_x <= tx <= hi_x) or not (lo_y <= ty <= hi_y):
            raise RuntimeError(
                f"Jog blocked to prevent hitting a limit switch: target X={tx:.1f} mm, Y={ty:.1f} mm "
                f"is outside gantry travel limits (X: {lo_x:.0f}..{hi_x:.0f} mm, Y: {lo_y:.0f}..{hi_y:.0f} mm)."
            )

    def _is_script_running(self) -> bool:
        sr = self.hw.get("scriptRun")
        return isinstance(sr, dict) and bool(sr.get("active"))

    def _stop_script_process(self, reason: str = "Stopped by user") -> Tuple[bool, str]:
        with self._script_lock:
            proc = self._script_proc
            sr = self.hw.get("scriptRun")
            was_running = bool(
                (proc is not None and proc.poll() is None)
                or (isinstance(sr, dict) and sr.get("active"))
            )
            if proc is not None and proc.poll() is None:
                try:
                    proc.terminate()
                    try:
                        proc.wait(timeout=2.5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=2.0)
                except Exception:
                    pass
            if isinstance(sr, dict) and sr.get("active"):
                sr["active"] = False
                sr["state"] = "stopped"
                sr["finishedAt"] = datetime.now(timezone.utc).isoformat()
                sr["message"] = reason
                log_tail = sr.get("logTail")
                if isinstance(log_tail, list):
                    log_tail.append(f"[Robowski Helper] {reason}")
                    if len(log_tail) > 120:
                        del log_tail[:-120]
            self._script_proc = None
            pt_active = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
            nd_active = self._is_native_dilution_active()
            if not pt_active and not nd_active:
                self.hw["busy"] = False
            if was_running:
                script_name = sr.get("scriptFile", "script") if isinstance(sr, dict) else "script"
                return (True, f"Stopped {script_name} immediately ({reason}).")
            return (False, "No Robowski script is currently running.")

    def _default_save_dir(self) -> Path:
        raw_env = os.environ.get("ROBOWSKI_SAVE_FOLDER", "").strip().strip('"').strip("'")
        raw_txt = _read_optional_text_file("save_folder.txt")
        configured = raw_env or raw_txt
        if configured and not _is_protected_system_path(configured):
            try:
                p = Path(configured).expanduser().resolve()
                if not _is_protected_system_path(str(p)):
                    return p
            except OSError:
                pass
        data_dir = self._data_dir()
        roots = self._watch_roots()
        base_root = data_dir or (roots[0] if roots else (SCRIPT_DIR / "uploaded_runs"))
        return (base_root / "robowski_studio_runs").resolve()

    def _prepare_script_excel_path(self, params: Dict[str, Any]) -> str:
        excel_source = str(params.get("excel_source") or "none").strip().lower()
        if excel_source == "none":
            return ""
        data_dir = self._data_dir()
        roots = self._watch_roots()
        log_file = self._find_log_file(data_dir)
        raw_tail = self._tail_log(log_file, max_lines=80) if log_file is not None else []
        logged_xlsx = self._extract_logged_excel_path(log_file, raw_tail)

        if excel_source == "existing":
            rel_path = str(params.get("excel_rel_path") or "").strip()
            resolved = self._resolve_allowed_xlsx(roots, logged_xlsx, rel_path)
            if resolved is None:
                raise RuntimeError(
                    f"Excel file '{rel_path}' was not found inside your Robot PC run folders. "
                    "Refresh the file list, paste the full file path, or upload an .xlsx directly."
                )
            return str(resolved)

        if excel_source == "robot_path":
            raw_full = str(params.get("excel_full_path") or "").strip().strip('"').strip("'")
            if _is_protected_system_path(raw_full):
                raise RuntimeError("Cannot open files inside OS system folders or UNC network paths.")
            cand = Path(raw_full).expanduser()
            try:
                resolved = cand.resolve()
            except OSError as exc:
                raise RuntimeError(f"Could not access Excel path '{raw_full}': {exc}") from exc
            if _is_protected_system_path(str(resolved)):
                raise RuntimeError("Cannot open files inside OS system folders or UNC network paths.")
            if not resolved.exists() or not resolved.is_file() or resolved.suffix.lower() != ".xlsx":
                raise RuntimeError(f"Excel file not found on Robot PC: '{raw_full}'. Check the exact file path.")
            try:
                with resolved.open("rb") as fp:
                    hdr = fp.read(4)
            except OSError as exc:
                raise RuntimeError(f"Could not read Excel file '{resolved}': {exc}") from exc
            if hdr != b"PK\x03\x04":
                raise RuntimeError(f"'{resolved.name}' is not a valid OpenXML .xlsx workbook.")
            return str(resolved)

        if excel_source == "upload":
            fname = str(params.get("excel_filename") or "robowski_run.xlsx").strip()
            b64 = str(params.get("excel_base64") or "").strip()
            raw_bytes = base64.b64decode(b64, validate=True)

            default_dir = self._default_save_dir()
            raw_save = str(params.get("save_dir") or "").strip().strip('"').strip("'")
            if raw_save:
                if _is_protected_system_path(raw_save):
                    raise RuntimeError("Cannot save recipes inside OS system folders or UNC network paths.")
                save_cand = Path(raw_save).expanduser()
                if save_cand.is_absolute():
                    upload_dir = save_cand.resolve()
                    if _is_protected_system_path(str(upload_dir)):
                        raise RuntimeError("Cannot save recipes inside OS system folders or UNC network paths.")
                else:
                    upload_dir = (default_dir / save_cand).resolve()
                    if not (str(upload_dir) == str(default_dir) or str(upload_dir).startswith(str(default_dir) + os.sep)):
                        raise RuntimeError("Relative save subfolder must stay inside the default save folder.")
            else:
                upload_dir = default_dir

            upload_dir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            stem = Path(fname).stem[:80]
            safe_name = f"{stem}_{stamp}.xlsx"
            dest = (upload_dir / safe_name).resolve()
            if not str(dest).startswith(str(upload_dir) + os.sep):
                raise RuntimeError("Invalid upload destination path.")
            dest.write_bytes(raw_bytes)
            return str(dest)

        raise RuntimeError(f"Unsupported excel_source '{excel_source}'.")

    def _write_dilution_sheet_to_xlsx(self, xlsx_path: str, rows: List[Dict[str, Any]]) -> str:
        """
        Writes or replaces the `stock_solutions_dilution` sheet inside `xlsx_path`
        while preserving every other worksheet intact. Matches the exact 8-column
        schema read by `zeus-pipetter/planner.py` (`assign_stock_solutions_to_containers_and_check_volume_new`).
        """
        if openpyxl is None:
            raise RuntimeError(
                "openpyxl is required to update the stock_solutions_dilution sheet inside the Excel workbook."
            )
        target = Path(xlsx_path).expanduser().resolve()
        if not target.exists() or not target.is_file():
            raise RuntimeError(f"Excel file not found when updating stock_solutions_dilution: '{target}'.")

        headers = [
            "substance",
            "breadboard_plate_id",
            "container_id",
            "solvent",
            "density",
            "volume",
            "liquid_surface_height",
            "pipetting_mode",
        ]
        wb = openpyxl.load_workbook(target)
        try:
            sheet_name = "stock_solutions_dilution"
            if sheet_name in wb.sheetnames:
                idx = wb.sheetnames.index(sheet_name)
                del wb[sheet_name]
                ws = wb.create_sheet(title=sheet_name, index=idx)
            else:
                ws = wb.create_sheet(title=sheet_name)

            ws.append(headers)
            summary_parts: List[str] = []
            for r in rows:
                ws.append(
                    [
                        r["substance"],
                        int(r["breadboard_plate_id"]),
                        int(r["container_id"]),
                        r["solvent"],
                        float(r["density"]),
                        int(r["volume"]),
                        int(r["liquid_surface_height"]),
                        r["pipetting_mode"],
                    ]
                )
                if r["substance"].startswith("diluting_solvent"):
                    summary_parts.append(
                        f"{r['substance']}={r['solvent']}@plate{r['breadboard_plate_id']}:{r['container_id']} ({round(int(r['volume']) / 1000.0, 1)} mL, Z={r['liquid_surface_height']})"
                    )

            tmp_dest = target.with_name(f".{target.stem}_dil_tmp_{os.getpid()}.xlsx")
            try:
                wb.save(tmp_dest)
                os.replace(tmp_dest, target)
            except OSError:
                try:
                    tmp_dest.unlink(missing_ok=True)
                except OSError:
                    pass
                wb.save(target)
            return ", ".join(summary_parts) if summary_parts else f"{len(rows)} row(s)"
        finally:
            wb.close()

    def _is_native_dilution_active(self) -> bool:
        nd_job = self.hw.get("nativeDilution")
        return isinstance(nd_job, dict) and bool(nd_job.get("active"))

    def _is_native_reaction_active(self) -> bool:
        nr_job = self.hw.get("nativeReaction")
        return isinstance(nr_job, dict) and bool(nr_job.get("active"))

    def _checkpoint_path(self, job_type: str) -> Path:
        if job_type not in {"reaction", "native_dilution", "plate_transfer"}:
            raise ValueError(f"Unknown checkpoint job_type '{job_type}'.")
        return (self._checkpoints_dir / f"{job_type}.json").resolve()

    def _save_checkpoint_atomic(self, job_type: str, payload: Dict[str, Any]) -> None:
        try:
            with self._checkpoint_lock:
                self._checkpoints_dir.mkdir(parents=True, exist_ok=True)
                target = self._checkpoint_path(job_type)
                doc = copy.deepcopy(payload)
                doc["jobType"] = job_type
                doc["pid"] = os.getpid()
                doc["updatedAt"] = datetime.now(timezone.utc).isoformat()
                tmp = target.with_name(f".{job_type}_cp_tmp_{os.getpid()}.json")
                tmp.write_text(json.dumps(doc, indent=2), encoding="utf-8")
                os.replace(tmp, target)
        except Exception:
            pass

    def _clear_checkpoint(self, job_type: str) -> bool:
        try:
            with self._checkpoint_lock:
                target = self._checkpoint_path(job_type)
                if target.exists():
                    target.unlink(missing_ok=True)
                    return True
                return False
        except Exception:
            return False

    def _read_checkpoint_raw(self, job_type: str) -> Optional[Dict[str, Any]]:
        try:
            with self._checkpoint_lock:
                target = self._checkpoint_path(job_type)
                if not target.exists() or not target.is_file():
                    return None
                raw = json.loads(target.read_text(encoding="utf-8"))
                return raw if isinstance(raw, dict) else None
        except Exception:
            return None

    def _load_recoverable_checkpoints(self) -> List[Dict[str, Any]]:
        active_map = {
            "reaction": self._is_native_reaction_active(),
            "native_dilution": self._is_native_dilution_active(),
            "plate_transfer": isinstance(self.hw.get("plateTransfer"), dict)
            and bool(self.hw["plateTransfer"].get("active")),
        }
        sig_parts: List[Any] = [active_map["reaction"], active_map["native_dilution"], active_map["plate_transfer"]]
        for jt in ("reaction", "native_dilution", "plate_transfer"):
            p = self._checkpoint_path(jt)
            try:
                st = p.stat()
                sig_parts.append((st.st_mtime_ns, st.st_size))
            except OSError:
                sig_parts.append(None)
        cache_key = tuple(sig_parts)
        if self._checkpoints_cache_key == cache_key:
            return self._checkpoints_cache_val

        out: List[Dict[str, Any]] = []
        cur_pid = os.getpid()
        for jt in ("reaction", "native_dilution", "plate_transfer"):
            if active_map.get(jt):
                continue
            cp = self._read_checkpoint_raw(jt)
            if not cp:
                continue
            st = str(cp.get("state") or "interrupted")
            comp = int(cp.get("completedSteps") or 0)
            tot = int(cp.get("totalSteps") or 0)
            if st == "completed" or (tot > 0 and comp >= tot and st not in {"error", "error_paused"}):
                continue
            effective_state = "interrupted" if (st == "running" and cp.get("pid") != cur_pid) else st
            out.append(
                {
                    "jobType": jt,
                    "title": str(cp.get("title") or jt.replace("_", " ").title()),
                    "state": effective_state,
                    "completedSteps": comp,
                    "totalSteps": tot,
                    "skippedSteps": int(cp.get("skippedSteps") or 0),
                    "updatedAt": cp.get("updatedAt"),
                    "excelPath": cp.get("excelPath"),
                    "excelFileName": cp.get("excelFileName"),
                    "backupFilePath": cp.get("backupFilePath"),
                    "summary": str(cp.get("summary") or ""),
                    "nextStepLabel": str(cp.get("nextStepLabel") or ""),
                }
            )
        self._checkpoints_cache_key = cache_key
        self._checkpoints_cache_val = out
        return out

    @staticmethod
    def _atomic_save_workbook(wb: Any, target: Path) -> None:
        tmp_dest = target.with_name(f".{target.stem}_nr_tmp_{os.getpid()}_{int(time.time() * 1000) % 100000}.xlsx")
        try:
            wb.save(tmp_dest)
            os.replace(tmp_dest, target)
        except OSError:
            try:
                tmp_dest.unlink(missing_ok=True)
            except OSError:
                pass
            wb.save(target)

    def _ensure_excel_backups(
        self,
        xlsx_path: Path,
        create_backup_file: bool = True,
        create_backup_sheets: bool = True,
    ) -> Dict[str, Any]:
        """
        Dual-layer safe Excel backup matching Ujjwal1604/robowski conventions:
        1. Timestamped pre-run copy in `<xlsx_dir>/backups/<stem>_<timestamp>_before_run.xlsx`.
        2. Original sheets copied once inside the workbook (`reactions_backup`, `stock_solutions_backup`,
           and `version` if missing) — never overwritten on resume.
        """
        if openpyxl is None:
            raise RuntimeError("openpyxl is required on the Robot PC for Native Reaction Runner.")
        target = xlsx_path.expanduser().resolve()
        if not target.exists() or not target.is_file():
            raise RuntimeError(f"Reaction Excel file not found: '{target}'.")

        backup_file_path: Optional[str] = None
        if create_backup_file:
            bdir = (target.parent / "backups").resolve()
            bdir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            bdest = (bdir / f"{target.stem}_{stamp}_before_run.xlsx").resolve()
            shutil.copy2(target, bdest)
            backup_file_path = str(bdest)

        has_rxn_backup = False
        has_stock_backup = False
        wb = openpyxl.load_workbook(target)
        try:
            changed = False
            # Support workbooks that only have `reactions` by creating `reactions_with_run_info`
            if "reactions_with_run_info" not in wb.sheetnames and "reactions" in wb.sheetnames:
                ws_new = wb.copy_worksheet(wb["reactions"])
                ws_new.title = "reactions_with_run_info"
                changed = True
            if create_backup_sheets:
                if "reactions_with_run_info" in wb.sheetnames and "reactions_backup" not in wb.sheetnames:
                    ws_b = wb.copy_worksheet(wb["reactions_with_run_info"])
                    ws_b.title = "reactions_backup"
                    changed = True
                if "stock_solutions" in wb.sheetnames and "stock_solutions_backup" not in wb.sheetnames:
                    ws_sb = wb.copy_worksheet(wb["stock_solutions"])
                    ws_sb.title = "stock_solutions_backup"
                    changed = True
            if "version" not in wb.sheetnames:
                ws_v = wb.create_sheet(title="version")
                ws_v.append(["version"])
                ws_v.append([f"robowski_studio_native_{AGENT_VERSION}"])
                changed = True
            has_rxn_backup = "reactions_backup" in wb.sheetnames
            has_stock_backup = "stock_solutions_backup" in wb.sheetnames
            if changed:
                self._atomic_save_workbook(wb, target)
        finally:
            wb.close()

        return {
            "backupFilePath": backup_file_path,
            "hasReactionsBackup": has_rxn_backup,
            "hasStockBackup": has_stock_backup,
        }

    def _resolve_reaction_excel_path(self, params: Dict[str, Any]) -> Path:
        mode = str(params.get("source_mode") or "existing").strip().lower()
        mapped = {
            "excel_source": mode,
            "excel_rel_path": params.get("excel_rel_path", ""),
            "excel_full_path": params.get("excel_full_path", ""),
            "excel_filename": params.get("excel_filename", "studio_reaction.xlsx"),
            "excel_base64": params.get("excel_base64", ""),
            "save_dir": params.get("save_dir", ""),
        }
        p_str = self._prepare_script_excel_path(mapped)
        if not p_str:
            raise RuntimeError("No reaction Excel workbook was provided.")
        return Path(p_str).expanduser().resolve()

    def _plate_capacity_for_slot(self, plate_slot: int, plate_presets_map: Optional[Dict[str, str]] = None) -> Tuple[int, int, int, str]:
        preset_id = "default_54"
        if isinstance(plate_presets_map, dict):
            preset_id = str(plate_presets_map.get(str(plate_slot)) or "default_54")
        if preset_id != "default_54":
            preset = self._get_preset_by_id(preset_id)
            if preset is not None:
                rows = int(preset["rows"])
                cols = int(preset["cols"])
                return rows, cols, rows * cols, str(preset["name"])
        return 6, 9, 54, "54-vial (6×9)"

    def _prepare_reaction_workbook_columns(
        self,
        xlsx_path: Path,
        plate_barcodes: Optional[List[str]] = None,
        temperature_c: float = 25.0,
        plate_presets_map: Optional[Dict[str, str]] = None,
    ) -> None:
        """
        Matches Ujjwal1604/robowski `prepare_reaction.py` 1-to-1:
        Ensures `uuid`, `temperature`, `slot_id`, `plate_barcode`, `container_id`, `status`,
        `plate_barcodes_for_dilution`, `timestamp`, and `full_status` columns exist on
        `reactions_with_run_info`, initializing ONLY empty cells so resumed runs stay intact.
        """
        if openpyxl is None:
            raise RuntimeError("openpyxl is required on the Robot PC for Native Reaction Runner.")
        target = xlsx_path.expanduser().resolve()
        barcodes = [str(b).strip() for b in (plate_barcodes or []) if str(b).strip()]
        wb = openpyxl.load_workbook(target)
        try:
            if "reactions_with_run_info" not in wb.sheetnames:
                if "reactions" in wb.sheetnames:
                    ws_new = wb.copy_worksheet(wb["reactions"])
                    ws_new.title = "reactions_with_run_info"
                else:
                    raise RuntimeError(
                        f"Workbook '{target.name}' is missing the 'reactions_with_run_info' worksheet."
                    )
            ws = wb["reactions_with_run_info"]
            headers: List[str] = [
                str(ws.cell(row=1, column=c).value or "").strip() for c in range(1, ws.max_column + 1)
            ]
            col_map: Dict[str, int] = {h: idx + 1 for idx, h in enumerate(headers) if h}
            required_cols = [
                "uuid",
                "temperature",
                "slot_id",
                "plate_barcode",
                "container_id",
                "status",
                "plate_barcodes_for_dilution",
                "timestamp",
                "full_status",
            ]
            changed = False
            for rc in required_cols:
                if rc not in col_map:
                    new_col = len(headers) + 1
                    ws.cell(row=1, column=new_col, value=rc)
                    headers.append(rc)
                    col_map[rc] = new_col
                    changed = True

            vol_cols: List[Tuple[str, int]] = [
                (h[4:].strip(), idx + 1)
                for idx, h in enumerate(headers)
                if h.startswith("vol#") and h[4:].strip()
            ]

            slot_cycle = [0, 1, 2]
            slot_caps = [self._plate_capacity_for_slot(s, plate_presets_map)[2] for s in slot_cycle]
            plate_idx_cursor = 0
            in_plate_cursor = 0
            data_row_idx = 0

            for r in range(2, ws.max_row + 1):
                # Skip completely empty trailing rows
                has_any_vol = False
                row_sub_vols: Dict[str, float] = {}
                for sub_name, c_idx in vol_cols:
                    raw_v = ws.cell(row=r, column=c_idx).value
                    try:
                        fv = float(raw_v) if raw_v is not None and str(raw_v).strip() != "" else 0.0
                    except (TypeError, ValueError):
                        fv = 0.0
                    if fv > 0.0:
                        has_any_vol = True
                        row_sub_vols[sub_name] = fv
                if not has_any_vol and ws.cell(row=r, column=col_map["uuid"]).value is None:
                    continue

                slot_cycle_pos = plate_idx_cursor % len(slot_cycle)
                assigned_slot = slot_cycle[slot_cycle_pos]
                cap_here = max(1, slot_caps[slot_cycle_pos])
                assigned_container = in_plate_cursor
                in_plate_cursor += 1
                if in_plate_cursor >= cap_here:
                    in_plate_cursor = 0
                    plate_idx_cursor += 1

                if not ws.cell(row=r, column=col_map["uuid"]).value:
                    ws.cell(row=r, column=col_map["uuid"], value=uuid.uuid4().hex[:22])
                    changed = True
                if ws.cell(row=r, column=col_map["temperature"]).value is None:
                    ws.cell(row=r, column=col_map["temperature"], value=round(float(temperature_c), 2))
                    changed = True
                if ws.cell(row=r, column=col_map["slot_id"]).value is None:
                    ws.cell(row=r, column=col_map["slot_id"], value=assigned_slot)
                    changed = True
                if ws.cell(row=r, column=col_map["container_id"]).value is None:
                    ws.cell(row=r, column=col_map["container_id"], value=assigned_container)
                    changed = True
                if not ws.cell(row=r, column=col_map["plate_barcode"]).value:
                    bc_idx = int(ws.cell(row=r, column=col_map["slot_id"]).value or 0)
                    bc = barcodes[bc_idx] if 0 <= bc_idx < len(barcodes) else f"PLATE_{bc_idx}"
                    ws.cell(row=r, column=col_map["plate_barcode"], value=bc)
                    changed = True
                if not ws.cell(row=r, column=col_map["status"]).value:
                    ws.cell(row=r, column=col_map["status"], value="not_started")
                    changed = True
                if not ws.cell(row=r, column=col_map["full_status"]).value:
                    fs_init = {sub_name: ["not_started", 0] for sub_name in row_sub_vols.keys()}
                    ws.cell(row=r, column=col_map["full_status"], value=json.dumps(fs_init))
                    changed = True
                data_row_idx += 1

            if changed:
                self._atomic_save_workbook(wb, target)
        finally:
            wb.close()

    def _parse_reaction_workbook(
        self,
        xlsx_path: Path,
        sequence: str = "by_solvent",
        change_tip_every_dispense: bool = False,
        rerun_completed: bool = False,
        selected_wells: Optional[List[int]] = None,
        plate_presets_map: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """
        Parses `reactions_with_run_info` (or `reactions`) and `stock_solutions`, constructs the
        exact ordered dispense event queue, and computes a full pre-flight audit of tips, bottle
        volumes/Z heights, already-completed events, and backup status.
        """
        if openpyxl is None:
            raise RuntimeError("openpyxl is required on the Robot PC to inspect reaction workbooks.")
        target = xlsx_path.expanduser().resolve()
        if not target.exists() or not target.is_file():
            raise RuntimeError(f"Reaction Excel file not found: '{target}'.")

        wb = openpyxl.load_workbook(target, data_only=True)
        try:
            rxn_sheet_name = (
                "reactions_with_run_info"
                if "reactions_with_run_info" in wb.sheetnames
                else ("reactions" if "reactions" in wb.sheetnames else None)
            )
            if rxn_sheet_name is None:
                raise RuntimeError(
                    f"Workbook '{target.name}' does not contain a 'reactions_with_run_info' or 'reactions' sheet."
                )
            if "stock_solutions" not in wb.sheetnames:
                raise RuntimeError(
                    f"Workbook '{target.name}' does not contain a 'stock_solutions' sheet."
                )

            has_rxn_backup = "reactions_backup" in wb.sheetnames
            has_stock_backup = "stock_solutions_backup" in wb.sheetnames

            # 1. Parse stock_solutions
            ws_stock = wb["stock_solutions"]
            s_headers = [
                str(ws_stock.cell(row=1, column=c).value or "").strip()
                for c in range(1, ws_stock.max_column + 1)
            ]
            s_col = {h: i + 1 for i, h in enumerate(s_headers) if h}
            stocks_by_name: Dict[str, Dict[str, Any]] = {}
            for r in range(2, ws_stock.max_row + 1):
                sub = str(ws_stock.cell(row=r, column=s_col.get("substance", 1)).value or "").strip()
                if not sub:
                    continue
                def _sval(col_name: str, default: Any = None) -> Any:
                    ci = s_col.get(col_name)
                    if not ci:
                        return default
                    v = ws_stock.cell(row=r, column=ci).value
                    return default if v is None else v

                try:
                    b_plate = int(float(_sval("breadboard_plate_id", 3)))
                except (TypeError, ValueError):
                    b_plate = 3
                try:
                    b_cont = int(float(_sval("container_id", 0)))
                except (TypeError, ValueError):
                    b_cont = 0
                try:
                    b_vol = float(_sval("volume", 0.0))
                except (TypeError, ValueError):
                    b_vol = 0.0
                try:
                    raw_z = _sval("liquid_surface_height", None)
                    b_z = float(raw_z) if raw_z is not None and str(raw_z).strip() != "" else None
                except (TypeError, ValueError):
                    b_z = None
                try:
                    b_dens = float(_sval("density", 1.0))
                except (TypeError, ValueError):
                    b_dens = 1.0

                solv_raw = str(_sval("solvent", "ethanol") or "ethanol").strip()
                stocks_by_name[sub] = {
                    "substance": sub,
                    "rowIndex": r,
                    "plateId": b_plate,
                    "containerId": b_cont,
                    "solvent": solv_raw,
                    "density": b_dens,
                    "volumeUl": max(0.0, b_vol),
                    "surfaceZ": b_z,
                    "pipettingMode": str(_sval("pipetting_mode", "default") or "default").strip(),
                }

            # 2. Parse reactions_with_run_info
            ws_rxn = wb[rxn_sheet_name]
            r_headers = [
                str(ws_rxn.cell(row=1, column=c).value or "").strip()
                for c in range(1, ws_rxn.max_column + 1)
            ]
            r_col = {h: i + 1 for i, h in enumerate(r_headers) if h}
            vol_cols: List[Tuple[str, int]] = [
                (h[4:].strip(), i + 1)
                for i, h in enumerate(r_headers)
                if h.startswith("vol#") and h[4:].strip()
            ]
            if not vol_cols:
                raise RuntimeError(
                    f"No 'vol#<reagent>' columns were found in '{rxn_sheet_name}'."
                )

            sub_order_map = {sub: idx for idx, (sub, _ci) in enumerate(vol_cols)}
            selected_set = set(selected_wells) if isinstance(selected_wells, list) and len(selected_wells) > 0 else None

            all_events: List[Dict[str, Any]] = []
            total_vials = 0
            completed_vials = 0
            plates_seen: set[int] = set()
            substances_used: List[str] = []
            substances_used_set: set[str] = set()
            required_ul_by_sub: Dict[str, float] = {}
            warnings: List[str] = []

            slot_cycle = [0, 1, 2]
            slot_caps = [self._plate_capacity_for_slot(s, plate_presets_map)[2] for s in slot_cycle]
            plate_idx_cursor = 0
            in_plate_cursor = 0
            logical_vial_idx = 0

            for r in range(2, ws_rxn.max_row + 1):
                row_vols: List[Tuple[str, float]] = []
                for sub_name, c_idx in vol_cols:
                    val = ws_rxn.cell(row=r, column=c_idx).value
                    try:
                        fv = float(val) if val is not None and str(val).strip() != "" else 0.0
                    except (TypeError, ValueError):
                        fv = 0.0
                    if fv >= 0.5:
                        row_vols.append((sub_name, round(fv, 2)))
                if not row_vols:
                    continue

                # Determine plate & container IDs
                raw_slot = ws_rxn.cell(row=r, column=r_col["slot_id"]).value if "slot_id" in r_col else None
                raw_cont = ws_rxn.cell(row=r, column=r_col["container_id"]).value if "container_id" in r_col else None
                if raw_slot is not None and raw_cont is not None:
                    try:
                        plate_id = int(float(raw_slot))
                        container_id = int(float(raw_cont))
                    except (TypeError, ValueError):
                        plate_id = slot_cycle[plate_idx_cursor % len(slot_cycle)]
                        container_id = in_plate_cursor
                else:
                    slot_cycle_pos = plate_idx_cursor % len(slot_cycle)
                    plate_id = slot_cycle[slot_cycle_pos]
                    container_id = in_plate_cursor
                    in_plate_cursor += 1
                    if in_plate_cursor >= max(1, slot_caps[slot_cycle_pos]):
                        in_plate_cursor = 0
                        plate_idx_cursor += 1

                cur_vial_num = logical_vial_idx
                logical_vial_idx += 1

                if selected_set is not None and cur_vial_num not in selected_set and container_id not in selected_set:
                    continue

                total_vials += 1
                plates_seen.add(plate_id)
                _pr, p_cols, _pcap, _pname = self._plate_capacity_for_slot(plate_id, plate_presets_map)
                well_label = _format_well_name(container_id, p_cols)

                raw_status = str(ws_rxn.cell(row=r, column=r_col["status"]).value or "").strip().lower() if "status" in r_col else ""
                raw_fs = ws_rxn.cell(row=r, column=r_col["full_status"]).value if "full_status" in r_col else None
                fs_dict: Dict[str, Any] = {}
                if isinstance(raw_fs, str) and raw_fs.strip():
                    try:
                        parsed_fs = json.loads(raw_fs)
                        if isinstance(parsed_fs, dict):
                            fs_dict = parsed_fs
                    except json.JSONDecodeError:
                        fs_dict = {}

                row_all_done = True
                row_sub_names = [s for s, _v in row_vols]
                for sub_name, vol_ul in row_vols:
                    if sub_name not in substances_used_set:
                        substances_used_set.add(sub_name)
                        substances_used.append(sub_name)
                    sub_fs = fs_dict.get(sub_name)
                    sub_done = False
                    if isinstance(sub_fs, list) and len(sub_fs) >= 1 and str(sub_fs[0]).lower() in {"completed", "skipped"}:
                        sub_done = True
                    elif raw_status == "completed" and not fs_dict:
                        sub_done = True
                    if not sub_done:
                        row_all_done = False

                    tip_type = "50ul" if vol_ul <= 50.0 else ("300ul" if vol_ul <= 300.0 else "1000ul")
                    ev_id = f"r{r}_p{plate_id}_c{container_id}_{sub_name}"
                    all_events.append(
                        {
                            "eventId": ev_id,
                            "rowIndex": r,
                            "vialNumber": cur_vial_num,
                            "plateId": plate_id,
                            "containerId": container_id,
                            "wellLabel": well_label,
                            "substance": sub_name,
                            "substanceOrder": sub_order_map.get(sub_name, 999),
                            "volumeUl": vol_ul,
                            "tipType": tip_type,
                            "alreadyCompleted": sub_done,
                            "rowSubstances": row_sub_names,
                        }
                    )
                    if not sub_done or rerun_completed:
                        required_ul_by_sub[sub_name] = required_ul_by_sub.get(sub_name, 0.0) + vol_ul

                if row_all_done:
                    completed_vials += 1

            # 3. Sort events according to selected sequence
            if sequence == "by_vial":
                all_events.sort(
                    key=lambda e: (e["plateId"], e["containerId"], e["substanceOrder"])
                )
            else:
                # Matches Robowski planner.py `sort_events_by_substance_volume`:
                # plate ascending, substance order, highest volume first
                all_events.sort(
                    key=lambda e: (e["plateId"], e["substanceOrder"], -e["volumeUl"], e["containerId"])
                )

            remaining_events = [e for e in all_events if rerun_completed or not e["alreadyCompleted"]]
            already_completed_count = len(all_events) - len(remaining_events)

            # 4. Estimate tip requirements accurately across remaining events
            tips_req = {"50ul": 0, "300ul": 0, "1000ul": 0}
            prev_plate: Optional[int] = None
            prev_sub: Optional[str] = None
            prev_tip: Optional[str] = None
            for ev in remaining_events:
                need_new_tip = (
                    change_tip_every_dispense
                    or prev_tip is None
                    or ev["plateId"] != prev_plate
                    or ev["substance"] != prev_sub
                    or ev["tipType"] != prev_tip
                )
                if need_new_tip:
                    tips_req[ev["tipType"]] = tips_req.get(ev["tipType"], 0) + 1
                prev_plate = ev["plateId"]
                prev_sub = ev["substance"]
                prev_tip = ev["tipType"]

            # Read live tip rack counts
            racks = self._read_tip_racks(self._data_dir())
            tips_avail = {"50ul": 0, "300ul": 0, "1000ul": 0}
            for rk in racks:
                lbl = str(rk.get("label") or "").lower()
                rem = int(rk.get("remaining") or 0)
                if "1000" in lbl:
                    tips_avail["1000ul"] += rem
                elif "300" in lbl:
                    tips_avail["300ul"] += rem
                elif "50" in lbl:
                    tips_avail["50ul"] += rem

            for t_key in ("50ul", "300ul", "1000ul"):
                if tips_req[t_key] > tips_avail[t_key]:
                    warnings.append(
                        f"Need {tips_req[t_key]} × {t_key.replace('ul', ' µL')} tips, only {tips_avail[t_key]} remaining in rack."
                    )

            # 5. Bottle volume & Z audit
            bottles_audit: List[Dict[str, Any]] = []
            for sub_name in substances_used:
                req_ul = round(required_ul_by_sub.get(sub_name, 0.0), 1)
                stk = stocks_by_name.get(sub_name)
                if stk is None:
                    warnings.append(f"Substance '{sub_name}' is missing from the 'stock_solutions' sheet.")
                    bottles_audit.append(
                        {
                            "substance": sub_name,
                            "plateId": None,
                            "containerId": None,
                            "solvent": "unknown",
                            "requiredUl": req_ul,
                            "availableUl": 0.0,
                            "surfaceZ": None,
                            "measured": False,
                            "shortfallUl": req_ul,
                            "ok": False,
                        }
                    )
                    continue
                avail_ul = round(float(stk["volumeUl"]), 1)
                surf_z = stk["surfaceZ"]
                # Add ~1.5 mL dead-volume margin warning if bottle is tight
                shortfall = round(max(0.0, req_ul - avail_ul), 1)
                measured = surf_z is not None and 880 <= surf_z <= 2200
                if shortfall > 0:
                    warnings.append(
                        f"'{sub_name}' needs {req_ul / 1000:.2f} mL but stock sheet lists {avail_ul / 1000:.2f} mL."
                    )
                if not measured and req_ul > 0:
                    warnings.append(
                        f"'{sub_name}' has no liquid_surface_height (Z) — will auto-estimate from volume or probe with Bottle Z Wizard."
                    )
                bottles_audit.append(
                    {
                        "substance": sub_name,
                        "plateId": stk["plateId"],
                        "containerId": stk["containerId"],
                        "solvent": stk["solvent"],
                        "requiredUl": req_ul,
                        "availableUl": avail_ul,
                        "surfaceZ": round(surf_z, 1) if surf_z is not None else None,
                        "measured": measured,
                        "shortfallUl": shortfall,
                        "ok": shortfall <= 0 and stk["plateId"] is not None,
                    }
                )

            missing_stocks = [b["substance"] for b in bottles_audit if b["plateId"] is None]
            return {
                "excelPath": str(target),
                "excelFileName": target.name,
                "sheetName": rxn_sheet_name,
                "sequence": sequence,
                "totalVials": total_vials,
                "completedVials": completed_vials,
                "totalEvents": len(all_events),
                "alreadyCompletedEvents": already_completed_count,
                "remainingEvents": len(remaining_events),
                "plates": sorted(list(plates_seen)),
                "substances": substances_used,
                "tipsRequired": tips_req,
                "tipsAvailable": tips_avail,
                "bottles": bottles_audit,
                "hasReactionsBackup": has_rxn_backup,
                "hasStockBackup": has_stock_backup,
                "warnings": warnings,
                "ready": len(remaining_events) > 0 and len(missing_stocks) == 0,
                "_events": remaining_events,
                "_allEventsCount": len(all_events),
                "_stocksByName": stocks_by_name,
            }
        finally:
            wb.close()

    def _record_reaction_dispense_to_xlsx(
        self,
        xlsx_path: Path,
        row_idx: int,
        substance: str,
        step_status: str,
        unix_ts: int,
        stock_row_idx: Optional[int],
        new_surface_z: Optional[float],
        row_substances: List[str],
    ) -> None:
        """
        Matches Ujjwal1604/robowski `planner.py` (`execute_event`) 1-to-1:
        Updates `reactions_with_run_info` (`full_status`, `status`, `timestamp`) and
        `stock_solutions` (`liquid_surface_height`), then saves via atomic temp-file swap.
        """
        if openpyxl is None:
            return
        target = xlsx_path.expanduser().resolve()
        wb = openpyxl.load_workbook(target)
        try:
            if "reactions_with_run_info" in wb.sheetnames:
                ws = wb["reactions_with_run_info"]
                headers = [
                    str(ws.cell(row=1, column=c).value or "").strip()
                    for c in range(1, ws.max_column + 1)
                ]
                col_map = {h: i + 1 for i, h in enumerate(headers) if h}
                fs_col = col_map.get("full_status")
                st_col = col_map.get("status")
                ts_col = col_map.get("timestamp")

                fs_dict: Dict[str, Any] = {}
                if fs_col:
                    raw_fs = ws.cell(row=row_idx, column=fs_col).value
                    if isinstance(raw_fs, str) and raw_fs.strip():
                        try:
                            parsed = json.loads(raw_fs)
                            if isinstance(parsed, dict):
                                fs_dict = parsed
                        except json.JSONDecodeError:
                            fs_dict = {}
                    for s_name in row_substances:
                        if s_name not in fs_dict:
                            fs_dict[s_name] = ["not_started", 0]
                    fs_dict[substance] = [step_status, int(unix_ts)]
                    ws.cell(row=row_idx, column=fs_col, value=json.dumps(fs_dict))

                all_done = True
                for s_name in row_substances:
                    entry = fs_dict.get(s_name)
                    if not (isinstance(entry, list) and len(entry) >= 1 and str(entry[0]).lower() in {"completed", "skipped"}):
                        all_done = False
                        break

                if st_col:
                    ws.cell(row=row_idx, column=st_col, value="completed" if all_done else "not_completed")
                if ts_col and all_done:
                    ws.cell(row=row_idx, column=ts_col, value=datetime.now().strftime("%Y-%m-%d %H:%M:%S"))

            if stock_row_idx is not None and new_surface_z is not None and "stock_solutions" in wb.sheetnames:
                ws_s = wb["stock_solutions"]
                s_headers = [
                    str(ws_s.cell(row=1, column=c).value or "").strip()
                    for c in range(1, ws_s.max_column + 1)
                ]
                if "liquid_surface_height" in s_headers:
                    z_col = s_headers.index("liquid_surface_height") + 1
                    ws_s.cell(row=stock_row_idx, column=z_col, value=round(float(new_surface_z), 3))

            self._atomic_save_workbook(wb, target)
        finally:
            wb.close()

    @staticmethod
    def _calc_surface_z(kind: str, vol_ul: float, container: Any = None) -> int:
        if kind == "jar":
            bottom, area = _JAR_BOTTOM_Z, _JAR_AREA_MM2
        elif kind == "bottle":
            bottom, area = _BOTTLE_BOTTOM_Z, _BOTTLE_AREA_MM2
        else:
            bottom, area = _VIAL_BOTTOM_Z, _VIAL_AREA_MM2
        if container is not None:
            c_bot = getattr(container, "bottomPosition", None)
            if c_bot is None:
                c_bot = getattr(container, "bottom_z", None)
            try:
                if c_bot is not None and float(c_bot) >= 1000.0:
                    bottom = float(c_bot)
            except Exception:
                pass
            c_area = getattr(container, "area", None)
            try:
                if c_area is not None and float(c_area) > 0.0:
                    area = float(c_area)
            except Exception:
                pass
        clamped = max(0.0, float(vol_ul))
        h = int(round(bottom - (10.0 * clamped) / area))
        return max(880, min(int(bottom) - 20, h))

    def _mix_in_container(
        self,
        zm: Any,
        pt: Any,
        dst_c: Any,
        mix_vol_ul: float,
        mix_cycles_cnt: int,
        solv_name: str,
        tip_type: str,
        deck_idx: int,
        lc_idx: int,
        *,
        liquid_vol_ul: Optional[float] = None,
        fallback_surface_z: Optional[int] = None,
    ) -> int:
        """
        Perform real in-liquid aspirate-and-dispense mix cycles inside `dst_c`.

        Hamilton Zeus liquid classes in robowski use `dispensingMode = 0` (Jet Empty),
        which executes `disp_mixCycles` at `liquidSurface - jetHeight` (10–13 mm ABOVE
        the liquid surface) in mid-air without immersing the tip. Running explicit
        `dst_c -> dst_c` `pt.transfer_liquid(..., purpose="mixing")` cycles uses
        `zeus.aspiration()` (`GA`, `aspirationMode = 0`), which submerges the tip
        `immersionDepth` (2.0 mm) into the liquid, tracks downward during draw, and
        jets the full volume back down into the vial.
        """
        cycles = int(mix_cycles_cnt or 0)
        if cycles <= 0:
            return 0
        max_tip_vol = int(tip_type[:-2]) if isinstance(tip_type, str) and tip_type.endswith("ul") else 300
        vol = min(float(mix_vol_ul), float(max_tip_vol) * 0.8)
        if liquid_vol_ul is not None and math.isfinite(float(liquid_vol_ul)):
            vol = min(vol, max(0.0, float(liquid_vol_ul)) * 0.65)
        vol = round(vol, 2)
        if vol < 5.0:
            return 0

        bottom = _VIAL_BOTTOM_Z
        c_bot = getattr(dst_c, "bottomPosition", None)
        if c_bot is None:
            c_bot = getattr(dst_c, "bottom_z", None)
        try:
            if c_bot is not None and float(c_bot) >= 1000.0:
                bottom = float(c_bot)
        except Exception:
            pass
        area = _VIAL_AREA_MM2
        c_area = getattr(dst_c, "area", None)
        try:
            if c_area is not None and float(c_area) > 0.0:
                area = float(c_area)
        except Exception:
            pass

        if liquid_vol_ul is not None and math.isfinite(float(liquid_vol_ul)) and float(liquid_vol_ul) > 0.0:
            surf_z = self._calc_surface_z("vial", float(liquid_vol_ul), container=dst_c)
            # GA submerges immersionDepth (~20 = 2.0 mm) below liquidSurface and tracks
            # downward by ~10*vol/area during draw. Add up to +15 (1.5 mm) extra immersion
            # when there is safe clearance above the vial bottom.
            tracking_delta = int(round((10.0 * vol) / max(1.0, area)))
            headroom = int(bottom) - 15 - (surf_z + 20 + tracking_delta)
            extra_dip = min(15, max(0, headroom))
            mix_z = max(880, min(int(bottom) - 25, surf_z + extra_dip))
        else:
            base_z = (
                int(fallback_surface_z)
                if fallback_surface_z is not None
                else int(getattr(dst_c, "liquid_surface_height", 2100))
            )
            mix_z = max(880, min(int(bottom) - 25, base_z))

        prev_z = getattr(dst_c, "liquid_surface_height", mix_z)
        geom_idx = getattr(dst_c, "containerGeometryTableIndex", 0)
        mix_ev = SimpleNamespace(
            source_container=dst_c,
            destination_container=dst_c,
            transfer_volume=vol,
            aspirationVolume=vol,
            tip_type=tip_type,
            solvent=solv_name,
            substance=solv_name,
            liquidClassTableIndex=lc_idx,
            asp_containerGeometryTableIndex=geom_idx,
            asp_deckGeometryTableIndex=deck_idx,
            asp_lld=0,
            asp_mixVolume=0,
            asp_mixFlowRate=0,
            asp_mixCycles=0,
            disp_containerGeometryTableIndex=geom_idx,
            disp_deckGeometryTableIndex=deck_idx,
            disp_lld=0,
            searchBottomMode=0,
            disp_mixVolume=0,
            disp_mixCycles=0,
        )

        done = 0
        try:
            dst_c.liquid_surface_height = int(mix_z)
            for _ in range(cycles):
                if self._emergency_stop_flag.is_set():
                    break
                pt.transfer_liquid(transfer_event=mix_ev, purpose="mixing", use_calibration=False)
                done += 1
            zm.move_zeus_to_traverse_height()
        finally:
            dst_c.liquid_surface_height = prev_z
        return done

    @staticmethod
    def _split_volume_passes(total_ul: float, max_pass_ul: float = 1000.0) -> List[float]:
        v = float(total_ul)
        if not math.isfinite(v) or v < 0.5:
            return []
        if v <= max_pass_ul:
            return [round(v, 2)]
        n = int(math.ceil(v / max_pass_ul - 1e-9))
        each = round(v / n, 2)
        out: List[float] = []
        rem = round(v, 2)
        for i in range(n):
            chunk = round(rem, 2) if i == n - 1 else each
            out.append(chunk)
            rem -= chunk
        return out

    def _write_native_dilution_log_xlsx(self, xlsx_path: str, log_rows: List[Dict[str, Any]]) -> str:
        """
        Appends or refreshes the `dilution_log` worksheet inside an existing or new `.xlsx`
        workbook with exact realized stage and cumulative dilution factors per well.
        Preserves all other worksheets untouched.
        """
        if openpyxl is None:
            raise RuntimeError("openpyxl is not installed on the Robot PC — cannot write dilution_log sheet.")
        target = Path(xlsx_path).expanduser()
        if target.exists():
            wb = openpyxl.load_workbook(target)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            wb = openpyxl.Workbook()
            if wb.active and wb.active.title == "Sheet":
                wb.remove(wb.active)
        try:
            sheet_name = "dilution_log"
            if sheet_name in wb.sheetnames:
                ws = wb[sheet_name]
                if ws.max_row == 0:
                    ws.append([
                        "timestamp_utc", "stage", "stage_label", "well_id", "source_plate", "dest_plate",
                        "solvent", "pre_dilute_ul", "aliquot_ul", "solvent_ul", "final_ul",
                        "stage_factor", "cumulative_factor",
                    ])
            else:
                ws = wb.create_sheet(title=sheet_name)
                ws.append([
                    "timestamp_utc", "stage", "stage_label", "well_id", "source_plate", "dest_plate",
                    "solvent", "pre_dilute_ul", "aliquot_ul", "solvent_ul", "final_ul",
                    "stage_factor", "cumulative_factor",
                ])
            for r in log_rows:
                ws.append([
                    r["timestamp_utc"],
                    r["stage"],
                    r["stage_label"],
                    r["well_id"],
                    r["source_plate"],
                    r["dest_plate"],
                    r["solvent"],
                    r["pre_dilute_ul"],
                    r["aliquot_ul"],
                    r["solvent_ul"],
                    r["final_ul"],
                    r["stage_factor"],
                    r["cumulative_factor"],
                ])
            tmp_path = target.with_name(f".{target.stem}_ndlog_tmp_{os.getpid()}.xlsx")
            try:
                wb.save(tmp_path)
                os.replace(tmp_path, target)
            except Exception:
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except OSError:
                    pass
                wb.save(target)
            return str(target)
        finally:
            wb.close()

    def trigger_emergency_stop(self, cmd_id: str = "") -> Dict[str, Any]:
        """
        Pre-emptive software stop: signals all running loops immediately, terminates
        any active Robowski script subprocess, sends GRBL feed-hold + soft-reset to
        the XY gantry, calls zm.setEmergencyStop(1), and breaks any hung serial read
        without waiting for the worker thread or hardware lock.
        Does NOT replace a physical E-stop switch on the hardware.
        """
        self._emergency_stop_flag.set()
        self._plate_transfer_stop.set()
        self._plate_transfer_pause.clear()
        self._native_dilution_stop.set()
        self._native_dilution_pause.clear()
        self._native_reaction_stop.set()
        self._native_reaction_pause.clear()
        self._native_reaction_skip_delay.set()
        self._native_reaction_error_action = "stop"
        self._native_reaction_error_event.set()
        script_stopped, script_stop_msg = self._stop_script_process("Halted by Software Stop")
        zm = self.hw.get("zm")
        gt = self.hw.get("gt")
        hw_stopped = False
        gantry_stopped = False
        stop_err: Optional[str] = None

        # 1. Halt XY gantry immediately (GRBL feed-hold '!' + Ctrl-X soft reset '\x18')
        if gt is not None:
            ser = getattr(gt, "serial", None)
            if ser is not None:
                try:
                    ser.write(b"!")
                    time.sleep(0.05)
                    ser.write(b"\x18")
                    gantry_stopped = True
                except Exception:
                    pass
                # If a worker command is stuck in send_to_xy_stage()'s infinite readline loop,
                # closing the serial port forces it to unwind and release _hw_lock immediately.
                if self._cmd_thread is not None and self._cmd_thread.is_alive():
                    try:
                        ser.close()
                    except Exception:
                        pass

        # 2. Halt Zeus pipetter Z/dosing drive
        if zm is not None and hasattr(zm, "setEmergencyStop"):
            try:
                zm.setEmergencyStop(1)
                hw_stopped = True
            except Exception as exc:
                stop_err = str(exc)

        job = self.hw.get("plateTransfer")
        if isinstance(job, dict) and job.get("active"):
            job["message"] = "Software Stop triggered — halting transfer immediately."
        nd_job = self.hw.get("nativeDilution")
        if isinstance(nd_job, dict) and nd_job.get("active"):
            nd_job["message"] = "Software Stop triggered — halting native dilution immediately."
        self.hw["busy"] = False
        self.hw["homed"] = False
        self.hw["lastCommand"] = "emergency_stop"
        self.hw["lastCommandAt"] = datetime.now(timezone.utc).isoformat()
        if stop_err:
            msg = f"Software Stop sent (gantry halted: {gantry_stopped}), but Zeus reported: {stop_err}. Use the physical E-stop if still moving."
        elif script_stopped and (hw_stopped or gantry_stopped):
            msg = f"{script_stop_msg} Also sent Software Stop to Zeus & gantry. Click 'Clear Alarm' (or power-cycle Zeus) before resuming."
        elif script_stopped:
            msg = f"{script_stop_msg} Check the physical E-stop if the arm is mid-move."
        elif hw_stopped or gantry_stopped:
            msg = "Software Stop sent to Zeus & XY gantry. Click 'Clear Alarm' or 'Release for main.py' (or power-cycle Zeus if latched) before resuming."
        else:
            msg = "Software Stop flag set (hardware was not connected)."
        return {
            "commandId": cmd_id,
            "ok": stop_err is None,
            "executed": True,
            "command": "emergency_stop",
            "humanMessage": msg,
            "error": stop_err,
            "hardware": self._hardware_snapshot(),
        }

    def force_disconnect_hardware(self, cmd_id: str = "") -> Dict[str, Any]:
        """
        Pre-emptive port release ('Release for main.py'): never waits for _hw_lock
        or a hung worker thread so you can ALWAYS free COM5 / Kvaser CAN / NanoDrop
        for main.py immediately.
        """
        self._emergency_stop_flag.set()
        self._plate_transfer_stop.set()
        self._native_dilution_stop.set()
        self._native_dilution_pause.clear()
        self._stop_script_process("Released ports for main.py")
        self._disconnect_hardware("Disconnected (USB free for main.py)")
        self.hw["lastCommand"] = "disconnect_hardware"
        self.hw["lastCommandAt"] = datetime.now(timezone.utc).isoformat()
        return {
            "commandId": cmd_id,
            "ok": True,
            "executed": True,
            "command": "disconnect_hardware",
            "humanMessage": "Released robot USB, CAN & NanoDrop ports — you can now run main.py, diluter.py, or measure_spectrum.py normally.",
            "hardware": self._hardware_snapshot(),
        }

    def _ensure_nanodrop(self, nd_id: str = "nd_2000c") -> Any:
        clean_id = "nd_2000" if nd_id == "nd_2000" else "nd_2000c"
        if self.hw.get("nanodropConnected") and self.hw.get("nd") is not None:
            if self.hw.get("nanodropId") == clean_id:
                return self.hw["nd"]
            self._disconnect_nanodrop()

        if self.simulate:
            nd = _SimNanoDrop(clean_id)
            self.hw["nd"] = nd
            self.hw["nanodropConnected"] = True
            self.hw["nanodropId"] = clean_id
            self.hw["nanodropLidClosed"] = True
            return nd

        zeus_dir = self._find_zeus_dir()
        if zeus_dir is not None:
            if str(zeus_dir) not in sys.path:
                sys.path.insert(0, str(zeus_dir))
            if zeus_dir.name.lower() == "zeus-pipetter" and str(zeus_dir.parent) not in sys.path:
                sys.path.insert(0, str(zeus_dir.parent))
        try:
            import nanodrop  # type: ignore
        except ImportError as exc:
            raise RuntimeError(
                "Could not find nanodrop.py in the Robowski folder. Check ROBOWSKI_MAIN_FOLDER in start_robot_helper_windows.bat."
            ) from exc

        nd = nanodrop.Nanodrop(clean_id)
        if not hasattr(nd, "serial") or getattr(nd, "serial", None) is None:
            port_hint = getattr(nd, "com_id", "COM6")
            raise RuntimeError(
                f"NanoDrop Arduino ({clean_id} on {port_hint}) did not connect. "
                "Check the USB cable and make sure measure_spectrum.py isn't already using that port."
            )
        # Allow Arduino UNO/Nano DTR auto-reset to finish before sending lid/valve bytes
        time.sleep(2.0)
        self.hw["nd"] = nd
        self.hw["nanodropConnected"] = True
        self.hw["nanodropId"] = clean_id
        self.hw["nanodropLidClosed"] = bool(getattr(nd, "lid_closed", True))
        return nd

    def _resolve_liquid_class_index(self, solvent: str, tip_type: str) -> int:
        try:
            import config as robowski_cfg  # type: ignore

            lc_dict = getattr(robowski_cfg, "liquid_class_dict", {})
            if isinstance(lc_dict, dict):
                target_empty = {solvent, "empty", tip_type}
                for key, idx in lc_dict.items():
                    parts = set(str(key).split("_"))
                    if target_empty.issubset(parts):
                        return int(idx)
                target_loose = {solvent, tip_type}
                for key, idx in lc_dict.items():
                    parts = set(str(key).split("_"))
                    if target_loose.issubset(parts):
                        return int(idx)
        except Exception:
            pass
        return _FALLBACK_LIQUID_CLASS.get((solvent, tip_type), _FALLBACK_LIQUID_CLASS.get(("ethanol", tip_type), 13))

    def execute_command(
        self,
        cmd_id: str,
        cmd: str,
        params: Dict[str, Any],
        supplied_pin: str = "",
        verified_relay: bool = False,
    ) -> Dict[str, Any]:
        if not self.enable_hardware or cmd not in _ALLOWED_COMMANDS:
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": (
                    "Live robot buttons are locked. Configure relay_token.txt (on both PCs) "
                    "and robot_pin.txt on your Personal PC to unlock live control."
                ),
                "hardware": self._hardware_snapshot(),
            }

        # Direct (non-relayed) invocation still enforces PIN + 5-try / 5-min lockout
        if not verified_relay:
            if not self.control_pin:
                return {
                    "commandId": cmd_id,
                    "ok": False,
                    "executed": False,
                    "command": cmd,
                    "humanMessage": "Direct hardware execution requires a configured PIN or a signed relay command.",
                    "error": "Authentication required",
                    "hardware": self._hardware_snapshot(),
                }
            locked_sec = self._pin_limiter.check_locked("direct")
            if locked_sec is not None:
                return {
                    "commandId": cmd_id,
                    "ok": False,
                    "executed": False,
                    "command": cmd,
                    "humanMessage": f"Too many wrong PIN attempts. Locked for {locked_sec}s.",
                    "error": "PIN locked",
                    "hardware": self._hardware_snapshot(),
                }
            if not hmac.compare_digest((supplied_pin or "").strip(), self.control_pin):
                _tries, lock_now = self._pin_limiter.record_failure("direct")
                if lock_now is not None:
                    err_msg = f"Too many wrong PIN attempts. Locked for {lock_now}s."
                else:
                    err_msg = "Wrong or missing PIN. Type your PIN into the PIN box at the top right of Robot Commands."
                return {
                    "commandId": cmd_id,
                    "ok": False,
                    "executed": False,
                    "command": cmd,
                    "humanMessage": err_msg,
                    "error": "Invalid PIN",
                    "hardware": self._hardware_snapshot(),
                }
            self._pin_limiter.record_success("direct")

        # Software stop and port release pre-empt EVERYTHING immediately without waiting for any lock
        if cmd == "emergency_stop":
            return self.trigger_emergency_stop(cmd_id)
        if cmd == "disconnect_hardware":
            return self.force_disconnect_hardware(cmd_id)

        # Handle plate transfer pause, resume (with optional atomic tip rack refill), and stop immediately
        if cmd == "plate_transfer_pause":
            job = self.hw.get("plateTransfer")
            if isinstance(job, dict) and job.get("active"):
                self._plate_transfer_pause.set()
                job["state"] = "paused"
                job["pauseReason"] = "user"
                job["message"] = "Pause requested — pausing safely after current well..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Plate transfer paused — click Resume when ready to continue.",
                    "data": {"plateTransfer": copy.deepcopy(job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No plate-to-plate transfer is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "plate_transfer_resume":
            job = self.hw.get("plateTransfer")
            reload_tt = str(params.get("reload_tip_type", "") or "").strip()
            refilled_msg = ""
            reloaded_racks: Optional[List[Dict[str, Any]]] = None
            if reload_tt in {"50ul", "300ul", "1000ul"}:
                try:
                    brb_live = self.hw.get("brb")
                    if brb_live is not None and hasattr(brb_live, "load_new_tip_rack"):
                        brb_live.load_new_tip_rack(reload_tt)
                    else:
                        rack_path = self._find_tip_rack_json(self._data_dir())
                        if rack_path is not None:
                            rack_data = json.loads(rack_path.read_text(encoding="utf-8"))
                            if reload_tt in rack_data:
                                for tip in rack_data[reload_tt]["tips"]:
                                    tip["exists"] = True
                                rack_path.write_text(json.dumps(rack_data, ensure_ascii=False, indent=4), encoding="utf-8")
                    self._disk_scan_cache_mono = 0.0
                    reloaded_racks = self._read_tip_racks(self._data_dir())
                    refilled_msg = f"Refilled {reload_tt.replace('ul', ' µL')} tip rack (96/96) and "
                except Exception as exc:
                    return {
                        "commandId": cmd_id,
                        "ok": False,
                        "executed": False,
                        "command": cmd,
                        "humanMessage": f"Could not reset {reload_tt.replace('ul', ' µL')} tip rack: {exc}",
                        "error": str(exc),
                        "hardware": self._hardware_snapshot(),
                    }
            if isinstance(job, dict) and job.get("active"):
                self._plate_transfer_pause.clear()
                job["state"] = "running"
                job["pauseReason"] = None
                job["waitingTipType"] = None
                job["message"] = f"{refilled_msg}resuming plate transfer..."
                data_out: Dict[str, Any] = {"plateTransfer": copy.deepcopy(job)}
                if reloaded_racks is not None:
                    data_out["tipRacks"] = reloaded_racks
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": f"{refilled_msg}resumed plate-to-plate transfer." if refilled_msg else "Resumed plate-to-plate transfer.",
                    "data": data_out,
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": (
                    f"{refilled_msg}no paused plate transfer to resume." if refilled_msg else "No paused plate-to-plate transfer to resume."
                ),
                **({"data": {"tipRacks": reloaded_racks}} if reloaded_racks is not None else {}),
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "plate_transfer_stop":
            job = self.hw.get("plateTransfer")
            if isinstance(job, dict) and job.get("active"):
                self._plate_transfer_stop.set()
                self._plate_transfer_pause.clear()
                job["message"] = "Stop requested — finishing current vial cleanly before halting..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Stop requested — the robot will finish the current vial, raise to safe height, and stop cleanly.",
                    "data": {"plateTransfer": copy.deepcopy(job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No plate-to-plate transfer is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_dilute_pause":
            nd_job = self.hw.get("nativeDilution")
            if isinstance(nd_job, dict) and nd_job.get("active"):
                self._native_dilution_pause.set()
                nd_job["state"] = "paused"
                nd_job["message"] = "Pause requested — pausing safely after current well..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Native dilution paused — click Resume to continue from the next well.",
                    "data": {"nativeDilution": copy.deepcopy(nd_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No native dilution is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_dilute_resume":
            nd_job = self.hw.get("nativeDilution")
            if isinstance(nd_job, dict) and nd_job.get("active"):
                self._native_dilution_pause.clear()
                nd_job["state"] = "running"
                nd_job["message"] = "Resuming native dilution..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Resumed native dilution.",
                    "data": {"nativeDilution": copy.deepcopy(nd_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No paused native dilution to resume.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_dilute_stop":
            nd_job = self.hw.get("nativeDilution")
            if isinstance(nd_job, dict) and nd_job.get("active"):
                self._native_dilution_stop.set()
                self._native_dilution_pause.clear()
                nd_job["message"] = "Stop requested — finishing current well cleanly before halting..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Stop requested — the robot will finish the current well, raise to safe height, and stop cleanly.",
                    "data": {"nativeDilution": copy.deepcopy(nd_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No native dilution is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_pause":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active"):
                self._native_reaction_pause.set()
                nr_job["state"] = "paused"
                nr_job["message"] = "Pause requested — pausing safely after current dispense..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Native reaction paused — click Resume to continue from the next dispense.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No native reaction is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_resume":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active"):
                self._native_reaction_pause.clear()
                if nr_job.get("state") == "paused":
                    nr_job["state"] = "running"
                nr_job["message"] = "Resuming native reaction..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Resumed native reaction.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No paused native reaction to resume.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_stop":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active"):
                self._native_reaction_stop.set()
                self._native_reaction_pause.clear()
                self._native_reaction_skip_delay.set()
                self._native_reaction_error_action = "stop"
                self._native_reaction_error_event.set()
                nr_job["message"] = "Stop requested — finishing current dispense cleanly before halting..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Stop requested — the robot will finish the current dispense, save Excel & checkpoint, and stop cleanly.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No native reaction is running right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_retry_failed":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active") and nr_job.get("state") == "error_paused":
                self._native_reaction_error_action = "retry"
                self._native_reaction_error_event.set()
                nr_job["state"] = "running"
                nr_job["message"] = "Retrying failed dispense..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Retrying failed dispense.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No failed dispense is waiting for retry.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_skip_failed":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active") and nr_job.get("state") == "error_paused":
                self._native_reaction_error_action = "skip"
                self._native_reaction_error_event.set()
                nr_job["state"] = "running"
                nr_job["message"] = "Skipping failed dispense and continuing..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Skipped failed dispense — continuing to next step.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No failed dispense is waiting to be skipped.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "native_reaction_skip_delay":
            nr_job = self.hw.get("nativeReaction")
            if isinstance(nr_job, dict) and nr_job.get("active"):
                self._native_reaction_skip_delay.set()
                nr_job["activeDelay"] = None
                nr_job["message"] = "Skipping reagent delay timer..."
                return {
                    "commandId": cmd_id,
                    "ok": True,
                    "executed": True,
                    "command": cmd,
                    "humanMessage": "Skipped active reagent delay timer.",
                    "data": {"nativeReaction": copy.deepcopy(nr_job)},
                    "hardware": self._hardware_snapshot(),
                }
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "No reagent delay timer is active right now.",
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "discard_checkpoint":
            try:
                clean_dc = validate_robot_command_params(cmd, params, deck_layout=self._get_deck_layout())
            except ValueError as exc:
                return {
                    "commandId": cmd_id,
                    "ok": False,
                    "executed": False,
                    "command": cmd,
                    "humanMessage": str(exc),
                    "error": str(exc),
                    "hardware": self._hardware_snapshot(),
                }
            jt = str(clean_dc["job_type"])
            removed = self._clear_checkpoint(jt)
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": (
                    f"Discarded saved {jt.replace('_', ' ')} checkpoint."
                    if removed
                    else f"No saved {jt.replace('_', ' ')} checkpoint to discard."
                ),
                "data": {"discarded": removed, "jobType": jt},
                "hardware": self._hardware_snapshot(),
            }

        if cmd == "stop_robowski_script":
            stopped, stop_msg = self._stop_script_process("Stopped from Robowski Studio UI")
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": stop_msg,
                "data": {"stopped": stopped, "scriptRun": copy.deepcopy(self.hw.get("scriptRun"))},
                "hardware": self._hardware_snapshot(),
            }

        # Validate parameters strictly with shared safety module BEFORE touching hardware
        try:
            params = validate_robot_command_params(cmd, params, deck_layout=self._get_deck_layout())
        except ValueError as exc:
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": str(exc),
                "error": str(exc),
                "hardware": self._hardware_snapshot(),
            }

        if self._is_script_running():
            sr = self.hw.get("scriptRun")
            sname = sr.get("scriptFile", "Robowski script") if isinstance(sr, dict) else "Robowski script"
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": f"{sname} is currently running on the Robot PC. Wait for it to finish or click 'Stop Script' first.",
                "error": "Script active",
                "hardware": self._hardware_snapshot(),
            }

        active_job = self.hw.get("plateTransfer")
        if isinstance(active_job, dict) and active_job.get("active"):
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": "A plate-to-plate transfer is currently running. Click 'Stop After Current Vial' or 'Software Stop' before sending other moves.",
                "error": "Plate transfer active",
                "hardware": self._hardware_snapshot(),
            }

        if self._is_native_dilution_active():
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": "A native dilution run is currently active. Pause, Stop, or wait for it to finish first.",
                "error": "Native dilution active",
                "hardware": self._hardware_snapshot(),
            }

        if self._is_native_reaction_active():
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": "A native reaction run is currently active. Pause, Stop, or wait for it to finish first.",
                "error": "Native reaction active",
                "hardware": self._hardware_snapshot(),
            }

        if not self._hw_lock.acquire(blocking=False):
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": False,
                "command": cmd,
                "humanMessage": "The robot is currently executing another command. Wait for it to finish or click Software Stop.",
                "error": "Robot busy",
                "hardware": self._hardware_snapshot(),
            }

        self._emergency_stop_flag.clear()
        self.hw["busy"] = True
        self.hw["lastCommand"] = cmd
        self.hw["lastCommandAt"] = datetime.now(timezone.utc).isoformat()
        self.hw["lastActivityMono"] = time.monotonic()
        result_data: Dict[str, Any] = {}
        try:
            data_dir = self._data_dir()
            if cmd == "disconnect_hardware":
                self._disconnect_hardware("Disconnected (USB free for main.py)")
                msg = "Released robot USB, CAN & NanoDrop ports — you can now run main.py, diluter.py, or measure_spectrum.py normally."
            elif cmd == "nanodrop_disconnect":
                self._disconnect_nanodrop()
                msg = "Released NanoDrop Arduino COM port — measure_spectrum.py can now connect normally."
            elif cmd in {
                "nanodrop_connect",
                "nanodrop_lid_open",
                "nanodrop_lid_close",
                "nanodrop_lid_half_open",
                "nanodrop_flush",
                "nanodrop_dry",
                "nanodrop_wash_cycle",
                "nanodrop_close_all",
            }:
                nd_id = str(params.get("nd_id") or self.hw.get("nanodropId") or "nd_2000c")
                nd = self._ensure_nanodrop(nd_id)
                if cmd == "nanodrop_connect":
                    msg = f"Connected to NanoDrop ({self.hw['nanodropId']} on {getattr(nd, 'com_id', 'COM')})."
                elif cmd == "nanodrop_lid_open":
                    nd.open_lid()
                    self.hw["nanodropLidClosed"] = False
                    msg = "Opened NanoDrop pedestal lid."
                elif cmd == "nanodrop_lid_close":
                    nd.close_lid()
                    self.hw["nanodropLidClosed"] = True
                    msg = "Closed NanoDrop pedestal lid."
                elif cmd == "nanodrop_lid_half_open":
                    if hasattr(nd, "lid_full_close_to_half_open") and self.hw["nanodropId"] == "nd_2000c":
                        nd.lid_full_close_to_half_open()
                        self.hw["nanodropLidClosed"] = False
                        msg = "Moved NanoDrop lid to half-open position."
                    else:
                        nd.open_lid()
                        self.hw["nanodropLidClosed"] = False
                        msg = "Opened NanoDrop lid (half-open is nd_2000c only)."
                elif cmd == "nanodrop_flush":
                    nd.flush_pedestal_not_async()
                    msg = "Flushed NanoDrop pedestal with wash solvent and vacuum."
                elif cmd == "nanodrop_dry":
                    nd.dry_pedestal_not_async()
                    msg = "Vacuum & air-dried NanoDrop pedestal."
                elif cmd == "nanodrop_wash_cycle":
                    nd.wash_nanodrop_pedestal_with_blower()
                    self.hw["nanodropLidClosed"] = True
                    msg = "Completed full NanoDrop pedestal wash, vacuum dry & blower cycle."
                elif cmd == "nanodrop_close_all":
                    nd.close_all()
                    if hasattr(nd, "close_blower"):
                        nd.close_blower()
                    self.hw["nanodropLidClosed"] = True
                    msg = "Closed NanoDrop lid and shut off all wash, vacuum, air & blower valves."
            elif cmd in {"reload_tip_rack", "mark_tips_used"} and not self.hw["connected"]:
                rack_path = self._find_tip_rack_json(data_dir)
                if rack_path is None:
                    raise RuntimeError("tip_rack.json not found on the robot PC.")
                rack_data = json.loads(rack_path.read_text(encoding="utf-8"))
                tt = str(params["tip_type"])
                if tt not in rack_data:
                    raise RuntimeError(f"Invalid tip rack '{tt}'.")
                if cmd == "reload_tip_rack":
                    for tip in rack_data[tt]["tips"]:
                        tip["exists"] = True
                    msg = f"Marked {tt.replace('ul', ' µL')} tip rack as full (96/96)."
                else:
                    cnt = int(params["count"])
                    marked = 0
                    for tip in rack_data[tt]["tips"]:
                        if marked >= cnt:
                            break
                        if tip.get("exists"):
                            tip["exists"] = False
                            marked += 1
                    msg = f"Marked {marked} tip(s) as used in the {tt.replace('ul', ' µL')} rack."
                rack_path.write_text(json.dumps(rack_data, ensure_ascii=False, indent=4), encoding="utf-8")
                result_data["tipRacks"] = self._read_tip_racks(data_dir)
            elif cmd == "save_plate_preset":
                preset = _normalize_plate_preset(params)
                presets = self._load_plate_presets()
                updated = False
                for idx_p, existing in enumerate(presets):
                    if existing.get("id") == preset["id"]:
                        presets[idx_p] = preset
                        updated = True
                        break
                if not updated:
                    if len(presets) >= _MAX_CUSTOM_PRESETS:
                        raise RuntimeError(f"Maximum of {_MAX_CUSTOM_PRESETS} custom plate presets reached. Delete an unused one first.")
                    presets.append(preset)
                self._save_plate_presets(presets)
                result_data["preset"] = preset
                result_data["platePresets"] = presets
                msg = (
                    f"Saved plate preset '{preset['name']}' ({preset['rows']}×{preset['cols']}) for plate{preset['plateSlot']} "
                    f"— spacing {preset['colPitchMm']:.2f} × {preset['rowPitchMm']:.2f} mm, default Z={preset['defaultZ']}."
                )
            elif cmd == "delete_plate_preset":
                pid = str(params["id"])
                presets = self._load_plate_presets()
                new_presets = [p for p in presets if p.get("id") != pid]
                if len(new_presets) == len(presets):
                    raise RuntimeError(f"Plate preset '{pid}' was not found.")
                self._save_plate_presets(new_presets)
                result_data["platePresets"] = new_presets
                msg = f"Deleted plate preset '{pid}'."
            elif cmd == "inspect_reaction_xlsx":
                tmp_inspect_path: Optional[Path] = None
                if str(params.get("source_mode")) == "upload":
                    raw_bytes = base64.b64decode(str(params.get("excel_base64") or ""), validate=True)
                    with tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False) as tf:
                        tf.write(raw_bytes)
                        tmp_inspect_path = Path(tf.name)
                    target_xlsx = tmp_inspect_path
                else:
                    target_xlsx = self._resolve_reaction_excel_path(params)
                try:
                    audit = self._parse_reaction_workbook(
                        target_xlsx,
                        sequence=str(params.get("sequence", "by_solvent")),
                        change_tip_every_dispense=bool(params.get("change_tip_every_dispense", False)),
                        rerun_completed=bool(params.get("rerun_completed", False)),
                        selected_wells=params.get("selected_wells"),
                    )
                    if tmp_inspect_path is not None:
                        audit["excelFileName"] = str(params.get("excel_filename") or "studio_reaction.xlsx")
                        audit["excelPath"] = ""
                    public_audit = {k: v for k, v in audit.items() if not k.startswith("_")}
                    result_data["preflight"] = public_audit
                    msg = (
                        f"Pre-flight check for {public_audit['excelFileName']}: "
                        f"{public_audit['remainingEvents']} remaining dispense(s) across {public_audit['totalVials']} vial(s)"
                        + (
                            f" ({public_audit['alreadyCompletedEvents']} already done)"
                            if public_audit["alreadyCompletedEvents"] > 0
                            else ""
                        )
                        + "."
                    )
                finally:
                    if tmp_inspect_path is not None:
                        try:
                            tmp_inspect_path.unlink(missing_ok=True)
                        except OSError:
                            pass
            elif cmd == "run_robowski_script":
                script_key = str(params["script"])
                script_filename = f"{script_key}.py"
                excel_path = self._prepare_script_excel_path(params)
                excel_name = Path(excel_path).name if excel_path else ""

                dil_sync_log: Optional[str] = None
                if (
                    script_key == "diluter"
                    and excel_path
                    and bool(params.get("update_dilution_sheet", False))
                    and isinstance(params.get("dilution_sheet_rows"), list)
                    and len(params["dilution_sheet_rows"]) > 0
                ):
                    dil_summary = self._write_dilution_sheet_to_xlsx(excel_path, params["dilution_sheet_rows"])
                    dil_sync_log = f"[Robowski Helper] Synced 'stock_solutions_dilution' in {excel_name}: {dil_summary}"

                # Always release USB/CAN/NanoDrop ports held by this helper BEFORE spawning the script
                self._disconnect_hardware(f"USB released for {script_filename}")

                now_iso = datetime.now(timezone.utc).isoformat()
                init_logs = [f"[Robowski Helper] Launching {script_filename}" + (f" with {excel_name}" if excel_name else "")]
                if dil_sync_log:
                    init_logs.insert(0, dil_sync_log)
                script_state: Dict[str, Any] = {
                    "active": True,
                    "state": "running",
                    "script": script_key,
                    "scriptFile": script_filename,
                    "excelFileName": excel_name,
                    "excelPath": excel_path,
                    "pid": None,
                    "startedAt": now_iso,
                    "finishedAt": None,
                    "exitCode": None,
                    "message": f"Starting {script_filename}...",
                    "error": None,
                    "logTail": init_logs,
                }
                self.hw["scriptRun"] = script_state

                if self.simulate:
                    def _sim_script_worker() -> None:
                        try:
                            sim_lines = [
                                f"[DRY-RUN SIMULATOR] Would launch {script_filename} inside zeus-pipetter/",
                                f"[DRY-RUN SIMULATOR] Excel file: {excel_path or '(none)'}",
                                f"[DRY-RUN SIMULATOR] Parameters: {json.dumps({k: v for k, v in params.items() if k != 'excel_base64'})}",
                                f"[DRY-RUN SIMULATOR] {script_filename} finished cleanly (no physical hardware moved).",
                            ]
                            for ln in sim_lines:
                                if not script_state.get("active"):
                                    return
                                script_state["logTail"].append(ln)
                                script_state["message"] = ln
                                time.sleep(0.25)
                            script_state["state"] = "completed"
                            script_state["exitCode"] = 0
                            script_state["message"] = f"Dry-run completed for {script_filename}."
                        finally:
                            script_state["active"] = False
                            script_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                            self.hw["busy"] = False
                            self._push_status_now()

                    self._script_thread = threading.Thread(target=_sim_script_worker, daemon=True)
                    self._script_thread.start()
                    result_data["scriptRun"] = copy.deepcopy(script_state)
                    msg = f"Started dry-run simulation of {script_filename}."
                else:
                    zeus_dir = self._find_zeus_dir()
                    if zeus_dir is None:
                        script_state["active"] = False
                        script_state["state"] = "error"
                        script_state["error"] = "Robowski zeus-pipetter folder not found."
                        raise RuntimeError(
                            "Could not find your Robowski zeus-pipetter folder. "
                            "Save its full path in robowski_folder.txt next to robot_pc_agent.py."
                        )
                    target_script = (zeus_dir / script_filename).resolve()
                    if not str(target_script).startswith(str(zeus_dir) + os.sep) or not target_script.is_file():
                        script_state["active"] = False
                        script_state["state"] = "error"
                        script_state["error"] = f"{script_filename} not found in {zeus_dir}"
                        raise RuntimeError(f"'{script_filename}' was not found inside '{zeus_dir}'.")

                    runner_path = (SCRIPT_DIR / "robowski_script_runner.py").resolve()
                    if not runner_path.is_file():
                        script_state["active"] = False
                        script_state["state"] = "error"
                        script_state["error"] = "robowski_script_runner.py is missing."
                        raise RuntimeError(
                            "robowski_script_runner.py was not found next to robot_pc_agent.py. "
                            "Copy robowski_script_runner.py from python_backend/ onto the Robot PC."
                        )

                    run_cfg: Dict[str, Any] = {
                        k: v
                        for k, v in params.items()
                        if k
                        not in {
                            "excel_base64",
                            "excel_filename",
                            "excel_rel_path",
                            "excel_full_path",
                            "save_dir",
                            "dilution_sheet_rows",
                            "update_dilution_sheet",
                        }
                    }
                    run_cfg["zeus_dir"] = str(zeus_dir)
                    run_cfg["excel_path"] = excel_path

                    tmp_fp = tempfile.NamedTemporaryFile(
                        mode="w",
                        encoding="utf-8",
                        prefix="robowski_script_cfg_",
                        suffix=".json",
                        delete=False,
                    )
                    try:
                        json.dump(run_cfg, tmp_fp, ensure_ascii=False)
                        tmp_cfg_path = tmp_fp.name
                    finally:
                        tmp_fp.close()

                    env = os.environ.copy()
                    env["PYTHONUNBUFFERED"] = "1"
                    proc = subprocess.Popen(
                        [sys.executable, "-u", str(runner_path), "--config", tmp_cfg_path, "--delete-config"],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        bufsize=1,
                        cwd=str(zeus_dir),
                        env=env,
                        shell=False,
                    )
                    with self._script_lock:
                        self._script_proc = proc
                    script_state["pid"] = proc.pid
                    script_state["message"] = f"Running {script_filename} (PID {proc.pid})..."

                    def _stream_script_output() -> None:
                        try:
                            if proc.stdout is not None:
                                for raw_ln in proc.stdout:
                                    ln = raw_ln.rstrip("\r\n")
                                    if not ln:
                                        continue
                                    script_state["logTail"].append(ln)
                                    if len(script_state["logTail"]) > 120:
                                        del script_state["logTail"][:-120]
                                    script_state["message"] = ln[:220]
                                    self.hw["lastActivityMono"] = time.monotonic()
                            rc = proc.wait()
                            script_state["exitCode"] = rc
                            if script_state.get("state") == "stopped":
                                pass
                            elif rc == 0:
                                script_state["state"] = "completed"
                                script_state["message"] = f"{script_filename} finished cleanly."
                            else:
                                script_state["state"] = "error"
                                tail_err = script_state["logTail"][-1] if script_state["logTail"] else f"Exit code {rc}"
                                script_state["error"] = tail_err
                                script_state["message"] = f"{script_filename} exited with code {rc}."
                                self.hw["lastError"] = tail_err
                        except Exception as exc:
                            script_state["state"] = "error"
                            script_state["error"] = str(exc)
                            script_state["message"] = f"Script stream error: {exc}"
                        finally:
                            with self._script_lock:
                                if self._script_proc is proc:
                                    self._script_proc = None
                            script_state["active"] = False
                            script_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                            pt_running = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
                            nd_running = self._is_native_dilution_active()
                            if not pt_running and not nd_running:
                                self.hw["busy"] = False
                            self.hw["lastActivityMono"] = time.monotonic()
                            self._push_status_now()

                    self._script_thread = threading.Thread(target=_stream_script_output, daemon=True)
                    self._script_thread.start()
                    result_data["scriptRun"] = copy.deepcopy(script_state)
                    msg = (
                        f"Launched {script_filename} on {self.robot_name}"
                        + (f" using {excel_name}" if excel_name else "")
                        + " (USB/CAN ports handed off cleanly)."
                    )
            else:
                # Safe reconnect & homing guard: never silently home on an arbitrary motion command
                if cmd in _COMMANDS_ALLOWED_WITHOUT_HOMING:
                    self._connect_hardware_only()
                else:
                    if not self.hw["connected"] or not self.hw.get("homed"):
                        raise RuntimeError(
                            "Robot is not connected & homed yet (or was released after being idle). "
                            "Make sure the deck is clear and no tip is stuck, then click 'Connect & Home' first."
                        )

                zm, gt, pt, brb = self.hw["zm"], self.hw["gt"], self.hw["pt"], self.hw["brb"]
                if cmd == "resume_checkpoint":
                    jt = str(params["job_type"])
                    cp = self._read_checkpoint_raw(jt)
                    if not cp:
                        raise RuntimeError(f"No saved checkpoint was found for {jt.replace('_', ' ')}.")
                    saved_cfg = dict(cp.get("config") or {})
                    if jt == "reaction":
                        cp_xlsx = str(cp.get("excelPath") or "").strip()
                        if not cp_xlsx:
                            raise RuntimeError("Saved reaction checkpoint is missing its Excel workbook path.")
                        saved_cfg["source_mode"] = "robot_path"
                        saved_cfg["excel_full_path"] = cp_xlsx
                        saved_cfg["create_backup_file"] = False
                        saved_cfg["rerun_completed"] = False
                        cmd = "native_reaction_start"
                        params = validate_robot_command_params(cmd, saved_cfg, deck_layout=self._get_deck_layout())
                        params["_resumed_from_checkpoint"] = True
                    elif jt == "native_dilution":
                        rp = cp.get("resumePoint")
                        if isinstance(rp, dict):
                            saved_cfg["resume_from"] = {
                                "stage_index": int(rp.get("stageIndex", rp.get("stage_index", 0))),
                                "phase": str(rp.get("phase", "solvent")),
                                "well_offset": int(rp.get("wellOffset", rp.get("well_offset", 0))),
                            }
                        cmd = "native_dilute_start"
                        params = validate_robot_command_params(cmd, saved_cfg, deck_layout=self._get_deck_layout())
                    elif jt == "plate_transfer":
                        cmd = "plate_transfer_start"
                        params = validate_robot_command_params(cmd, saved_cfg, deck_layout=self._get_deck_layout())
                        params["_resume_completed_pairs"] = list(cp.get("completedPairs") or [])
                    else:
                        raise RuntimeError(f"Unsupported checkpoint type '{jt}'.")

                if cmd == "init_hardware":
                    self._safe_home_xy(zm, gt)
                    msg = f"Connected to {self.robot_name} and homed arm to (0, 0)."
                elif cmd == "home_xy":
                    self._safe_home_xy(zm, gt)
                    msg = "Moved arm back to home (0, 0)."
                elif cmd == "recover_and_home":
                    self._emergency_stop_flag.clear()
                    if hasattr(zm, "setEmergencyStop"):
                        try:
                            zm.setEmergencyStop(0)
                        except Exception:
                            pass
                    if hasattr(gt, "kill_alarm"):
                        try:
                            gt.kill_alarm()
                        except Exception:
                            pass
                    self._safe_home_xy(zm, gt)
                    msg = "Cleared alarms, verified no tip is attached, and re-homed arm to (0, 0)."
                elif cmd == "move_idle":
                    gt.move_to_idle_position()
                    self.hw["currentPosition"] = "Park / Idle"
                    self._read_gantry_xy(gt)
                    msg = "Parked pipetter arm safely out of the way."
                elif cmd == "move_z_traverse":
                    zm.move_zeus_to_traverse_height()
                    self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                    msg = "Raised pipette head to safe travel height."
                elif cmd == "kill_alarm":
                    # Clear both Zeus E-stop latch (AW) and GRBL gantry alarm ($X)
                    if hasattr(zm, "setEmergencyStop"):
                        try:
                            zm.setEmergencyStop(0)
                        except Exception:
                            pass
                    gt.kill_alarm()
                    msg = "Cleared Zeus E-stop latch and gantry alarm lock."
                elif cmd == "pick_tip":
                    tt = str(params["tip_type"])
                    self._safe_pick_tip(zm, pt, tt, data_dir=data_dir)
                    self.hw["currentTip"] = tt
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    msg = f"Picked up a fresh {tt.replace('ul', ' µL')} tip."
                elif cmd == "discard_tip":
                    pt.discard_tip()
                    self.hw["currentTip"] = ""
                    self.hw["currentPosition"] = "Trash bin"
                    msg = "Dropped pipette tip into the waste bin."
                elif cmd == "change_tip":
                    tt = str(params["tip_type"])
                    self._safe_change_tip(zm, pt, tt, data_dir=data_dir)
                    self.hw["currentTip"] = tt
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    msg = f"Switched to a fresh {tt.replace('ul', ' µL')} tip."
                elif cmd == "check_tip_status":
                    present = bool(zm.getTipPresenceStatus())
                    result_data["tipPresent"] = present
                    msg = "Tip sensor: a tip IS attached." if present else "Tip sensor: no tip attached."
                elif cmd == "reload_tip_rack":
                    tt = str(params["tip_type"])
                    brb.load_new_tip_rack(tt)
                    self._disk_scan_cache_mono = 0.0
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    msg = f"Reset {tt.replace('ul', ' µL')} tip rack to full (96/96)."
                elif cmd == "mark_tips_used":
                    tt = str(params["tip_type"])
                    cnt = int(params["count"])
                    brb.mark_next_n_tip_as_used(tt, cnt)
                    self._disk_scan_cache_mono = 0.0
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    msg = f"Skipped {cnt} used tip(s) in {tt.replace('ul', ' µL')} rack."
                elif cmd == "move_to_container":
                    pl = int(params["plate_id"])
                    ct = int(params["container_id"])
                    c = brb.plate_list[pl].containers[ct]
                    gt.move_xy(c.xy, ensure_traverse_height=True)
                    try:
                        self.hw["currentXY"] = [round(float(c.xy[0]), 3), round(float(c.xy[1]), 3)]
                    except Exception:
                        pass
                    self.hw["currentPosition"] = f"plate{pl}, pos {ct}"
                    self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                    result_data["xy"] = self.hw.get("currentXY")
                    msg = f"Moved arm over plate{pl}, position {ct}."
                elif cmd == "move_to_plate_well":
                    pl = int(params["plate_id"])
                    well_idx = int(params["well_index"])
                    preset_id = str(params.get("preset_id", "")).strip()
                    if params.get("corner_a1") is not None and params.get("corner_top_right") is not None and params.get("corner_bottom_left") is not None:
                        tmp_preset = _normalize_plate_preset(
                            {
                                "name": "Test preview",
                                "plate_slot": pl,
                                "rows": int(params.get("rows", 8)),
                                "cols": int(params.get("cols", 12)),
                                "corner_a1": params.get("corner_a1"),
                                "corner_top_right": params.get("corner_top_right"),
                                "corner_bottom_left": params.get("corner_bottom_left"),
                                "default_z": int(params.get("default_z", 1900)),
                            }
                        )
                        xy = _compute_preset_well_xy(tmp_preset, well_idx)
                        well_lbl = _format_well_name(well_idx, tmp_preset["cols"])
                        gt.move_xy(xy, ensure_traverse_height=True)
                        self.hw["currentXY"] = [xy[0], xy[1]]
                        self.hw["currentPosition"] = f"plate{pl} {well_lbl} (test)"
                    else:
                        c, well_lbl, _r, _c, pname = self._resolve_plate_container(brb, pl, well_idx, preset_id)
                        gt.move_xy(c.xy, ensure_traverse_height=True)
                        self.hw["currentXY"] = [round(float(c.xy[0]), 3), round(float(c.xy[1]), 3)]
                        self.hw["currentPosition"] = f"plate{pl} {well_lbl} ({pname})"
                    self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                    result_data["xy"] = self.hw.get("currentXY")
                    result_data["zPosition"] = self.hw["currentZ"]
                    msg = (
                        f"Moved safely at travel height over plate{pl} well {well_lbl} "
                        f"(X={self.hw['currentXY'][0]:.2f}, Y={self.hw['currentXY'][1]:.2f} mm)."
                    )
                elif cmd == "read_xy_position":
                    xy = self._read_gantry_xy(gt)
                    z_pos = None
                    try:
                        zp = zm.getAbsoluteZPosition()
                        if isinstance(zp, (int, float)):
                            z_pos = int(zp)
                            self.hw["currentZ"] = z_pos
                    except Exception:
                        z_pos = self.hw.get("currentZ")
                    result_data["xy"] = xy
                    result_data["zPosition"] = z_pos
                    if xy is not None:
                        msg = f"Current gantry position: X={xy[0]:.2f} mm, Y={xy[1]:.2f} mm, Z={z_pos or '—'}."
                    else:
                        msg = "Move to a plate slot or Home first so the gantry coordinates are tracked."
                elif cmd == "move_to_trash":
                    gt.move_to_trash_bin()
                    self.hw["currentPosition"] = "Trash bin"
                    self._read_gantry_xy(gt)
                    msg = "Moved arm over the tip waste bin."
                elif cmd == "move_to_balance":
                    self._ensure_balance(pt)
                    self._route_out_of_instrument_zone(gt)
                    pt.move_to_balance()
                    self.hw["currentPosition"] = "Balance cuvette"
                    self._read_gantry_xy(gt)
                    msg = "Moved arm over the balance cuvette."
                elif cmd == "move_to_nanodrop":
                    if not hasattr(brb, "nanodrop_pedestal"):
                        raise RuntimeError("nanodrop_pedestal is not configured in breadboard.py.")
                    self._route_out_of_instrument_zone(gt)
                    gt.move_xy(brb.nanodrop_pedestal.xy, ensure_traverse_height=True)
                    try:
                        self.hw["currentXY"] = [
                            round(float(brb.nanodrop_pedestal.xy[0]), 3),
                            round(float(brb.nanodrop_pedestal.xy[1]), 3),
                        ]
                    except Exception:
                        pass
                    self.hw["currentPosition"] = "NanoDrop pedestal"
                    self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                    msg = "Moved pipetter arm safely over the NanoDrop pedestal."
                elif cmd == "single_transfer":
                    src_plate = int(params["src_plate"])
                    dst_plate = int(params["dst_plate"])
                    src_preset_id = str(params["src_preset_id"])
                    dst_preset_id = str(params["dst_preset_id"])
                    src_slot = int(params["src_slot"])
                    dst_slot = int(params["dst_slot"])
                    solvent = validate_solvent(params["solvent"])
                    vol_ul, _tip_setting, tip_type = resolve_and_validate_tip_and_volume(
                        params["volume_ul"], params["tip_type"]
                    )
                    src_z = int(params["src_z"])
                    dst_z = int(params["dst_z"])
                    pick_tip = bool(params["pick_tip"])
                    prewet = bool(params["prewet"])
                    mix_after = bool(params["mix_after"])
                    drop_tip = bool(params["drop_tip"])

                    src_c, src_lbl, _sr, _sc, _spn = self._resolve_plate_container(brb, src_plate, src_slot, src_preset_id)
                    dst_c, dst_lbl, _dr, _dc, _dpn = self._resolve_plate_container(brb, dst_plate, dst_slot, dst_preset_id)
                    src_c.liquid_surface_height = src_z
                    dst_c.liquid_surface_height = dst_z

                    if self._emergency_stop_flag.is_set():
                        raise RuntimeError("Aborted by Software Stop.")

                    if pick_tip:
                        cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                        if not cur_tip and not self._tip_currently_attached(zm):
                            self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                        elif cur_tip != tip_type:
                            self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                        self.hw["currentTip"] = tip_type
                    elif not (getattr(zm, "tip_on_zeus", "") or ""):
                        raise RuntimeError("No pipette tip attached. Enable 'Pick fresh tip' or pick a tip first.")
                    else:
                        attached_tip = str(getattr(zm, "tip_on_zeus", ""))
                        if attached_tip in {"50ul", "300ul", "1000ul"}:
                            resolve_and_validate_tip_and_volume(vol_ul, attached_tip)
                            tip_type = attached_tip

                    deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                    lc_idx = self._resolve_liquid_class_index(solvent, tip_type)
                    max_tip_vol = int(tip_type[:-2])
                    mix_vol_ul = min(float(vol_ul), float(max_tip_vol) * 0.8) if mix_after else 0.0

                    ev = SimpleNamespace(
                        source_container=src_c,
                        destination_container=dst_c,
                        transfer_volume=vol_ul,
                        aspirationVolume=vol_ul,
                        tip_type=tip_type,
                        solvent=solvent,
                        substance=solvent,
                        liquidClassTableIndex=lc_idx,
                        asp_containerGeometryTableIndex=getattr(src_c, "containerGeometryTableIndex", 1),
                        asp_deckGeometryTableIndex=deck_idx,
                        asp_lld=0,
                        asp_mixVolume=0,
                        asp_mixFlowRate=0,
                        asp_mixCycles=0,
                        disp_containerGeometryTableIndex=getattr(dst_c, "containerGeometryTableIndex", 0),
                        disp_deckGeometryTableIndex=deck_idx,
                        disp_lld=0,
                        searchBottomMode=0,
                        disp_mixVolume=0,
                        disp_mixCycles=0,
                    )

                    if self._emergency_stop_flag.is_set():
                        raise RuntimeError("Aborted by Software Stop.")
                    if prewet and hasattr(pt, "prewet_new_tip"):
                        pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=ev, use_calibration=False)

                    if self._emergency_stop_flag.is_set():
                        raise RuntimeError("Aborted by Software Stop.")
                    pt.transfer_liquid(transfer_event=ev, purpose="reaction", use_calibration=False)
                    zm.move_zeus_to_traverse_height()
                    if mix_after and not self._emergency_stop_flag.is_set():
                        self._mix_in_container(
                            zm,
                            pt,
                            dst_c,
                            mix_vol_ul,
                            3,
                            solvent,
                            tip_type,
                            deck_idx,
                            lc_idx,
                            fallback_surface_z=dst_z,
                        )

                    if drop_tip and not self._emergency_stop_flag.is_set():
                        pt.discard_tip()
                        self.hw["currentTip"] = ""
                        self.hw["currentPosition"] = "Trash bin"
                    else:
                        self.hw["currentPosition"] = f"plate{dst_plate}, {dst_lbl}"
                        try:
                            self.hw["currentXY"] = [round(float(dst_c.xy[0]), 3), round(float(dst_c.xy[1]), 3)]
                        except Exception:
                            pass

                    self.hw["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    msg = (
                        f"Transferred {vol_ul:g} µL of {solvent} from plate{src_plate} {src_lbl} "
                        f"→ plate{dst_plate} {dst_lbl} ({tip_type.replace('ul', ' µL')} tip"
                        f"{', tip dropped' if drop_tip else ''})."
                    )
                elif cmd == "plate_transfer_start":
                    src_plate = int(params["src_plate"])
                    dst_plate = int(params["dst_plate"])
                    src_preset_id = str(params["src_preset_id"])
                    dst_preset_id = str(params["dst_preset_id"])

                    src_preset = self._get_preset_by_id(src_preset_id)
                    dst_preset = self._get_preset_by_id(dst_preset_id)
                    if src_preset_id != "default_54":
                        if src_preset is None:
                            raise RuntimeError(f"Source plate preset '{src_preset_id}' was not found on the Robot PC.")
                        if int(src_preset.get("plateSlot", -1)) != src_plate:
                            raise RuntimeError(
                                f"Source preset '{src_preset['name']}' is calibrated for plate{src_preset['plateSlot']}, not plate{src_plate}."
                            )
                    if dst_preset_id != "default_54":
                        if dst_preset is None:
                            raise RuntimeError(f"Destination plate preset '{dst_preset_id}' was not found on the Robot PC.")
                        if int(dst_preset.get("plateSlot", -1)) != dst_plate:
                            raise RuntimeError(
                                f"Destination preset '{dst_preset['name']}' is calibrated for plate{dst_preset['plateSlot']}, not plate{dst_plate}."
                            )

                    src_rows = int(src_preset["rows"]) if src_preset else 6
                    src_cols = int(src_preset["cols"]) if src_preset else 9
                    dst_rows = int(dst_preset["rows"]) if dst_preset else 6
                    dst_cols = int(dst_preset["cols"]) if dst_preset else 9
                    src_total = src_rows * src_cols
                    dst_total = dst_rows * dst_cols
                    src_name = str(src_preset["name"]) if src_preset else "54-vial (6×9)"
                    dst_name = str(dst_preset["name"]) if dst_preset else "54-vial (6×9)"

                    pairs: List[List[int]] = []
                    for item in params["pairs"]:
                        sw, dw = int(item[0]), int(item[1])
                        if not (0 <= sw < src_total and 0 <= dw < dst_total):
                            raise RuntimeError(
                                f"Transfer pair ({sw} → {dw}) is out of range for {src_name} ({src_total} wells) → {dst_name} ({dst_total} wells)."
                            )
                        pairs.append([sw, dw])
                    if not pairs or len(pairs) > 384:
                        raise RuntimeError("Select between 1 and 384 valid well transfers.")

                    wells = [p[0] for p in pairs]
                    solvent = validate_solvent(params["solvent"])
                    vol_ul, _tip_setting, tip_type = resolve_and_validate_tip_and_volume(
                        params["volume_ul"], params["tip_type"]
                    )
                    src_z = int(params["src_z"])
                    dst_z = int(params["dst_z"])
                    change_tip_each = bool(params["change_tip_each_vial"])
                    prewet = bool(params["prewet"])
                    mix_after = bool(params["mix_after"])
                    drop_tip_at_end = bool(params["drop_tip_at_end"])

                    prior_completed_pairs: List[List[int]] = []
                    if isinstance(params.get("_resume_completed_pairs"), list):
                        for cp_item in params["_resume_completed_pairs"]:
                            if isinstance(cp_item, list) and len(cp_item) == 2:
                                prior_completed_pairs.append([int(cp_item[0]), int(cp_item[1])])
                    completed_set = {(p[0], p[1]) for p in prior_completed_pairs}
                    remaining_pairs = [p for p in pairs if (p[0], p[1]) not in completed_set]
                    if not remaining_pairs:
                        self._clear_checkpoint("plate_transfer")
                        raise RuntimeError("All wells in this saved plate transfer checkpoint are already completed.")

                    pt_cp_config = {k: v for k, v in params.items() if not k.startswith("_")}
                    self._plate_transfer_stop.clear()
                    self._plate_transfer_pause.clear()
                    job_state: Dict[str, Any] = {
                        "active": True,
                        "state": "running",
                        "pauseReason": None,
                        "waitingTipType": None,
                        "srcPlate": src_plate,
                        "dstPlate": dst_plate,
                        "srcPresetId": src_preset_id,
                        "dstPresetId": dst_preset_id,
                        "srcPresetName": src_name,
                        "dstPresetName": dst_name,
                        "srcRows": src_rows,
                        "srcCols": src_cols,
                        "dstRows": dst_rows,
                        "dstCols": dst_cols,
                        "volumeUl": vol_ul,
                        "solvent": solvent,
                        "tipType": tip_type,
                        "changeTipEachVial": change_tip_each,
                        "totalWells": len(pairs),
                        "completedWells": len(prior_completed_pairs),
                        "currentWell": remaining_pairs[0][0],
                        "currentPair": remaining_pairs[0],
                        "failedWell": None,
                        "failedPair": None,
                        "wells": wells,
                        "pairs": pairs,
                        "completedList": [p[0] for p in prior_completed_pairs],
                        "completedPairs": list(prior_completed_pairs),
                        "startedAt": datetime.now(timezone.utc).isoformat(),
                        "finishedAt": None,
                        "message": (
                            f"{'Resuming' if prior_completed_pairs else 'Starting'} transfer of {len(remaining_pairs)} well(s): "
                            f"plate{src_plate} ({src_name}) → plate{dst_plate} ({dst_name})..."
                        ),
                        "error": None,
                    }
                    self.hw["plateTransfer"] = job_state

                    def _save_pt_cp(cp_state: str, next_lbl: str = "") -> None:
                        self._save_checkpoint_atomic(
                            "plate_transfer",
                            {
                                "title": f"Plate{src_plate} → Plate{dst_plate} ({vol_ul:g} µL {solvent})",
                                "state": cp_state,
                                "completedSteps": int(job_state["completedWells"]),
                                "totalSteps": len(pairs),
                                "completedPairs": list(job_state["completedPairs"]),
                                "summary": f"{vol_ul:g} µL {solvent} • {src_name} → {dst_name}",
                                "nextStepLabel": next_lbl,
                                "config": pt_cp_config,
                            },
                        )

                    _save_pt_cp("running", _format_well_name(remaining_pairs[0][0], src_cols))

                    def _worker() -> None:
                        deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                        lc_idx = self._resolve_liquid_class_index(solvent, tip_type)
                        max_tip_vol = int(tip_type[:-2])
                        mix_vol_ul = min(float(vol_ul), float(max_tip_vol) * 0.8) if mix_after else 0.0

                        def _tip_remaining(tt: str) -> int:
                            if self.simulate:
                                return 96
                            for rk in self._read_tip_racks(data_dir):
                                if rk.get("tipType") == tt:
                                    return int(rk.get("remaining", 0))
                            return 96

                        def _wait_if_paused_or_tips_empty(need_tip: bool, next_lbl: str) -> bool:
                            """Returns False if stopped/emergency-stopped while paused, True when safe to continue."""
                            lbl_tip = tip_type.replace("ul", " µL")
                            while True:
                                if self._plate_transfer_stop.is_set() or self._emergency_stop_flag.is_set():
                                    return False
                                if self._plate_transfer_pause.is_set():
                                    try:
                                        zm.move_zeus_to_traverse_height()
                                    except Exception:
                                        pass
                                    job_state["state"] = "paused"
                                    if not job_state.get("pauseReason"):
                                        job_state["pauseReason"] = "user"
                                    _save_pt_cp("paused", next_lbl)
                                    while self._plate_transfer_pause.is_set():
                                        if self._plate_transfer_stop.is_set() or self._emergency_stop_flag.is_set():
                                            return False
                                        self.hw["lastActivityMono"] = time.monotonic()
                                        time.sleep(0.15)
                                    job_state["state"] = "running"
                                    job_state["pauseReason"] = None
                                    job_state["waitingTipType"] = None
                                    _save_pt_cp("running", next_lbl)
                                    continue
                                if need_tip and _tip_remaining(tip_type) <= 0:
                                    try:
                                        zm.move_zeus_to_traverse_height()
                                    except Exception:
                                        pass
                                    self._plate_transfer_pause.set()
                                    job_state["state"] = "paused"
                                    job_state["pauseReason"] = "tip_rack_empty"
                                    job_state["waitingTipType"] = tip_type
                                    job_state["message"] = (
                                        f"Paused safely — {lbl_tip} tip rack is empty "
                                        f"({job_state['completedWells']} of {len(pairs)} wells done). "
                                        f"Refill the {lbl_tip} rack and click 'Refill & Resume'."
                                    )
                                    _save_pt_cp("paused", next_lbl)
                                    self._push_micro_step(f"Paused — waiting for {lbl_tip} tip rack refill", force=True)
                                    continue
                                return True

                        try:
                            if not change_tip_each:
                                first_code = _format_well_name(remaining_pairs[0][0], src_cols)
                                cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                                need_init_tip = (not cur_tip and not self._tip_currently_attached(zm)) or (cur_tip != tip_type)
                                if not _wait_if_paused_or_tips_empty(need_init_tip, first_code):
                                    job_state["state"] = "stopped"
                                    job_state["pauseReason"] = None
                                    job_state["waitingTipType"] = None
                                    job_state["message"] = "Stopped before first well."
                                    _save_pt_cp("stopped")
                                    return
                                cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                                if not cur_tip and not self._tip_currently_attached(zm):
                                    self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                                elif cur_tip != tip_type:
                                    self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                                self.hw["currentTip"] = tip_type

                            for idx_i, pair in enumerate(remaining_pairs):
                                src_w, dst_w = pair[0], pair[1]
                                src_code = _format_well_name(src_w, src_cols)
                                dst_code = _format_well_name(dst_w, dst_cols)

                                if not _wait_if_paused_or_tips_empty(change_tip_each, src_code):
                                    job_state["state"] = "stopped"
                                    job_state["pauseReason"] = None
                                    job_state["waitingTipType"] = None
                                    job_state["message"] = (
                                        f"Stopped after {job_state['completedWells']} of {len(pairs)} wells."
                                    )
                                    _save_pt_cp("stopped", src_code)
                                    break

                                job_state["currentWell"] = src_w
                                job_state["currentPair"] = [src_w, dst_w]
                                job_state["message"] = (
                                    f"Transferring {src_code} → {dst_code} ({job_state['completedWells'] + 1} of {len(pairs)}) — "
                                    f"plate{src_plate} → plate{dst_plate}"
                                )
                                self.hw["lastActivityMono"] = time.monotonic()

                                if change_tip_each:
                                    self._push_micro_step(f"Picking {tip_type.replace('ul', ' µL')} tip ({job_state['completedWells'] + 1}/{len(pairs)})")
                                    if self._tip_currently_attached(zm):
                                        self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                                    else:
                                        self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                                    self.hw["currentTip"] = tip_type

                                if self._emergency_stop_flag.is_set():
                                    job_state["state"] = "stopped"
                                    job_state["message"] = (
                                        f"Halted by Software Stop at {src_code} → {dst_code}."
                                    )
                                    _save_pt_cp("stopped", src_code)
                                    break

                                src_c, _sl, _sr2, _sc2, _sn2 = self._resolve_plate_container(
                                    brb, src_plate, src_w, src_preset_id
                                )
                                dst_c, _dl, _dr2, _dc2, _dn2 = self._resolve_plate_container(
                                    brb, dst_plate, dst_w, dst_preset_id
                                )
                                src_c.liquid_surface_height = src_z
                                dst_c.liquid_surface_height = dst_z
                                src_xy = self._extract_xy_pair(src_c)
                                dst_xy = self._extract_xy_pair(dst_c)
                                self._push_micro_step(
                                    f"Aspirating {vol_ul:g} µL at plate{src_plate} {src_code} → plate{dst_plate} {dst_code}",
                                    xy=src_xy,
                                )

                                ev = SimpleNamespace(
                                    source_container=src_c,
                                    destination_container=dst_c,
                                    transfer_volume=vol_ul,
                                    aspirationVolume=vol_ul,
                                    tip_type=tip_type,
                                    solvent=solvent,
                                    substance=solvent,
                                    liquidClassTableIndex=lc_idx,
                                    asp_containerGeometryTableIndex=getattr(src_c, "containerGeometryTableIndex", 0),
                                    asp_deckGeometryTableIndex=deck_idx,
                                    asp_lld=0,
                                    asp_mixVolume=0,
                                    asp_mixFlowRate=0,
                                    asp_mixCycles=0,
                                    disp_containerGeometryTableIndex=getattr(dst_c, "containerGeometryTableIndex", 0),
                                    disp_deckGeometryTableIndex=deck_idx,
                                    disp_lld=0,
                                    searchBottomMode=0,
                                    disp_mixVolume=0,
                                    disp_mixCycles=0,
                                )

                                if prewet and hasattr(pt, "prewet_new_tip") and (change_tip_each or idx_i == 0):
                                    pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=ev, use_calibration=False)

                                if self._emergency_stop_flag.is_set():
                                    job_state["state"] = "stopped"
                                    job_state["message"] = f"Halted by Software Stop at {src_code} → {dst_code}."
                                    _save_pt_cp("stopped", src_code)
                                    break

                                pt.transfer_liquid(transfer_event=ev, purpose="reaction", use_calibration=False)
                                zm.move_zeus_to_traverse_height()
                                if mix_after and not self._emergency_stop_flag.is_set() and not self._plate_transfer_stop.is_set():
                                    self._mix_in_container(
                                        zm,
                                        pt,
                                        dst_c,
                                        mix_vol_ul,
                                        3,
                                        solvent,
                                        tip_type,
                                        deck_idx,
                                        lc_idx,
                                        fallback_surface_z=dst_z,
                                    )

                                job_state["completedList"].append(src_w)
                                job_state["completedPairs"].append([src_w, dst_w])
                                job_state["completedWells"] = len(job_state["completedPairs"])
                                next_code = (
                                    _format_well_name(remaining_pairs[idx_i + 1][0], src_cols)
                                    if idx_i + 1 < len(remaining_pairs)
                                    else ""
                                )
                                _save_pt_cp("running", next_code)
                                self._push_micro_step(
                                    f"Dispensed plate{dst_plate} {dst_code} ({job_state['completedWells']}/{len(pairs)})",
                                    xy=dst_xy,
                                    z=int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880)),
                                )

                            else:
                                job_state["state"] = "completed"
                                job_state["currentWell"] = None
                                job_state["currentPair"] = None
                                job_state["message"] = (
                                    f"Completed all {len(pairs)} wells ({vol_ul:g} µL {solvent}, "
                                    f"plate{src_plate} {src_name} → plate{dst_plate} {dst_name})."
                                )
                                self._clear_checkpoint("plate_transfer")

                            if drop_tip_at_end and not self._emergency_stop_flag.is_set() and (getattr(zm, "tip_on_zeus", "") or ""):
                                self._push_micro_step("Dropping tip in waste bin", force=True)
                                pt.discard_tip()
                                self.hw["currentTip"] = ""
                                self.hw["currentPosition"] = "Trash bin"
                        except Exception as exc:
                            try:
                                if not self._emergency_stop_flag.is_set():
                                    zm.move_zeus_to_traverse_height()
                            except Exception:
                                pass
                            job_state["state"] = "error"
                            job_state["failedWell"] = job_state.get("currentWell")
                            job_state["failedPair"] = job_state.get("currentPair")
                            job_state["error"] = str(exc)
                            job_state["message"] = (
                                f"Stopped with error at well #{job_state.get('currentWell')}: {exc}"
                            )
                            self.hw["lastError"] = str(exc)
                            _save_pt_cp("error", f"well #{job_state.get('currentWell')}")
                        finally:
                            job_state["active"] = False
                            job_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                            self.hw["busy"] = False
                            self.hw["lastActivityMono"] = time.monotonic()
                            self._push_status_now()

                    self._plate_transfer_thread = threading.Thread(target=_worker, daemon=True)
                    self._plate_transfer_thread.start()
                    result_data["plateTransfer"] = copy.deepcopy(job_state)
                    msg = (
                        f"Started plate-to-plate transfer: {len(pairs)} well(s), {vol_ul:g} µL of {solvent} "
                        f"from plate{src_plate} ({src_name}) → plate{dst_plate} ({dst_name})."
                    )
                elif cmd == "native_dilute_start":
                    wells: List[int] = [int(w) for w in params["wells"]]
                    stages_cfg: List[Dict[str, Any]] = list(params["stages"])
                    crude_ul = float(params["crude_volume_ul"])
                    drop_tip_at_end = bool(params.get("drop_tip_at_end", True))
                    resume_from = params.get("resume_from") if isinstance(params.get("resume_from"), dict) else None
                    log_excel_path = str(params.get("log_excel_path", "") or "").strip()

                    # Pre-validate presets & well bounds for every stage before starting
                    for s_i, st in enumerate(stages_cfg):
                        sp, dp = int(st["src_plate"]), int(st["dst_plate"])
                        spid, dpid = str(st["src_preset_id"]), str(st["dst_preset_id"])
                        sp_obj = self._get_preset_by_id(spid)
                        dp_obj = self._get_preset_by_id(dpid)
                        if spid != "default_54":
                            if sp_obj is None:
                                raise RuntimeError(f"Stage {s_i + 1}: Source preset '{spid}' was not found on the Robot PC.")
                            if int(sp_obj.get("plateSlot", -1)) != sp:
                                raise RuntimeError(f"Stage {s_i + 1}: Source preset is calibrated for plate{sp_obj.get('plateSlot')}, not plate{sp}.")
                        if dpid != "default_54":
                            if dp_obj is None:
                                raise RuntimeError(f"Stage {s_i + 1}: Destination preset '{dpid}' was not found on the Robot PC.")
                            if int(dp_obj.get("plateSlot", -1)) != dp:
                                raise RuntimeError(f"Stage {s_i + 1}: Destination preset is calibrated for plate{dp_obj.get('plateSlot')}, not plate{dp}.")
                        s_max = (int(sp_obj["rows"]) * int(sp_obj["cols"])) if sp_obj else 54
                        d_max = (int(dp_obj["rows"]) * int(dp_obj["cols"])) if dp_obj else 54
                        for w in wells:
                            if w >= s_max or w >= d_max:
                                raise RuntimeError(
                                    f"Stage {s_i + 1}: Well #{w} is out of range for plate{sp} ({s_max} wells) → plate{dp} ({d_max} wells)."
                                )

                    # Compute planned cumulative factors & total operations across stages
                    plate_vol_plan: Dict[int, float] = {0: crude_ul, 1: 0.0, 2: 0.0}
                    if stages_cfg[0]["src_plate"] != 0:
                        plate_vol_plan = {0: 0.0, 1: 0.0, 2: 0.0}
                        plate_vol_plan[int(stages_cfg[0]["src_plate"])] = crude_ul
                    plate_fac_plan: Dict[int, float] = {0: 1.0, 1: 1.0, 2: 1.0}
                    stages_progress: List[Dict[str, Any]] = []
                    total_ops = 0

                    for s_i, st in enumerate(stages_cfg):
                        sp = int(st["src_plate"])
                        dp = int(st["dst_plate"])
                        aliq = float(st["aliquot_ul"])
                        solv_v = float(st["solvent_ul"])
                        pre_v = float(st["pre_dilute_source_ul"])
                        src_before = plate_vol_plan.get(sp, 0.0)
                        src_after_pre = src_before + pre_v
                        pre_fac = (src_after_pre / src_before) if (pre_v > 0 and src_before > 0) else 1.0
                        xfer_fac = ((aliq + solv_v) / aliq) if aliq > 0 else 1.0
                        stage_fac = round(pre_fac * xfer_fac, 3)
                        parent_fac = plate_fac_plan.get(sp, 1.0) * pre_fac
                        cum_fac = round(parent_fac * xfer_fac, 3)
                        plate_vol_plan[sp] = max(0.0, src_after_pre - aliq)
                        plate_fac_plan[sp] = parent_fac
                        plate_vol_plan[dp] = aliq + solv_v
                        plate_fac_plan[dp] = cum_fac
                        if pre_v >= 0.5:
                            total_ops += len(wells)
                        if solv_v >= 0.5:
                            total_ops += len(wells)
                        if aliq >= 0.5:
                            total_ops += len(wells)
                        stages_progress.append(
                            {
                                "index": s_i,
                                "label": str(st["label"]),
                                "srcPlate": sp,
                                "dstPlate": dp,
                                "solvent": str(st["solvent"]),
                                "aliquotUl": aliq,
                                "solventUl": solv_v,
                                "preDiluteSourceUl": pre_v,
                                "stageFactor": stage_fac,
                                "cumulativeFactor": cum_fac,
                                "state": "pending",
                                "completedWells": 0,
                                "totalWells": len(wells),
                                "phase": "pre_dilute" if pre_v >= 0.5 else ("solvent" if st["dispense_order"] == "solvent_first" else "transfer"),
                            }
                        )

                    self._native_dilution_stop.clear()
                    self._native_dilution_pause.clear()

                    nd_state: Dict[str, Any] = {
                        "active": True,
                        "state": "running",
                        "totalStages": len(stages_cfg),
                        "currentStageIndex": 0,
                        "currentPhase": stages_progress[0]["phase"],
                        "currentWell": wells[0],
                        "failedWell": None,
                        "failedStageIndex": None,
                        "wells": wells,
                        "totalOps": max(1, total_ops),
                        "completedOps": 0,
                        "stages": stages_progress,
                        "wellStatuses": {w: "pending" for w in wells},
                        "resumePoint": None,
                        "logTail": [
                            f"[Native Diluter] Starting {len(stages_cfg)}-stage dilution across {len(wells)} well(s)"
                            + (f" (resuming from Stage {resume_from['stage_index'] + 1} {resume_from['phase']} well offset #{resume_from['well_offset']})" if resume_from else "")
                        ],
                        "excelLogPath": log_excel_path or None,
                        "startedAt": datetime.now(timezone.utc).isoformat(),
                        "finishedAt": None,
                        "message": f"Starting {len(stages_cfg)}-stage native dilution ({len(wells)} wells)...",
                        "error": None,
                    }
                    self.hw["nativeDilution"] = nd_state
                    nd_cp_config = {k: v for k, v in params.items() if not k.startswith("_") and k != "resume_from"}

                    def _save_nd_cp(cp_state: str, rp_dict: Optional[Dict[str, Any]] = None, next_lbl: str = "") -> None:
                        self._save_checkpoint_atomic(
                            "native_dilution",
                            {
                                "title": f"Native {len(stages_cfg)}-Stage Dilution ({len(wells)} wells)",
                                "state": cp_state,
                                "completedSteps": int(nd_state.get("completedOps", 0)),
                                "totalSteps": int(nd_state.get("totalOps", 1)),
                                "resumePoint": rp_dict or nd_state.get("resumePoint"),
                                "summary": f"{len(stages_cfg)} stage(s) • {len(wells)} well(s) • final {stages_progress[-1]['cumulativeFactor']:g}×",
                                "nextStepLabel": next_lbl,
                                "config": nd_cp_config,
                            },
                        )

                    _save_nd_cp(
                        "running",
                        {
                            "stageIndex": int(resume_from["stage_index"]) if resume_from else 0,
                            "phase": str(resume_from["phase"]) if resume_from else "solvent",
                            "wellOffset": int(resume_from["well_offset"]) if resume_from else 0,
                        },
                    )

                    def _nd_log(line: str) -> None:
                        tail = nd_state.get("logTail")
                        if isinstance(tail, list):
                            tail.append(line)
                            if len(tail) > 160:
                                del tail[:-160]

                    def _wait_if_paused(stage_i: int, phase_name: str, well_off: int) -> bool:
                        """Returns False if stop/emergency stop was triggered while paused or running."""
                        while self._native_dilution_pause.is_set():
                            if self._native_dilution_stop.is_set() or self._emergency_stop_flag.is_set():
                                nd_state["resumePoint"] = {"stageIndex": stage_i, "phase": phase_name, "wellOffset": well_off}
                                return False
                            nd_state["state"] = "paused"
                            nd_state["stages"][stage_i]["state"] = "paused"
                            nd_state["resumePoint"] = {"stageIndex": stage_i, "phase": phase_name, "wellOffset": well_off}
                            time.sleep(0.15)
                        if self._native_dilution_stop.is_set() or self._emergency_stop_flag.is_set():
                            nd_state["resumePoint"] = {"stageIndex": stage_i, "phase": phase_name, "wellOffset": well_off}
                            return False
                        nd_state["state"] = "running"
                        nd_state["stages"][stage_i]["state"] = "running"
                        return True

                    def _ensure_tip(tip_type: str, force_new: bool = False) -> None:
                        cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                        attached = self._tip_currently_attached(zm)
                        if force_new:
                            if attached:
                                self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                            else:
                                self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                        else:
                            if not attached:
                                self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                            elif cur_tip != tip_type:
                                self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                        self.hw["currentTip"] = tip_type

                    def _do_pass(
                        src_c: Any,
                        dst_c: Any,
                        pass_vol: float,
                        solv_name: str,
                        src_z: int,
                        dst_z: int,
                        prewet_flag: bool,
                        mix_cycles_cnt: int,
                        max_mix_vol_ul: float,
                        dst_liquid_vol_ul: Optional[float] = None,
                    ) -> str:
                        _v, _ts, tip_type = resolve_and_validate_tip_and_volume(pass_vol, "auto")
                        deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                        lc_idx = self._resolve_liquid_class_index(solv_name, tip_type)
                        src_c.liquid_surface_height = int(src_z)
                        dst_c.liquid_surface_height = int(dst_z)
                        ev = SimpleNamespace(
                            source_container=src_c,
                            destination_container=dst_c,
                            transfer_volume=pass_vol,
                            aspirationVolume=pass_vol,
                            tip_type=tip_type,
                            solvent=solv_name,
                            substance=solv_name,
                            liquidClassTableIndex=lc_idx,
                            asp_containerGeometryTableIndex=getattr(src_c, "containerGeometryTableIndex", 1),
                            asp_deckGeometryTableIndex=deck_idx,
                            asp_lld=0,
                            asp_mixVolume=0,
                            asp_mixFlowRate=0,
                            asp_mixCycles=0,
                            disp_containerGeometryTableIndex=getattr(dst_c, "containerGeometryTableIndex", 0),
                            disp_deckGeometryTableIndex=deck_idx,
                            disp_lld=0,
                            searchBottomMode=0,
                            disp_mixVolume=0,
                            disp_mixCycles=0,
                        )
                        if prewet_flag and hasattr(pt, "prewet_new_tip"):
                            pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=ev, use_calibration=False)
                        pt.transfer_liquid(transfer_event=ev, purpose="reaction", use_calibration=False)
                        zm.move_zeus_to_traverse_height()
                        if mix_cycles_cnt > 0 and not self._emergency_stop_flag.is_set():
                            self._mix_in_container(
                                zm,
                                pt,
                                dst_c,
                                max_mix_vol_ul,
                                mix_cycles_cnt,
                                solv_name,
                                tip_type,
                                deck_idx,
                                lc_idx,
                                liquid_vol_ul=dst_liquid_vol_ul,
                                fallback_surface_z=dst_z,
                            )
                        return tip_type

                    def _native_dilution_worker() -> None:
                        def _stage_solvent_sources(st_dict: Dict[str, Any]) -> List[Tuple[str, int, int, float]]:
                            raw_list = st_dict.get("solvent_sources")
                            if isinstance(raw_list, list) and len(raw_list) > 0:
                                return [
                                    (
                                        str(entry.get("source_kind", st_dict.get("source_kind", "jar"))),
                                        int(entry.get("source_plate", st_dict.get("source_plate", 6))),
                                        int(entry.get("source_pos", st_dict.get("source_pos", 0))),
                                        float(entry.get("source_fill_ml", st_dict.get("source_fill_ml", 80.0))),
                                    )
                                    for entry in raw_list
                                ]
                            return [
                                (
                                    str(st_dict["source_kind"]),
                                    int(st_dict["source_plate"]),
                                    int(st_dict["source_pos"]),
                                    float(st_dict["source_fill_ml"]),
                                )
                            ]

                        # Live tracked volumes (µL) for every solvent container and every plate vial
                        source_vols_ul: Dict[Tuple[int, int], float] = {}
                        for st in stages_cfg:
                            for _k, p_i, pos_i, f_ml in _stage_solvent_sources(st):
                                key = (p_i, pos_i)
                                if key not in source_vols_ul:
                                    source_vols_ul[key] = f_ml * 1000.0

                        def _pick_solvent_source(
                            stage_sources: List[Tuple[str, int, int, float]],
                            needed_ul: float,
                        ) -> Tuple[str, int, int]:
                            best_entry = stage_sources[-1]
                            best_rem = -1.0
                            for s_k, p_i, pos_i, _f_ml in stage_sources:
                                rem_ul = source_vols_ul.get((p_i, pos_i), 0.0)
                                dead_ul = 2000.0 if s_k == "bottle" else 7427.0
                                if rem_ul >= needed_ul + dead_ul - 1e-6:
                                    return (s_k, p_i, pos_i)
                                if rem_ul > best_rem:
                                    best_rem = rem_ul
                                    best_entry = (s_k, p_i, pos_i, _f_ml)
                            return (best_entry[0], best_entry[1], best_entry[2])

                        def _deduct_solvent_passes(
                            stage_sources: List[Tuple[str, int, int, float]],
                            vol_ul: float,
                        ) -> None:
                            for pass_v in self._split_volume_passes(vol_ul, 1000.0):
                                _k, p_i, pos_i = _pick_solvent_source(stage_sources, pass_v)
                                source_vols_ul[(p_i, pos_i)] = max(0.0, source_vols_ul.get((p_i, pos_i), 0.0) - pass_v)

                        vial_vols_ul: Dict[Tuple[int, int], float] = {}
                        init_src_plate = int(stages_cfg[0]["src_plate"])
                        for w in wells:
                            vial_vols_ul[(init_src_plate, w)] = crude_ul

                        completed_log_rows: List[Dict[str, Any]] = []
                        halted = False
                        resume_stage = int(resume_from["stage_index"]) if resume_from else 0
                        resume_phase = str(resume_from["phase"]) if resume_from else ""
                        resume_offset = int(resume_from["well_offset"]) if resume_from else 0

                        try:
                            for s_i, st in enumerate(stages_cfg):
                                st_prog = nd_state["stages"][s_i]
                                stage_sources = _stage_solvent_sources(st)
                                sp = int(st["src_plate"])
                                dp = int(st["dst_plate"])
                                spid = str(st["src_preset_id"])
                                dpid = str(st["dst_preset_id"])
                                solv = str(st["solvent"])
                                sample_solv = str(st["sample_solvent"])
                                aliq = float(st["aliquot_ul"])
                                solv_v = float(st["solvent_ul"])
                                pre_v = float(st["pre_dilute_source_ul"])
                                order = str(st["dispense_order"])
                                prewet = bool(st["prewet"])
                                mix_after = bool(st["mix_after"])
                                mix_cycles = int(st["mix_cycles"]) if mix_after else 0
                                fresh_tip = bool(st["fresh_tip_per_vial"])

                                # Build phase execution order for this stage
                                phases: List[str] = []
                                if pre_v >= 0.5:
                                    phases.append("pre_dilute")
                                if order == "solvent_first":
                                    if solv_v >= 0.5:
                                        phases.append("solvent")
                                    if aliq >= 0.5:
                                        phases.append("transfer")
                                else:
                                    if aliq >= 0.5:
                                        phases.append("transfer")
                                    if solv_v >= 0.5:
                                        phases.append("solvent")

                                # Fast-forward skipped stages on resume (and update tracked volumes accurately)
                                if resume_from and s_i < resume_stage:
                                    st_prog["state"] = "completed"
                                    st_prog["completedWells"] = len(wells)
                                    st_prog["phase"] = "done"
                                    nd_state["completedOps"] += len(phases) * len(wells)
                                    for w in wells:
                                        if pre_v >= 0.5:
                                            _deduct_solvent_passes(stage_sources, pre_v)
                                        if solv_v >= 0.5:
                                            _deduct_solvent_passes(stage_sources, solv_v)
                                        vial_vols_ul[(sp, w)] = max(0.0, vial_vols_ul.get((sp, w), 0.0) + pre_v - aliq)
                                        vial_vols_ul[(dp, w)] = aliq + solv_v
                                    continue

                                nd_state["currentStageIndex"] = s_i
                                nd_state["wellStatuses"] = {w: "pending" for w in wells}
                                st_prog["state"] = "running"
                                _nd_log(
                                    f"[Stage {s_i + 1}/{len(stages_cfg)}] {st['label']}: plate{sp} → plate{dp} "
                                    f"({st_prog['stageFactor']:g}×, cum {st_prog['cumulativeFactor']:g}×, {solv})"
                                )

                                active_solvent_tip_loaded = False
                                last_used_source_key: Optional[Tuple[int, int]] = None

                                for p_idx, phase_name in enumerate(phases):
                                    # Check resume skip inside resumed stage
                                    start_offset = 0
                                    if resume_from and s_i == resume_stage:
                                        resume_p_idx = phases.index(resume_phase) if resume_phase in phases else 0
                                        if p_idx < resume_p_idx:
                                            nd_state["completedOps"] += len(wells)
                                            for w in wells:
                                                if phase_name == "pre_dilute":
                                                    _deduct_solvent_passes(stage_sources, pre_v)
                                                    vial_vols_ul[(sp, w)] = vial_vols_ul.get((sp, w), 0.0) + pre_v
                                                elif phase_name == "solvent":
                                                    _deduct_solvent_passes(stage_sources, solv_v)
                                                    vial_vols_ul[(dp, w)] = vial_vols_ul.get((dp, w), 0.0) + solv_v
                                                elif phase_name == "transfer":
                                                    vial_vols_ul[(sp, w)] = max(0.0, vial_vols_ul.get((sp, w), 0.0) - aliq)
                                                    vial_vols_ul[(dp, w)] = vial_vols_ul.get((dp, w), 0.0) + aliq
                                            continue
                                        if p_idx == resume_p_idx:
                                            start_offset = resume_offset
                                            nd_state["completedOps"] += start_offset
                                            for w_prev in wells[:start_offset]:
                                                nd_state["wellStatuses"][w_prev] = "done" if p_idx == len(phases) - 1 else phase_name
                                                if phase_name == "pre_dilute":
                                                    _deduct_solvent_passes(stage_sources, pre_v)
                                                    vial_vols_ul[(sp, w_prev)] = vial_vols_ul.get((sp, w_prev), 0.0) + pre_v
                                                elif phase_name == "solvent":
                                                    _deduct_solvent_passes(stage_sources, solv_v)
                                                    vial_vols_ul[(dp, w_prev)] = vial_vols_ul.get((dp, w_prev), 0.0) + solv_v
                                                elif phase_name == "transfer":
                                                    vial_vols_ul[(sp, w_prev)] = max(0.0, vial_vols_ul.get((sp, w_prev), 0.0) - aliq)
                                                    vial_vols_ul[(dp, w_prev)] = vial_vols_ul.get((dp, w_prev), 0.0) + aliq

                                    nd_state["currentPhase"] = phase_name
                                    st_prog["phase"] = phase_name

                                    if phase_name in {"pre_dilute", "solvent"}:
                                        vol_target = pre_v if phase_name == "pre_dilute" else solv_v
                                        dst_plate_for_phase = sp if phase_name == "pre_dilute" else dp
                                        dst_preset_for_phase = spid if phase_name == "pre_dilute" else dpid
                                        passes = self._split_volume_passes(vol_target, 1000.0)
                                        if not passes:
                                            continue
                                        _v, _ts, tip_for_solv = resolve_and_validate_tip_and_volume(max(passes), "auto")
                                        sources_summary = ", ".join(
                                            f"{s_k} plate{p_i}[{pos_i}]" for s_k, p_i, pos_i, _ in stage_sources
                                        )
                                        _nd_log(
                                            f"  → {phase_name}: dispensing {vol_target:g} µL {solv} "
                                            f"({'×'.join(str(p) for p in passes)} µL) into plate{dst_plate_for_phase} "
                                            f"from {sources_summary} (1 shared {tip_for_solv} tip)"
                                        )
                                        if not _wait_if_paused(s_i, phase_name, start_offset):
                                            halted = True
                                            break
                                        if not active_solvent_tip_loaded or (getattr(zm, "tip_on_zeus", "") or "") != tip_for_solv:
                                            _ensure_tip(tip_for_solv, force_new=False)
                                            active_solvent_tip_loaded = True

                                        for w_off in range(start_offset, len(wells)):
                                            w = wells[w_off]
                                            if not _wait_if_paused(s_i, phase_name, w_off):
                                                halted = True
                                                break
                                            nd_state["currentWell"] = w
                                            nd_state["wellStatuses"][w] = "solvent"
                                            dst_c, dst_lbl, _dr, _dc, _dn = self._resolve_plate_container(
                                                brb, dst_plate_for_phase, w, dst_preset_for_phase
                                            )
                                            nd_state["message"] = (
                                                f"Stage {s_i + 1}/{len(stages_cfg)} ({phase_name}): {vol_target:g} µL {solv} → "
                                                f"plate{dst_plate_for_phase} {dst_lbl} ({w_off + 1}/{len(wells)})"
                                            )
                                            self.hw["lastActivityMono"] = time.monotonic()

                                            for p_k, pass_vol in enumerate(passes):
                                                if self._emergency_stop_flag.is_set():
                                                    halted = True
                                                    nd_state["resumePoint"] = {"stageIndex": s_i, "phase": phase_name, "wellOffset": w_off}
                                                    break
                                                active_kind, active_p, active_pos = _pick_solvent_source(stage_sources, pass_vol)
                                                active_key = (active_p, active_pos)
                                                cur_jar_ul = source_vols_ul.get(active_key, 0.0)
                                                if last_used_source_key is not None and active_key != last_used_source_key:
                                                    _nd_log(
                                                        f"  ↳ Switching solvent source to {active_kind} plate{active_p}[{active_pos}] "
                                                        f"({cur_jar_ul / 1000.0:.1f} mL remaining)"
                                                    )
                                                last_used_source_key = active_key
                                                src_jar_c = brb.plate_list[active_p].containers[active_pos]
                                                cur_vial_ul = vial_vols_ul.get((dst_plate_for_phase, w), 0.0)
                                                src_z = self._calc_surface_z(active_kind, cur_jar_ul, container=src_jar_c)
                                                # Dispense cleanly slightly above liquid surface when adding solvent to empty/filled vials
                                                dst_z = max(880, self._calc_surface_z("vial", cur_vial_ul + pass_vol, container=dst_c) - 20)
                                                _do_pass(
                                                    src_jar_c,
                                                    dst_c,
                                                    pass_vol,
                                                    solv,
                                                    src_z,
                                                    dst_z,
                                                    prewet_flag=(prewet and w_off == start_offset and p_k == 0),
                                                    mix_cycles_cnt=0,
                                                    max_mix_vol_ul=0.0,
                                                )
                                                source_vols_ul[active_key] = max(0.0, cur_jar_ul - pass_vol)
                                                vial_vols_ul[(dst_plate_for_phase, w)] = cur_vial_ul + pass_vol
                                            if halted:
                                                break

                                            nd_state["completedOps"] += 1
                                            if p_idx == len(phases) - 1:
                                                nd_state["wellStatuses"][w] = "done"
                                                st_prog["completedWells"] = w_off + 1
                                            next_rp = (
                                                {"stageIndex": s_i, "phase": phase_name, "wellOffset": w_off + 1}
                                                if (w_off + 1) < len(wells)
                                                else (
                                                    {"stageIndex": s_i, "phase": phases[p_idx + 1], "wellOffset": 0}
                                                    if (p_idx + 1) < len(phases)
                                                    else {"stageIndex": s_i + 1, "phase": "solvent", "wellOffset": 0}
                                                )
                                            )
                                            _save_nd_cp("running", next_rp, f"Stage {s_i + 1} {phase_name} well #{w_off + 2}")
                                            self._push_micro_step(
                                                f"Solvent → plate{dst_plate_for_phase} {dst_lbl} ({w_off + 1}/{len(wells)})",
                                                xy=self._extract_xy_pair(dst_c),
                                                z=int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880)),
                                            )

                                        if halted:
                                            break

                                    elif phase_name == "transfer":
                                        passes = self._split_volume_passes(aliq, 1000.0)
                                        if not passes:
                                            continue
                                        _v, _ts, tip_for_sample = resolve_and_validate_tip_and_volume(max(passes), "auto")
                                        _nd_log(
                                            f"  → sample transfer: {aliq:g} µL plate{sp} → plate{dp} "
                                            f"({tip_for_sample}, {'fresh tip/vial' if fresh_tip else 'shared tip'}"
                                            + (f", mix {mix_cycles}×" if mix_cycles > 0 else "")
                                            + ")"
                                        )
                                        active_solvent_tip_loaded = False
                                        if not fresh_tip:
                                            if not _wait_if_paused(s_i, phase_name, start_offset):
                                                halted = True
                                                break
                                            _ensure_tip(tip_for_sample, force_new=True)

                                        for w_off in range(start_offset, len(wells)):
                                            w = wells[w_off]
                                            if not _wait_if_paused(s_i, phase_name, w_off):
                                                halted = True
                                                break
                                            nd_state["currentWell"] = w
                                            nd_state["wellStatuses"][w] = "transfer"
                                            src_c, src_lbl, _sr, _sc, _sn = self._resolve_plate_container(brb, sp, w, spid)
                                            dst_c, dst_lbl, _dr, _dc, _dn = self._resolve_plate_container(brb, dp, w, dpid)
                                            nd_state["message"] = (
                                                f"Stage {s_i + 1}/{len(stages_cfg)} (sample): {aliq:g} µL "
                                                f"plate{sp} {src_lbl} → plate{dp} {dst_lbl} ({w_off + 1}/{len(wells)})"
                                            )
                                            self.hw["lastActivityMono"] = time.monotonic()

                                            if fresh_tip:
                                                _ensure_tip(tip_for_sample, force_new=True)

                                            for p_k, pass_vol in enumerate(passes):
                                                if self._emergency_stop_flag.is_set():
                                                    halted = True
                                                    nd_state["resumePoint"] = {"stageIndex": s_i, "phase": phase_name, "wellOffset": w_off}
                                                    break
                                                cur_src_ul = vial_vols_ul.get((sp, w), crude_ul)
                                                cur_dst_ul = vial_vols_ul.get((dp, w), 0.0)
                                                src_z = self._calc_surface_z("vial", cur_src_ul, container=src_c)
                                                dst_z = self._calc_surface_z("vial", cur_dst_ul + pass_vol, container=dst_c)
                                                is_last_pass = p_k == len(passes) - 1
                                                final_dst_ul = cur_dst_ul + pass_vol
                                                mix_here = mix_cycles if (is_last_pass and mix_cycles > 0 and final_dst_ul >= 40.0) else 0
                                                max_mix_ul = min(final_dst_ul * 0.65, 600.0) if mix_here > 0 else 0.0
                                                _do_pass(
                                                    src_c,
                                                    dst_c,
                                                    pass_vol,
                                                    sample_solv,
                                                    src_z,
                                                    dst_z,
                                                    prewet_flag=(prewet and p_k == 0 and (fresh_tip or w_off == start_offset)),
                                                    mix_cycles_cnt=mix_here,
                                                    max_mix_vol_ul=max_mix_ul,
                                                    dst_liquid_vol_ul=final_dst_ul,
                                                )
                                                vial_vols_ul[(sp, w)] = max(0.0, cur_src_ul - pass_vol)
                                                vial_vols_ul[(dp, w)] = final_dst_ul
                                            if halted:
                                                break

                                            nd_state["completedOps"] += 1
                                            if p_idx == len(phases) - 1:
                                                nd_state["wellStatuses"][w] = "done"
                                                st_prog["completedWells"] = w_off + 1
                                            next_rp_t = (
                                                {"stageIndex": s_i, "phase": phase_name, "wellOffset": w_off + 1}
                                                if (w_off + 1) < len(wells)
                                                else (
                                                    {"stageIndex": s_i, "phase": phases[p_idx + 1], "wellOffset": 0}
                                                    if (p_idx + 1) < len(phases)
                                                    else {"stageIndex": s_i + 1, "phase": "solvent", "wellOffset": 0}
                                                )
                                            )
                                            _save_nd_cp("running", next_rp_t, f"Stage {s_i + 1} {phase_name} well #{w_off + 2}")
                                            self._push_micro_step(
                                                f"Diluted plate{dp} {dst_lbl} ({w_off + 1}/{len(wells)})",
                                                xy=self._extract_xy_pair(dst_c),
                                                z=int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880)),
                                            )

                                        if halted:
                                            break

                                if halted:
                                    break

                                st_prog["state"] = "completed"
                                st_prog["phase"] = "done"
                                st_prog["completedWells"] = len(wells)
                                ts_iso = datetime.now(timezone.utc).isoformat()
                                for w in wells:
                                    completed_log_rows.append(
                                        {
                                            "timestamp_utc": ts_iso,
                                            "stage": s_i + 1,
                                            "stage_label": str(st["label"]),
                                            "well_id": w,
                                            "source_plate": f"plate{sp}",
                                            "dest_plate": f"plate{dp}",
                                            "solvent": solv,
                                            "pre_dilute_ul": pre_v,
                                            "aliquot_ul": aliq,
                                            "solvent_ul": solv_v,
                                            "final_ul": round(aliq + solv_v, 2),
                                            "stage_factor": st_prog["stageFactor"],
                                            "cumulative_factor": st_prog["cumulativeFactor"],
                                        }
                                    )
                                _nd_log(f"[Stage {s_i + 1}/{len(stages_cfg)}] Completed all {len(wells)} well(s).")

                            if halted:
                                nd_state["state"] = "stopped"
                                nd_state["message"] = (
                                    f"Stopped cleanly at Stage {nd_state['currentStageIndex'] + 1} "
                                    f"({nd_state.get('completedOps', 0)}/{nd_state['totalOps']} ops done)."
                                )
                                _save_nd_cp("stopped", nd_state.get("resumePoint"))
                                _nd_log(f"[Native Diluter] {nd_state['message']}")
                            else:
                                if log_excel_path and completed_log_rows:
                                    try:
                                        written_p = self._write_native_dilution_log_xlsx(log_excel_path, completed_log_rows)
                                        _nd_log(f"[Native Diluter] Saved dilution_log ({len(completed_log_rows)} rows) → {written_p}")
                                    except Exception as log_exc:
                                        _nd_log(f"[Native Diluter] Warning: dilution completed, but could not write Excel log: {log_exc}")
                                nd_state["state"] = "completed"
                                nd_state["currentWell"] = None
                                nd_state["currentPhase"] = "done"
                                nd_state["resumePoint"] = None
                                self._clear_checkpoint("native_dilution")
                                final_fac = stages_progress[-1]["cumulativeFactor"]
                                nd_state["message"] = (
                                    f"Completed {len(stages_cfg)}-stage native dilution across {len(wells)} well(s) "
                                    f"(final factor {final_fac:g}×)."
                                )
                                _nd_log(f"[Native Diluter] {nd_state['message']}")

                            if drop_tip_at_end and not self._emergency_stop_flag.is_set() and (getattr(zm, "tip_on_zeus", "") or ""):
                                pt.discard_tip()
                                self.hw["currentTip"] = ""
                                self.hw["currentPosition"] = "Trash bin"
                        except Exception as exc:
                            try:
                                if not self._emergency_stop_flag.is_set():
                                    zm.move_zeus_to_traverse_height()
                            except Exception:
                                pass
                            s_err = nd_state.get("currentStageIndex", 0)
                            w_err = nd_state.get("currentWell")
                            nd_state["state"] = "error"
                            nd_state["failedStageIndex"] = s_err
                            nd_state["failedWell"] = w_err
                            if w_err is not None and isinstance(nd_state.get("wellStatuses"), dict):
                                nd_state["wellStatuses"][w_err] = "failed"
                            if w_err in wells:
                                nd_state["resumePoint"] = {
                                    "stageIndex": s_err,
                                    "phase": nd_state.get("currentPhase") or "solvent",
                                    "wellOffset": wells.index(w_err),
                                }
                            nd_state["error"] = str(exc)
                            nd_state["message"] = f"Error at Stage {s_err + 1}, well #{w_err}: {exc}"
                            nd_state["stages"][s_err]["state"] = "error"
                            _save_nd_cp("error", nd_state.get("resumePoint"), f"Stage {s_err + 1} well #{w_err}")
                            _nd_log(f"[Native Diluter] ERROR: {exc}")
                            self.hw["lastError"] = str(exc)
                        finally:
                            nd_state["active"] = False
                            nd_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                            self.hw["busy"] = False
                            self.hw["lastActivityMono"] = time.monotonic()
                            self._push_status_now()

                    self._native_dilution_thread = threading.Thread(target=_native_dilution_worker, daemon=True)
                    self._native_dilution_thread.start()
                    result_data["nativeDilution"] = copy.deepcopy(nd_state)
                    msg = (
                        f"Started {len(stages_cfg)}-stage native dilution across {len(wells)} well(s) "
                        f"(final factor {stages_progress[-1]['cumulativeFactor']:g}×)."
                    )
                elif cmd == "native_reaction_start":
                    xlsx_path = self._resolve_reaction_excel_path(params)
                    sequence = str(params.get("sequence", "by_solvent"))
                    prewet_tips = bool(params.get("prewet_tips", True))
                    change_tip_each = bool(params.get("change_tip_every_dispense", False))
                    drop_tip_at_end = bool(params.get("drop_tip_at_end", True))
                    rerun_completed = bool(params.get("rerun_completed", False))
                    create_backup_file = bool(params.get("create_backup_file", True))
                    create_backup_sheets = bool(params.get("create_backup_sheets", True))
                    temperature_c = float(params.get("temperature_c", 25.0))
                    plate_barcodes = list(params.get("plate_barcodes") or [])
                    plate_presets_map = dict(params.get("plate_presets") or {})
                    substance_delays_min = dict(params.get("substance_delays_min") or {})
                    selected_wells = params.get("selected_wells") if isinstance(params.get("selected_wells"), list) else None

                    # Pre-validate custom plate presets before modifying or starting
                    for slot_str, preset_id in plate_presets_map.items():
                        if preset_id != "default_54":
                            p_obj = self._get_preset_by_id(str(preset_id))
                            if p_obj is None:
                                raise RuntimeError(f"Plate preset '{preset_id}' for plate{slot_str} was not found on the Robot PC.")
                            if int(p_obj.get("plateSlot", -1)) != int(slot_str):
                                raise RuntimeError(
                                    f"Preset '{p_obj['name']}' is calibrated for plate{p_obj['plateSlot']}, not plate{slot_str}."
                                )

                    # 1. Dual-layer safe backups BEFORE modifying workbook
                    backup_info = self._ensure_excel_backups(
                        xlsx_path,
                        create_backup_file=create_backup_file,
                        create_backup_sheets=create_backup_sheets,
                    )
                    # 2. Ensure standard Robowski tracking columns exist without clobbering existing progress
                    self._prepare_reaction_workbook_columns(
                        xlsx_path,
                        plate_barcodes=plate_barcodes,
                        temperature_c=temperature_c,
                        plate_presets_map=plate_presets_map,
                    )
                    # 3. Parse ordered dispense queue & stock solutions
                    parsed = self._parse_reaction_workbook(
                        xlsx_path,
                        sequence=sequence,
                        change_tip_every_dispense=change_tip_each,
                        rerun_completed=rerun_completed,
                        selected_wells=selected_wells,
                        plate_presets_map=plate_presets_map,
                    )
                    remaining_events: List[Dict[str, Any]] = parsed["_events"]
                    stocks_by_name: Dict[str, Dict[str, Any]] = parsed["_stocksByName"]
                    if not remaining_events:
                        self._clear_checkpoint("reaction")
                        raise RuntimeError(
                            f"All reaction dispenses in '{xlsx_path.name}' are already completed. "
                            "Enable 'Re-run completed' only if you intentionally want to dispense again."
                        )

                    # Validate every required substance exists in stock_solutions & deck bounds
                    for ev in remaining_events:
                        sub = ev["substance"]
                        stk = stocks_by_name.get(sub)
                        if stk is None:
                            raise RuntimeError(
                                f"Substance '{sub}' is missing from the 'stock_solutions' sheet in '{xlsx_path.name}'."
                            )
                        sp_i = int(stk["plateId"])
                        sc_i = int(stk["containerId"])
                        if not (0 <= sp_i < len(brb.plate_list)) or not (0 <= sc_i < len(brb.plate_list[sp_i].containers)):
                            raise RuntimeError(
                                f"Stock solution '{sub}' points to invalid deck slot plate{sp_i}[{sc_i}]."
                            )

                    self._native_reaction_stop.clear()
                    self._native_reaction_pause.clear()
                    self._native_reaction_skip_delay.clear()
                    self._native_reaction_error_event.clear()
                    self._native_reaction_error_action = None

                    first_ev = remaining_events[0]
                    now_iso = datetime.now(timezone.utc).isoformat()
                    all_events_count = int(parsed["_allEventsCount"])
                    already_done_count = int(parsed["alreadyCompletedEvents"])
                    resumed_flag = bool(params.get("_resumed_from_checkpoint") or already_done_count > 0)

                    nr_cp_config = {
                        k: v
                        for k, v in params.items()
                        if not k.startswith("_") and k not in {"excel_base64"}
                    }
                    nr_cp_config["source_mode"] = "robot_path"
                    nr_cp_config["excel_full_path"] = str(xlsx_path)

                    init_log = [
                        f"[Native Reaction] {'Resuming' if resumed_flag else 'Starting'} {xlsx_path.name} "
                        f"({len(remaining_events)} remaining / {all_events_count} total dispenses, {sequence.replace('_', ' ')})"
                    ]
                    if backup_info.get("backupFilePath"):
                        init_log.append(f"[Backup] Saved pre-run file copy → {backup_info['backupFilePath']}")
                    if backup_info.get("hasReactionsBackup"):
                        init_log.append("[Backup] Verified in-workbook backup sheets (reactions_backup, stock_solutions_backup)")

                    nr_state: Dict[str, Any] = {
                        "active": True,
                        "state": "running",
                        "excelPath": str(xlsx_path),
                        "excelFileName": xlsx_path.name,
                        "backupFilePath": backup_info.get("backupFilePath"),
                        "hasReactionsBackup": bool(backup_info.get("hasReactionsBackup")),
                        "hasStockBackup": bool(backup_info.get("hasStockBackup")),
                        "sequence": sequence,
                        "totalEvents": all_events_count,
                        "alreadyCompletedEvents": already_done_count,
                        "completedEvents": already_done_count,
                        "skippedEvents": 0,
                        "totalVials": int(parsed["totalVials"]),
                        "completedVials": int(parsed["completedVials"]),
                        "plates": list(parsed["plates"]),
                        "substances": list(parsed["substances"]),
                        "currentPlate": first_ev["plateId"],
                        "currentWell": first_ev["containerId"],
                        "currentWellLabel": first_ev["wellLabel"],
                        "currentSubstance": first_ev["substance"],
                        "currentVolumeUl": first_ev["volumeUl"],
                        "currentTipType": first_ev["tipType"],
                        "activeDelay": None,
                        "failedEvent": None,
                        "logTail": init_log,
                        "startedAt": now_iso,
                        "finishedAt": None,
                        "message": (
                            f"{'Resuming' if resumed_flag else 'Starting'} native reaction: "
                            f"{len(remaining_events)} dispense(s) across {parsed['totalVials']} vial(s)..."
                        ),
                        "error": None,
                    }
                    self.hw["nativeReaction"] = nr_state

                    def _nr_log(line: str) -> None:
                        tail = nr_state.get("logTail")
                        if isinstance(tail, list):
                            tail.append(line)
                            if len(tail) > 180:
                                del tail[:-180]

                    def _save_nr_cp(cp_state: str, next_lbl: str = "") -> None:
                        self._save_checkpoint_atomic(
                            "reaction",
                            {
                                "title": xlsx_path.name,
                                "state": cp_state,
                                "completedSteps": int(nr_state.get("completedEvents", 0)),
                                "totalSteps": all_events_count,
                                "skippedSteps": int(nr_state.get("skippedEvents", 0)),
                                "excelPath": str(xlsx_path),
                                "excelFileName": xlsx_path.name,
                                "backupFilePath": backup_info.get("backupFilePath"),
                                "summary": f"{len(parsed['substances'])} reagents • {parsed['totalVials']} vials • {sequence.replace('_', ' ')}",
                                "nextStepLabel": next_lbl,
                                "config": nr_cp_config,
                            },
                        )

                    _save_nr_cp("running", f"{first_ev['substance']} → plate{first_ev['plateId']} {first_ev['wellLabel']}")

                    def _native_reaction_worker() -> None:
                        live_bottle_z: Dict[str, float] = {}
                        live_vial_vol: Dict[Tuple[int, int], float] = {}
                        for sub_k, stk_v in stocks_by_name.items():
                            sp_k = int(stk_v["plateId"])
                            sc_k = int(stk_v["containerId"])
                            sz = stk_v.get("surfaceZ")
                            if sz is not None and 880 <= float(sz) <= 2200:
                                live_bottle_z[sub_k] = float(sz)
                            else:
                                # Estimate safely from volume & container geometry
                                kind_k = "jar" if sp_k in {6, 7} else "bottle"
                                live_bottle_z[sub_k] = float(self._calc_surface_z(kind_k, float(stk_v.get("volumeUl", 5000.0))))

                        def _wait_if_paused_rxn() -> bool:
                            while self._native_reaction_pause.is_set():
                                if self._native_reaction_stop.is_set() or self._emergency_stop_flag.is_set():
                                    return False
                                nr_state["state"] = "paused"
                                time.sleep(0.15)
                            if self._native_reaction_stop.is_set() or self._emergency_stop_flag.is_set():
                                return False
                            nr_state["state"] = "running"
                            return True

                        def _ensure_rxn_tip(tip_type: str, force_new: bool = False) -> bool:
                            """Returns True if a brand-new tip was picked/changed."""
                            cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                            attached = self._tip_currently_attached(zm)
                            if force_new:
                                if attached:
                                    self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                                else:
                                    self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                                self.hw["currentTip"] = tip_type
                                return True
                            if not attached:
                                self._safe_pick_tip(zm, pt, tip_type, data_dir=data_dir)
                                self.hw["currentTip"] = tip_type
                                return True
                            if cur_tip != tip_type:
                                self._safe_change_tip(zm, pt, tip_type, data_dir=data_dir)
                                self.hw["currentTip"] = tip_type
                                return True
                            return False

                        current_plate_active: Optional[int] = None
                        current_sub_active: Optional[str] = None
                        halted = False
                        ev_idx = 0
                        try:
                            while ev_idx < len(remaining_events):
                                if not _wait_if_paused_rxn():
                                    halted = True
                                    break

                                ev = remaining_events[ev_idx]
                                plate_id = int(ev["plateId"])
                                container_id = int(ev["containerId"])
                                well_lbl = str(ev["wellLabel"])
                                sub = str(ev["substance"])
                                vol_ul = float(ev["volumeUl"])
                                tip_type = str(ev["tipType"])
                                row_idx = int(ev["rowIndex"])
                                row_subs = list(ev["rowSubstances"])
                                stk = stocks_by_name[sub]
                                stk_plate = int(stk["plateId"])
                                stk_cont = int(stk["containerId"])
                                stk_row = int(stk["rowIndex"])
                                raw_solv = str(stk.get("solvent") or "ethanol").strip()
                                try:
                                    solv = validate_solvent(raw_solv)
                                except ValueError:
                                    solv = "ethanol"

                                nr_state["currentPlate"] = plate_id
                                nr_state["currentWell"] = container_id
                                nr_state["currentWellLabel"] = well_lbl
                                nr_state["currentSubstance"] = sub
                                nr_state["currentVolumeUl"] = vol_ul
                                nr_state["currentTipType"] = tip_type
                                nr_state["failedEvent"] = None
                                nr_state["message"] = (
                                    f"Dispensing {vol_ul:g} µL {sub} → plate{plate_id} {well_lbl} "
                                    f"({nr_state['completedEvents'] + 1}/{all_events_count})"
                                )
                                self.hw["lastActivityMono"] = time.monotonic()

                                try:
                                    # Home XY when switching to a new reaction plate (matches planner.py run_events_chem)
                                    if current_plate_active != plate_id:
                                        if current_plate_active is not None and self._tip_currently_attached(zm):
                                            self._push_micro_step("Dropping tip before switching plate", force=True)
                                            pt.discard_tip()
                                            self.hw["currentTip"] = ""
                                            self.hw["currentPosition"] = "Trash bin"
                                        self._push_micro_step(f"Homing XY before plate{plate_id}", force=True)
                                        self._safe_home_xy(zm, gt)
                                        current_plate_active = plate_id
                                        current_sub_active = None
                                        _nr_log(f"[Plate {plate_id}] Homed XY — starting plate{plate_id}.")

                                    # Decide tip policy (substance switch or per-dispense fresh tip)
                                    need_fresh = bool(change_tip_each or (current_sub_active is not None and current_sub_active != sub))
                                    picked_new_tip = _ensure_rxn_tip(tip_type, force_new=need_fresh)
                                    current_sub_active = sub

                                    src_c = brb.plate_list[stk_plate].containers[stk_cont]
                                    preset_for_plate = str(plate_presets_map.get(str(plate_id)) or "default_54")
                                    dst_c, dst_lbl_res, _dr, _dc, _dn = self._resolve_plate_container(
                                        brb, plate_id, container_id, preset_for_plate
                                    )
                                    src_area = float(getattr(src_c, "area", _BOTTLE_AREA_MM2) or _BOTTLE_AREA_MM2)
                                    src_bottom = float(getattr(src_c, "bottomPosition", getattr(src_c, "bottom_z", _BOTTLE_BOTTOM_Z)) or _BOTTLE_BOTTOM_Z)

                                    passes = self._split_volume_passes(vol_ul, 1000.0)
                                    deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                                    lc_idx = self._resolve_liquid_class_index(solv, tip_type)
                                    src_xy = self._extract_xy_pair(src_c)
                                    dst_xy = self._extract_xy_pair(dst_c)

                                    for p_k, pass_vol in enumerate(passes):
                                        if self._emergency_stop_flag.is_set():
                                            halted = True
                                            break
                                        cur_src_z = live_bottle_z.get(sub, 1900.0)
                                        src_z_int = max(880, min(int(src_bottom) - 10, int(math.ceil(cur_src_z))))
                                        cur_v_ul = live_vial_vol.get((plate_id, container_id), 0.0)
                                        dst_z_int = max(880, self._calc_surface_z("vial", cur_v_ul + pass_vol) - 20)
                                        src_c.liquid_surface_height = src_z_int
                                        dst_c.liquid_surface_height = dst_z_int

                                        self._push_micro_step(
                                            f"{sub}: {pass_vol:g} µL → plate{plate_id} {dst_lbl_res}",
                                            xy=src_xy,
                                        )

                                        xfer_ev = SimpleNamespace(
                                            source_container=src_c,
                                            destination_container=dst_c,
                                            transfer_volume=pass_vol,
                                            aspirationVolume=pass_vol,
                                            tip_type=tip_type,
                                            solvent=solv,
                                            substance=sub,
                                            liquidClassTableIndex=lc_idx,
                                            asp_containerGeometryTableIndex=getattr(src_c, "containerGeometryTableIndex", 1),
                                            asp_deckGeometryTableIndex=deck_idx,
                                            asp_lld=0,
                                            asp_mixVolume=0,
                                            asp_mixFlowRate=0,
                                            asp_mixCycles=0,
                                            disp_containerGeometryTableIndex=getattr(dst_c, "containerGeometryTableIndex", 0),
                                            disp_deckGeometryTableIndex=deck_idx,
                                            disp_lld=0,
                                            searchBottomMode=0,
                                            disp_mixVolume=0,
                                            disp_mixCycles=0,
                                        )

                                        if prewet_tips and picked_new_tip and p_k == 0 and hasattr(pt, "prewet_new_tip"):
                                            pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=xfer_ev, use_calibration=False)
                                            picked_new_tip = False

                                        pt.transfer_liquid(transfer_event=xfer_ev, purpose="mixing", use_calibration=False)
                                        zm.move_zeus_to_traverse_height()

                                        # Update live bottle surface height (matches planner.py execute_event)
                                        height_delta = (pass_vol / max(1.0, src_area)) * 10.0
                                        live_bottle_z[sub] = min(src_bottom - 10.0, cur_src_z + height_delta)
                                        live_vial_vol[(plate_id, container_id)] = cur_v_ul + pass_vol

                                    if halted:
                                        break

                                    # Atomically persist completion to Excel workbook AND checkpoint
                                    now_unix = int(round(time.time()))
                                    self._record_reaction_dispense_to_xlsx(
                                        xlsx_path,
                                        row_idx=row_idx,
                                        substance=sub,
                                        step_status="completed",
                                        unix_ts=now_unix,
                                        stock_row_idx=stk_row,
                                        new_surface_z=live_bottle_z.get(sub),
                                        row_substances=row_subs,
                                    )
                                    self._disk_scan_cache_mono = 0.0
                                    nr_state["completedEvents"] = int(nr_state.get("completedEvents", 0)) + 1
                                    next_lbl = (
                                        f"{remaining_events[ev_idx + 1]['substance']} → plate{remaining_events[ev_idx + 1]['plateId']} {remaining_events[ev_idx + 1]['wellLabel']}"
                                        if (ev_idx + 1) < len(remaining_events)
                                        else ""
                                    )
                                    _save_nr_cp("running", next_lbl)
                                    self._push_micro_step(
                                        f"Dispensed {vol_ul:g} µL {sub} → plate{plate_id} {dst_lbl_res} ({nr_state['completedEvents']}/{all_events_count})",
                                        xy=dst_xy,
                                        z=int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880)),
                                    )
                                    _nr_log(
                                        f"  ✓ plate{plate_id} {dst_lbl_res}: {vol_ul:g} µL {sub} ({tip_type}, Z={live_bottle_z.get(sub, 0):.1f})"
                                    )

                                    # Substance transition: drop tip + optional delay timer (matches planner.py)
                                    next_ev = remaining_events[ev_idx + 1] if (ev_idx + 1) < len(remaining_events) else None
                                    sub_finished_here = (
                                        sequence == "by_solvent"
                                        and (next_ev is None or next_ev["substance"] != sub or next_ev["plateId"] != plate_id)
                                    )
                                    if sub_finished_here and next_ev is not None:
                                        if self._tip_currently_attached(zm):
                                            self._push_micro_step(f"Dropping {sub} tip", force=True)
                                            pt.discard_tip()
                                            self.hw["currentTip"] = ""
                                            self.hw["currentPosition"] = "Trash bin"
                                        delay_min = float(substance_delays_min.get(sub, 0.0) or 0.0)
                                        if delay_min > 0.0:
                                            total_sec = int(round(delay_min * 60.0))
                                            self._native_reaction_skip_delay.clear()
                                            _nr_log(f"[Delay] Waiting {delay_min:g} min after {sub}...")
                                            end_mono = time.monotonic() + total_sec
                                            while time.monotonic() < end_mono:
                                                if self._native_reaction_stop.is_set() or self._emergency_stop_flag.is_set():
                                                    halted = True
                                                    break
                                                if self._native_reaction_skip_delay.is_set():
                                                    _nr_log(f"[Delay] Skipped remaining wait after {sub}.")
                                                    break
                                                rem_s = max(0, int(math.ceil(end_mono - time.monotonic())))
                                                nr_state["activeDelay"] = {
                                                    "substance": sub,
                                                    "remainingSec": rem_s,
                                                    "totalSec": total_sec,
                                                }
                                                nr_state["message"] = f"Waiting {rem_s}s after {sub} before next reagent..."
                                                time.sleep(0.5)
                                            nr_state["activeDelay"] = None
                                            if halted:
                                                break

                                    ev_idx += 1

                                except Exception as step_exc:
                                    # Lift arm safely and enter interactive error-pause (Retry / Skip / Stop)
                                    try:
                                        if not self._emergency_stop_flag.is_set():
                                            zm.move_zeus_to_traverse_height()
                                    except Exception:
                                        pass
                                    err_str = _format_friendly_hardware_error("native_reaction_start", step_exc)
                                    nr_state["state"] = "error_paused"
                                    nr_state["error"] = err_str
                                    nr_state["failedEvent"] = {
                                        "eventId": ev["eventId"],
                                        "plateId": plate_id,
                                        "containerId": container_id,
                                        "wellLabel": well_lbl,
                                        "substance": sub,
                                        "volumeUl": vol_ul,
                                        "error": err_str,
                                    }
                                    nr_state["message"] = f"Paused on error at plate{plate_id} {well_lbl} ({sub}): {err_str}"
                                    self.hw["lastError"] = err_str
                                    _nr_log(f"[ERROR PAUSED] plate{plate_id} {well_lbl} ({sub}, {vol_ul:g} µL): {err_str}")
                                    _save_nr_cp("error_paused", f"{sub} → plate{plate_id} {well_lbl}")
                                    self._push_status_now()

                                    if self._emergency_stop_flag.is_set() or self._native_reaction_stop.is_set():
                                        halted = True
                                        break

                                    self._native_reaction_error_action = None
                                    self._native_reaction_error_event.clear()
                                    while not self._native_reaction_error_event.is_set():
                                        if self._emergency_stop_flag.is_set() or self._native_reaction_stop.is_set():
                                            self._native_reaction_error_action = "stop"
                                            break
                                        time.sleep(0.15)

                                    action = self._native_reaction_error_action or "stop"
                                    nr_state["failedEvent"] = None
                                    if action == "retry":
                                        nr_state["state"] = "running"
                                        nr_state["error"] = None
                                        _nr_log(f"[Retry] Retrying plate{plate_id} {well_lbl} ({sub}, {vol_ul:g} µL)...")
                                        continue
                                    if action == "skip":
                                        nr_state["state"] = "running"
                                        nr_state["error"] = None
                                        self._record_reaction_dispense_to_xlsx(
                                            xlsx_path,
                                            row_idx=row_idx,
                                            substance=sub,
                                            step_status="skipped",
                                            unix_ts=int(round(time.time())),
                                            stock_row_idx=None,
                                            new_surface_z=None,
                                            row_substances=row_subs,
                                        )
                                        nr_state["skippedEvents"] = int(nr_state.get("skippedEvents", 0)) + 1
                                        nr_state["completedEvents"] = int(nr_state.get("completedEvents", 0)) + 1
                                        _nr_log(f"[Skipped] Marked plate{plate_id} {well_lbl} ({sub}) as skipped in Excel.")
                                        _save_nr_cp("running")
                                        ev_idx += 1
                                        continue
                                    halted = True
                                    break

                            if halted:
                                nr_state["state"] = "stopped"
                                nr_state["activeDelay"] = None
                                nr_state["message"] = (
                                    f"Stopped cleanly after {nr_state['completedEvents']}/{all_events_count} dispenses. "
                                    "Excel and checkpoint saved — ready to resume."
                                )
                                _save_nr_cp("stopped")
                                _nr_log(f"[Native Reaction] {nr_state['message']}")
                            else:
                                nr_state["state"] = "completed"
                                nr_state["activeDelay"] = None
                                nr_state["failedEvent"] = None
                                nr_state["currentWell"] = None
                                nr_state["currentWellLabel"] = None
                                nr_state["message"] = (
                                    f"Completed {xlsx_path.name}: {nr_state['completedEvents']}/{all_events_count} dispenses"
                                    + (f" ({nr_state['skippedEvents']} skipped)" if nr_state["skippedEvents"] > 0 else "")
                                    + "."
                                )
                                self._clear_checkpoint("reaction")
                                _nr_log(f"[Native Reaction] {nr_state['message']}")

                            if drop_tip_at_end and not self._emergency_stop_flag.is_set() and self._tip_currently_attached(zm):
                                self._push_micro_step("Dropping tip in waste bin", force=True)
                                pt.discard_tip()
                                self.hw["currentTip"] = ""
                                self.hw["currentPosition"] = "Trash bin"
                        except Exception as exc:
                            try:
                                if not self._emergency_stop_flag.is_set():
                                    zm.move_zeus_to_traverse_height()
                            except Exception:
                                pass
                            err_str = _format_friendly_hardware_error("native_reaction_start", exc)
                            nr_state["state"] = "error"
                            nr_state["error"] = err_str
                            nr_state["message"] = f"Native reaction error: {err_str}"
                            self.hw["lastError"] = err_str
                            _save_nr_cp("error")
                            _nr_log(f"[Native Reaction] ERROR: {err_str}")
                        finally:
                            nr_state["active"] = False
                            nr_state["activeDelay"] = None
                            nr_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                            self.hw["busy"] = False
                            self.hw["lastActivityMono"] = time.monotonic()
                            self._disk_scan_cache_mono = 0.0
                            self._push_status_now()

                    self._native_reaction_thread = threading.Thread(target=_native_reaction_worker, daemon=True)
                    self._native_reaction_thread.start()
                    result_data["nativeReaction"] = copy.deepcopy(nr_state)
                    msg = (
                        f"{'Resumed' if resumed_flag else 'Started'} Native Reaction Runner on {xlsx_path.name}: "
                        f"{len(remaining_events)} dispense(s) across {parsed['totalVials']} vial(s)."
                    )
                elif cmd == "move_xy_rel":
                    dx = float(params["dx"])
                    dy = float(params["dy"])
                    allow_low_z = bool(params.get("allow_low_z")) and abs(dx) <= 10.0 and abs(dy) <= 10.0
                    self._check_xy_soft_limits(gt, dx, dy)
                    lifted_and_returned_z: Optional[int] = None
                    if isinstance(gt, _SimGantry):
                        gt.move_xy_rel((dx, dy), allow_low_z=allow_low_z)
                    else:
                        trav_z = int(getattr(zm, "ZeusTraversePosition", 880) or 880)
                        cur_z = int(getattr(zm, "pos", None) or self.hw.get("currentZ") or trav_z)
                        try:
                            # If real pipetter.py accepts an override kwarg on move_xy_rel, move directly without lifting
                            rel_kwargs: Dict[str, Any] = {}
                            if allow_low_z:
                                try:
                                    sig_params = inspect.signature(gt.move_xy_rel).parameters
                                    if "ensure_traverse_height" in sig_params:
                                        rel_kwargs["ensure_traverse_height"] = False
                                    elif "check_traverse_height" in sig_params:
                                        rel_kwargs["check_traverse_height"] = False
                                except Exception:
                                    pass
                            gt.move_xy_rel((dx, dy), **rel_kwargs)
                        except Exception as jog_exc:
                            low_err = str(jog_exc).lower()
                            is_traverse_err = "traverse" in low_err or ("height" in low_err and ("safe" in low_err or "z" in low_err))
                            if allow_low_z and is_traverse_err:
                                # Next try gt.move_xy([x+dx, y+dy], ensure_traverse_height=False) so fine calibration
                                # jogs move horizontally right above the well rim without lifting (just like manual GRBL).
                                moved_direct = False
                                cur_xy_now = self._read_gantry_xy(gt)
                                if cur_xy_now is not None and hasattr(gt, "move_xy"):
                                    try:
                                        mxy_params = inspect.signature(gt.move_xy).parameters
                                        if "ensure_traverse_height" in mxy_params:
                                            gt.move_xy(
                                                [round(cur_xy_now[0] + dx, 3), round(cur_xy_now[1] + dy, 3)],
                                                ensure_traverse_height=False,
                                            )
                                            moved_direct = True
                                    except Exception:
                                        moved_direct = False
                                if not moved_direct:
                                    # Final fallback if pipetter.py strictly enforces z <= traverse on every XY method:
                                    # safely lift to traverse, jog XY, then dip right back to cur_z to check alignment.
                                    prev_z = cur_z
                                    try:
                                        live_z = zm.getAbsoluteZPosition() if hasattr(zm, "getAbsoluteZPosition") else None
                                        if isinstance(live_z, (int, float)) and int(live_z) > trav_z:
                                            prev_z = int(live_z)
                                    except Exception:
                                        pass
                                    zm.move_zeus_to_traverse_height()
                                    self.hw["currentZ"] = trav_z
                                    gt.move_xy_rel((dx, dy))
                                    if prev_z > trav_z + 20:
                                        min_z = int(getattr(zm, "minZPosition", 500) or 500)
                                        max_z = min(2200, int(getattr(zm, "maxZPosition", 2200) or 2200))
                                        safe_prev_z = max(min_z, min(max_z, prev_z))
                                        zm.move_z(safe_prev_z)
                                        self.hw["currentZ"] = safe_prev_z
                                        lifted_and_returned_z = safe_prev_z
                            else:
                                raise
                    cur_xy = self.hw.get("currentXY")
                    if isinstance(cur_xy, list) and len(cur_xy) == 2:
                        self.hw["currentXY"] = [round(float(cur_xy[0]) + dx, 3), round(float(cur_xy[1]) + dy, 3)]
                    self._read_gantry_xy(gt)
                    result_data["xy"] = self.hw.get("currentXY")
                    result_data["zPosition"] = self.hw.get("currentZ")
                    self.hw["currentPosition"] = f"Jogged ({dx:+.1f}, {dy:+.1f}) mm"
                    if lifted_and_returned_z is not None:
                        msg = (
                            f"Lifted safely, jogged X {dx:+.1f} mm, Y {dy:+.1f} mm, "
                            f"and dipped back to z = {lifted_and_returned_z} ({lifted_and_returned_z / 10:.1f} mm)."
                        )
                    else:
                        msg = f"Moved arm by X {dx:+.1f} mm, Y {dy:+.1f} mm."
                elif cmd == "move_z":
                    min_z = int(getattr(zm, "minZPosition", 500) or 500)
                    max_z = min(2200, int(getattr(zm, "maxZPosition", 2200) or 2200))
                    z = max(min_z, min(max_z, int(params["z"])))
                    zm.move_z(z)
                    self.hw["currentZ"] = z
                    result_data["zPosition"] = z
                    msg = f"Moved pipette height to z = {z} ({z / 10:.1f} mm)."
                elif cmd == "move_z_rel":
                    dz = int(params["dz"])
                    min_z = int(getattr(zm, "minZPosition", 500) or 500)
                    max_z = min(2200, int(getattr(zm, "maxZPosition", 2200) or 2200))
                    cur_z = int(getattr(zm, "pos", None) or self.hw.get("currentZ") or getattr(zm, "ZeusTraversePosition", 880))
                    new_z = max(min_z, min(max_z, cur_z + dz))
                    zm.move_z(new_z)
                    self.hw["currentZ"] = new_z
                    result_data["zPosition"] = new_z
                    direction = "Lowered" if dz > 0 else "Raised"
                    msg = f"{direction} tip to z = {new_z} ({new_z / 10:.1f} mm)."
                elif cmd == "check_liquid_level":
                    pl = int(params["plate_id"])
                    ct = int(params["container_id"])
                    c = brb.plate_list[pl].containers[ct]
                    # check_volume_in_container uses a fresh 300ul tip (and may pick a 2nd on retry)
                    self._assert_tip_available("300ul", data_dir=data_dir, min_needed=1)
                    res = pt.check_volume_in_container(c)
                    self._disk_scan_cache_mono = 0.0
                    surf = res[0] if isinstance(res, tuple) and len(res) >= 1 else getattr(c, "liquid_surface_height", None)
                    true_ul = (
                        round(max(0.0, ((float(c.bottomPosition) - float(surf)) / 10.0) * float(c.area)), 1)
                        if surf and hasattr(c, "bottomPosition") and hasattr(c, "area")
                        else None
                    )
                    result_data["surfaceHeightZ"] = surf
                    result_data["volumeUl"] = true_ul
                    result_data["tipRacks"] = self._read_tip_racks(data_dir)
                    self.hw["currentTip"] = "300ul"
                    if not surf:
                        msg = f"No liquid detected in plate{pl} pos {ct} (bottle may be empty or non-conductive solvent)."
                    else:
                        ml_str = f" (~{round(true_ul / 1000.0, 2)} mL)" if true_ul is not None else ""
                        msg = f"Measured plate{pl} pos {ct}: height z={surf}{ml_str}."
                elif cmd == "balance_door_open":
                    self._ensure_balance(pt)
                    pt.open_balance_door()
                    msg = "Opened balance door."
                elif cmd == "balance_door_close":
                    self._ensure_balance(pt)
                    pt.close_balance_door()
                    msg = "Closed balance door."
                elif cmd == "balance_tare":
                    self._ensure_balance(pt)
                    pt.balance_tare()
                    msg = "Tared balance to 0.000 g."
                elif cmd == "balance_read":
                    self._ensure_balance(pt)
                    w = pt.balance_stable_value()
                    result_data["weightGrams"] = w
                    msg = f"Balance weight: {w} g."
                elif cmd == "read_instrument_status":
                    z_pos: Any = self.hw.get("currentZ")
                    try:
                        zp = zm.getAbsoluteZPosition()
                        if isinstance(zp, (int, float)):
                            z_pos = int(zp)
                            self.hw["currentZ"] = z_pos
                    except Exception:
                        z_pos = getattr(zm, "pos", None) or self.hw.get("currentZ")
                    tip_on = bool(zm.getTipPresenceStatus()) if hasattr(zm, "getTipPresenceStatus") else bool(getattr(zm, "tip_on_zeus", ""))
                    err_code = zm.getErrorCode() if hasattr(zm, "getErrorCode") else None
                    # zeus.py's getErrorCode() sends RE and returns None; read zm.r.received_msg after brief settle
                    if err_code is None and hasattr(zm, "r"):
                        time.sleep(0.25)
                        raw_msg = str(getattr(zm.r, "received_msg", "") or "").strip()
                        if raw_msg:
                            err_code = raw_msg
                    result_data = {"zPosition": z_pos, "tipPresent": tip_on, "errorCode": err_code}
                    msg = f"Zeus Z={z_pos}, tip {'attached' if tip_on else 'none'}, error={err_code or 'none'}."
                else:
                    msg = f"Completed {cmd}."

            self.hw["lastError"] = None
            pt_active = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
            nd_active = self._is_native_dilution_active()
            nr_active = self._is_native_reaction_active()
            sr_active = self._is_script_running()
            if not pt_active and not nd_active and not nr_active and not sr_active:
                self.hw["busy"] = False
            if self.hw.get("connected") or self.hw.get("nanodropConnected"):
                self.hw["lastActivityMono"] = time.monotonic()
            return {
                "commandId": cmd_id,
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": msg,
                "data": result_data,
                "hardware": self._hardware_snapshot(),
            }
        except Exception as exc:
            friendly = _format_friendly_hardware_error(cmd, exc)
            self.hw["lastError"] = friendly
            pt_active = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
            nd_active = self._is_native_dilution_active()
            nr_active = self._is_native_reaction_active()
            sr_active = self._is_script_running()
            if not pt_active and not nd_active and not nr_active and not sr_active:
                self.hw["busy"] = False
            if self.hw.get("connected") or self.hw.get("nanodropConnected"):
                self.hw["lastActivityMono"] = time.monotonic()
            return {
                "commandId": cmd_id,
                "ok": False,
                "executed": True,
                "command": cmd,
                "humanMessage": friendly,
                "error": friendly,
                "hardware": self._hardware_snapshot(),
            }
        finally:
            pt_active = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
            nd_active = self._is_native_dilution_active()
            nr_active = self._is_native_reaction_active()
            sr_active = self._is_script_running()
            if not pt_active and not nd_active and not nr_active and not sr_active:
                self.hw["busy"] = False
            if self.hw.get("connected") or self.hw.get("nanodropConnected"):
                self.hw["lastActivityMono"] = time.monotonic()
            self._hw_lock.release()

    def _is_worker_busy(self) -> bool:
        cmd_alive = self._cmd_thread is not None and self._cmd_thread.is_alive()
        pt_active = isinstance(self.hw.get("plateTransfer"), dict) and bool(self.hw["plateTransfer"].get("active"))
        nd_active = self._is_native_dilution_active()
        nr_active = self._is_native_reaction_active()
        sr_active = self._is_script_running()
        return bool(cmd_alive or pt_active or nd_active or nr_active or sr_active or self.hw.get("busy"))

    def _verify_signed_relay_item(self, item: Dict[str, Any]) -> Tuple[bool, str]:
        return verify_relay_command(
            relay_token=self.relay_token,
            cmd_id=str(item.get("id") or ""),
            command=str(item.get("command") or ""),
            params=item.get("params") if isinstance(item.get("params"), dict) else {},
            issued_at=float(item.get("issuedAt") or 0.0),
            signature=str(item.get("signature") or ""),
        )

    def _run_command_worker(self, cmd_id: str, cmd: str, params: Dict[str, Any]) -> None:
        self._active_cmd_id = cmd_id
        try:
            # Execute immediately — /relay/push already marked the command as running,
            # so skipping a pre-execution /relay/ack HTTP round-trip saves 200-600 ms per click!
            res = self.execute_command(cmd_id, cmd, params, verified_relay=True)
            # /relay/result already updates _RELAY_STATE["status"]["hardware"] and wakes the browser
            self._post_json("/api/robot/relay/result", res, timeout=10.0, channel="result")
        finally:
            if self._active_cmd_id == cmd_id:
                self._active_cmd_id = None

    def _push_status_now(self) -> None:
        """Immediately push fresh status (statusOnly=True) when a micro-step or background job updates, without disturbing the parked command long-poll or consuming queued commands."""
        if not self.server_url or not self.relay_token:
            return
        try:
            self._post_json(
                "/api/robot/relay/push",
                {"status": self.collect_status(allow_disk_scan=False), "waitSec": 0.0, "statusOnly": True},
                timeout=6.0,
                channel="result",
            )
        except Exception:
            pass

    def _close_http_channel(self, channel: str = "poll") -> None:
        slot = self._http_channels.get(channel)
        if not slot:
            return
        conn = slot.get("conn")
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            slot["conn"] = None
            slot["target"] = None
            slot["lastUsedMono"] = 0.0

    def _close_all_http_channels(self) -> None:
        for ch_name, slot in self._http_channels.items():
            with slot["lock"]:
                self._close_http_channel(ch_name)

    def _get_channel_http_conn_locked(self, channel: str, timeout: float) -> Tuple[http.client.HTTPConnection, str]:
        parsed = urllib.parse.urlsplit(self.server_url)
        scheme = (parsed.scheme or "http").lower()
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if scheme == "https" else 80)
        base_path = (parsed.path or "").rstrip("/")
        target_key = (scheme, host, port)

        slot = self._http_channels[channel]
        conn: Optional[http.client.HTTPConnection] = slot.get("conn")
        # Proactively recycle sockets idle >55s (under uvicorn's 65s timeout_keep_alive)
        # so command results never stall waiting on a half-closed Keep-Alive socket.
        last_used = float(slot.get("lastUsedMono") or 0.0)
        if conn is not None and last_used > 0.0 and (time.monotonic() - last_used) > 55.0:
            self._close_http_channel(channel)
            conn = None

        if conn is not None and slot.get("target") == target_key:
            conn.timeout = timeout
            if conn.sock is not None:
                try:
                    conn.sock.settimeout(timeout)
                except OSError:
                    self._close_http_channel(channel)
                    conn = None
        else:
            self._close_http_channel(channel)
            conn = None

        if conn is None:
            if scheme == "https":
                conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=self._ssl_ctx)
            else:
                conn = http.client.HTTPConnection(host, port, timeout=timeout)
            conn.connect()
            if conn.sock is not None:
                try:
                    conn.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                except OSError:
                    pass
            slot["conn"] = conn
            slot["target"] = target_key
            slot["lastUsedMono"] = time.monotonic()
        return conn, base_path

    def _post_json(
        self,
        path: str,
        body: Dict[str, Any],
        timeout: float = 8.0,
        channel: Optional[str] = None,
    ) -> Optional[Dict[str, Any]]:
        ch = channel or ("poll" if path.endswith("/relay/push") else "result")
        slot = self._http_channels[ch]
        data = json.dumps(body).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "RobowskiPcAgent/1.2",
            "Connection": "keep-alive",
        }
        if self.relay_token:
            headers["X-Robowski-Agent-Token"] = self.relay_token

        # Reuse persistent Keep-Alive TCP/TLS sockets per channel ('poll' and 'result') so
        # neither long-polling nor command results pay TCP/TLS handshake overhead across commands.
        with slot["lock"]:
            for attempt in range(2):
                reused = slot.get("conn") is not None
                try:
                    conn, base_path = self._get_channel_http_conn_locked(ch, timeout=timeout)
                    req_path = f"{base_path}{path}"
                    conn.request("POST", req_path, body=data, headers=headers)
                    resp = conn.getresponse()
                    raw = resp.read().decode("utf-8", errors="replace")
                    status = resp.status
                    will_close = resp.will_close
                    slot["lastUsedMono"] = time.monotonic()
                    if will_close or status >= 500:
                        self._close_http_channel(ch)
                    if 200 <= status < 300:
                        self._last_post_error = ""
                        return json.loads(raw) if raw else {}
                    self._last_post_error = f"HTTP {status} {resp.reason}"
                    return None
                except (http.client.HTTPException, TimeoutError, OSError, ValueError) as exc:
                    self._close_http_channel(ch)
                    if attempt == 0 and reused and not isinstance(exc, ValueError):
                        continue
                    self._last_post_error = str(exc)
                    return None
        return None

    def run_forever(self) -> None:
        _, url_src = _read_config_text_file_with_source("server_url.txt", _config_search_dirs())
        _, tok_src = _read_config_text_file_with_source("relay_token.txt", _config_search_dirs())
        _, repo_src = _read_config_text_file_with_source("robowski_folder.txt", _config_search_dirs())
        print(f"[Robowski Helper] Helper folder: {SCRIPT_DIR}")
        print(f"[Robowski Helper] server_url: {'loaded from ' + str(url_src) if url_src else ('from env/--server' if self.server_url else 'NOT FOUND')}")
        print(f"[Robowski Helper] relay_token: {'loaded from ' + str(tok_src) if tok_src else ('from env/--token' if self.relay_token else 'NOT FOUND')}")
        if repo_src:
            print(f"[Robowski Helper] robowski_folder: loaded from {repo_src}")
        if not self.server_url:
            raise RuntimeError(
                f"Personal PC backend URL is not configured. Save it in {SCRIPT_DIR / 'server_url.txt'} "
                "(e.g. https://your-pc.ts.net), set ROBOWSKI_BACKEND_URL, or pass --server."
            )
        if not self.relay_token:
            raise RuntimeError(
                f"Relay token is required for security. Create {SCRIPT_DIR / 'relay_token.txt'} "
                "(matching relay_token.txt / ROBOWSKI_RELAY_TOKEN on your Personal PC) or pass --token."
            )

        self._last_post_error = ""
        pid_file = SCRIPT_DIR / "robot_helper.pid"
        stop_flag = SCRIPT_DIR / "stop_helper.flag"
        try:
            if stop_flag.exists():
                stop_flag.unlink()
            pid_file.write_text(str(os.getpid()), encoding="utf-8")
        except OSError:
            pass

        print(f"[Robowski Helper v{AGENT_VERSION}] Robot: {self.robot_name}")
        print(f"[Robowski Helper] Robowski main.py folder: {self._find_zeus_dir() or 'Not found yet (set ROBOWSKI_MAIN_FOLDER in .bat if using hardware buttons)'}")
        print(f"[Robowski Helper] Data folder: {self._data_dir() or 'Not set (log-tracking still works)'}")
        print(f"[Robowski Helper] Instant command channel (long-poll + Keep-Alive) connected to: {self.server_url}")
        if self.enable_hardware:
            print("[Robowski Helper] Hardware buttons: SIGNED-RELAY PROTECTED (PIN verified on personal PC; commands HMAC-signed)")
        else:
            print("[Robowski Helper] Hardware buttons: Safe read-only mode (add robot_pin.txt or pass --enable-hardware with relay_token.txt)")
        print("[Robowski Helper] Running! Close this window (or run stop_robot_helper_windows.bat) to stop.")

        was_offline = False
        ever_connected = False
        self._disk_scan_stop.clear()
        self._disk_scan_thread = threading.Thread(target=self._disk_scan_loop, daemon=True)
        self._disk_scan_thread.start()
        try:
            while True:
                if stop_flag.exists():
                    print("[Robowski Helper] Stop requested — shutting down cleanly.")
                    break
                try:
                    # Non-blocking status snapshot (< 0.5 ms) so disk/Excel scanning NEVER delays command delivery!
                    status = self.collect_status(allow_disk_scan=False)
                    busy_now = self._is_worker_busy() or status.get("state") == "running"
                    lp_wait = 1.5 if busy_now else 15.0
                    reply = self._post_json(
                        "/api/robot/relay/push",
                        {"status": status, "waitSec": lp_wait},
                        timeout=lp_wait + 8.0,
                    )
                    if reply is None:
                        if not was_offline:
                            reason = f" ({self._last_post_error})" if self._last_post_error else ""
                            print(f"[Robowski Helper] Waiting for personal PC{reason} — will keep retrying quietly...")
                            was_offline = True
                        for _ in range(int(max(10.0, self.interval_sec))):
                            if stop_flag.exists():
                                break
                            time.sleep(1.0)
                        continue

                    if not ever_connected:
                        print(f"[Robowski Helper] Connected! Live updates are now flowing to {self.server_url}")
                        ever_connected = True
                        was_offline = False
                    elif was_offline:
                        print("[Robowski Helper] Reconnected to personal PC!")
                        was_offline = False

                    if "requestedRunPath" in reply:
                        req_path = reply.get("requestedRunPath")
                        new_req = req_path.strip() if isinstance(req_path, str) and req_path.strip() else None
                        if new_req != self.requested_run_path:
                            self.requested_run_path = new_req
                            self._disk_scan_wake.set()
                    if "watchFolders" in reply and isinstance(reply.get("watchFolders"), list):
                        prev_seq = self._watch_folders_seq
                        self._sync_extra_watch_folders(
                            reply.get("watchFolders"),
                            seq=reply.get("watchFoldersSeq"),
                            preferred_raw=reply.get("preferredWatchFolder"),
                        )
                        if self._watch_folders_seq != prev_seq:
                            self._disk_scan_wake.set()

                    # Priority 1: Handle stop signals immediately on the main polling thread
                    stop_sig = reply.get("stopSignal")
                    if isinstance(stop_sig, dict) and stop_sig.get("id") and stop_sig.get("command"):
                        s_id = str(stop_sig["id"])
                        s_cmd = str(stop_sig["command"])
                        sig_ok, sig_err = self._verify_signed_relay_item(stop_sig)
                        if not sig_ok:
                            self._post_json(
                                "/api/robot/relay/result",
                                {
                                    "commandId": s_id,
                                    "ok": False,
                                    "executed": False,
                                    "command": s_cmd,
                                    "humanMessage": sig_err,
                                    "error": sig_err,
                                    "hardware": self._hardware_snapshot(),
                                },
                                timeout=8.0,
                            )
                        elif s_cmd == "emergency_stop":
                            res = self.trigger_emergency_stop(s_id)
                            self._post_json("/api/robot/relay/result", res, timeout=8.0)
                        elif s_cmd == "disconnect_hardware":
                            res = self.force_disconnect_hardware(s_id)
                            self._post_json("/api/robot/relay/result", res, timeout=8.0)
                        else:
                            res = self.execute_command(
                                s_id,
                                s_cmd,
                                stop_sig.get("params") if isinstance(stop_sig.get("params"), dict) else {},
                                verified_relay=True,
                            )
                            self._post_json("/api/robot/relay/result", res, timeout=8.0)

                    # Priority 2: Launch regular commands in a worker thread so the poller stays free for Stop
                    pending = reply.get("pendingCommand")
                    if isinstance(pending, dict) and pending.get("id") and pending.get("command"):
                        p_id = str(pending["id"])
                        p_cmd = str(pending["command"])
                        p_params = pending.get("params") if isinstance(pending.get("params"), dict) else {}
                        sig_ok, sig_err = self._verify_signed_relay_item(pending)
                        if not sig_ok:
                            self._post_json(
                                "/api/robot/relay/result",
                                {
                                    "commandId": p_id,
                                    "ok": False,
                                    "executed": False,
                                    "command": p_cmd,
                                    "humanMessage": sig_err,
                                    "error": sig_err,
                                    "hardware": self._hardware_snapshot(),
                                },
                                timeout=8.0,
                            )
                        elif p_cmd == "emergency_stop":
                            res = self.trigger_emergency_stop(p_id)
                            self._post_json("/api/robot/relay/result", res, timeout=8.0)
                        elif p_cmd == "disconnect_hardware":
                            res = self.force_disconnect_hardware(p_id)
                            self._post_json("/api/robot/relay/result", res, timeout=8.0)
                        elif self._cmd_thread is not None and self._cmd_thread.is_alive():
                            self._post_json(
                                "/api/robot/relay/result",
                                {
                                    "commandId": p_id,
                                    "ok": False,
                                    "executed": False,
                                    "command": p_cmd,
                                    "humanMessage": "Robot is already executing another command.",
                                    "error": "Robot busy",
                                    "hardware": self._hardware_snapshot(),
                                },
                                timeout=8.0,
                            )
                        else:
                            self._cmd_thread = threading.Thread(
                                target=self._run_command_worker,
                                args=(p_id, p_cmd, p_params),
                                daemon=True,
                            )
                            self._cmd_thread.start()

                    # When the server supports long-polling, loop immediately with 0 ms sleep
                    # so the next command or Software Stop arrives instantaneously over Keep-Alive.
                    if reply.get("longPollSupported"):
                        continue

                    # Backwards-compatible fallback if connected to an older Personal PC backend
                    wait_sec = 0.5 if self._is_worker_busy() else self.interval_sec
                    steps = max(1, int(round(wait_sec / 0.5)))
                    for _ in range(steps):
                        if stop_flag.exists():
                            break
                        time.sleep(0.5)
                        if wait_sec > 0.5 and self._is_worker_busy():
                            break
                except KeyboardInterrupt:
                    print("\n[Robowski Helper] Stopped cleanly.")
                    break
                except Exception as exc:
                    print(f"[Robowski Helper] Temporary issue: {exc}")
                    time.sleep(max(10.0, self.interval_sec))
        finally:
            self._disk_scan_stop.set()
            self._disk_scan_wake.set()
            self._emergency_stop_flag.set()
            self._plate_transfer_stop.set()
            self._native_dilution_stop.set()
            self._native_dilution_pause.clear()
            self._stop_script_process("Robot helper stopped")
            if self._plate_transfer_thread is not None and self._plate_transfer_thread.is_alive():
                self._plate_transfer_thread.join(timeout=8.0)
            if self._native_dilution_thread is not None and self._native_dilution_thread.is_alive():
                self._native_dilution_thread.join(timeout=8.0)
            if self._cmd_thread is not None and self._cmd_thread.is_alive():
                self._cmd_thread.join(timeout=5.0)
            if self._disk_scan_thread is not None and self._disk_scan_thread.is_alive():
                self._disk_scan_thread.join(timeout=2.0)
            if self.hw.get("connected") or self.hw.get("nanodropConnected"):
                self._disconnect_hardware("Stopped cleanly (USB free)")
            self._close_all_http_channels()
            for f in (pid_file, stop_flag):
                try:
                    if f.exists():
                        f.unlink()
                except OSError:
                    pass


def _setup_background_log(force_log: bool = False) -> None:
    if not force_log and sys.stdout is not None and sys.stderr is not None:
        return
    try:
        log_path = SCRIPT_DIR / "robot_helper.log"
        log_fp = open(log_path, "w", encoding="utf-8", buffering=1)
        sys.stdout = log_fp  # type: ignore[assignment]
        sys.stderr = log_fp  # type: ignore[assignment]
    except OSError:
        pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Robowski Studio tiny Robot PC background helper")
    parser.add_argument("--server", default=DEFAULT_BACKEND_URL, help="Your personal PC Robowski backend URL (or save in server_url.txt)")
    parser.add_argument("--interval", type=float, default=1.0, help="Seconds between idle status updates (default: 1.0)")
    parser.add_argument(
        "--enable-hardware",
        action="store_true",
        default=os.environ.get("ROBOWSKI_ENABLE_HARDWARE", "0").strip() in {"1", "true", "yes"},
        help="Enable live hardware commands (requires relay_token.txt or robot_pin.txt)",
    )
    parser.add_argument("--repo", default="", help="Optional path to robowski folder (auto-detected automatically)")
    parser.add_argument("--token", default="", help="Shared relay token (easier: save in relay_token.txt)")
    parser.add_argument("--pin", default="", help="Optional PIN (easier: save in robot_pin.txt)")
    parser.add_argument(
        "--simulate",
        action="store_true",
        default=os.environ.get("ROBOWSKI_SIMULATE", "0").strip().lower() in {"1", "true", "yes"},
        help="Dry-run mode using virtual Zeus/gantry hardware (never opens USB/CAN ports)",
    )
    parser.add_argument(
        "--read-only",
        action="store_true",
        default=os.environ.get("ROBOWSKI_READ_ONLY", "0").strip().lower() in {"1", "true", "yes"},
        help="Monitor-only mode (refuse all live hardware commands even when relay_token.txt is present)",
    )
    parser.add_argument("--background", action="store_true", help="Write status and errors to robot_helper.log")
    args = parser.parse_args()

    _setup_background_log(force_log=args.background)
    try:
        agent = RobotPcAgent(
            server_url=args.server,
            interval_sec=args.interval,
            enable_hardware=args.enable_hardware,
            repo_path=args.repo,
            relay_token=args.token,
            control_pin=args.pin,
            simulate=args.simulate,
            read_only=args.read_only,
        )
        agent.run_forever()
    except Exception as exc:
        import traceback

        print(f"[Robowski Helper] Startup error: {exc}")
        traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()
