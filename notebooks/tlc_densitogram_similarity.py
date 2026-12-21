# /// script
# requires-python = ">=3.10"
# dependencies = [
#     "marimo",
#     "numpy",
#     "pandas",
#     "scipy",
#     "pybaselines",
#     "plotly",
# ]
# ///

import marimo

__generated_with = "0.26.1"
app = marimo.App(width="full", app_title="TLC densitogram similarity")


@app.cell
def _():
    import io
    import re
    import zipfile
    from pathlib import Path

    import marimo as mo
    import numpy as np
    import pandas as pd
    import plotly.graph_objects as go
    from plotly.subplots import make_subplots
    from pybaselines.whittaker import arpls
    from scipy.ndimage import gaussian_filter1d, uniform_filter1d
    return (
        Path,
        arpls,
        gaussian_filter1d,
        go,
        io,
        make_subplots,
        mo,
        np,
        pd,
        re,
        uniform_filter1d,
        zipfile,
    )


@app.cell
def _(mo):
    mo.md(r"""
    # Whole-densitogram similarity of two TLC plates

    This notebook compares two 54-well TLC plates **lane by lane**, using the densitogram CSV files
    written by `get_lanes.py` (`lane_<n>_densitogram.csv`, one row per pixel along the lane,
    R, G, B columns for each light). Nothing here depends on any other program: every step is a
    short cell you can read and change.

    **The steps**

    1. Read the two folders.
    2. Turn R, G, B into one curve per light channel.
    3. Find the origin and the solvent front on every lane (and check them on a plate picture).
    4. Remove the background under the spots (arPLS baseline) and put every curve on an Rf scale from 0 to 1.
    5. Line up Plate B with Plate A (a run never has exactly the same front).
    6. Score each well: weighted correlation of the two curves, 100 % = identical shape.
    7. Plots: well maps, spread of scores, curve overlays.
    """)
    return


@app.cell
def _(mo):
    _args = mo.cli_args()
    path_a = mo.ui.text(value=str(_args.get("a") or ""), label="Plate A folder", full_width=True)
    path_b = mo.ui.text(value=str(_args.get("b") or ""), label="Plate B folder", full_width=True)
    upload_a = mo.ui.file(filetypes=[".csv", ".zip"], multiple=True, kind="area", label="…or drop Plate A's CSV files (or one .zip)")
    upload_b = mo.ui.file(filetypes=[".csv", ".zip"], multiple=True, kind="area", label="…or drop Plate B's CSV files (or one .zip)")
    name_a = mo.ui.text(value=str(_args.get("name-a") or "Plate A"), label="Name")
    name_b = mo.ui.text(value=str(_args.get("name-b") or "Plate B"), label="Name")
    method = mo.ui.dropdown(
        options=["mean", "automiddle_px_offset", "savgol_automiddle", "savgol4_25middle", "sides_2px"],
        value="mean",
        label="Lane method (sub-folder of lanes\\)",
    )
    channels = mo.ui.multiselect(
        options=["UV 254 nm", "UV 366 nm", "Visible"],
        value=["UV 254 nm", "UV 366 nm"],
        label="Channels to compare",
    )
    line_up = mo.ui.switch(value=True, label="Line up Plate B to Plate A")
    mo.vstack(
        [
            mo.md("## 1 · Choose the two plates"),
            mo.md(
                "Give the plate folder (the one with `lanes\\`), or the `lanes\\mean` folder itself. "
                "On molab, where your computer's folders can't be reached, drop the CSV files or a .zip of the folder instead."
            ),
            mo.hstack(
                [
                    mo.vstack([path_a, name_a, upload_a]),
                    mo.vstack([path_b, name_b, upload_b]),
                ],
                widths="equal",
                gap=2,
            ),
            mo.hstack([method, channels, line_up], justify="start", gap=2),
        ]
    )
    return channels, line_up, method, name_a, name_b, path_a, path_b, upload_a, upload_b


@app.cell
def _(Path, io, pd, re, zipfile):
    LANE_FILE = re.compile(r"lane_(\d+)_densitogram\.csv$", re.I)

    def lanes_from_path(path, method_name):
        """All lane CSVs of a folder: {lane number: table}. Accepts the plate folder or the method folder."""
        p = Path(path.strip().strip('"'))
        for c in (p / "lanes" / method_name, p / method_name, p):
            if c.is_dir():
                found = {int(LANE_FILE.search(f.name).group(1)): f for f in c.iterdir() if LANE_FILE.search(f.name)}
                if found:
                    return {k: pd.read_csv(f, index_col=0) for k, f in found.items()}, str(c)
        return {}, None

    def lanes_from_uploads(uploads, method_name):
        """Same, from uploaded CSV files or a .zip (a zip of the plate folder uses the chosen method's sub-folder)."""
        out = {}
        for u in uploads:
            if u.name.lower().endswith(".zip"):
                with zipfile.ZipFile(io.BytesIO(u.contents)) as z:
                    names = [n for n in z.namelist() if LANE_FILE.search(n)]
                    picked = [n for n in names if f"/{method_name}/" in "/" + n.replace("\\", "/")] or names
                    for n in picked:
                        out[int(LANE_FILE.search(n).group(1))] = pd.read_csv(io.BytesIO(z.read(n)), index_col=0)
            else:
                m = LANE_FILE.search(u.name)
                if m:
                    out[int(m.group(1))] = pd.read_csv(io.BytesIO(u.contents), index_col=0)
        return out

    return lanes_from_path, lanes_from_uploads


