"""
Shared robot safety, validation, PIN rate-limiting, relay command signing,
and multi-format plate geometry helpers for Robowski Studio.

Imported by both `app.py` (Personal Lab PC backend) and `robot_pc_agent.py`
(Robot PC helper) so safety bounds and validation rules never drift apart.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import re
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

EXPECTED_ROBOT_AGENT_VERSION = "2.3.0"

ALLOWED_COMMANDS = frozenset(
    {
        "init_hardware",
        "disconnect_hardware",
        "home_xy",
        "recover_and_home",
        "move_idle",
        "move_z_traverse",
        "kill_alarm",
        "emergency_stop",
        "pick_tip",
        "discard_tip",
        "change_tip",
        "check_tip_status",
        "reload_tip_rack",
        "mark_tips_used",
        "move_to_container",
        "move_to_trash",
        "move_to_balance",
        "move_to_nanodrop",
        "move_xy_rel",
        "move_z",
        "move_z_rel",
        "check_liquid_level",
        "single_transfer",
        "plate_transfer_start",
        "plate_transfer_pause",
        "plate_transfer_resume",
        "plate_transfer_stop",
        "native_dilute_start",
        "native_dilute_pause",
        "native_dilute_resume",
        "native_dilute_stop",
        "inspect_reaction_xlsx",
        "native_reaction_start",
        "native_reaction_pause",
        "native_reaction_resume",
        "native_reaction_stop",
        "native_reaction_skip_failed",
        "native_reaction_retry_failed",
        "native_reaction_skip_delay",
        "resume_checkpoint",
        "discard_checkpoint",
        "save_plate_preset",
        "delete_plate_preset",
        "move_to_plate_well",
        "read_xy_position",
        "balance_door_open",
        "balance_door_close",
        "balance_tare",
        "balance_read",
        "read_instrument_status",
        "nanodrop_connect",
        "nanodrop_disconnect",
        "nanodrop_lid_open",
        "nanodrop_lid_close",
        "nanodrop_lid_half_open",
        "nanodrop_flush",
        "nanodrop_dry",
        "nanodrop_wash_cycle",
        "nanodrop_close_all",
        "run_robowski_script",
        "stop_robowski_script",
    }
)

# Commands that may safely run without requiring prior XY homing (e.g. emergency
# stop, tip sensor check, discarding a stuck tip, raising Z, or calibration read).
COMMANDS_ALLOWED_WITHOUT_HOMING = frozenset(
    {
        "init_hardware",
        "disconnect_hardware",
        "home_xy",
        "recover_and_home",
        "move_z_traverse",
        "kill_alarm",
        "emergency_stop",
        "discard_tip",
        "check_tip_status",
        "read_instrument_status",
        "read_xy_position",
        "reload_tip_rack",
        "mark_tips_used",
        "save_plate_preset",
        "delete_plate_preset",
        "plate_transfer_pause",
        "plate_transfer_resume",
        "plate_transfer_stop",
        "native_dilute_pause",
        "native_dilute_resume",
        "native_dilute_stop",
        "inspect_reaction_xlsx",
        "native_reaction_pause",
        "native_reaction_resume",
        "native_reaction_stop",
        "native_reaction_skip_failed",
        "native_reaction_retry_failed",
        "native_reaction_skip_delay",
        "discard_checkpoint",
        "nanodrop_connect",
        "nanodrop_disconnect",
        "nanodrop_lid_open",
        "nanodrop_lid_close",
        "nanodrop_lid_half_open",
        "nanodrop_flush",
        "nanodrop_dry",
        "nanodrop_wash_cycle",
        "nanodrop_close_all",
        "run_robowski_script",
        "stop_robowski_script",
    }
)

ALLOWED_ROBOWSKI_SCRIPTS = frozenset(
    {
        "main_auto_liquid_height",
        "main",
        "diluter",
        "measure_spectrum",
    }
)

_SAFE_XLSX_FILENAME_RE = re.compile(r"^[a-zA-Z0-9._-]{1,120}\.xlsx$", re.IGNORECASE)
_MAX_UPLOAD_XLSX_BYTES = 6 * 1024 * 1024  # 6 MB decoded limit
_WINDOWS_PROTECTED_PREFIXES = (
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "system volume information",
    "$recycle.bin",
)
_POSIX_PROTECTED_PREFIXES = (
    "/etc",
    "/bin",
    "/sbin",
    "/usr",
    "/lib",
    "/lib64",
    "/boot",
    "/proc",
    "/sys",
    "/dev",
    "/system",
)


def is_protected_system_path(raw_path: str) -> bool:
    """Blocks UNC network paths and OS system directories on Windows/macOS/Linux."""
    s = (raw_path or "").strip()
    if not s:
        return False
    if s.startswith("\\\\") or s.startswith("//"):
        return True
    norm = s.replace("\\", "/")
    # Windows drive path e.g. C:/Windows/...
    if len(norm) >= 2 and norm[1] == ":" and norm[0].isalpha():
        rest = norm[2:].lstrip("/").lower()
        first_seg = rest.split("/", 1)[0] if rest else ""
        if first_seg in _WINDOWS_PROTECTED_PREFIXES:
            return True
        return False
    low = norm.lower().rstrip("/")
    for pref in _POSIX_PROTECTED_PREFIXES:
        if low == pref or low.startswith(pref + "/"):
            return True
    return False


_CONFIG_KEY_PREFIX_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_ -]{0,40}\s*=\s*(.+)$")


def _decode_config_bytes(raw: bytes) -> str:
    """Decodes UTF-16LE/BE (Windows PowerShell `>`), UTF-8 with BOM (Notepad), or UTF-8/cp1252."""
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        try:
            return raw.decode("utf-16")
        except UnicodeDecodeError:
            pass
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig", errors="replace")
    # Heuristic for BOM-less UTF-16LE created by some Windows editors
    if len(raw) >= 4 and raw.count(b"\x00") >= len(raw) // 4:
        try:
            return raw.decode("utf-16-le")
        except UnicodeDecodeError:
            pass
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


def _clean_config_line(line: str) -> str:
    clean = line.strip().strip("\ufeff").strip()
    if not clean or clean.startswith("#"):
        return ""
    # Strip surrounding straight or curly quotes
    clean = clean.strip('"\'\u201c\u201d\u2018\u2019').strip()
    # Allow users writing KEY=VALUE (e.g. server_url=https://... or PIN=123456)
    # without breaking bare URLs that contain ?query=params
    if "://" not in clean.split("=", 1)[0]:
        m = _CONFIG_KEY_PREFIX_RE.match(clean)
        if m:
            lhs = clean.split("=", 1)[0].strip().lower().replace(" ", "_")
            known_keys = {
                "server_url", "backend_url", "url", "robowski_backend_url",
                "relay_token", "token", "robowski_relay_token",
                "robot_pin", "pin", "control_pin", "robowski_control_pin",
                "robowski_folder", "robowski_main_folder", "robowski_repo_path",
                "main_folder", "folder", "path", "save_folder",
            }
            if lhs in known_keys:
                clean = m.group(1).strip().strip('"\'\u201c\u201d\u2018\u2019').strip()
    return clean


def read_config_text_file_with_source(
    filename: str,
    search_dirs: Iterable[Path],
) -> Tuple[str, Optional[Path]]:
    """
    Robustly reads a single-value config text file across Windows/macOS/Linux.
    Handles Windows hidden-extension double suffixes (`server_url.txt.txt`),
    missing `.txt` extensions (`server_url`), case differences, UTF-16LE from
    PowerShell redirection, UTF-8 BOM from Notepad, quotes, and `KEY=VALUE` lines.
    """
    base_name = (filename or "").strip()
    if not base_name:
        return ("", None)
    stem = base_name[:-4] if base_name.lower().endswith(".txt") else base_name
    candidate_names = [base_name]
    if not base_name.lower().endswith(".txt.txt"):
        candidate_names.append(f"{base_name}.txt")
    if stem and stem.lower() != base_name.lower():
        candidate_names.append(stem)
    want_lower = [c.lower() for c in candidate_names]

    seen_dirs: set[str] = set()
    for raw_dir in search_dirs:
        try:
            d = Path(raw_dir).resolve()
        except OSError:
            continue
        key = str(d)
        if key in seen_dirs or not d.exists() or not d.is_dir():
            continue
        seen_dirs.add(key)

        # Direct exact match first (fast path)
        matched_file: Optional[Path] = None
        for cname in candidate_names:
            p = d / cname
            if p.exists() and p.is_file():
                matched_file = p
                break

        # Case-insensitive fallback (e.g. Server_URL.txt or RELAY_TOKEN.TXT.txt)
        if matched_file is None:
            try:
                by_lower = {e.name.lower(): e for e in d.iterdir() if e.is_file()}
                for w in want_lower:
                    if w in by_lower:
                        matched_file = by_lower[w]
                        break
            except OSError:
                continue

        if matched_file is None:
            continue

        try:
            text = _decode_config_bytes(matched_file.read_bytes())
        except OSError:
            continue
        for line in text.splitlines():
            val = _clean_config_line(line)
            if val:
                return (val, matched_file)
    return ("", None)


def read_config_text_file(filename: str, search_dirs: Iterable[Path]) -> str:
    val, _src = read_config_text_file_with_source(filename, search_dirs)
    return val


_EVENT_ID_KEYS = (
    "A_start_alpha",
    "A_end_alpha",
    "A_start_beta",
    "A_end_beta",
    "A_start_gamma",
    "A_end_gamma",
    "B_start_alpha",
    "B_end_alpha",
    "B_start_beta",
    "B_end_beta",
    "B_start_gamma",
    "B_end_gamma",
)

ALLOWED_SOLVENTS = frozenset(
    {
        "water",
        "ethanol",
        "DMF",
        "Dioxane",
        "DCE",
        "MeCN",
        "CHCl3",
        "DMSO",
        "glycerin",
        "TolueneMix",
        "serum",
        "hbrhac1v1",
        "waterft",
        "ethanolft",
    }
)

TIP_CAPACITY_UL: Dict[str, float] = {
    "50ul": 50.0,
    "300ul": 300.0,
    "1000ul": 1000.0,
}

MAX_SINGLE_PASS_TRANSFER_UL = 1000.0
WELL_ROW_LETTERS = "ABCDEFGHIJKLMNOP"
MAX_CUSTOM_PRESETS = 50
_PRESET_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def validate_solvent(raw_solvent: Any) -> str:
    solvent = str(raw_solvent if raw_solvent is not None else "").strip()
    if solvent not in ALLOWED_SOLVENTS:
        allowed_preview = ", ".join(sorted(ALLOWED_SOLVENTS))
        raise ValueError(
            f"Unsupported solvent '{solvent or '(empty)'}'. Choose a supported liquid class ({allowed_preview})."
        )
    return solvent


def resolve_and_validate_tip_and_volume(raw_volume: Any, raw_tip_type: Any) -> Tuple[float, str, str]:
    """
    Validates transfer volume (1–1000 µL single-pass cap) and ensures the chosen
    pipette tip can physically hold the requested volume.
    Returns (volume_ul, normalized_tip_setting, resolved_tip_type).
    """
    try:
        vol_ul = float(raw_volume)
    except Exception as exc:
        raise ValueError("Transfer volume must be a valid number.") from exc
    if not math.isfinite(vol_ul):
        raise ValueError("Transfer volume must be a finite number.")
    if vol_ul < 1.0:
        raise ValueError("Transfer volume must be at least 1 µL.")
    if vol_ul > MAX_SINGLE_PASS_TRANSFER_UL:
        raise ValueError(
            f"Transfer volume ({vol_ul:g} µL) exceeds the 1000 µL maximum single-pass tip capacity. "
            "Split larger volumes into two transfers."
        )

    tip_setting = str(raw_tip_type if raw_tip_type is not None else "auto").strip()
    if tip_setting not in {"auto", "50ul", "300ul", "1000ul"}:
        raise ValueError("tip_type must be auto, 50ul, 300ul, or 1000ul.")

    if tip_setting == "auto":
        resolved = "50ul" if vol_ul <= 50.0 else ("300ul" if vol_ul <= 300.0 else "1000ul")
    else:
        resolved = tip_setting
        cap = TIP_CAPACITY_UL[resolved]
        if vol_ul > cap:
            raise ValueError(
                f"Requested {vol_ul:g} µL exceeds the capacity of a {int(cap)} µL tip. "
                "Select a larger tip size or set Tip size to Auto."
            )

    return (round(vol_ul, 2), tip_setting, resolved)


def format_well_name(well_idx: int, cols: int) -> str:
    safe_cols = max(1, int(cols))
    r = well_idx // safe_cols
    c = (well_idx % safe_cols) + 1
    row_lbl = WELL_ROW_LETTERS[r] if 0 <= r < len(WELL_ROW_LETTERS) else f"R{r + 1}"
    return f"{row_lbl}{c}"


def parse_xy_pair(raw: Any, label: str) -> List[float]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise ValueError(f"{label} must be an [X, Y] coordinate pair in mm.")
    try:
        x = float(raw[0])
        y = float(raw[1])
    except Exception as exc:
        raise ValueError(f"{label} must contain valid numbers.") from exc
    if not (math.isfinite(x) and math.isfinite(y)):
        raise ValueError(f"{label} must contain finite numbers.")
    if not (-600.0 <= x <= 600.0 and -600.0 <= y <= 600.0):
        raise ValueError(f"{label} ({x}, {y}) is outside the safe deck range (-600 to 600 mm).")
    return [round(x, 3), round(y, 3)]


def normalize_plate_preset(raw: Dict[str, Any]) -> Dict[str, Any]:
    name = str(raw.get("name", "")).strip()
    if not name or len(name) > 60:
        raise ValueError("Preset name must be between 1 and 60 characters.")
    try:
        plate_slot = int(raw.get("plate_slot", raw.get("plateSlot", 0)))
        rows = int(raw.get("rows", 8))
        cols = int(raw.get("cols", 12))
        default_z = int(raw.get("default_z", raw.get("defaultZ", 1900)))
    except Exception as exc:
        raise ValueError("plate_slot, rows, cols, and default_z must be integers.") from exc
    if plate_slot not in {0, 1, 2}:
        raise ValueError("plate_slot must be 0, 1, or 2 (plate0, plate1, or plate2).")
    if not (1 <= rows <= 16 and 1 <= cols <= 24) or (rows * cols > 384):
        raise ValueError("Grid dimensions must be 1–16 rows × 1–24 columns (max 384 wells).")
    if not (880 <= default_z <= 2200):
        raise ValueError("default_z must be between 880 and 2200.")
    a1 = parse_xy_pair(raw.get("corner_a1", raw.get("cornerA1")), "Corner A1")
    tr = parse_xy_pair(raw.get("corner_top_right", raw.get("cornerTopRight")), "Top-Right corner")
    bl = parse_xy_pair(raw.get("corner_bottom_left", raw.get("cornerBottomLeft")), "Bottom-Left corner")

    col_pitch = 0.0
    if cols > 1:
        col_pitch = math.hypot(tr[0] - a1[0], tr[1] - a1[1]) / float(cols - 1)
        if not (2.0 <= col_pitch <= 80.0):
            raise ValueError(
                f"Detected column spacing ({col_pitch:.2f} mm) is outside the safe 2–80 mm range. Check A1 and Top-Right."
            )
    row_pitch = 0.0
    if rows > 1:
        row_pitch = math.hypot(bl[0] - a1[0], bl[1] - a1[1]) / float(rows - 1)
        if not (2.0 <= row_pitch <= 80.0):
            raise ValueError(
                f"Detected row spacing ({row_pitch:.2f} mm) is outside the safe 2–80 mm range. Check A1 and Bottom-Left."
            )

    angle_deg = 0.0
    if cols > 1:
        dx, dy = tr[0] - a1[0], tr[1] - a1[1]
        angle_deg = math.degrees(math.atan2(dy, abs(dx))) if abs(dx) >= abs(dy) else math.degrees(math.atan2(dx, abs(dy)))

    raw_id = str(raw.get("id", "")).strip()
    if raw_id:
        slug = re.sub(r"[^a-zA-Z0-9_-]", "_", raw_id)[:64]
    else:
        base = re.sub(r"[^a-zA-Z0-9]+", "_", name.lower()).strip("_")[:36] or "plate"
        slug = f"p{plate_slot}_{rows}x{cols}_{base}"
    if not slug or slug == "default_54":
        slug = f"p{plate_slot}_{rows}x{cols}_custom"

    return {
        "id": slug,
        "name": name,
        "plateSlot": plate_slot,
        "rows": rows,
        "cols": cols,
        "cornerA1": a1,
        "cornerTopRight": tr,
        "cornerBottomLeft": bl,
        "defaultZ": default_z,
        "colPitchMm": round(col_pitch, 3),
        "rowPitchMm": round(row_pitch, 3),
        "angleDeg": round(angle_deg, 2),
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }


def compute_preset_well_xy(preset: Dict[str, Any], well_idx: int) -> Tuple[float, float]:
    rows = int(preset["rows"])
    cols = int(preset["cols"])
    if not (0 <= well_idx < rows * cols):
        raise ValueError(f"Well index {well_idx} is out of range for {rows}×{cols} plate.")
    r = well_idx // cols
    c = well_idx % cols
    a1 = preset["cornerA1"]
    tr = preset["cornerTopRight"]
    bl = preset["cornerBottomLeft"]
    u = float(c) / float(cols - 1) if cols > 1 else 0.0
    v = float(r) / float(rows - 1) if rows > 1 else 0.0
    x = float(a1[0]) + u * (float(tr[0]) - float(a1[0])) + v * (float(bl[0]) - float(a1[0]))
    y = float(a1[1]) + u * (float(tr[1]) - float(a1[1])) + v * (float(bl[1]) - float(a1[1]))
    return (round(x, 3), round(y, 3))


def apply_custom_xy_to_container(container: Any, xy: Tuple[float, float]) -> Any:
    orig_xy = getattr(container, "xy", None)
    if isinstance(orig_xy, list):
        container.xy = [xy[0], xy[1]]
    else:
        container.xy = (xy[0], xy[1])
    if hasattr(container, "x"):
        try:
            container.x = xy[0]
        except Exception:
            pass
    if hasattr(container, "y"):
        try:
            container.y = xy[1]
        except Exception:
            pass
    return container


def _classify_container_kind(container_name: str, slot_count: int) -> Tuple[str, str]:
    nm = (container_name or "").strip().lower()
    if "vial" in nm:
        return ("vial", "Vials")
    if "well" in nm:
        return ("well", "Wells")
    if "bottle" in nm:
        return ("bottle", "Bottles")
    if "jar" in nm:
        return ("jar", "Jars")
    if "tube" in nm:
        return ("tube", "Tubes")
    if slot_count >= 60:
        return ("well", "Wells")
    if slot_count >= 30:
        return ("vial", "Vials")
    if slot_count >= 12:
        return ("tube", "Tubes")
    if slot_count >= 4:
        return ("bottle", "Bottles")
    if slot_count >= 1:
        return ("jar", "Jars")
    return ("other", "Slots")


def _build_deck_plate_entry(
    plate_id: int,
    container_name: str,
    slot_count: int,
    bottom_position: int = 2190,
    area_mm2: float = 75.0,
    volume_max_ul: float = 2000.0,
) -> Dict[str, Any]:
    count = max(0, int(slot_count))
    max_slot = max(0, count - 1)
    kind, kind_label = _classify_container_kind(container_name, count)
    label = f"plate{plate_id} ({kind_label} 0–{max_slot})" if count > 0 else f"plate{plate_id} (Removed)"
    return {
        "plateId": int(plate_id),
        "containerName": str(container_name or kind),
        "kind": kind,
        "kindLabel": kind_label,
        "slotCount": count,
        "maxSlot": max_slot,
        "bottomPosition": int(bottom_position),
        "areaMm2": round(float(area_mm2), 2),
        "volumeMaxUl": round(float(volume_max_ul), 1),
        "label": label,
    }


def introspect_deck_layout(brb: Any) -> List[Dict[str, Any]]:
    """
    Introspects the live `breadboard.plate_list` on whichever Robot PC is connected
    (Roboski#1, Robowski#2, or any custom deck) so the UI and safety validator
    automatically match the real containers and slot counts on that machine.
    """
    plate_list = getattr(brb, "plate_list", None)
    if not isinstance(plate_list, (list, tuple)) or not plate_list:
        return []
    out: List[Dict[str, Any]] = []
    for idx, plate in enumerate(plate_list):
        containers = getattr(plate, "containers", None) or []
        slot_count = len(containers)
        first = containers[0] if slot_count > 0 else None
        cname = str(getattr(first, "name", "") or "").strip() if first is not None else ""
        bottom_pos = int(
            getattr(first, "bottomPosition", getattr(first, "bottom_z", 2190)) or 2190
        ) if first is not None else 2190
        area = float(getattr(first, "area", 75.0) or 75.0) if first is not None else 75.0
        vol_max = float(getattr(first, "volume_max", 2000.0) or 2000.0) if first is not None else 2000.0
        out.append(_build_deck_plate_entry(idx, cname, slot_count, bottom_pos, area, vol_max))
    return out


def default_deck_layout_for_robot(robot_name: str = "Robowski#2") -> List[Dict[str, Any]]:
    """
    Fallback breadboard layout used only before live `breadboard.py` is imported.
    Live hardware always overrides this via `introspect_deck_layout(brb)`.
    """
    rn = (robot_name or "").strip().lower()
    is_robo1 = ("#1" in rn) or ("roboski1" in rn) or ("robowski1" in rn)
    if is_robo1:
        # Roboski#1 (Left hood): plate0-2 vials, plate3 removed, plate4 jars, plate5-6 bottles, plate7 jars
        return [
            _build_deck_plate_entry(0, "vial_2ml", 54, 2190, 75.0, 2000.0),
            _build_deck_plate_entry(1, "vial_2ml", 54, 2190, 75.0, 2000.0),
            _build_deck_plate_entry(2, "vial_2ml", 54, 2190, 75.0, 2000.0),
            {
                "plateId": 3,
                "containerName": "removed",
                "kind": "other",
                "kindLabel": "Removed",
                "slotCount": 0,
                "maxSlot": 0,
                "bottomPosition": 2190,
                "areaMm2": 0.0,
                "volumeMaxUl": 0.0,
                "label": "plate3 (Removed)",
            },
            _build_deck_plate_entry(4, "jar_100ml", 2, 2120, 2122.0, 100000.0),
            _build_deck_plate_entry(5, "bottle_20ml", 8, 2180, 475.1, 40000.0),
            _build_deck_plate_entry(6, "bottle_20ml", 8, 2180, 475.1, 40000.0),
            _build_deck_plate_entry(7, "jar_100ml", 2, 2120, 2122.0, 100000.0),
        ]
    # Robowski#2 default (config/roboski2/brb.json)
    return [
        _build_deck_plate_entry(0, "vial_2ml", 54, 2190, 75.0, 2000.0),
        _build_deck_plate_entry(1, "vial_2ml", 54, 2190, 75.0, 2000.0),
        _build_deck_plate_entry(2, "vial_2ml", 54, 2190, 75.0, 2000.0),
        _build_deck_plate_entry(3, "bottle_20ml", 8, 2180, 475.1, 40000.0),
        _build_deck_plate_entry(4, "bottle_20ml", 8, 2180, 475.1, 40000.0),
        _build_deck_plate_entry(5, "bottle_20ml", 8, 2180, 475.1, 40000.0),
        _build_deck_plate_entry(6, "jar_100ml", 2, 2120, 2122.0, 100000.0),
        _build_deck_plate_entry(7, "jar_100ml", 2, 2120, 2122.0, 100000.0),
    ]


def _deck_plate_info(plate_id: int, deck_layout: Optional[List[Dict[str, Any]]]) -> Optional[Dict[str, Any]]:
    if not deck_layout:
        return None
    for entry in deck_layout:
        if isinstance(entry, dict) and int(entry.get("plateId", -1)) == plate_id:
            return entry
    return None


def _max_plate_id(deck_layout: Optional[List[Dict[str, Any]]]) -> int:
    if deck_layout:
        ids = [int(e.get("plateId", 0)) for e in deck_layout if isinstance(e, dict)]
        if ids:
            return max(ids)
    return 7


def _max_slot_for_plate(plate_id: int, deck_layout: Optional[List[Dict[str, Any]]]) -> int:
    info = _deck_plate_info(plate_id, deck_layout)
    if info is not None:
        return max(0, int(info.get("maxSlot", int(info.get("slotCount", 1)) - 1)))
    return 53 if plate_id <= 2 else (7 if plate_id <= 5 else 1)


def _vial_like_plate_ids(deck_layout: Optional[List[Dict[str, Any]]]) -> set[int]:
    if deck_layout:
        out = {
            int(e["plateId"])
            for e in deck_layout
            if isinstance(e, dict) and str(e.get("kind", "")).lower() in {"vial", "well"}
        }
        if out:
            return out
    return {0, 1, 2}


def validate_robot_command_params(
    cmd: str,
    params: Optional[Dict[str, Any]] = None,
    deck_layout: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """
    Shared strict parameter validator used by both `app.py` and `robot_pc_agent.py`.
    Raises ValueError on any invalid, out-of-range, or unsupported parameter.
    """
    if cmd not in ALLOWED_COMMANDS:
        raise ValueError(f"Unknown or unsupported robot command: '{cmd}'")
    p = params if isinstance(params, dict) else {}
    clean: Dict[str, Any] = {}
    max_plate = _max_plate_id(deck_layout)
    vial_plates = _vial_like_plate_ids(deck_layout)

    if cmd in {"pick_tip", "change_tip", "reload_tip_rack", "mark_tips_used"}:
        tt = str(p.get("tip_type", "300ul")).strip()
        if tt not in TIP_CAPACITY_UL:
            raise ValueError("tip_type must be 50ul, 300ul, or 1000ul")
        clean["tip_type"] = tt

    if cmd == "mark_tips_used":
        try:
            cnt = int(p.get("count", 1))
        except Exception as exc:
            raise ValueError("count must be an integer between 1 and 96") from exc
        if not (1 <= cnt <= 96):
            raise ValueError("count must be between 1 and 96")
        clean["count"] = cnt

    if cmd in {"move_to_container", "check_liquid_level"}:
        try:
            plate_id = int(p.get("plate_id", 0))
            container_id = int(p.get("container_id", 0))
        except Exception as exc:
            raise ValueError("plate_id and container_id must be integers") from exc
        if not (0 <= plate_id <= max_plate):
            raise ValueError(f"plate_id must be between 0 and {max_plate}")
        p_info = _deck_plate_info(plate_id, deck_layout)
        if p_info is not None and int(p_info.get("slotCount", 0)) <= 0:
            raise ValueError(f"plate{plate_id} is currently removed/empty on this robot.")
        max_c = _max_slot_for_plate(plate_id, deck_layout)
        if not (0 <= container_id <= max_c):
            raise ValueError(f"container_id for plate{plate_id} must be between 0 and {max_c}")
        clean["plate_id"] = plate_id
        clean["container_id"] = container_id

    if cmd == "move_xy_rel":
        try:
            dx = float(p.get("dx", 0))
            dy = float(p.get("dy", 0))
        except Exception as exc:
            raise ValueError("dx and dy must be numbers") from exc
        if not (math.isfinite(dx) and math.isfinite(dy)):
            raise ValueError("dx and dy must be finite numbers")
        if not (-100.0 <= dx <= 100.0 and -100.0 <= dy <= 100.0):
            raise ValueError("Relative jog must stay within ±100 mm per click for safety")
        clean["dx"] = round(dx, 2)
        clean["dy"] = round(dy, 2)
        if bool(p.get("allow_low_z")) and abs(dx) <= 10.0 and abs(dy) <= 10.0:
            clean["allow_low_z"] = True

    if cmd == "move_z":
        try:
            z = int(p.get("z", 880))
        except Exception as exc:
            raise ValueError("z must be an integer between 500 and 2200") from exc
        if not (500 <= z <= 2200):
            raise ValueError("Z height must stay between 500 (top) and 2200 (just above bottom) for safety")
        clean["z"] = z

    if cmd == "move_z_rel":
        try:
            dz = int(p.get("dz", 0))
        except Exception as exc:
            raise ValueError("dz must be an integer between -300 and +300") from exc
        if not (-300 <= dz <= 300):
            raise ValueError("Z step must stay within ±30 mm (±300 units) per click for safety")
        clean["dz"] = dz

    if cmd == "single_transfer":
        try:
            src_plate = int(p.get("src_plate", 3))
            src_slot = int(p.get("src_slot", 0))
            dst_plate = int(p.get("dst_plate", 0))
            dst_slot = int(p.get("dst_slot", 0))
            src_z = int(p.get("src_z", 1900))
            dst_z = int(p.get("dst_z", 2100))
        except Exception as exc:
            raise ValueError("Invalid numeric transfer parameters.") from exc
        if not (0 <= src_plate <= max_plate and 0 <= dst_plate <= max_plate):
            raise ValueError(f"Source and destination plates must be between 0 and {max_plate}.")
        src_preset_id = str(p.get("src_preset_id", "default_54")).strip() or "default_54"
        dst_preset_id = str(p.get("dst_preset_id", "default_54")).strip() or "default_54"
        if not _PRESET_ID_RE.match(src_preset_id) or not _PRESET_ID_RE.match(dst_preset_id):
            raise ValueError("Invalid plate preset ID.")
        src_info = _deck_plate_info(src_plate, deck_layout)
        dst_info = _deck_plate_info(dst_plate, deck_layout)
        if src_info is not None and int(src_info.get("slotCount", 0)) <= 0:
            raise ValueError(f"Source plate{src_plate} is currently removed/empty on this robot.")
        if dst_info is not None and int(dst_info.get("slotCount", 0)) <= 0:
            raise ValueError(f"Destination plate{dst_plate} is currently removed/empty on this robot.")
        src_max = 383 if (src_plate in vial_plates and src_preset_id != "default_54") else _max_slot_for_plate(src_plate, deck_layout)
        dst_max = 383 if (dst_plate in vial_plates and dst_preset_id != "default_54") else _max_slot_for_plate(dst_plate, deck_layout)
        if not (0 <= src_slot <= src_max and 0 <= dst_slot <= dst_max):
            raise ValueError("Source or destination slot is out of range for that plate.")
        if not (880 <= src_z <= 2200 and 880 <= dst_z <= 2200):
            raise ValueError("Liquid surface Z heights must be between 880 and 2200.")
        solvent = validate_solvent(p.get("solvent", "ethanol"))
        vol_ul, tip_setting, _resolved = resolve_and_validate_tip_and_volume(
            p.get("volume_ul", 100.0), p.get("tip_type", "auto")
        )
        clean.update(
            {
                "src_plate": src_plate,
                "src_slot": src_slot,
                "src_preset_id": src_preset_id,
                "dst_plate": dst_plate,
                "dst_slot": dst_slot,
                "dst_preset_id": dst_preset_id,
                "volume_ul": vol_ul,
                "solvent": solvent,
                "tip_type": tip_setting,
                "src_z": src_z,
                "dst_z": dst_z,
                "pick_tip": bool(p.get("pick_tip", True)),
                "prewet": bool(p.get("prewet", False)),
                "mix_after": bool(p.get("mix_after", False)),
                "drop_tip": bool(p.get("drop_tip", True)),
            }
        )

    if cmd == "plate_transfer_start":
        try:
            src_plate = int(p.get("src_plate", 0))
            dst_plate = int(p.get("dst_plate", 1))
            src_z = int(p.get("src_z", 2100))
            dst_z = int(p.get("dst_z", 2100))
        except Exception as exc:
            raise ValueError("Invalid numeric plate transfer parameters.") from exc
        if src_plate not in vial_plates or dst_plate not in vial_plates:
            allowed_str = ", ".join(str(x) for x in sorted(vial_plates))
            raise ValueError(f"Plate-to-plate transfer uses reaction/well plates ({allowed_str}).")
        if src_plate == dst_plate:
            raise ValueError("Source plate and destination plate must be different.")
        src_preset_id = str(p.get("src_preset_id", "default_54")).strip() or "default_54"
        dst_preset_id = str(p.get("dst_preset_id", "default_54")).strip() or "default_54"
        if not _PRESET_ID_RE.match(src_preset_id) or not _PRESET_ID_RE.match(dst_preset_id):
            raise ValueError("Invalid plate preset ID.")
        if not (880 <= src_z <= 2200 and 880 <= dst_z <= 2200):
            raise ValueError("Liquid surface Z heights must be between 880 and 2200.")
        solvent = validate_solvent(p.get("solvent", "ethanol"))
        vol_ul, tip_setting, _resolved = resolve_and_validate_tip_and_volume(
            p.get("volume_ul", 50.0), p.get("tip_type", "auto")
        )

        raw_pairs = p.get("pairs")
        pairs: List[List[int]] = []
        if isinstance(raw_pairs, list) and len(raw_pairs) > 0:
            if len(raw_pairs) > 384:
                raise ValueError("Maximum 384 well transfers per job.")
            seen_p: set[tuple[int, int]] = set()
            for item in raw_pairs:
                if not isinstance(item, (list, tuple)) or len(item) != 2:
                    raise ValueError("Each transfer pair must be [srcWell, dstWell].")
                try:
                    sw, dw = int(item[0]), int(item[1])
                except Exception as exc:
                    raise ValueError("Well indices must be integers.") from exc
                if not (0 <= sw <= 383 and 0 <= dw <= 383):
                    raise ValueError("Well indices must be between 0 and 383.")
                if (sw, dw) not in seen_p:
                    seen_p.add((sw, dw))
                    pairs.append([sw, dw])
            wells = [pair[0] for pair in pairs]
        else:
            raw_wells = p.get("wells")
            if raw_wells is None:
                wells = list(range(54))
            elif isinstance(raw_wells, list):
                wells_set = set()
                for w in raw_wells:
                    try:
                        wi = int(w)
                    except Exception as exc:
                        raise ValueError("Well indices must be integers.") from exc
                    if not (0 <= wi <= 383):
                        raise ValueError("Well indices must be between 0 and 383.")
                    wells_set.add(wi)
                wells = sorted(wells_set)
            else:
                raise ValueError("wells must be a list of well indices.")
            pairs = [[w, w] for w in wells]
        if not pairs:
            raise ValueError("Select at least one well to transfer.")

        clean.update(
            {
                "src_plate": src_plate,
                "dst_plate": dst_plate,
                "src_preset_id": src_preset_id,
                "dst_preset_id": dst_preset_id,
                "wells": wells,
                "pairs": pairs,
                "volume_ul": vol_ul,
                "solvent": solvent,
                "tip_type": tip_setting,
                "src_z": src_z,
                "dst_z": dst_z,
                "change_tip_each_vial": bool(p.get("change_tip_each_vial", True)),
                "prewet": bool(p.get("prewet", False)),
                "mix_after": bool(p.get("mix_after", False)),
                "drop_tip_at_end": bool(p.get("drop_tip_at_end", True)),
            }
        )

    if cmd == "plate_transfer_resume":
        reload_tt = str(p.get("reload_tip_type", "") or "").strip()
        if reload_tt and reload_tt not in ALLOWED_TIP_TYPES:
            raise ValueError("reload_tip_type must be '50ul', '300ul', or '1000ul'.")
        if reload_tt:
            clean["reload_tip_type"] = reload_tt

    if cmd == "save_plate_preset":
        norm = normalize_plate_preset(p)
        clean.update(
            {
                "id": norm["id"],
                "name": norm["name"],
                "plate_slot": norm["plateSlot"],
                "rows": norm["rows"],
                "cols": norm["cols"],
                "corner_a1": norm["cornerA1"],
                "corner_top_right": norm["cornerTopRight"],
                "corner_bottom_left": norm["cornerBottomLeft"],
                "default_z": norm["defaultZ"],
            }
        )

    if cmd == "delete_plate_preset":
        pid = str(p.get("id", "")).strip()
        if not pid or not _PRESET_ID_RE.match(pid):
            raise ValueError("Invalid plate preset ID.")
        clean["id"] = pid

    if cmd == "move_to_plate_well":
        try:
            pl = int(p.get("plate_id", 0))
            wi = int(p.get("well_index", 0))
        except Exception as exc:
            raise ValueError("plate_id and well_index must be integers.") from exc
        if pl not in {0, 1, 2}:
            raise ValueError("plate_id must be 0, 1, or 2.")
        if not (0 <= wi <= 383):
            raise ValueError("well_index must be between 0 and 383.")
        clean["plate_id"] = pl
        clean["well_index"] = wi
        if (
            p.get("corner_a1") is not None
            and p.get("corner_top_right") is not None
            and p.get("corner_bottom_left") is not None
        ):
            norm = normalize_plate_preset(
                {
                    "name": "Test preview",
                    "plate_slot": pl,
                    "rows": p.get("rows", 8),
                    "cols": p.get("cols", 12),
                    "corner_a1": p.get("corner_a1"),
                    "corner_top_right": p.get("corner_top_right"),
                    "corner_bottom_left": p.get("corner_bottom_left"),
                    "default_z": p.get("default_z", 1900),
                }
            )
            if wi >= norm["rows"] * norm["cols"]:
                raise ValueError("well_index exceeds rows × cols.")
            clean.update(
                {
                    "rows": norm["rows"],
                    "cols": norm["cols"],
                    "corner_a1": norm["cornerA1"],
                    "corner_top_right": norm["cornerTopRight"],
                    "corner_bottom_left": norm["cornerBottomLeft"],
                    "default_z": norm["defaultZ"],
                }
            )
        else:
            pid = str(p.get("preset_id", "default_54")).strip() or "default_54"
            if not _PRESET_ID_RE.match(pid):
                raise ValueError("Invalid preset_id.")
            clean["preset_id"] = pid

    if cmd in {
        "nanodrop_connect",
        "nanodrop_lid_open",
        "nanodrop_lid_close",
        "nanodrop_lid_half_open",
        "nanodrop_flush",
        "nanodrop_dry",
        "nanodrop_wash_cycle",
        "nanodrop_close_all",
    }:
        nd_id = str(p.get("nd_id", "nd_2000c")).strip()
        if nd_id not in {"nd_2000c", "nd_2000"}:
            raise ValueError("nd_id must be nd_2000c or nd_2000.")
        clean["nd_id"] = nd_id

    if cmd == "run_robowski_script":
        script = str(p.get("script", "")).strip()
        if script not in ALLOWED_ROBOWSKI_SCRIPTS:
            raise ValueError(
                "script must be one of: main_auto_liquid_height, main, diluter, measure_spectrum."
            )
        clean["script"] = script

        match_uuid = bool(p.get("match_uuid", True))
        needs_excel = script != "measure_spectrum" or match_uuid
        excel_source = str(p.get("excel_source", "existing" if needs_excel else "none")).strip().lower()
        if excel_source not in {"existing", "robot_path", "upload", "none"}:
            raise ValueError("excel_source must be existing, robot_path, upload, or none.")
        if needs_excel and excel_source == "none":
            raise ValueError("An Excel (.xlsx) run file is required for this script.")
        clean["excel_source"] = excel_source

        if excel_source == "existing":
            rel = str(p.get("excel_rel_path", "")).strip()
            if not rel or len(rel) > 300 or "\x00" in rel:
                raise ValueError("Choose a valid Excel (.xlsx) file from the Robot PC.")
            norm_parts = rel.replace("\\", "/").split("/")
            if any(part == ".." for part in norm_parts) or not rel.lower().endswith(".xlsx"):
                raise ValueError("Invalid Excel path — must be a safe .xlsx file inside the Robot PC run folder.")
            clean["excel_rel_path"] = rel
        elif excel_source == "robot_path":
            full_p = str(p.get("excel_full_path", "")).strip().strip('"').strip("'")
            if not full_p or len(full_p) > 400 or "\x00" in full_p:
                raise ValueError("Enter a valid Excel (.xlsx) file path on the Robot PC.")
            norm_parts = full_p.replace("\\", "/").split("/")
            if any(part == ".." for part in norm_parts) or not full_p.lower().endswith(".xlsx"):
                raise ValueError("Path must point directly to an .xlsx file (no '..' segments).")
            if is_protected_system_path(full_p):
                raise ValueError("Cannot open files inside system folders or network UNC paths.")
            clean["excel_full_path"] = full_p
        elif excel_source == "upload":
            fname = str(p.get("excel_filename", "robowski_run.xlsx")).strip()
            if not _SAFE_XLSX_FILENAME_RE.match(fname):
                raise ValueError(
                    "Invalid Excel filename. Use letters, numbers, underscores, hyphens, or dots ending in .xlsx."
                )
            b64 = str(p.get("excel_base64", "")).strip()
            if not b64 or len(b64) > 8_500_000:
                raise ValueError("Uploaded Excel file is missing or exceeds the 6 MB safety limit.")
            try:
                raw_bytes = base64.b64decode(b64, validate=True)
            except Exception as exc:
                raise ValueError("Uploaded Excel payload is not valid base64.") from exc
            if len(raw_bytes) == 0 or len(raw_bytes) > _MAX_UPLOAD_XLSX_BYTES:
                raise ValueError("Uploaded Excel file must be between 1 byte and 6 MB.")
            if not raw_bytes.startswith(b"PK\x03\x04"):
                raise ValueError("Uploaded file is not a valid OpenXML .xlsx workbook.")
            clean["excel_filename"] = fname
            clean["excel_base64"] = b64
            save_dir = str(p.get("save_dir", "")).strip().strip('"').strip("'")
            if save_dir:
                if len(save_dir) > 350 or "\x00" in save_dir:
                    raise ValueError("Invalid save folder path.")
                if any(part == ".." for part in save_dir.replace("\\", "/").split("/")):
                    raise ValueError("Save folder path cannot contain '..' segments.")
                if is_protected_system_path(save_dir):
                    raise ValueError("Cannot save recipes inside system folders or network UNC paths.")
                clean["save_dir"] = save_dir

        def _parse_int_csv(raw_val: Any, label: str, max_count: int = 12, max_val: int = 999999, allow_empty: bool = False) -> str:
            s = str(raw_val if raw_val is not None else "").strip()
            if not s:
                if allow_empty:
                    return ""
                raise ValueError(f"{label} cannot be empty.")
            parts = [tok.strip() for tok in s.split(",") if tok.strip() != ""]
            if not parts or len(parts) > max_count:
                raise ValueError(f"{label} must contain 1–{max_count} comma-separated integers.")
            nums: List[str] = []
            for tok in parts:
                try:
                    iv = int(tok)
                except Exception as exc:
                    raise ValueError(f"{label} must contain whole numbers separated by commas.") from exc
                if not (0 <= iv <= max_val):
                    raise ValueError(f"{label} values must be between 0 and {max_val}.")
                nums.append(str(iv))
            return ",".join(nums)

        if script in {"main_auto_liquid_height", "main"}:
            clean["plate_barcodes"] = _parse_int_csv(p.get("plate_barcodes", "1"), "Plate barcode(s)")
            clean["plate_dilution"] = _parse_int_csv(
                p.get("plate_dilution", "0"), "Dilution barcode(s)", allow_empty=False
            )
            try:
                temp = float(p.get("reaction_temperature", 26))
            except Exception as exc:
                raise ValueError("Reaction temperature must be a number.") from exc
            if not math.isfinite(temp) or not (-20.0 <= temp <= 150.0):
                raise ValueError("Reaction temperature must be between -20 and 150 °C.")
            clean["reaction_temperature"] = round(temp, 2)
            clean["continue_previous"] = bool(p.get("continue_previous", False))
            clean["rerun_completed"] = bool(p.get("rerun_completed", False))

            if script == "main_auto_liquid_height":
                src = str(p.get("initial_level_source", "volume")).strip()
                if src not in {"volume", "liquid_surface_height"}:
                    raise ValueError("initial_level_source must be 'volume' or 'liquid_surface_height'.")
                clean["initial_level_source"] = src
                clean["abort_on_volume_warning"] = bool(p.get("abort_on_volume_warning", False))
            else:
                clean["check_liquid_height"] = bool(p.get("check_liquid_height", False))
                clean["enable_time_delay"] = bool(p.get("enable_time_delay", False))
                raw_delays = p.get("substance_delays")
                delays_clean: Dict[str, float] = {}
                if isinstance(raw_delays, dict):
                    if len(raw_delays) > 40:
                        raise ValueError("Too many substance delay entries (max 40).")
                    for k, v in raw_delays.items():
                        ks = str(k).strip()[:64]
                        if not ks:
                            continue
                        try:
                            fv = float(v)
                        except Exception as exc:
                            raise ValueError(f"Delay for '{ks}' must be a number (minutes).") from exc
                        if not math.isfinite(fv) or not (0.0 <= fv <= 1440.0):
                            raise ValueError(f"Delay for '{ks}' must be between 0 and 1440 minutes.")
                        delays_clean[ks] = round(fv, 2)
                clean["substance_delays"] = delays_clean
                pm = str(p.get("pipetting_method", "by_solvent")).strip()
                if pm not in {"by_solvent", "by_vial"}:
                    raise ValueError("pipetting_method must be 'by_solvent' or 'by_vial'.")
                clean["pipetting_method"] = pm

        elif script == "diluter":
            try:
                crude_v = int(round(float(p.get("crude_volume_ul", 500))))
                src_pb = int(p.get("source_plate_barcode", 1))
                dst_pb0 = int(p.get("dest_barcode_0", 2))
                dst_pb1 = int(p.get("dest_barcode_1", 0))
            except Exception as exc:
                raise ValueError("Diluter crude volume and plate barcodes must be whole numbers.") from exc
            if not (1 <= crude_v <= 5000):
                raise ValueError("Crude volume must be between 1 and 5000 µL.")
            if not (0 <= src_pb <= 999999 and 0 <= dst_pb0 <= 999999 and 0 <= dst_pb1 <= 999999):
                raise ValueError("Plate barcodes must be between 0 and 999999.")
            raw_vols = p.get("dilution_volumes", [0, 0, 0, 0, 0, 0])
            if not isinstance(raw_vols, list) or len(raw_vols) != 6:
                raise ValueError("dilution_volumes must be a list of 6 integer volumes (µL).")
            vols_clean: List[int] = []
            for idx_v, rv in enumerate(raw_vols):
                try:
                    iv = int(round(float(rv)))
                except Exception as exc:
                    raise ValueError(f"Dilution volume #{idx_v + 1} must be an integer.") from exc
                if not (0 <= iv <= 5000):
                    raise ValueError(f"Dilution volume #{idx_v + 1} must be between 0 and 5000 µL.")
                vols_clean.append(iv)
            raw_ev = p.get("event_ids") if isinstance(p.get("event_ids"), dict) else {}
            ev_clean: Dict[str, int] = {}
            for k in _EVENT_ID_KEYS:
                default_v = 0 if "start" in k else 53
                try:
                    ev_val = int(raw_ev.get(k, default_v))
                except Exception as exc:
                    raise ValueError(f"Event ID '{k}' must be an integer.") from exc
                if not (0 <= ev_val <= 500):
                    raise ValueError(f"Event ID '{k}' must be between 0 and 500.")
                ev_clean[k] = ev_val
            raw_dil_rows = p.get("dilution_sheet_rows")
            dil_rows_clean: List[Dict[str, Any]] = []
            if raw_dil_rows is not None:
                if not isinstance(raw_dil_rows, list) or not (1 <= len(raw_dil_rows) <= 4):
                    raise ValueError("dilution_sheet_rows must contain 1–4 stock rows.")
                allowed_dil_subs = {"reaction_crude", "diluting_solvent_0", "diluting_solvent_1"}
                seen_dil_subs: set[str] = set()
                for row_item in raw_dil_rows:
                    if not isinstance(row_item, dict):
                        raise ValueError("Each dilution sheet row must be an object.")
                    sub_name = str(row_item.get("substance", "")).strip()
                    if sub_name not in allowed_dil_subs:
                        raise ValueError(
                            f"Invalid dilution substance '{sub_name}'. Must be reaction_crude, diluting_solvent_0, or diluting_solvent_1."
                        )
                    if sub_name in seen_dil_subs:
                        raise ValueError(f"Duplicate dilution sheet row for '{sub_name}'.")
                    seen_dil_subs.add(sub_name)
                    try:
                        b_plate = int(row_item.get("breadboard_plate_id", 6))
                        c_id = int(row_item.get("container_id", 0))
                        dens = float(row_item.get("density", 1.0))
                        vol_ul_row = float(row_item.get("volume", 80000))
                        surf_h = int(round(float(row_item.get("liquid_surface_height", 1743))))
                    except Exception as exc:
                        raise ValueError(f"Invalid numeric values in dilution row '{sub_name}'.") from exc
                    if not (0 <= b_plate <= max_plate):
                        raise ValueError(f"breadboard_plate_id for '{sub_name}' must be between 0 and {max_plate}.")
                    max_c_row = _max_slot_for_plate(b_plate, deck_layout)
                    if not (0 <= c_id <= max_c_row):
                        raise ValueError(
                            f"container_id for '{sub_name}' on plate{b_plate} must be between 0 and {max_c_row}."
                        )
                    solv_row = validate_solvent(row_item.get("solvent", "ethanol"))
                    if not math.isfinite(dens) or not (0.2 <= dens <= 5.0):
                        raise ValueError(f"density for '{sub_name}' must be between 0.2 and 5.0 g/mL.")
                    if not math.isfinite(vol_ul_row) or not (0.0 <= vol_ul_row <= 500000.0):
                        raise ValueError(f"volume for '{sub_name}' must be between 0 and 500000 µL.")
                    if not (500 <= surf_h <= 2200):
                        raise ValueError(f"liquid_surface_height for '{sub_name}' must be between 500 and 2200.")
                    pmode = str(row_item.get("pipetting_mode", "empty")).strip() or "empty"
                    if pmode not in {"empty", "surface", "jet"}:
                        raise ValueError(f"pipetting_mode for '{sub_name}' must be empty, surface, or jet.")
                    dil_rows_clean.append(
                        {
                            "substance": sub_name,
                            "breadboard_plate_id": b_plate,
                            "container_id": c_id,
                            "solvent": solv_row,
                            "density": round(dens, 4),
                            "volume": int(round(vol_ul_row)),
                            "liquid_surface_height": surf_h,
                            "pipetting_mode": pmode,
                        }
                    )
                if "diluting_solvent_0" not in seen_dil_subs or "diluting_solvent_1" not in seen_dil_subs:
                    raise ValueError(
                        "stock_solutions_dilution requires both diluting_solvent_0 and diluting_solvent_1 rows."
                    )

            clean.update(
                {
                    "crude_volume_ul": crude_v,
                    "source_plate_barcode": src_pb,
                    "dest_barcode_0": dst_pb0,
                    "dest_barcode_1": dst_pb1,
                    "dilution_volumes": vols_clean,
                    "event_ids": ev_clean,
                    "check_liquid_height": bool(p.get("check_liquid_height", False)),
                    "update_dilution_sheet": bool(p.get("update_dilution_sheet", bool(dil_rows_clean))),
                    **({"dilution_sheet_rows": dil_rows_clean} if dil_rows_clean else {}),
                }
            )

        elif script == "measure_spectrum":
            if not bool(p.get("blanking_confirmed", False)):
                raise ValueError(
                    "Confirm that the NanoDrop 2000c software is open on the Robot PC screen and blanking is done before starting measure_spectrum.py."
                )
            try:
                pb = int(p.get("plate_barcode", 1))
                start_id = int(p.get("start_id", 0))
                end_id = int(p.get("end_id", 53))
            except Exception as exc:
                raise ValueError("Plate barcode, start_id, and end_id must be whole numbers.") from exc
            if not (0 <= pb <= 999999):
                raise ValueError("Plate barcode must be between 0 and 999999.")
            if not (0 <= start_id <= 383 and 0 <= end_id <= 383 and start_id <= end_id):
                raise ValueError("Well IDs must satisfy 0 ≤ start_id ≤ end_id ≤ 383.")
            only_csv = _parse_int_csv(
                p.get("only_do_ids", ""), "Only-do well IDs", max_count=100, max_val=383, allow_empty=True
            )
            clean.update(
                {
                    "match_uuid": match_uuid,
                    "plate_barcode": pb,
                    "wash_pedestal": bool(p.get("wash_pedestal", True)),
                    "blanking_confirmed": True,
                    "start_id": start_id,
                    "end_id": end_id,
                    "only_do_ids": only_csv,
                }
            )

    if cmd == "native_dilute_start":
        try:
            crude_ul = float(p.get("crude_volume_ul", 500.0))
        except Exception as exc:
            raise ValueError("crude_volume_ul must be a number.") from exc
        if not math.isfinite(crude_ul) or not (10.0 <= crude_ul <= 2000.0):
            raise ValueError("crude_volume_ul must be between 10 and 2000 µL.")

        raw_wells = p.get("wells")
        if raw_wells is None:
            wells_clean = list(range(54))
        elif isinstance(raw_wells, list):
            wells_set = set()
            for w in raw_wells:
                try:
                    wi = int(w)
                except Exception as exc:
                    raise ValueError("Well indices must be integers.") from exc
                if not (0 <= wi <= 383):
                    raise ValueError("Well indices must be between 0 and 383.")
                wells_set.add(wi)
            wells_clean = sorted(wells_set)
        else:
            raise ValueError("wells must be a list of integer well indices.")
        if not wells_clean or len(wells_clean) > 384:
            raise ValueError("Select between 1 and 384 wells to dilute.")

        raw_stages = p.get("stages")
        if not isinstance(raw_stages, list) or not (1 <= len(raw_stages) <= 4):
            raise ValueError("Native dilution requires between 1 and 4 stages.")

        stages_clean: List[Dict[str, Any]] = []
        for s_idx, raw_s in enumerate(raw_stages):
            if not isinstance(raw_s, dict):
                raise ValueError(f"Stage {s_idx + 1} must be an object.")
            label = str(raw_s.get("label", f"Stage {s_idx + 1}")).strip()[:60] or f"Stage {s_idx + 1}"
            try:
                src_plate = int(raw_s.get("src_plate", 0))
                dst_plate = int(raw_s.get("dst_plate", 1))
                aliquot_ul = float(raw_s.get("aliquot_ul", 50.0))
                solvent_ul = float(raw_s.get("solvent_ul", 950.0))
                pre_dilute_ul = float(raw_s.get("pre_dilute_source_ul", 0.0))
                source_plate = int(raw_s.get("source_plate", 6))
                source_pos = int(raw_s.get("source_pos", 0))
                source_fill_ml = float(raw_s.get("source_fill_ml", 80.0))
                mix_cycles = int(raw_s.get("mix_cycles", 3))
            except Exception as exc:
                raise ValueError(f"Stage {s_idx + 1} contains invalid numeric parameters.") from exc

            if src_plate not in vial_plates or dst_plate not in vial_plates:
                allowed_str = ", ".join(str(x) for x in sorted(vial_plates))
                raise ValueError(f"Stage {s_idx + 1}: src_plate and dst_plate must be one of {allowed_str}.")
            if src_plate == dst_plate:
                raise ValueError(f"Stage {s_idx + 1}: Source and destination plates must be different.")

            src_preset_id = str(raw_s.get("src_preset_id", "default_54")).strip() or "default_54"
            dst_preset_id = str(raw_s.get("dst_preset_id", "default_54")).strip() or "default_54"
            if not _PRESET_ID_RE.match(src_preset_id) or not _PRESET_ID_RE.match(dst_preset_id):
                raise ValueError(f"Stage {s_idx + 1}: Invalid plate preset ID.")

            for field_name, val in (
                ("aliquot_ul", aliquot_ul),
                ("solvent_ul", solvent_ul),
                ("pre_dilute_source_ul", pre_dilute_ul),
                ("source_fill_ml", source_fill_ml),
            ):
                if not math.isfinite(val):
                    raise ValueError(f"Stage {s_idx + 1}: {field_name} must be finite.")

            if not ((aliquot_ul == 0.0 and pre_dilute_ul >= 0.5) or (1.0 <= aliquot_ul <= 1900.0)):
                raise ValueError(f"Stage {s_idx + 1}: aliquot_ul must be between 1 and 1900 µL (or 0 for in-source-only dilution).")
            if not (0.0 <= solvent_ul <= 1950.0):
                raise ValueError(f"Stage {s_idx + 1}: solvent_ul must be between 0 and 1950 µL.")
            if not (0.0 <= pre_dilute_ul <= 1900.0):
                raise ValueError(f"Stage {s_idx + 1}: pre_dilute_source_ul must be between 0 and 1900 µL.")
            if aliquot_ul + solvent_ul > 2000.0:
                raise ValueError(
                    f"Stage {s_idx + 1}: Destination vial total ({aliquot_ul + solvent_ul:.0f} µL) exceeds 2000 µL vial capacity."
                )

            solvent = validate_solvent(raw_s.get("solvent", "ethanol"))
            raw_sample_solv = str(raw_s.get("sample_solvent", "") or "").strip()
            sample_solvent = validate_solvent(raw_sample_solv) if raw_sample_solv else solvent

            def _validate_solvent_source(raw_entry: Dict[str, Any], label_suffix: str = "") -> Dict[str, Any]:
                try:
                    entry_plate = int(raw_entry.get("source_plate", source_plate))
                    entry_pos = int(raw_entry.get("source_pos", source_pos))
                    entry_fill_ml = float(raw_entry.get("source_fill_ml", source_fill_ml))
                except Exception as exc:
                    raise ValueError(f"Stage {s_idx + 1}{label_suffix}: invalid numeric solvent source parameters.") from exc
                if not math.isfinite(entry_fill_ml):
                    raise ValueError(f"Stage {s_idx + 1}{label_suffix}: source_fill_ml must be finite.")
                entry_kind = str(raw_entry.get("source_kind", raw_s.get("source_kind", "jar"))).strip().lower()
                if entry_kind not in {"jar", "bottle"}:
                    raise ValueError(f"Stage {s_idx + 1}{label_suffix}: source_kind must be 'jar' or 'bottle'.")
                entry_plate_info = _deck_plate_info(entry_plate, deck_layout)
                if entry_kind == "jar":
                    if entry_plate_info is not None:
                        if entry_plate_info.get("kind") != "jar" or not (0 <= entry_pos <= int(entry_plate_info.get("maxSlot", 1))):
                            raise ValueError(
                                f"Stage {s_idx + 1}{label_suffix}: 100 mL jar must be on a jar plate within its valid slots (plate{entry_plate} is {entry_plate_info.get('label')})."
                            )
                    elif entry_plate not in {6, 7} or not (0 <= entry_pos <= 1):
                        raise ValueError(f"Stage {s_idx + 1}{label_suffix}: 100 mL jar must be on plate6/plate7 pos 0–1.")
                    if not (5.0 <= entry_fill_ml <= 105.0):
                        raise ValueError(f"Stage {s_idx + 1}{label_suffix}: Jar fill volume must be between 5 and 105 mL.")
                else:
                    if entry_plate_info is not None:
                        if entry_plate_info.get("kind") != "bottle" or not (0 <= entry_pos <= int(entry_plate_info.get("maxSlot", 7))):
                            raise ValueError(
                                f"Stage {s_idx + 1}{label_suffix}: 20/40 mL bottle must be on a bottle plate within its valid slots (plate{entry_plate} is {entry_plate_info.get('label')})."
                            )
                    elif entry_plate not in {3, 4, 5} or not (0 <= entry_pos <= 7):
                        raise ValueError(f"Stage {s_idx + 1}{label_suffix}: 20/40 mL bottle must be on plate3–5 pos 0–7.")
                    if not (1.0 <= entry_fill_ml <= 42.0):
                        raise ValueError(f"Stage {s_idx + 1}{label_suffix}: Bottle fill volume must be between 1 and 42 mL.")
                return {
                    "source_kind": entry_kind,
                    "source_plate": entry_plate,
                    "source_pos": entry_pos,
                    "source_fill_ml": round(entry_fill_ml, 2),
                }

            raw_sources_list = raw_s.get("solvent_sources")
            cleaned_sources: List[Dict[str, Any]] = []
            if raw_sources_list is not None:
                if not isinstance(raw_sources_list, list) or not (1 <= len(raw_sources_list) <= 6):
                    raise ValueError(f"Stage {s_idx + 1}: solvent_sources must be a list of 1 to 6 containers.")
                for src_i, raw_entry in enumerate(raw_sources_list):
                    if not isinstance(raw_entry, dict):
                        raise ValueError(f"Stage {s_idx + 1} source #{src_i + 1}: must be an object.")
                    cleaned_sources.append(
                        _validate_solvent_source(raw_entry, f" source #{src_i + 1}" if src_i > 0 else "")
                    )
            else:
                cleaned_sources.append(_validate_solvent_source(raw_s))

            primary_source = cleaned_sources[0]

            dispense_order = str(raw_s.get("dispense_order", "solvent_first")).strip().lower()
            if dispense_order not in {"solvent_first", "sample_first"}:
                raise ValueError(f"Stage {s_idx + 1}: dispense_order must be 'solvent_first' or 'sample_first'.")
            if not (0 <= mix_cycles <= 8):
                raise ValueError(f"Stage {s_idx + 1}: mix_cycles must be between 0 and 8.")

            stages_clean.append(
                {
                    "label": label,
                    "src_plate": src_plate,
                    "dst_plate": dst_plate,
                    "src_preset_id": src_preset_id,
                    "dst_preset_id": dst_preset_id,
                    "aliquot_ul": round(aliquot_ul, 2),
                    "solvent_ul": round(solvent_ul, 2),
                    "pre_dilute_source_ul": round(pre_dilute_ul, 2),
                    "solvent": solvent,
                    "sample_solvent": sample_solvent,
                    "source_kind": primary_source["source_kind"],
                    "source_plate": primary_source["source_plate"],
                    "source_pos": primary_source["source_pos"],
                    "source_fill_ml": primary_source["source_fill_ml"],
                    "solvent_sources": cleaned_sources,
                    "dispense_order": dispense_order,
                    "prewet": bool(raw_s.get("prewet", True)),
                    "mix_after": bool(raw_s.get("mix_after", True)),
                    "mix_cycles": mix_cycles,
                    "fresh_tip_per_vial": bool(raw_s.get("fresh_tip_per_vial", True)),
                }
            )

        raw_resume = p.get("resume_from")
        resume_clean: Optional[Dict[str, Any]] = None
        if isinstance(raw_resume, dict):
            try:
                r_stage = int(raw_resume.get("stage_index", 0))
                r_offset = int(raw_resume.get("well_offset", 0))
            except Exception as exc:
                raise ValueError("Invalid resume_from indices.") from exc
            r_phase = str(raw_resume.get("phase", "solvent")).strip().lower()
            if not (0 <= r_stage < len(stages_clean)):
                raise ValueError("resume_from.stage_index is out of range.")
            if r_phase not in {"pre_dilute", "solvent", "transfer"}:
                raise ValueError("resume_from.phase must be pre_dilute, solvent, or transfer.")
            if not (0 <= r_offset < len(wells_clean)):
                raise ValueError("resume_from.well_offset is out of range.")
            resume_clean = {"stage_index": r_stage, "phase": r_phase, "well_offset": r_offset}

        log_excel_path = str(p.get("log_excel_path", "") or "").strip().strip('"').strip("'")
        if log_excel_path:
            if len(log_excel_path) > 400 or "\x00" in log_excel_path:
                raise ValueError("Invalid Excel log path.")
            if any(part == ".." for part in log_excel_path.replace("\\", "/").split("/")) or not log_excel_path.lower().endswith(".xlsx"):
                raise ValueError("Excel log path must point to a safe .xlsx file.")
            if is_protected_system_path(log_excel_path):
                raise ValueError("Cannot write dilution logs inside system folders or UNC paths.")

        clean.update(
            {
                "crude_volume_ul": round(crude_ul, 2),
                "wells": wells_clean,
                "stages": stages_clean,
                "drop_tip_at_end": bool(p.get("drop_tip_at_end", True)),
                **({"resume_from": resume_clean} if resume_clean else {}),
                **({"log_excel_path": log_excel_path} if log_excel_path else {}),
            }
        )

    if cmd in {"inspect_reaction_xlsx", "native_reaction_start"}:
        excel_source = str(p.get("excel_source", "existing")).strip().lower()
        if excel_source not in {"existing", "robot_path", "upload"}:
            raise ValueError("excel_source must be existing, robot_path, or upload.")
        clean["excel_source"] = excel_source

        if excel_source == "existing":
            rel = str(p.get("excel_rel_path", "")).strip()
            if not rel or len(rel) > 300 or "\x00" in rel:
                raise ValueError("Choose a valid Excel (.xlsx) file from the Robot PC.")
            norm_parts = rel.replace("\\", "/").split("/")
            if any(part == ".." for part in norm_parts) or not rel.lower().endswith(".xlsx"):
                raise ValueError("Invalid Excel path — must be a safe .xlsx file inside the Robot PC run folder.")
            clean["excel_rel_path"] = rel
        elif excel_source == "robot_path":
            full_p = str(p.get("excel_full_path", "")).strip().strip('"').strip("'")
            if not full_p or len(full_p) > 400 or "\x00" in full_p:
                raise ValueError("Enter a valid Excel (.xlsx) file path on the Robot PC.")
            norm_parts = full_p.replace("\\", "/").split("/")
            if any(part == ".." for part in norm_parts) or not full_p.lower().endswith(".xlsx"):
                raise ValueError("Path must point directly to an .xlsx file (no '..' segments).")
            if is_protected_system_path(full_p):
                raise ValueError("Cannot open files inside system folders or network UNC paths.")
            clean["excel_full_path"] = full_p
        elif excel_source == "upload":
            fname = str(p.get("excel_filename", "robowski_reaction_run.xlsx")).strip()
            if not _SAFE_XLSX_FILENAME_RE.match(fname):
                raise ValueError(
                    "Invalid Excel filename. Use letters, numbers, underscores, hyphens, or dots ending in .xlsx."
                )
            b64 = str(p.get("excel_base64", "")).strip()
            if not b64 or len(b64) > 8_500_000:
                raise ValueError("Uploaded Excel file is missing or exceeds the 6 MB safety limit.")
            try:
                raw_bytes = base64.b64decode(b64, validate=True)
            except Exception as exc:
                raise ValueError("Uploaded Excel payload is not valid base64.") from exc
            if len(raw_bytes) == 0 or len(raw_bytes) > _MAX_UPLOAD_XLSX_BYTES:
                raise ValueError("Uploaded Excel file must be between 1 byte and 6 MB.")
            if not raw_bytes.startswith(b"PK\x03\x04"):
                raise ValueError("Uploaded file is not a valid OpenXML .xlsx workbook.")
            clean["excel_filename"] = fname
            clean["excel_base64"] = b64
            save_dir = str(p.get("save_dir", "")).strip().strip('"').strip("'")
            if save_dir:
                if len(save_dir) > 350 or "\x00" in save_dir:
                    raise ValueError("Invalid save folder path.")
                if any(part == ".." for part in save_dir.replace("\\", "/").split("/")):
                    raise ValueError("Save folder path cannot contain '..' segments.")
                if is_protected_system_path(save_dir):
                    raise ValueError("Cannot save recipes inside system folders or network UNC paths.")
                clean["save_dir"] = save_dir

        seq = str(p.get("sequence", "by_solvent")).strip().lower()
        if seq not in {"by_solvent", "by_vial"}:
            raise ValueError("sequence must be 'by_solvent' or 'by_vial'.")
        clean["sequence"] = seq
        clean["change_tip_every_dispense"] = bool(p.get("change_tip_every_dispense", False))
        clean["rerun_completed"] = bool(p.get("rerun_completed", False))

        raw_sel = p.get("selected_wells")
        if raw_sel is not None:
            if not isinstance(raw_sel, list) or len(raw_sel) > 384:
                raise ValueError("selected_wells must be a list of up to 384 well indices.")
            sel_clean: List[int] = []
            seen_sel: set[int] = set()
            for item in raw_sel:
                try:
                    wi = int(item)
                except Exception as exc:
                    raise ValueError("selected_wells entries must be integers.") from exc
                if not (0 <= wi <= 383):
                    raise ValueError("selected_wells values must be between 0 and 383.")
                if wi not in seen_sel:
                    seen_sel.add(wi)
                    sel_clean.append(wi)
            if sel_clean:
                clean["selected_wells"] = sel_clean

        if cmd == "native_reaction_start":
            clean["prewet_tip"] = bool(p.get("prewet_tip", True))
            try:
                pwt = int(p.get("prewet_tip_times", 1))
            except Exception as exc:
                raise ValueError("prewet_tip_times must be an integer.") from exc
            if not (1 <= pwt <= 3):
                raise ValueError("prewet_tip_times must be between 1 and 3.")
            clean["prewet_tip_times"] = pwt

            try:
                temp = float(p.get("reaction_temperature", 25.0))
            except Exception as exc:
                raise ValueError("reaction_temperature must be a number.") from exc
            if not math.isfinite(temp) or not (-20.0 <= temp <= 150.0):
                raise ValueError("reaction_temperature must be between -20 and 150 °C.")
            clean["reaction_temperature"] = round(temp, 2)

            try:
                plate_pause = float(p.get("pause_after_plate_min", 0.0))
            except Exception as exc:
                raise ValueError("pause_after_plate_min must be a number.") from exc
            if not math.isfinite(plate_pause) or not (0.0 <= plate_pause <= 180.0):
                raise ValueError("pause_after_plate_min must be between 0 and 180 minutes.")
            clean["pause_after_plate_min"] = round(plate_pause, 2)

            # Barcodes (comma-separated string or list of ints/strings)
            def _clean_barcodes(raw_b: Any, default_list: List[str]) -> List[str]:
                if isinstance(raw_b, list):
                    items = [str(x).strip()[:32] for x in raw_b if str(x).strip()]
                elif isinstance(raw_b, str) and raw_b.strip():
                    items = [tok.strip()[:32] for tok in raw_b.split(",") if tok.strip()]
                else:
                    items = list(default_list)
                return items[:12] if items else list(default_list)

            clean["plate_barcodes"] = _clean_barcodes(p.get("plate_barcodes"), ["1", "2", "3"])
            clean["plate_barcodes_for_dilution"] = _clean_barcodes(
                p.get("plate_barcodes_for_dilution"), ["0", "0", "0"]
            )

            # Optional per-plate calibrated preset IDs ("0"|"1"|"2" -> preset_id)
            raw_presets = p.get("plate_presets")
            presets_clean: Dict[str, str] = {}
            if isinstance(raw_presets, dict):
                for pk, pv in raw_presets.items():
                    pks = str(pk).strip()
                    if pks not in {"0", "1", "2"}:
                        continue
                    pvs = str(pv or "default_54").strip()[:64]
                    if pvs and re.match(r"^[a-zA-Z0-9_-]{1,64}$", pvs):
                        presets_clean[pks] = pvs
            if presets_clean:
                clean["plate_presets"] = presets_clean

            # Optional per-substance delays in minutes
            raw_delays = p.get("substance_delays_min")
            delays_clean: Dict[str, float] = {}
            if isinstance(raw_delays, dict):
                if len(raw_delays) > 40:
                    raise ValueError("Too many substance delay entries (max 40).")
                for dk, dv in raw_delays.items():
                    dks = str(dk).strip()[:80]
                    if not dks:
                        continue
                    try:
                        dvf = float(dv)
                    except Exception as exc:
                        raise ValueError(f"Delay for '{dks}' must be a number.") from exc
                    if not math.isfinite(dvf) or not (0.0 <= dvf <= 180.0):
                        raise ValueError(f"Delay for '{dks}' must be between 0 and 180 minutes.")
                    if dvf > 0.0:
                        delays_clean[dks] = round(dvf, 2)
            if delays_clean:
                clean["substance_delays_min"] = delays_clean

            clean["drop_tip_at_end"] = bool(p.get("drop_tip_at_end", True))
            clean["create_backup_file"] = bool(p.get("create_backup_file", True))
            clean["create_backup_sheets"] = bool(p.get("create_backup_sheets", True))

    if cmd in {"resume_checkpoint", "discard_checkpoint"}:
        jtype = str(p.get("job_type", "")).strip().lower()
        if jtype not in {"reaction", "native_dilution", "plate_transfer"}:
            raise ValueError("job_type must be reaction, native_dilution, or plate_transfer.")
        clean["job_type"] = jtype

    return clean


class PinRateLimiter:
    """
    Thread-safe PIN brute-force protection: locks a client key for `lockout_sec`
    after `max_attempts` consecutive wrong PINs.
    """

    def __init__(self, max_attempts: int = 5, lockout_sec: float = 300.0) -> None:
        self.max_attempts = max(1, int(max_attempts))
        self.lockout_sec = max(1.0, float(lockout_sec))
        self._lock = threading.Lock()
        self._state: Dict[str, Dict[str, Any]] = {}

    def check_locked(self, client_key: str, now_mono: Optional[float] = None) -> Optional[int]:
        now = time.monotonic() if now_mono is None else float(now_mono)
        with self._lock:
            entry = self._state.get(client_key)
            if not entry:
                return None
            locked_until = float(entry.get("lockedUntil", 0.0))
            if locked_until > now:
                return max(1, int(math.ceil(locked_until - now)))
            if locked_until > 0.0:
                entry["lockedUntil"] = 0.0
                entry["failures"] = 0
            return None

    def record_failure(self, client_key: str, now_mono: Optional[float] = None) -> Tuple[int, Optional[int]]:
        now = time.monotonic() if now_mono is None else float(now_mono)
        with self._lock:
            entry = self._state.setdefault(client_key, {"failures": 0, "lockedUntil": 0.0})
            if float(entry["lockedUntil"]) > now:
                rem = max(1, int(math.ceil(float(entry["lockedUntil"]) - now)))
                return (int(entry["failures"]), rem)
            entry["failures"] = int(entry["failures"]) + 1
            if entry["failures"] >= self.max_attempts:
                entry["lockedUntil"] = now + self.lockout_sec
                return (entry["failures"], int(math.ceil(self.lockout_sec)))
            return (entry["failures"], None)

    def record_success(self, client_key: str) -> None:
        with self._lock:
            self._state.pop(client_key, None)


def _canonical_relay_payload(cmd_id: str, command: str, params: Dict[str, Any], issued_at: float) -> bytes:
    canonical = json.dumps(
        {
            "id": str(cmd_id),
            "command": str(command),
            "params": params if isinstance(params, dict) else {},
            "issuedAt": round(float(issued_at), 3),
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return canonical.encode("utf-8")


def sign_relay_command(
    relay_token: str,
    cmd_id: str,
    command: str,
    params: Dict[str, Any],
    issued_at: float,
) -> str:
    """
    Produces an HMAC-SHA256 signature proving the personal PC backend authenticated
    the user's PIN and issued this exact command—without ever transmitting the PIN
    over the relay payload.
    """
    secret = (relay_token or "").strip()
    if not secret:
        raise ValueError("Relay token is required to sign relayed robot commands.")
    msg = _canonical_relay_payload(cmd_id, command, params, issued_at)
    return hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def verify_relay_command(
    relay_token: str,
    cmd_id: str,
    command: str,
    params: Dict[str, Any],
    issued_at: float,
    signature: str,
    now_ts: Optional[float] = None,
    max_age_sec: float = 60.0,
) -> Tuple[bool, str]:
    secret = (relay_token or "").strip()
    if not secret:
        return (False, "Relay token is not configured on the Robot PC.")
    sig = (signature or "").strip()
    if not sig:
        return (False, "Missing signed command token from personal PC backend.")
    now = time.time() if now_ts is None else float(now_ts)
    age = abs(now - float(issued_at))
    if age > max_age_sec:
        return (False, f"Relayed command expired ({int(age)}s old).")
    expected = sign_relay_command(secret, cmd_id, command, params, issued_at)
    if not hmac.compare_digest(sig, expected):
        return (False, "Invalid command signature — check that relay_token.txt matches on both PCs.")
    return (True, "OK")


_COMMAND_DISPLAY_NAMES: Dict[str, str] = {
    "init_hardware": "Connect & Home",
    "disconnect_hardware": "Release for main.py",
    "home_xy": "Home XY",
    "recover_and_home": "Recover & Re-Home",
    "move_idle": "Park Arm",
    "move_z_traverse": "Raise to Safe Height",
    "kill_alarm": "Clear Alarm",
    "emergency_stop": "Software Stop",
    "pick_tip": "Pick Tip",
    "discard_tip": "Drop Tip",
    "change_tip": "Change Tip",
    "check_tip_status": "Check Tip Sensor",
    "reload_tip_rack": "Reload Tip Rack",
    "mark_tips_used": "Skip Used Tips",
    "move_to_container": "Move Over Slot",
    "move_to_plate_well": "Move Over Well",
    "read_xy_position": "Read Position",
    "move_to_trash": "Move to Trash",
    "move_to_balance": "Move to Balance",
    "move_to_nanodrop": "Move to NanoDrop",
    "move_xy_rel": "XY Jog",
    "move_z": "Move Z",
    "move_z_rel": "Z Jog",
    "check_liquid_level": "Check Liquid Level",
    "balance_door_open": "Open Balance Door",
    "balance_door_close": "Close Balance Door",
    "balance_tare": "Tare Balance",
    "balance_read": "Read Balance",
    "read_instrument_status": "Read Zeus Status",
    "single_transfer": "Quick Transfer",
    "plate_transfer_start": "Plate Transfer",
    "plate_transfer_pause": "Pause Plate Transfer",
    "plate_transfer_resume": "Resume Plate Transfer",
    "native_dilute_start": "Native Diluter",
    "inspect_reaction_xlsx": "Inspect Reaction Workbook",
    "native_reaction_start": "Native Reaction Runner",
    "native_reaction_pause": "Pause Reaction",
    "native_reaction_resume": "Resume Reaction",
    "native_reaction_stop": "Stop Reaction",
    "native_reaction_skip_failed": "Skip Failed Dispense",
    "native_reaction_retry_failed": "Retry Failed Dispense",
    "native_reaction_skip_delay": "Skip Reagent Delay",
    "resume_checkpoint": "Resume Interrupted Run",
    "discard_checkpoint": "Discard Run Checkpoint",
    "run_robowski_script": "Run Robowski Script",
    "nanodrop_connect": "Connect NanoDrop",
    "nanodrop_disconnect": "Release NanoDrop",
    "nanodrop_lid_open": "Open NanoDrop Lid",
    "nanodrop_lid_close": "Close NanoDrop Lid",
    "nanodrop_lid_half_open": "Half-Open NanoDrop Lid",
    "nanodrop_flush": "Flush NanoDrop",
    "nanodrop_dry": "Dry NanoDrop",
    "nanodrop_wash_cycle": "NanoDrop Wash Cycle",
    "nanodrop_close_all": "Close NanoDrop Valves",
}


def _describe_com_port(port: str) -> str:
    up = port.upper()
    if up == "COM5":
        return f"{up} (XY gantry)"
    if up in {"COM4", "COM6"}:
        return f"{up} (NanoDrop Arduino)"
    return up


def format_friendly_hardware_error(command: str, exc: Any) -> str:
    """
    Translates raw Windows / pyserial / Kvaser CAN / Zeus / GRBL exceptions into
    clear, legible plain-English messages with actionable recovery steps.
    """
    label = _COMMAND_DISPLAY_NAMES.get((command or "").strip(), (command or "Robot command").replace("_", " ").title())
    raw = str(exc or "").strip()
    low = raw.lower()
    exc_type = type(exc).__name__ if isinstance(exc, BaseException) else ""

    # 1. Windows serial port already locked by main.py / diluter.py / IDE / duplicate helper
    com_match = re.search(r"\b(COM\d+)\b", raw, re.IGNORECASE)
    port_desc = _describe_com_port(com_match.group(1)) if com_match else "the robot USB serial port"
    if (
        "permissionerror" in low
        or "access is denied" in low
        or "resource busy" in low
        or "errno 13" in low
        or "device or resource busy" in low
    ) and ("com" in low or "port" in low or "serial" in low):
        return (
            f"{label} failed: Port {port_desc} is already in use by another program. "
            "Close main.py, diluter.py, PyCharm/Spyder, or any extra robot helper window on the Robot PC, then try again."
        )

    # 2. Serial port missing / cable unplugged / controller powered off
    if (
        "filenotfounderror" in low
        or "cannot find the file specified" in low
        or "no such file or directory" in low
    ) and ("com" in low or "port" in low or "serial" in low):
        return (
            f"{label} failed: Port {port_desc} was not found on the Robot PC. "
            "Check that the USB cable is plugged in and the controller is powered on."
        )

    # 3. USB dropped mid-command (ClearCommError / WriteFile / SerialException)
    if (
        "clearcommerror" in low
        or "writefile failed" in low
        or "device does not recognize" in low
        or "attempting to use a port that is not open" in low
        or "port is not open" in low
    ):
        return (
            f"{label} failed: Lost USB connection to {port_desc}. "
            "Check the USB cable, click 'Release for main.py', and reconnect."
        )

    # 4. Kvaser CAN / Zeus connection failure
    if any(k in low for k in ("canlib", "kvaser", "canerror", "busoff", "can bus", "can_err", "no channels")):
        return (
            f"{label} failed: Could not connect to Zeus over the Kvaser CAN adapter. "
            "Make sure Zeus is powered ON, the Kvaser USB cable is plugged in, and no other script (like main.py) is using Zeus."
        )

    # 5. Tip pickup sensor did not detect a tip
    if "no tip is picked up" in low:
        return (
            f"{label} failed: Zeus tried to pick a tip, but the tip sensor says no tip was attached. "
            "Check that tips are physically present at that rack slot, or click 'Skip Used Tips' / 'Reload Tip Rack' to sync the rack."
        )

    # 6. GRBL Alarm / limit switch
    if any(k in low for k in ("alarm:", "hard limit", "soft limit", "homing fail", "grbl")):
        return (
            f"{label} failed: The XY gantry is in an Alarm lock (limit switch or interrupted move). "
            "Make sure the deck is clear, click 'Clear Alarm', then click 'Connect & Home'."
        )

    # 7. Zeus hardware errors (e.g. empty tube 81, Z collision, E-stop latch)
    if "zeuserror" in exc_type.lower() or "zeuserror" in low or "zeus can not go deeper" in low:
        if "can not go deeper" in low:
            return f"{label} failed: Requested Z depth is below the safe vial bottom floor (max 2200)."
        if "81" in low and ("empty" in low or "er81" in low):
            return f"{label} failed: Zeus reported an empty vial / no liquid detected during aspiration."
        return (
            f"{label} failed: Zeus reported a hardware error ({raw or 'check Zeus status'}). "
            "Click 'Clear Alarm' — or power-cycle Zeus if its red error latch stays on."
        )

    # 7b. Traverse height safety lock on XY jog
    if "traverse" in low or ("safe" in low and "height" in low):
        return (
            f"{label} blocked to prevent a sideways crash: The pipette arm is lowered below safe travel height (z = 880). "
            "Click 'Raise Z Safe' first for big moves, or use the ≤ 10 mm XY buttons inside Plate Calibration "
            "(which lift, jog, and dip back down safely)."
        )

    # 8. Already clear human-readable message from our own guards
    if raw:
        return f"{label} failed: {raw}"
    return f"{label} failed due to an unexpected {exc_type or 'hardware'} error on the Robot PC."

