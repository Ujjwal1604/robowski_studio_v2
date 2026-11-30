#!/usr/bin/env python3
"""
Robowski Studio — Headless PySimpleGUI Runner for Existing Robowski Scripts
===========================================================================
Executes your UNMODIFIED scripts inside `zeus-pipetter/`:
  - `main_auto_liquid_height.py`
  - `main.py`
  - `diluter.py`
  - `measure_spectrum.py`

How it works without editing a single line of your `robowski` repo:
  All four scripts gather user inputs through `PySimpleGUI.Window(...).read()`.
  This launcher registers a lightweight, deterministic in-memory `PySimpleGUI`
  module in `sys.modules['PySimpleGUI']` before running the target script via
  `runpy.run_path(script_path, run_name='__main__')`. Every window that opens
  logs its title and summary to stdout and returns the exact values you chose
  in the Robowski Studio UI.
"""

from __future__ import annotations

import argparse
import json
import os
import runpy
import sys
import time
import types
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


ALLOWED_SCRIPTS: Dict[str, str] = {
    "main_auto_liquid_height": "main_auto_liquid_height.py",
    "main": "main.py",
    "diluter": "diluter.py",
    "measure_spectrum": "measure_spectrum.py",
}


class _Widget:
    def __init__(self, kind: str, *args: Any, **kwargs: Any) -> None:
        self.kind = kind
        self.args = args
        self.kwargs = kwargs
        self.text = str(args[0]) if args and isinstance(args[0], str) else str(kwargs.get("text", ""))
        self.key = kwargs.get("key", kwargs.get("k"))
        self.default = kwargs.get("default_text", kwargs.get("default", kwargs.get("default_value")))
        self.values = kwargs.get("values")
        self.headings = kwargs.get("headings")
        self.layout = args[0] if kind in {"Column", "Frame"} and args and isinstance(args[0], list) else None


def _flatten_widgets(layout: Any) -> List[_Widget]:
    out: List[_Widget] = []
    if isinstance(layout, _Widget):
        out.append(layout)
        if layout.layout is not None:
            out.extend(_flatten_widgets(layout.layout))
        return out
    if isinstance(layout, (list, tuple)):
        for item in layout:
            out.extend(_flatten_widgets(item))
    return out


def _collect_text(widgets: List[_Widget]) -> str:
    parts: List[str] = []
    for w in widgets:
        if w.kind in {"Text", "Button", "Radio", "Checkbox", "Multiline"} and w.text:
            parts.append(w.text)
    return "\n".join(parts)


def _format_table_lines(widgets: List[_Widget]) -> List[str]:
    lines: List[str] = []
    for w in widgets:
        if w.kind == "Table" and isinstance(w.values, list):
            if isinstance(w.headings, list) and w.headings:
                lines.append(" | ".join(str(h) for h in w.headings))
            for row in w.values:
                if isinstance(row, (list, tuple)):
                    lines.append(" | ".join(str(c) for c in row))
    return lines