@app.cell
def _(
    lanes_from_path,
    lanes_from_uploads,
    method,
    mo,
    name_a,
    name_b,
    path_a,
    path_b,
    upload_a,
    upload_b,
):
    def _load(path, upload):
        if upload.value:
            return lanes_from_uploads(upload.value, method.value), f"{len(upload.value)} uploaded file(s)"
        if path.value.strip():
            lanes, where = lanes_from_path(path.value, method.value)
            return lanes, where or f"no lane CSVs found in {path.value}"
        return {}, "nothing chosen yet"

    _a, _src_a = _load(path_a, upload_a)
    _b, _src_b = _load(path_b, upload_b)
    mo.stop(
        not _a or not _b,
        mo.callout(mo.md(f"Choose both plates. Plate A: {_src_a} · Plate B: {_src_b}"), kind="warn"),
    )
    raw = {"A": _a, "B": _b}
    plate_names = {"A": name_a.value or "Plate A", "B": name_b.value or "Plate B"}
    mo.md(
        f"Loaded **{plate_names['A']}**: {len(_a)} lanes from `{_src_a}` · "
        f"**{plate_names['B']}**: {len(_b)} lanes from `{_src_b}`"
    )
    return plate_names, raw


@app.cell
def _(mo):
    mo.md(r"""
    ## 2 · One curve per light channel

    Each CSV row is the lab script's average colour across the lane at that pixel. One number per row is taken from it:

    | Channel | Number used | Spots appear as |
    |---|---|---|
    | UV 254 nm | the **green** value (the plate's F254 indicator glows green; compounds quench it) | dips |
    | UV 366 nm | the **brightest of R, G, B** (fluorescent compounds glow in their own colour) | peaks |
    | Visible | brightness **or colour** change from the bare silica: $\text{silica} - \max(\Delta\text{brightness},\ 0.72\cdot\Delta\text{colour})$, silica colour = the lane's own 55th-percentile R, G, B | dips |

    Brightness is the usual $0.299R + 0.587G + 0.114B$. Row 0 is the lane start (origin end).
    """)
    return


@app.cell
def _(np, raw):
    CHANNEL_LABEL = {"UV254": "UV 254 nm", "UV366": "UV 366 nm", "White": "Visible"}
    LABEL_CHANNEL = {v: k for k, v in CHANNEL_LABEL.items()}
    # +1: spots are brighter than the plate (peaks); -1: spots are darker (dips)
    SPOT_SIGN = {"UV254": -1, "UV366": +1, "White": -1}

    def _luma(r, g, b):
        return 0.299 * r + 0.587 * g + 0.114 * b

    def channel_curve(df, ch):
        r, g, b = (df[f"{ch}_{c}"].to_numpy(float) for c in ("red", "green", "blue"))
        if ch == "UV254":
            return g
        if ch == "UV366":
            return np.maximum(np.maximum(r, g), b)
        bg = [np.quantile(x, 0.55) for x in (r, g, b)]
        lum, lum_bg = _luma(r, g, b), _luma(*bg)
        colour = np.sqrt(
            ((r - lum) - (bg[0] - lum_bg)) ** 2 + ((g - lum) - (bg[1] - lum_bg)) ** 2 + ((b - lum) - (bg[2] - lum_bg)) ** 2
        )
        return np.clip(lum_bg - np.maximum(lum_bg - lum, 0.72 * colour), 0, 255)

    curves = {
        p: {
            lane: {ch: channel_curve(df, ch) for ch in CHANNEL_LABEL if f"{ch}_green" in df.columns}
            for lane, df in raw[p].items()
        }
        for p in raw
    }
    return CHANNEL_LABEL, LABEL_CHANNEL, SPOT_SIGN, curves


@app.cell
def _(mo):
    mo.md(r"""
    ## 3 · Origin and solvent front

    The two reference positions come from what is visible on the photos:

    - **Origin = the applied sample spots, found on UV 254 nm.** Every spotted lane shows a dark spot there
      (the sample quenches the plate's green glow), coloured sample or not.
    - **Front = the drawn stop line.** The plate is 20 × 20 cm with lines drawn at 9.5 cm and 10.5 cm; the lower
      half is developed up to the 9.5 cm line and the upper half down to the 10.5 cm line. The solvent sometimes
      overruns or stops a little short, but never crosses the other line. So the front is looked for only
      **near the lane's own line**: the last 15 % of the lane (about the last 1.3 cm). A dark line further down
      (for example a second, solvent-demixing front where material collects) is not taken as the front.

    **Automatic guess**, per plate half (lanes 0–26 and 27–53, developed from opposite edges):

    1. Take the median curve of all lanes of the half: single-lane spots drop out, lines across the plate stay.
       Origin = its darkest point in the first 5–35 % of the lane (UV 254 nm). Front = the pencil line on the
       Visible photo (UV 254 nm if there is none): the first sharp dip, counted from the origin side, in the last
       15 % of the lane, so the label writing beyond the line is not taken. The band the solvent front leaves on
       UV 254 nm ends at this line, so the line is the front to within about 1–3 mm.
    2. **Each lane**: the darkest point of its own curve within ±25 pixels of that row, so a line that runs
       higher on one side is followed. A lane whose dip is less than a quarter as deep as the half's
       (e.g. nothing spotted) does not count as found.
    3. **Sanity check**: such a lane, or one more than 12 pixels from the median of its 5 neighbours, takes that
       median instead.

    **Always check the picture below.** If a line is wrong, type roughly where it is (read the row off the
    picture's left axis, or hover); each lane is then snapped to the dark line within ±25 pixels of it.
    """)
    return


@app.cell
def _(mo, plate_names):
    line_hints = mo.ui.dictionary(
        {
            f"{p}{h}{k}": mo.ui.number(start=0, stop=5000, step=1, value=0, label=f"{plate_names[p]} · {'lanes 0–26' if h == 0 else 'lanes 27–53'} · {'origin' if k == 'o' else 'front'} near row")
            for p in ("A", "B")
            for h in (0, 1)
            for k in ("o", "f")
        }
    )
    mo.accordion({"Correct a line (0 = automatic)": line_hints.vstack()})
    return (line_hints,)


