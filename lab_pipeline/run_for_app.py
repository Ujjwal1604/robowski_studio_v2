"""Run the lab's own get_lanes.py on a given lane file, for Robowski Studio.

get_lanes.py is copied unchanged from the lab's python_api folder (see LICENSE.md). This runner only calls
its functions, because running get_lanes.py directly copies the lane file over the plate folder's own
lane_config.csv and writes into its lanes/ folder. Here the results go to a separate output folder instead:

    <out>/lane_<id>_densitogram.csv   the lab's densitogram files, written by get_lanes.process_lanes
    <out>/lane_config_used.csv        the lanes that were used
    <out>/app_curves.json             the same curves, bundled for the app

Usage:
    uv run --project lab_pipeline python lab_pipeline/run_for_app.py \
        --plate-folder <folder with uni_linint_corrected_*.npy> --config <lane csv> --agg mean --out <folder>
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import get_lanes as gl  # noqa: E402  (the lab's script, unchanged)

AGG_CHOICES = ["mean", "max", "savgol4_25max", "savgol4_25middle", "sides_2px", "savgol_automiddle"]
CHANNELS = ("UV254", "UV366", "White")
COLORS = ("red", "green", "blue")  # bundled as R, G, B per row


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--plate-folder", type=Path, required=True)
    p.add_argument("--config", type=Path, required=True)
    p.add_argument("--agg", default="mean", choices=AGG_CHOICES)
    p.add_argument("--out", type=Path, required=True)
    # the lab's default scale factors (same as get_lanes.py's command line defaults)
    p.add_argument("--scale-white", type=float, default=2100)
    p.add_argument("--scale-uv254", type=float, default=11000)
    p.add_argument("--scale-uv366", type=float, default=60000)
    a = p.parse_args()

    if not a.plate_folder.is_dir():
        raise SystemExit(f"Plate folder not found: {a.plate_folder}")
    try:
        image_paths = gl.find_images(a.plate_folder)
    except AssertionError as e:
        raise SystemExit(f"Need the three uni_linint_corrected_*.npy files (UV254, UV366, White) in the plate folder: {e}")

    lanes = gl.load_config(a.config)
    images = {ch: np.load(path) for ch, path in image_paths.items()}
    scale = {"White": a.scale_white, "UV254": a.scale_uv254, "UV366": a.scale_uv366}

    a.out.mkdir(parents=True, exist_ok=True)
    gl.process_lanes(images, lanes, scale, a.out, a.agg)        # the lab's code writes the densitogram CSVs
    gl.save_config(lanes, a.out / "lane_config_used.csv")

    bundle = {
        "method": a.agg,
        "plateFolder": str(a.plate_folder),
        "outFolder": str(a.out),
        "images": {ch: path.name for ch, path in image_paths.items()},
        "lanes": [],
    }
    for lane in lanes:
        df = pd.read_csv(a.out / f"lane_{lane['id']}_densitogram.csv")
        entry = {k: lane[k] for k in ("id", "x0", "y0", "length", "width", "direction_angle")}
        entry["rows"] = int(len(df))
        for ch in CHANNELS:
            rgb = np.stack([df[f"{ch}_{c}"].to_numpy(dtype=np.float64) for c in COLORS], axis=1)
            entry[ch] = [round(float(v), 4) for v in rgb.reshape(-1)]
        bundle["lanes"].append(entry)

    out_json = a.out / "app_curves.json"
    out_json.write_text(json.dumps(bundle))
    print(f"RESULT_JSON={out_json}", flush=True)


if __name__ == "__main__":
    main()