def build_pysimplegui_shim(script_key: str, cfg: Dict[str, Any]) -> types.ModuleType:
    """
    Creates a drop-in headless `PySimpleGUI` module tailored to the four
    Robowski `zeus-pipetter` scripts and `prepare_reaction.py`.
    """
    mod = types.ModuleType("PySimpleGUI")
    mod.WIN_CLOSED = None  # type: ignore[attr-defined]
    mod.WINDOW_CLOSED = None  # type: ignore[attr-defined]

    def _noop(*_args: Any, **_kwargs: Any) -> None:
        return None

    mod.theme = _noop  # type: ignore[attr-defined]
    mod.set_options = _noop  # type: ignore[attr-defined]
    mod.change_look_and_feel = _noop  # type: ignore[attr-defined]

    def _make_factory(kind: str):
        def _factory(*args: Any, **kwargs: Any) -> _Widget:
            return _Widget(kind, *args, **kwargs)
        return _factory

    for name, kind in (
        ("Text", "Text"),
        ("T", "Text"),
        ("Input", "Input"),
        ("InputText", "Input"),
        ("I", "Input"),
        ("FileBrowse", "FileBrowse"),
        ("FolderBrowse", "FolderBrowse"),
        ("Button", "Button"),
        ("B", "Button"),
        ("Submit", "Button"),
        ("Cancel", "Button"),
        ("OK", "Button"),
        ("Ok", "Button"),
        ("Yes", "Button"),
        ("No", "Button"),
        ("Radio", "Radio"),
        ("Checkbox", "Checkbox"),
        ("CB", "Checkbox"),
        ("Table", "Table"),
        ("Column", "Column"),
        ("Col", "Column"),
        ("Frame", "Frame"),
        ("Multiline", "Multiline"),
        ("InputCombo", "Combo"),
        ("Combo", "Combo"),
        ("VSeperator", "Separator"),
        ("VSeparator", "Separator"),
        ("VerticalSeparator", "Separator"),
        ("HSeperator", "Separator"),
        ("HSeparator", "Separator"),
        ("HorizontalSeparator", "Separator"),
        ("Push", "Separator"),
    ):
        setattr(mod, name, _make_factory(kind))

    def _popup(*args: Any, **kwargs: Any) -> str:
        msg = " ".join(str(a) for a in args)
        title = kwargs.get("title", "Popup")
        print(f"[Robowski UI Popup: {title}] {msg}", flush=True)
        return "OK"

    def _popup_yes_no(*args: Any, **kwargs: Any) -> str:
        msg = " ".join(str(a) for a in args)
        print(f"[Robowski UI Popup Yes/No] {msg} -> Yes", flush=True)
        return "Yes"

    mod.popup = _popup  # type: ignore[attr-defined]
    mod.popup_ok = _popup  # type: ignore[attr-defined]
    mod.popup_error = _popup  # type: ignore[attr-defined]
    mod.popup_warning = _popup  # type: ignore[attr-defined]
    mod.popup_yes_no = _popup_yes_no  # type: ignore[attr-defined]
    mod.Popup = _popup  # type: ignore[attr-defined]
    mod.PopupOK = _popup  # type: ignore[attr-defined]
    mod.PopupError = _popup  # type: ignore[attr-defined]
    mod.PopupYesNo = _popup_yes_no  # type: ignore[attr-defined]

    excel_path = str(cfg.get("excel_path") or "")

    def _resolve_window(title: str, layout: Any) -> Tuple[Any, Dict[Any, Any]]:
        widgets = _flatten_widgets(layout)
        body_text = _collect_text(widgets)
        lower_title = (title or "").strip().lower()
        lower_body = body_text.lower()
        input_keys = [w.key for w in widgets if w.kind == "Input" and w.key is not None]

        # ------------------------------------------------------------------
        # 1. prepare_reaction.py (shared by main.py & main_auto_liquid_height.py)
        # ------------------------------------------------------------------
        if lower_title == "excel file path" or "-FILE_PATH-" in input_keys:
            vals = {
                "-FILE_PATH-": excel_path,
                "-PLATE_BARCODES-": str(cfg.get("plate_barcodes") or "1"),
                "-PLATE_DILUTION-": str(cfg.get("plate_dilution") or "0"),
                "-REACTION_TEMPERATURE-": str(cfg.get("reaction_temperature", 26)),
            }
            print(
                f"[Robowski UI] Auto-filled 'Excel file path': file={Path(excel_path).name}, "
                f"plates={vals['-PLATE_BARCODES-']}, dilution={vals['-PLATE_DILUTION-']}, T={vals['-REACTION_TEMPERATURE-']} C",
                flush=True,
            )
            return ("Submit", vals)

        if lower_title == "check the input":
            print("[Robowski UI] Confirmed 'Check the input' -> Yes, proceed", flush=True)
            return ("Yes, proceed", {})

        if lower_title.startswith("all the reactions have been run"):
            ans = "Yes" if bool(cfg.get("rerun_completed", False)) else "No"
            print(f"[Robowski UI] 'All the reactions have been run' -> {ans}", flush=True)
            return (ans, {})

        if lower_title == "continue previous run?":
            ans = "Yes" if bool(cfg.get("continue_previous", False)) else "No"
            print(f"[Robowski UI] 'Continue previous run?' -> {ans}", flush=True)
            return (ans, {})

        # ------------------------------------------------------------------
        # 2. main_auto_liquid_height.py
        # ------------------------------------------------------------------
        if lower_title == "initial liquid level":
            src = str(cfg.get("initial_level_source") or "volume").strip()
            use_vol = src != "liquid_surface_height"
            print(
                f"[Robowski UI] 'Initial liquid level' -> {'volume (uL)' if use_vol else 'liquid_surface_height (Zeus z)'}",
                flush=True,
            )
            return ("OK", {"volume": use_vol, "liquid_surface_height": not use_vol})

        if lower_title == "check stock solution volumes":
            table_lines = _format_table_lines(widgets)
            if table_lines:
                print("[Robowski UI] Computed stock solution heights & volumes:", flush=True)
                for ln in table_lines:
                    print(f"    {ln}", flush=True)
            has_warning = "warning:" in lower_body
            if has_warning:
                for w in widgets:
                    if w.kind == "Text" and "warning:" in w.text.lower():
                        print(f"[Robowski UI] {w.text}", flush=True)
            if has_warning and bool(cfg.get("abort_on_volume_warning", False)):
                print("[Robowski UI] Aborting because 'Stop if volume warning' is enabled -> No, stop", flush=True)
                return ("No, stop", {})
            print("[Robowski UI] Confirmed 'Check stock solution volumes' -> Yes, proceed", flush=True)
            return ("Yes, proceed", {})

        # ------------------------------------------------------------------
        # 3. main.py
        # ------------------------------------------------------------------
        if lower_title == "time delay option":
            use_delay = bool(cfg.get("enable_time_delay", False))
            ans = "YES" if use_delay else "NO"
            print(f"[Robowski UI] 'Time Delay Option' -> {ans}", flush=True)
            return (ans, {})

        if lower_title == "substance delays":
            delays_cfg = cfg.get("substance_delays") if isinstance(cfg.get("substance_delays"), dict) else {}
            vals = {}
            for k in input_keys:
                raw_v = delays_cfg.get(str(k), 0)
                vals[k] = str(raw_v)
            print(f"[Robowski UI] 'Substance Delays' -> {vals}", flush=True)
            return ("Submit", vals)

        if lower_title == "pipetting method selection":
            method = str(cfg.get("pipetting_method") or "by_solvent").strip()
            if method not in {"by_solvent", "by_vial"}:
                method = "by_solvent"
            print(f"[Robowski UI] 'Pipetting Method Selection' -> {method}", flush=True)
            return (method, {})

        # ------------------------------------------------------------------
        # 4. Shared 'Yes or No Input' radio dialog (main.py / diluter.py / measure_spectrum.py)
        # ------------------------------------------------------------------
        if lower_title == "yes or no input":
            if "wash nanodrop pedestal" in lower_body:
                val = bool(cfg.get("wash_pedestal", True))
                print(f"[Robowski UI] 'Wash Nanodrop pedestal?' -> {'Yes' if val else 'No'}", flush=True)
                return ("OK", {"yes": val, "no": not val})
            if "liquid surface height" in lower_body:
                val = bool(cfg.get("check_liquid_height", False))
                print(f"[Robowski UI] 'Check liquid surface height in vials?' -> {'Yes' if val else 'No'}", flush=True)
                return ("OK", {"yes": val, "no": not val})
            return ("OK", {"yes": True, "no": False})

        # ------------------------------------------------------------------
        # 5. diluter.py
        # ------------------------------------------------------------------
        if lower_title == "crude volume input" or "CRUDE_VOL" in input_keys:
            crude_v = int(round(float(cfg.get("crude_volume_ul", 500))))
            print(f"[Robowski UI] 'Crude Volume Input' -> {crude_v} uL", flush=True)
            return ("Submit", {"CRUDE_VOL": str(crude_v)})

        if lower_title == "excel file":
            print(f"[Robowski UI] 'Excel file' -> {excel_path}", flush=True)
            return ("Submit", {0: excel_path})

        if lower_title == "volume input" or "VOLUME1" in input_keys:
            vols = cfg.get("dilution_volumes") if isinstance(cfg.get("dilution_volumes"), list) else [0, 0, 0, 0, 0, 0]
            padded = [int(round(float(vols[i]))) if i < len(vols) else 0 for i in range(6)]
            vals = {f"VOLUME{i + 1}": str(padded[i]) for i in range(6)}
            print(f"[Robowski UI] 'Volume Input' -> {padded}", flush=True)
            return ("Submit", vals)

        if lower_title == "event id setup" or "A_start_alpha" in input_keys:
            ev_ids = cfg.get("event_ids") if isinstance(cfg.get("event_ids"), dict) else {}
            ordered_keys = [
                ("A_start_alpha", 0),
                ("A_end_alpha", 53),
                ("A_start_beta", 0),
                ("A_end_beta", 53),
                ("A_start_gamma", 0),
                ("A_end_gamma", 53),
                ("B_start_alpha", 0),
                ("B_end_alpha", 53),
                ("B_start_beta", 0),
                ("B_end_beta", 53),
                ("B_start_gamma", 0),
                ("B_end_gamma", 53),
            ]
            vals = {k: str(int(ev_ids.get(k, default_v))) for k, default_v in ordered_keys}
            print(f"[Robowski UI] 'Event ID Setup' -> {vals}", flush=True)
            return ("Submit", vals)

        if lower_title == "visible / invisible element demo" or "dilution summary" in lower_body:
            print("[Robowski UI] Dilution Summary:", flush=True)
            for ln in body_text.splitlines():
                if ln.strip():
                    print(f"    {ln.strip()}", flush=True)
            print("[Robowski UI] Confirmed Dilution Summary -> Correct, proceed!", flush=True)
            return ("Correct, proceed!", {})

        # ------------------------------------------------------------------
        # 6. measure_spectrum.py + shared 'Dilution' titled windows
        # ------------------------------------------------------------------
        if lower_title == "yes or no":
            if "uuid" in lower_body:
                ans = "Yes" if bool(cfg.get("match_uuid", True)) else "No"
                print(f"[Robowski UI] 'Spectrum match to UUID?' -> {ans}", flush=True)
                return (ans, {})
            if "blanking" in lower_body or "prepared the software" in lower_body:
                ans = "Yes" if bool(cfg.get("blanking_confirmed", False)) else "No"
                print(f"[Robowski UI] 'Prepared NanoDrop software and done blanking?' -> {ans}", flush=True)
                return (ans, {})
            print(f"[Robowski UI] 'Yes or No' ({body_text.strip()}) -> Yes", flush=True)
            return ("Yes", {})

        if lower_title == "plate barcode":
            pb = str(cfg.get("plate_barcode") or "1").strip()
            print(f"[Robowski UI] 'Plate barcode' -> {pb}", flush=True)
            return ("Submit", {0: pb})

        if lower_title == "dilution":
            if "which plate do you want to dilute" in lower_body:
                src_pb = str(cfg.get("source_plate_barcode") or "1").strip()
                print(f"[Robowski UI] Source plate to dilute -> {src_pb}", flush=True)
                return ("Submit", {0: src_pb})
            if "dilute 2 times" in lower_body or "second destination plate" in lower_body:
                d0 = str(cfg.get("dest_barcode_0") or "2").strip()
                d1 = str(cfg.get("dest_barcode_1") or "0").strip()
                print(f"[Robowski UI] Two-stage destination plates -> {d0}, {d1}", flush=True)
                return ("Submit", {0: d0, 1: d1})
            if "dilute 1 time" in lower_body or "destination plate for plate" in lower_body:
                d0 = str(cfg.get("dest_barcode_0") or "2").strip()
                print(f"[Robowski UI] Single-stage destination plate -> {d0}", flush=True)
                return ("Submit", {0: d0})
            if "starting and ending id" in lower_body or "only do ids" in lower_body:
                s_id = str(int(cfg.get("start_id", 0)))
                e_id = str(int(cfg.get("end_id", 53)))
                only_csv = str(cfg.get("only_do_ids") or "").strip()
                print(
                    f"[Robowski UI] Spectrum well range -> start={s_id}, end={e_id}, only={only_csv or '(all)'}",
                    flush=True,
                )
                return ("Submit", {0: s_id, 1: e_id, 2: only_csv})
            # Fallback for load_plate_container_id_by_pysimplegui
            return ("Submit", {0: str(cfg.get("plate_container_id", 0))})

        raise RuntimeError(
            f"Unexpected PySimpleGUI prompt encountered in {script_key}: title={title!r}, text={body_text[:200]!r}"
        )

    class _HeadlessWindow:
        def __init__(self, title: str, layout: Any, *_args: Any, **_kwargs: Any) -> None:
            self.title = title
            self.layout = layout
            self._reads = 0

        def read(self, *args: Any, **kwargs: Any) -> Tuple[Any, Dict[Any, Any]]:
            self._reads += 1
            if (self.title or "").strip().lower() == "timer":
                timeout_ms = kwargs.get("timeout", args[0] if args else 1000)
                try:
                    sleep_s = max(0.0, min(1.0, float(timeout_ms) / 1000.0))
                except (TypeError, ValueError):
                    sleep_s = 1.0
                if self._reads == 1:
                    print("[Robowski UI] Running inter-substance delay timer...", flush=True)
                if sleep_s > 0:
                    time.sleep(sleep_s)
                return ("__TIMEOUT__", {})
            if self._reads > 3:
                return (None, {})
            return _resolve_window(self.title, self.layout)

        def close(self) -> None:
            return None

        def __getitem__(self, _key: Any) -> Any:
            return types.SimpleNamespace(update=lambda *a, **k: None)

    mod.Window = _HeadlessWindow  # type: ignore[attr-defined]
    return mod