@app.cell
def _(curves, gaussian_filter1d, line_hints, np):
    HALF = 27

    def _pick(plate_curves, first, second):
        return first if all(first in c for c in plate_curves.values()) else second

    def _median_curve(curves_by_lane):
        n = min(len(v) for v in curves_by_lane.values())
        return np.median(np.array([gaussian_filter1d(np.asarray(v[:n], float), 3) for v in curves_by_lane.values()]), axis=0)

    def _pencil_line(white_median):
        """The drawn stop line: the first sharp dip (counted from the origin side) in the last 15 % of the lane."""
        n = len(white_median)
        lo, hi = int(0.85 * n), int(0.995 * n)
        depth = lambda r: np.median(white_median[max(0, r - 30) : r + 31]) - white_median[r]
        dips = [r for r in range(lo, hi) if white_median[r] == white_median[max(0, r - 6) : r + 7].min() and depth(r) > 0]
        if not dips:
            return lo + int(np.argmin(white_median[lo:hi]))
        deepest = max(depth(r) for r in dips)
        return next(r for r in dips if depth(r) >= 0.5 * deepest)

    def _find_dark_line(curves_by_lane, centre, reach=25):
        """One dark line across a plate half near row `centre`: per lane (row, found on this lane?)."""
        ids = sorted(curves_by_lane)
        sm = {l: gaussian_filter1d(np.asarray(curves_by_lane[l], float), 3) for l in ids}
        med = _median_curve(curves_by_lane)
        centre = int(np.clip(centre, 0, len(med) - 1))
        half_depth = np.median(med[max(0, centre - 60) : centre + 61]) - med[centre]
        rows, found = [], []
        for l in ids:
            a, b = max(0, centre - reach), min(len(sm[l]), centre + reach + 1)
            k = a + int(np.argmin(sm[l][a:b]))
            depth = np.median(sm[l][max(0, k - 60) : k + 61]) - sm[l][k]
            rows.append(float(k))
            found.append(bool(depth >= 0.25 * half_depth))
        rows, found = np.array(rows), np.array(found)
        nb = np.array(
            [
                np.median(rows[max(0, i - 2) : i + 3][found[max(0, i - 2) : i + 3]]) if found[max(0, i - 2) : i + 3].any() else centre
                for i in range(len(ids))
            ]
        )
        odd = ~found | (np.abs(rows - nb) > 12)
        rows[odd] = nb[odd]
        return {l: (float(rows[i]), bool(not odd[i])) for i, l in enumerate(ids)}

    def find_lines(plate_curves, hints):
        """{lane: (origin row, front row, (origin found on its lane?, front found on its lane?))} for one plate."""
        o_ch = _pick(plate_curves, "UV254", "White")
        f_ch = _pick(plate_curves, "White", "UV254")
        out = {}
        for h in (0, 1):
            ids = [l for l in plate_curves if (l < HALF) == (h == 0)]
            if not ids:
                continue
            by_o = {l: plate_curves[l][o_ch] for l in ids}
            by_f = {l: plate_curves[l][f_ch] for l in ids}
            mo_, mf_ = _median_curve(by_o), _median_curve(by_f)
            n = len(mo_)
            o_c = hints.get(f"{h}o") or int(0.05 * n) + int(np.argmin(mo_[int(0.05 * n) : int(0.35 * n)]))
            pencil = hints.get(f"{h}f") or _pencil_line(mf_)
            o = _find_dark_line(by_o, o_c)
            f = _find_dark_line(by_f, pencil, reach=12)

            for l in ids:
                out[l] = (o[l][0], f[l][0], (o[l][1], f[l][1]))
        return out, {"origin": o_ch, "front": f_ch}

    geometry, line_ref = {}, {}
    for _p in curves:
        _hints = {k[1:]: int(v or 0) for k, v in line_hints.value.items() if k[0] == _p}
        geometry[_p], line_ref[_p] = find_lines(curves[_p], _hints)
    return HALF, geometry, line_ref


@app.cell
def _(CHANNEL_LABEL, HALF, curves, geometry, go, line_ref, make_subplots, mo, np, plate_names):
    def _plate_picture():
        show = "UV254"
        fig = make_subplots(
            rows=2,
            cols=2,
            horizontal_spacing=0.04,
            vertical_spacing=0.08,
            subplot_titles=[f"{plate_names[p]} · lanes {'0–26' if h == 0 else '27–53'}" for p in ("A", "B") for h in (0, 1)],
        )
        for r, p in enumerate(("A", "B")):
            for h in (0, 1):
                ids = sorted(l for l in curves[p] if (l < HALF) == (h == 0) and show in curves[p][l])
                if not ids:
                    continue
                n = min(len(curves[p][l][show]) for l in ids)
                z = np.array([curves[p][l][show][:n] for l in ids]).T
                lo, hi = np.percentile(z, [2, 98])
                fig.add_trace(
                    go.Heatmap(z=z, x=ids, colorscale="gray", zmin=lo, zmax=hi, showscale=False, hovertemplate="lane %{x}<br>row %{y}<extra></extra>"),
                    row=r + 1,
                    col=h + 1,
                )
                g = [geometry[p][l] for l in ids]
                for k, colour, name in ((0, "#facc15", "origin"), (1, "#ef4444", "front")):
                    fig.add_trace(
                        go.Scatter(
                            x=ids,
                            y=[x[k] for x in g],
                            mode="lines+markers",
                            line=dict(color=colour, width=1),
                            marker=dict(color=colour, size=[8 if x[2][k] else 6 for x in g], symbol=["circle" if x[2][k] else "circle-open" for x in g]),
                            name=name,
                            showlegend=(r == 0 and h == 0),
                            hovertemplate=f"lane %{{x}}<br>{name} row %{{y:.0f}}<extra></extra>",
                        ),
                        row=r + 1,
                        col=h + 1,
                    )
        fig.update_layout(height=900, margin=dict(l=40, r=20, t=50, b=30), legend=dict(orientation="h", y=1.04))
        return fig

    mo.vstack(
        [
            mo.md(
                f"**Check picture** (UV 254 nm, dark = spot; each column is one lane, origin at the bottom). Yellow = origin (applied spots), "
                f"red = front (your pencil line); a filled dot was found on that lane, an open one was taken from its neighbours. "
                + " · ".join(f"{plate_names[p]}: origin from {CHANNEL_LABEL[line_ref[p]['origin']]}, front from {CHANNEL_LABEL[line_ref[p]['front']]}" for p in ("A", "B"))
            ),
            _plate_picture(),
        ]
    )
    return