def run_robowski_script(config: Dict[str, Any]) -> int:
    script_key = str(config.get("script") or "").strip()
    if script_key not in ALLOWED_SCRIPTS:
        raise ValueError(f"Unsupported script '{script_key}'. Allowed: {', '.join(sorted(ALLOWED_SCRIPTS))}")

    zeus_dir_raw = str(config.get("zeus_dir") or "").strip()
    if not zeus_dir_raw:
        raise ValueError("zeus_dir is required.")
    zeus_dir = Path(zeus_dir_raw).expanduser().resolve()
    if not zeus_dir.is_dir():
        raise FileNotFoundError(f"zeus-pipetter directory not found: {zeus_dir}")

    script_filename = ALLOWED_SCRIPTS[script_key]
    script_path = (zeus_dir / script_filename).resolve()
    if not str(script_path).startswith(str(zeus_dir) + os.sep) or not script_path.is_file():
        raise FileNotFoundError(f"Script '{script_filename}' was not found inside {zeus_dir}")

    # Configure import paths and working directory exactly like running from PyCharm/terminal
    if str(zeus_dir) not in sys.path:
        sys.path.insert(0, str(zeus_dir))
    if zeus_dir.name.lower() == "zeus-pipetter" and str(zeus_dir.parent) not in sys.path:
        sys.path.insert(0, str(zeus_dir.parent))

    work_dir = zeus_dir
    if not (zeus_dir / "config").is_dir() and (zeus_dir.parent / "config").is_dir():
        work_dir = zeus_dir.parent
    os.chdir(str(work_dir))

    # Inject headless PySimpleGUI shim BEFORE the script imports PySimpleGUI or prepare_reaction
    shim = build_pysimplegui_shim(script_key, config)
    sys.modules["PySimpleGUI"] = shim

    print(f"[Robowski Runner] Launching {script_filename} from {zeus_dir}", flush=True)
    print(f"[Robowski Runner] Working directory: {work_dir}", flush=True)
    runpy.run_path(str(script_path), run_name="__main__")
    print(f"[Robowski Runner] Finished {script_filename} cleanly.", flush=True)
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description="Run an existing Robowski zeus-pipetter script headlessly from UI inputs.")
    parser.add_argument("--config", required=True, help="Path to JSON run configuration file.")
    parser.add_argument("--delete-config", action="store_true", help="Delete the temporary config JSON immediately after reading.")
    args = parser.parse_args()

    cfg_path = Path(args.config).expanduser().resolve()
    try:
        raw = cfg_path.read_text(encoding="utf-8")
        config = json.loads(raw)
    finally:
        if args.delete_config:
            try:
                cfg_path.unlink(missing_ok=True)
            except OSError:
                pass

    if not isinstance(config, dict):
        print("[Robowski Runner] Error: config must be a JSON object.", flush=True)
        sys.exit(2)

    try:
        code = run_robowski_script(config)
        sys.exit(code)
    except KeyboardInterrupt:
        print("[Robowski Runner] Interrupted by stop request.", flush=True)
        sys.exit(130)
    except Exception as exc:
        import traceback

        print(f"[Robowski Runner] ERROR: {exc}", flush=True)
        traceback.print_exc()
        sys.exit(1)


if __name__ == "__main__":
    main()