@app.cell
def _(mo):
    mo.md(r"""
    ## 4 · Background removal and the Rf scale

    For every lane and channel:

    1. **Light smoothing**: a moving average over 5 pixels (7 for lanes longer than 450 px from origin to front).
    2. **Background (baseline)** with **arPLS**, asymmetrically reweighted penalised least squares
       (Baek *et al.*, *Analyst* 2015, 140, 250), from the `pybaselines` package. It finds the smooth curve $z$ minimising
       $\sum_i w_i (y_i - z_i)^2 + \lambda \sum_i (\Delta^2 z_i)^2$, where points sitting on spots get almost no weight,
       so the baseline follows the bare silica and passes under the spots.
       It is fitted between the origin and the front only; the stiffness grows with the lane length:
       $\lambda = \min(1.5\times10^8,\ \max(1500,\ (0.16\,m)^4))$ for $m$ pixels.
    3. **Spot signal** $= |\,\text{curve} - \text{baseline}\,|$ on the spot side, negative values set to 0
       (so bare silica = 0, spots > 0).
    4. **Rf scale**: $R_f = (\text{row} - \text{origin}) / (\text{front} - \text{origin})$, and the signal is read
       (linear interpolation) at 101 points, $R_f$ = 0.00, 0.01 … 1.00.

    **These 101-point curves are what is scored.** The plots further down only rescale them to a height of 1.
    """)
    return


@app.cell
def _(arpls, np, uniform_filter1d):
    RF = np.linspace(0, 1, 101)

    def lane_signal(y, sign, origin, front):
        """Smoothed curve, baseline and spot signal (all per pixel) for one lane and channel."""
        n = len(y)
        span = max(1.0, front - origin)
        lo_c, hi_c = max(0, round(origin)), min(n - 1, round(front))
        y = np.asarray(y, float).copy()
        y[:lo_c] = y[lo_c]
        y[hi_c + 1 :] = y[hi_c]
        sm = uniform_filter1d(y, 5 if span < 450 else 7, mode="nearest")
        lo = min(hi_c - 12, max(0, round(origin + max(2, round(0.018 * span)))))
        m = hi_c - lo + 1
        lam = min(1.5e8, max(1500.0, (0.16 * m) ** 4))
        base_flip, _ = arpls(sign * sm[lo : hi_c + 1], lam=lam)
        base = np.empty(n)
        base[lo : hi_c + 1] = sign * base_flip
        base[:lo] = base[lo]
        base[hi_c + 1 :] = base[hi_c]
        sig = np.maximum(0.0, sign * (sm - base))
        sig[: max(0, lo_c - 1)] = 0
        sig[hi_c + 1 :] = 0
        return sm, base, sig

    def to_rf_grid(sig, origin, front):
        return np.interp(origin + RF * (front - origin), np.arange(len(sig)), sig)

    return RF, lane_signal, to_rf_grid


@app.cell
def _(CHANNEL_LABEL, SPOT_SIGN, curves, geometry, lane_signal, to_rf_grid):
    # traces[plate][channel][lane] = the 101-point Rf curve that is scored
    traces = {}
    for _p in curves:
        traces[_p] = {}
        for _ch in CHANNEL_LABEL:
            traces[_p][_ch] = {}
            for _lane, _c in curves[_p].items():
                if _ch in _c and _lane in geometry[_p]:
                    _o, _f, _ = geometry[_p][_lane]
                    traces[_p][_ch][_lane] = to_rf_grid(lane_signal(_c[_ch], SPOT_SIGN[_ch], _o, _f)[2], _o, _f)
    return (traces,)


@app.cell
def _(curves, mo):
    def well_of(lane):
        """Lane number → well: lanes run down a column (A→F), then to the next column."""
        return "ABCDEF"[lane % 6] + str(lane // 6 + 1)

    _lanes = sorted(set(curves["A"]) & set(curves["B"]))
    lane_of_well = {well_of(l): l for l in _lanes}
    explore_well = mo.ui.dropdown(options=sorted(lane_of_well, key=lambda w: (w[0], int(w[1:]))), value=well_of(_lanes[0]), label="Well")
    explore_plate = mo.ui.radio(options={"Plate A": "A", "Plate B": "B"}, value="Plate A", inline=True)
    explore_ch = mo.ui.dropdown(options=["UV 254 nm", "UV 366 nm", "Visible"], value="UV 254 nm", label="Channel")
    mo.hstack([mo.md("**See one lane step by step:**"), explore_well, explore_plate, explore_ch], justify="start", gap=2)
    return explore_ch, explore_plate, explore_well, lane_of_well, well_of


@app.cell
def _(
    LABEL_CHANNEL,
    RF,
    SPOT_SIGN,
    curves,
    explore_ch,
    explore_plate,
    explore_well,
    geometry,
    go,
    lane_of_well,
    lane_signal,
    make_subplots,
    mo,
    np,
    traces,
):
    def _explore():
        p, ch = explore_plate.value, LABEL_CHANNEL[explore_ch.value]
        lane = lane_of_well[explore_well.value]
        if ch not in curves[p][lane]:
            return mo.md("This plate has no such channel.")
        y = curves[p][lane][ch]
        o, f, _ = geometry[p][lane]
        sm, base, sig = lane_signal(y, SPOT_SIGN[ch], o, f)
        rows = np.arange(len(y))
        fig = make_subplots(cols=2, subplot_titles=["Curve along the lane (pixels) with its baseline", "Spot signal on the Rf scale (this is scored)"])
        fig.add_trace(go.Scatter(x=rows, y=y, name="raw", line=dict(color="#cbd5e1", width=1)), col=1, row=1)
        fig.add_trace(go.Scatter(x=rows, y=sm, name="smoothed", line=dict(color="#1f2937", width=1.5)), col=1, row=1)
        fig.add_trace(go.Scatter(x=rows, y=base, name="baseline (arPLS)", line=dict(color="#dc2626", dash="dash")), col=1, row=1)
        for x, c in ((o, "#ca8a04"), (f, "#dc2626")):
            fig.add_vline(x=x, line=dict(color=c, width=1), col=1, row=1)
        fig.add_trace(go.Scatter(x=RF, y=traces[p][ch][lane], name="signal (101 points)", mode="lines+markers", marker=dict(size=3), line=dict(color="#2563eb")), col=2, row=1)
        fig.update_xaxes(title_text="row (pixel, from the origin end)", col=1, row=1)
        fig.update_xaxes(title_text="Rf", range=[0, 1], col=2, row=1)
        fig.update_layout(height=380, margin=dict(l=40, r=20, t=40, b=40), legend=dict(orientation="h", y=-0.25))
        return fig

    _explore()
    return


@app.cell
def _(mo):
    mo.md(r"""
    ## 5 · Lining up Plate B with Plate A

    A compound at $R_f$ 0.40 on one plate can run at 0.44 on the repeat because the front, chamber or
    temperature differ slightly. Such a **uniform shift is not poor reproducibility**, so it is corrected first:

    1. **Each lane votes.** Plate B's curve is tried shifted by −0.12 … +0.12 Rf in steps of 0.005.
       Each shift scores *(similarity at that shift) − 10 × |shift|* (1 point per 0.01 Rf, so a large shift must
       earn its place). A lane votes for its best shift if it then matches at least 70 %.
    2. **A smooth line-up per plate half**: $\text{shift}(u) = a + b\,u + c\,u^2$, with $u$ = −1 … +1 the lane position
       across the half (a constant shift plus a front that runs higher on one side). Weighted least squares,
       robust: lanes further than $\max(0.012,\ 2.5\times\text{MAD})$ from the curve are dropped and the fit repeated.
       At least 5 votes are needed; a half with fewer than 6 borrows the other half's line-up.
    3. **Origin and front material does not move with a run shift**, so the shift is faded out
       towards both ends: full between $R_f$ 0.12 and 0.88, zero at 0 and 1.
    4. **Each well** may move a little more, up to ±0.04 Rf, scored with a penalty of 2 points per 0.01 Rf.

    Both numbers are kept: **as photographed** (no shift) and **after line-up** (the better of the two).
    """)
    return


@app.cell
def _(RF, np):
    IDX = np.arange(101)
    IN = (RF >= 0.02) & (RF <= 0.98)

    def edge_weight(rf):
        """1 between Rf 0.10 and 0.90, falling to 0.3 at Rf 0.02 and 0.98 (origin and front zones count less)."""
        w = np.ones_like(rf)
        lo, hi = rf < 0.1, rf > 0.9
        w[lo] = 0.3 + 0.7 * np.maximum(0, (rf[lo] - 0.02) / 0.08)
        w[hi] = 0.3 + 0.7 * np.maximum(0, (0.98 - rf[hi]) / 0.08)
        return w

    W = edge_weight(RF)

    def fade(rf):
        return np.clip(np.minimum(rf / 0.12, (1 - rf) / 0.12), 0, 1)

    def match_pct(a, b, read_b_at):
        """Weighted Pearson correlation (0–100) of curve a with curve b read at the Rf positions read_b_at."""
        bb = np.interp(np.clip(read_b_at, 0, 1) * 100, IDX, b)
        x, y, w = a[IN], bb[IN], W[IN]
        mx, my = np.sum(w * x) / w.sum(), np.sum(w * y) / w.sum()
        sxy = np.sum(w * (x - mx) * (y - my))
        sxx, syy = np.sum(w * (x - mx) ** 2), np.sum(w * (y - my) ** 2)
        flat_a, flat_b = sxx / w.sum() < 1e-3, syy / w.sum() < 1e-3
        if flat_a and flat_b:
            return 100.0  # two empty lanes agree
        if flat_a or flat_b:
            return 0.0  # one empty, one not
        return max(0.0, sxy / np.sqrt(sxx * syy)) * 100

    def signal_strength(trace):
        """How far the biggest spots stand out, in noise units (minus 3): ~0 means a blank lane in this channel."""
        v = trace[(RF >= 0.05) & (RF <= 0.95)]
        noise = max(1e-6, np.median(np.abs(np.diff(v))) * 1.4826 / np.sqrt(2))
        return max(0.0, (np.quantile(v, 0.98, method="lower") - np.median(v)) / noise - 3)

    return W, edge_weight, fade, match_pct, signal_strength


@app.cell
def _(
    CHANNEL_LABEL,
    HALF,
    LABEL_CHANNEL,
    RF,
    channels,
    fade,
    line_up,
    match_pct,
    mo,
    np,
    pd,
    signal_strength,
    traces,
    well_of,
):
    use = [LABEL_CHANNEL[c] for c in channels.value if LABEL_CHANNEL[c] in traces["A"] and traces["A"][LABEL_CHANNEL[c]]]
    mo.stop(not use, mo.callout("Tick at least one channel that both plates have.", kind="warn"))

    def lane_channels(lane):
        """The channels both plates have for this lane, weighted by signal on the weaker plate (weights sum to 1)."""
        items = []
        for ch in use:
            a, b = traces["A"][ch].get(lane), traces["B"][ch].get(lane)
            if a is not None and b is not None:
                items.append([ch, a, b, min(signal_strength(a), signal_strength(b))])
        tot = sum(it[3] for it in items)
        for it in items:
            it.append(it[3] / tot if tot > 1e-9 else 1 / len(items))
        return items  # [channel, a, b, signal, weight]

    def combined(items, read_b_at):
        return sum(it[4] * match_pct(it[1], it[2], read_b_at) for it in items)

    lanes = sorted(set().union(*[set(traces["A"][c]) & set(traces["B"][c]) for c in use]))
    chans = {l: lane_channels(l) for l in lanes}

    # ── 5.1 each lane's vote ──
    votes = {}
    for _l in lanes:
        _best = (-1e9, 0.0, 0.0)
        for _d in np.arange(-0.12, 0.12 + 1e-9, 0.005):
            _m = combined(chans[_l], RF + _d * fade(RF))
            if _m - abs(_d) * 10 > _best[0]:
                _best = (_m - abs(_d) * 10, _d, _m)
        votes[_l] = (_best[1], _best[2])

    # ── 5.2 smooth line-up per half ──
    def fit_half(ids):
        rng = (min(ids), max(ids))
        u_of = lambda l: float(np.clip((l - rng[0]) / max(1, rng[1] - rng[0]) * 2 - 1, -1, 1))
        pts = [(u_of(l), votes[l][0]) for l in ids if votes[l][1] >= 70]
        n_votes = len(pts)
        if n_votes < 5:
            return None
        deg = 2 if n_votes >= 9 else 1
        coef = np.zeros(3)
        for _ in range(3):
            u = np.array([p[0] for p in pts])
            s = np.array([p[1] for p in pts])
            A = np.vstack([u**k for k in range(deg + 1)]).T
            sol, *_ = np.linalg.lstsq(A, s, rcond=None)
            coef = np.zeros(3)
            coef[: deg + 1] = sol
            res = s - (coef[0] + coef[1] * u + coef[2] * u * u)
            cut = max(0.012, 2.5 * np.median(np.abs(res)) * 1.4826)
            kept = [p for p, r in zip(pts, res) if abs(r) <= cut]
            if len(kept) < 5 or len(kept) == len(pts):
                break
            pts = kept
        return {"coef": coef, "u_of": u_of, "votes": n_votes}

    halves = {}
    for _h in (0, 1):
        _ids = [l for l in lanes if (l < HALF) == (_h == 0)]
        halves[_h] = fit_half(_ids) if _ids and line_up.value else None
    for _h in (0, 1):
        if halves[_h] is None or halves[_h]["votes"] < 6:
            _other = halves[1 - _h]
            if _other is not None and _other["votes"] >= 6:
                halves[_h] = {**_other, "borrowed": True}

    def plate_shift(lane):
        fit = halves[0 if lane < HALF else 1]
        if fit is None:
            return 0.0
        u = fit["u_of"](lane)
        c = fit["coef"]
        return float(c[0] + c[1] * u + c[2] * u * u)

    # ── 6 · scores per well ──
    rows = []
    for _l in lanes:
        _items = chans[_l]
        _raw = combined(_items, RF)
        _nudge, _lined = 0.0, _raw
        if line_up.value:
            _bs = -1e9
            for _n in np.arange(-0.04, 0.04 + 1e-9, 0.005):
                _m = combined(_items, RF + (plate_shift(_l) + _n) * fade(RF))
                if _m - abs(_n) * 20 > _bs:
                    _bs, _lined, _nudge = _m - abs(_n) * 20, _m, _n
        _use_lined = _lined > _raw
        _read = RF + (plate_shift(_l) + _nudge) * fade(RF) if _use_lined else RF
        _row = {
            "well": well_of(_l),
            "lane": _l,
            "shift_rf": round(plate_shift(_l) + _nudge, 4) if _use_lined else 0.0,
            "combined_as_photographed": round(_raw, 1),
            "combined": round(max(_raw, _lined), 1),
        }
        for _ch, _a, _b, _sig, _w in _items:
            _r = match_pct(_a, _b, RF)
            _row[f"{_ch}_as_photographed"] = round(_r, 1)
            _row[f"{_ch}"] = round(max(_r, match_pct(_a, _b, _read)), 1)
            _row[f"{_ch}_signal"] = round(_sig, 1)
            _row[f"{_ch}_weight"] = round(_w, 3)
        rows.append(_row)
    scores = pd.DataFrame(rows)
    used_channels = [c for c in CHANNEL_LABEL if c in use]
    return halves, plate_shift, scores, used_channels, votes


@app.cell
def _(HALF, go, halves, make_subplots, mo, np, votes):
    def _lineup_plot():
        fig = make_subplots(cols=2, subplot_titles=["Lanes 0–26", "Lanes 27–53"])
        for h in (0, 1):
            ids = sorted(l for l in votes if (l < HALF) == (h == 0))
            if not ids:
                continue
            ok = [l for l in ids if votes[l][1] >= 70]
            no = [l for l in ids if votes[l][1] < 70]
            fig.add_trace(go.Scatter(x=ok, y=[votes[l][0] for l in ok], mode="markers", name="lane vote", marker=dict(color="#2563eb", size=8), showlegend=h == 0), col=h + 1, row=1)
            fig.add_trace(go.Scatter(x=no, y=[votes[l][0] for l in no], mode="markers", name="not voting (match < 70 %)", marker=dict(color="#cbd5e1", size=7), showlegend=h == 0), col=h + 1, row=1)
            fit = halves[h]
            if fit is not None:
                xs = np.linspace(min(ids), max(ids), 60)
                c = fit["coef"]
                us = [fit["u_of"](x) for x in xs]
                fig.add_trace(go.Scatter(x=xs, y=[c[0] + c[1] * u + c[2] * u * u for u in us], name="fitted line-up", line=dict(color="#dc2626", width=3), showlegend=h == 0), col=h + 1, row=1)
        fig.update_yaxes(title_text="shift of Plate B (Rf)", zeroline=True)
        fig.update_xaxes(title_text="lane")
        fig.update_layout(height=340, margin=dict(l=50, r=20, t=40, b=40), legend=dict(orientation="h", y=-0.3))
        return fig

    def _note(h):
        f = halves[h]
        if f is None:
            return f"{'lanes 0–26' if h == 0 else 'lanes 27–53'}: no line-up"
        c = f["coef"]
        span = max(abs(c[1] * u + c[2] * u * u) for u in np.linspace(-1, 1, 21))
        src = " (borrowed from the other half)" if f.get("borrowed") else f" ({f['votes']} lanes voted)"
        return f"{'lanes 0–26' if h == 0 else 'lanes 27–53'}: {c[0]:+.3f} Rf in the middle, varying by up to {span:.3f} Rf from side to side{src}"

    mo.vstack([mo.md("**Line-up found:** " + " · ".join(_note(h) for h in (0, 1))), _lineup_plot()])
    return


@app.cell
def _(mo):
    mo.md(r"""
    ## 6 · The score

    For one well and one channel, with Plate A's curve $a$ and Plate B's (lined-up) curve $b$ over the 101 Rf points
    (only $R_f$ 0.02–0.98 used), the **weighted Pearson correlation**:

    $$
    r = \frac{\sum_i w_i (a_i - \bar a)(b_i - \bar b)}{\sqrt{\sum_i w_i (a_i - \bar a)^2 \; \sum_i w_i (b_i - \bar b)^2}},
    \qquad \bar a = \frac{\sum_i w_i a_i}{\sum_i w_i},
    \qquad \text{similarity} = \max(0, r) \times 100\,\%
    $$

    - The weights $w_i$ are 1 between $R_f$ 0.10 and 0.90 and fall to 0.3 towards 0.02 and 0.98: origin residue and front
      artefacts count, but less.
    - Correlation compares **shape** (where the peaks are, their relative sizes), not amount: a lane spotted twice as
      heavily but with the same composition scores 100 %.
    - Two empty lanes score 100 %; one empty and one not, 0 %.

    **Several channels → one score per well**: a weighted average of the channel scores. Each channel's weight is how
    clearly it shows spots on the **weaker** of the two plates:
    $\text{signal} = \max\!\left(0,\ \dfrac{P_{98} - \text{median}}{\text{noise}} - 3\right)$, with noise = median $|\Delta y| \times 1.4826/\sqrt2$
    (the curve's own point-to-point scatter). A channel that is blank on either plate carries almost no weight.

    **Per plate**: the median of the well scores (per channel only over wells where that channel shows spots,
    signal ≥ 2), the mean, and the number of wells at or above 85 %.
    """)
    return


@app.cell
def _(mo):
    view = mo.ui.radio(options=["after line-up", "as photographed"], value="after line-up", inline=True, label="Scores")
    view
    return (view,)


@app.cell
def _(CHANNEL_LABEL, mo, np, scores, used_channels, view):
    def col_name(key):
        return (key if key != "all" else "combined") + ("_as_photographed" if view.value == "as photographed" else "")

    def summary(key):
        s = scores[col_name(key)]
        if key != "all":
            s = s[scores[f"{key}_signal"] >= 2]
        return s

    _cards = []
    for _k in used_channels + ["all"]:
        _s = summary(_k)
        _label = CHANNEL_LABEL.get(_k, "Combined")
        _cards.append(
            mo.stat(
                value=f"{np.median(_s):.1f} %" if len(_s) else "–",
                label=f"{_label} · median",
                caption=f"mean {np.mean(_s):.1f} % · {int((_s >= 85).sum())} of {len(_s)} wells ≥ 85 %" if len(_s) else "no wells with clear spots",
                bordered=True,
            )
        )
    mo.hstack(_cards, justify="start", gap=1, wrap=True)
    return col_name, summary


@app.cell
def _(CHANNEL_LABEL, col_name, go, make_subplots, np, plate_plates_title, scores, used_channels):
    def _well_maps():
        keys = used_channels + ["all"]
        fig = make_subplots(cols=len(keys), subplot_titles=[CHANNEL_LABEL.get(k, "Combined") for k in keys], horizontal_spacing=0.03)
        for i, k in enumerate(keys):
            z = np.full((6, 9), np.nan)
            txt = np.full((6, 9), "", dtype=object)
            for _, r in scores.iterrows():
                rr, cc = "ABCDEF".index(r["well"][0]), int(r["well"][1:]) - 1
                v = r[col_name(k)]
                if k != "all" and r[f"{k}_signal"] < 2:
                    txt[rr, cc] = "·"
                    continue
                z[rr, cc] = v
                txt[rr, cc] = f"{v:.0f}"
            fig.add_trace(
                go.Heatmap(
                    z=z,
                    x=[str(c) for c in range(1, 10)],
                    y=list("ABCDEF"),
                    text=txt,
                    texttemplate="%{text}",
                    colorscale="RdYlGn",
                    zmin=50,
                    zmax=100,
                    showscale=i == len(keys) - 1,
                    xgap=2,
                    ygap=2,
                    hovertemplate="%{y}%{x}: %{z:.1f} %<extra></extra>",
                ),
                col=i + 1,
                row=1,
            )
        fig.update_yaxes(autorange="reversed")
        fig.update_layout(height=350, margin=dict(l=30, r=20, t=80, b=20), title=dict(text=plate_plates_title, x=0.01, y=0.97))
        return fig

    _well_maps()
    return


@app.cell
def _(plate_names, view):
    plate_plates_title = f"{plate_names['A']} vs {plate_names['B']} · similarity per well ({view.value}); · = channel shows no clear spots in that well"
    return (plate_plates_title,)


@app.cell
def _(CHANNEL_LABEL, go, summary, used_channels):
    def _spread():
        fig = go.Figure()
        for k in used_channels + ["all"]:
            s = summary(k)
            fig.add_trace(go.Box(x=s, name=CHANNEL_LABEL.get(k, "Combined"), boxpoints="all", jitter=0.4, pointpos=0, orientation="h"))
        fig.add_vline(x=85, line=dict(color="#6b7280", dash="dot"))
        fig.update_xaxes(title_text="similarity (%)", range=[0, 101])
        fig.update_layout(height=120 + 60 * (len(used_channels) + 1), showlegend=False, margin=dict(l=90, r=20, t=30, b=40), title=dict(text="Spread of the well scores (dotted line: 85 %)", x=0.01))
        return fig

    _spread()
    return


@app.cell
def _(mo):
    mo.md(r"""
    ## 7 · The curves themselves

    Plate A (solid), Plate B after line-up (dashed) and Plate B as photographed (grey).
    For plotting only, each curve is divided by its own highest point between $R_f$ 0.03 and 0.97, so curves of
    different intensity can be laid over each other; the correlation does not depend on this scaling.
    """)
    return


@app.cell
def _(mo, scores):
    _order = scores.sort_values("combined")["well"].tolist()
    overlay_well = mo.ui.dropdown(options=sorted(scores["well"], key=lambda w: (w[0], int(w[1:]))), value=_order[len(_order) // 2], label="Well")
    mo.hstack(
        [
            overlay_well,
            mo.md(f"best: **{_order[-1]}** · typical: **{_order[len(_order) // 2]}** · weakest: **{_order[0]}**"),
        ],
        justify="start",
        gap=2,
    )
    return (overlay_well,)


@app.cell
def _(RF, fade, np, plate_shift, scores, traces):
    def for_plot(v):
        """Scaled to its highest point; only the scored range (Rf 0.02-0.98) is drawn."""
        top = np.max(v[(RF >= 0.03) & (RF <= 0.97)])
        out = v / top if top > 1e-9 else v * 0
        return np.where((RF >= 0.02) & (RF <= 0.98), np.minimum(out, 1.2), np.nan)

    def b_lined(ch, lane):
        r = scores.set_index("lane").loc[lane]
        return np.interp(np.clip(RF + r["shift_rf"] * fade(RF), 0, 1) * 100, np.arange(101), traces["B"][ch][lane])

    return b_lined, for_plot


@app.cell
def _(
    CHANNEL_LABEL,
    RF,
    b_lined,
    for_plot,
    go,
    lane_of_well,
    make_subplots,
    overlay_well,
    plate_names,
    scores,
    traces,
    used_channels,
):
    def _overlay():
        lane = lane_of_well[overlay_well.value]
        r = scores.set_index("lane").loc[lane]
        fig = make_subplots(
            cols=len(used_channels),
            subplot_titles=[f"{CHANNEL_LABEL[c]}: {r[c]:.0f} % (as photographed {r[c + '_as_photographed']:.0f} %)" for c in used_channels],
        )
        for i, ch in enumerate(used_channels):
            fig.add_trace(go.Scatter(x=RF, y=for_plot(traces["B"][ch][lane]), name=f"{plate_names['B']} as photographed", line=dict(color="#cbd5e1", width=1.5), showlegend=i == 0), col=i + 1, row=1)
            fig.add_trace(go.Scatter(x=RF, y=for_plot(traces["A"][ch][lane]), name=plate_names["A"], line=dict(color="#1d4ed8", width=2.5), showlegend=i == 0), col=i + 1, row=1)
            fig.add_trace(go.Scatter(x=RF, y=for_plot(b_lined(ch, lane)), name=f"{plate_names['B']} lined up", line=dict(color="#ea580c", width=2.5, dash="dash"), showlegend=i == 0), col=i + 1, row=1)
        fig.update_xaxes(title_text="Rf", range=[0, 1])
        fig.update_yaxes(range=[0, 1.25])
        fig.update_layout(
            height=360,
            margin=dict(l=40, r=20, t=70, b=40),
            title=dict(text=f"Well {overlay_well.value} · combined {r['combined']:.0f} % (shift {r['shift_rf']:+.3f} Rf)", x=0.01),
            legend=dict(orientation="h", y=-0.25),
        )
        return fig

    _overlay()
    return


@app.cell
def _(CHANNEL_LABEL, mo, used_channels):
    grid_ch = mo.ui.dropdown(options={CHANNEL_LABEL[c]: c for c in used_channels}, value=CHANNEL_LABEL[used_channels[0]], label="All 54 wells, channel")
    grid_ch
    return (grid_ch,)


@app.cell
def _(RF, b_lined, for_plot, go, grid_ch, make_subplots, scores, traces):
    def _grid():
        ch = grid_ch.value
        fig = make_subplots(rows=6, cols=9, shared_xaxes=True, shared_yaxes=True, horizontal_spacing=0.008, vertical_spacing=0.02)
        for _, r in scores.iterrows():
            rr, cc = "ABCDEF".index(r["well"][0]) + 1, int(r["well"][1:])
            lane = int(r["lane"])
            if lane not in traces["A"][ch]:
                continue
            v = r[ch]
            colour = "#16a34a" if v >= 90 else "#65a30d" if v >= 80 else "#d97706" if v >= 68 else "#dc2626"
            fig.add_trace(go.Scatter(x=RF, y=for_plot(traces["A"][ch][lane]), line=dict(color="#1d4ed8", width=1.2), showlegend=False, hoverinfo="skip"), row=rr, col=cc)
            fig.add_trace(go.Scatter(x=RF, y=for_plot(b_lined(ch, lane)), line=dict(color="#ea580c", width=1.2, dash="dot"), showlegend=False, hoverinfo="skip"), row=rr, col=cc)
            fig.add_annotation(text=f"<b>{r['well']}</b> {v:.0f}%", x=0.02, y=1.12, xanchor="left", showarrow=False, font=dict(size=10, color=colour), row=rr, col=cc)
        fig.update_xaxes(showticklabels=False, range=[0, 1])
        fig.update_yaxes(showticklabels=False, range=[0, 1.25])
        fig.update_layout(height=760, margin=dict(l=10, r=10, t=20, b=10), plot_bgcolor="#f8fafc")
        return fig

    _grid()
    return


@app.cell
def _(mo, plate_names, scores):
    mo.vstack(
        [
            mo.md("## Scores table"),
            mo.download(
                data=scores.to_csv(index=False).encode(),
                filename=f"densitogram_similarity_{plate_names['A']}_vs_{plate_names['B']}.csv".replace(" ", "_"),
                label="Download scores (CSV)",
            ),
            mo.ui.table(scores, selection=None, page_size=54),
        ]
    )
    return


@app.cell
def _(mo):
    mo.md(r"""
    ## What the score does and does not tell you

    - **Shape, not amount.** Same composition at a different loading scores high; use spot areas for amounts.
    - **Big peaks dominate.** A small new impurity moves the score little; check the curves for those.
    - **The line-up helps a little by design** (it picks the best of several small shifts), which is why the
      as-photographed score is shown too.
    - **Origin and front placement matter**: a wrong front stretches the Rf scale. The check picture is the evidence that they are right.
    - **Thresholds (85 %, colour bands) are conventions.** The fairest reference is a measured one: score the same plate
      photographed twice, and two true replicate plates, and compare against those.
    """)
    return


if __name__ == "__main__":
    app.run()
