"""
Robowski Studio - Whole-App Personal Lab PC Python Backend
----------------------------------------------------------
Powers every tab of Robowski Studio from your personal lab PC (free, private, offline-capable):
  1. Cross-PC Sync (SQLite): Saved Runs, ELN well observations, and Reagent Library
  2. TLC Plate Photo Storage: High-resolution TLC images saved on your PC disk
  3. One-Click Experiment Archiving: Saves .robowski archives into dated folders on your PC
  4. Illustrated Excel ELN Export: Generates .xlsx notebooks with embedded RDKit 2D structures
  5. Reagent Auto-Check (RDKit): Canonical SMILES, exact molar mass, formula, salt/hydrate check
  6. 3D Reaction Predictor: ETKDGv3 + MMFF94s ring-strain checks, rdMolStandardize tautomers,
     and permanent SQLite TLC hit-rate memory
  7. TLC Image Illumination Flattening (NumPy + Pillow)

Run on your personal lab PC with uv:
  uv run app.py
"""

from __future__ import annotations

import ast
import atexit
import copy
import csv
import hmac
import inspect
import io
import json
import math
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, Response
from openpyxl import Workbook, load_workbook
from openpyxl.drawing.image import Image as XLImage
from openpyxl.styles import Alignment, Font, PatternFill
from PIL import Image, ImageFilter
from pydantic import BaseModel, Field

import rdkit
from rdkit import Chem
from rdkit.Chem import AllChem, Crippen, Descriptors, Draw, rdMolDescriptors
from rdkit.Chem.MolStandardize import rdMolStandardize

# ---------------------------------------------------------------------------
# App & CORS setup
# ---------------------------------------------------------------------------
app = FastAPI(
    title="Robowski Studio Personal Lab PC Backend",
    version="2.0.0",
)

allowed_origins_env = os.environ.get("ROBOWSKI_ALLOWED_ORIGINS", "*").strip()
allowed_origins = (
    ["*"]
    if allowed_origins_env == "*"
    else [o.strip() for o in allowed_origins_env.split(",") if o.strip()]
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ---------------------------------------------------------------------------
# Local disk paths & SQLite database
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from robot_safety import (  # noqa: E402
    ALLOWED_COMMANDS as _ALLOWED_COMMANDS,
    ALLOWED_SOLVENTS as _ALLOWED_SOLVENTS,
    COMMANDS_ALLOWED_WITHOUT_HOMING as _COMMANDS_ALLOWED_WITHOUT_HOMING,
    EXPECTED_ROBOT_AGENT_VERSION as _EXPECTED_AGENT_VERSION,
    MAX_CUSTOM_PRESETS as _MAX_CUSTOM_PRESETS,
    PinRateLimiter,
    apply_custom_xy_to_container as _apply_custom_xy_to_container,
    compute_preset_well_xy as _compute_preset_well_xy,
    default_deck_layout_for_robot as _default_deck_layout_for_robot,
    format_friendly_hardware_error as _format_friendly_hardware_error,
    format_well_name as _format_well_name,
    introspect_deck_layout as _introspect_deck_layout,
    normalize_plate_preset as _normalize_plate_preset_raw,
    read_config_text_file as _read_config_text_file_shared,
    resolve_and_validate_tip_and_volume,
    sign_relay_command,
    validate_robot_command_params,
    validate_solvent,
)

DATA_DIR = Path(os.environ.get("ROBOWSKI_DATA_DIR", str(BASE_DIR / "data")))
TLC_IMG_DIR = DATA_DIR / "tlc_images"
ARCHIVE_DIR = DATA_DIR / "archives"
DB_PATH = Path(os.environ.get("ROBOWSKI_DB_PATH", str(DATA_DIR / "robowski_studio.db")))

DATA_DIR.mkdir(parents=True, exist_ok=True)
TLC_IMG_DIR.mkdir(parents=True, exist_ok=True)
ARCHIVE_DIR.mkdir(parents=True, exist_ok=True)

_SAFE_TOKEN_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _safe_token(raw: str, max_len: int = 96) -> str:
    cleaned = _SAFE_TOKEN_RE.sub("_", (raw or "").strip()).strip("._")
    if not cleaned:
        raise HTTPException(status_code=400, detail="Invalid identifier")
    return cleaned[:max_len]


def _init_db() -> None:
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS saved_runs (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                updated INTEGER NOT NULL,
                payload_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS reagent_library (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                updated INTEGER NOT NULL,
                payload_json TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tlc_feedback (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                well_key TEXT NOT NULL,
                rule_ids_json TEXT NOT NULL,
                observed_new_spot INTEGER NOT NULL,
                solvent_system TEXT,
                measured_rf REAL,
                substrates_json TEXT,
                notes TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tlc_image_meta (
                uid TEXT NOT NULL,
                img_key TEXT NOT NULL,
                filename TEXT NOT NULL,
                content_type TEXT NOT NULL,
                disk_relpath TEXT NOT NULL,
                updated INTEGER NOT NULL,
                PRIMARY KEY (uid, img_key)
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS saved_archives (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp TEXT NOT NULL,
                run_name TEXT NOT NULL,
                filename TEXT NOT NULL,
                disk_relpath TEXT NOT NULL,
                size_bytes INTEGER NOT NULL
            )
            """
        )
        conn.commit()


_init_db()

# ---------------------------------------------------------------------------
# Shared RDKit utilities (thread-safe helpers)
# ---------------------------------------------------------------------------
_TAUTOMER_ENUM = rdMolStandardize.TautomerEnumerator()
_TAUTOMER_ENUM.SetMaxTautomers(64)
_TAUTOMER_ENUM.SetMaxTransforms(64)
_LARGEST_FRAG = rdMolStandardize.LargestFragmentChooser()
_UNCHARGER = rdMolStandardize.Uncharger()
_EXECUTOR = ThreadPoolExecutor(max_workers=min(8, max(2, os.cpu_count() or 2)))


def _counts_summary() -> Dict[str, int]:
    with sqlite3.connect(DB_PATH) as conn:
        runs_count = int(conn.execute("SELECT COUNT(*) FROM saved_runs").fetchone()[0])
        lib_count = int(conn.execute("SELECT COUNT(*) FROM reagent_library").fetchone()[0])
        tlc_obs = int(conn.execute("SELECT COUNT(*) FROM tlc_feedback").fetchone()[0])
        tlc_imgs = int(conn.execute("SELECT COUNT(*) FROM tlc_image_meta").fetchone()[0])
        archives_count = int(conn.execute("SELECT COUNT(*) FROM saved_archives").fetchone()[0])
    return {
        "runsCount": runs_count,
        "libraryCount": lib_count,
        "tlcObservations": tlc_obs,
        "tlcImagesCount": tlc_imgs,
        "archivesCount": archives_count,
    }


def _standardize_smiles(raw_smiles: str) -> Dict[str, Any]:
    mol = Chem.MolFromSmiles(raw_smiles)
    if mol is None:
        return {"valid": False, "error": "Invalid SMILES"}

    raw_frags = Chem.GetMolFrags(mol, asMols=True, sanitizeFrags=True)
    salt_fragments: List[str] = []
    if len(raw_frags) > 1:
        sizes = [f.GetNumHeavyAtoms() for f in raw_frags]
        max_idx = sizes.index(max(sizes))
        for idx, frag in enumerate(raw_frags):
            if idx != max_idx:
                salt_fragments.append(Chem.MolToSmiles(frag, canonical=True))

    try:
        cleaned = rdMolStandardize.Cleanup(mol)
        parent = _LARGEST_FRAG.choose(cleaned)
        uncharged = _UNCHARGER.uncharge(parent)
        canonical_taut = _TAUTOMER_ENUM.Canonicalize(uncharged)
    except Exception:
        canonical_taut = mol

    can_smi = Chem.MolToSmiles(canonical_taut, canonical=True, isomericSmiles=False)
    formula = rdMolDescriptors.CalcMolFormula(canonical_taut)
    exact_mass = round(float(Descriptors.ExactMolWt(canonical_taut)), 5)
    mol_wt = round(float(Descriptors.MolWt(canonical_taut)), 3)
    full_mol_wt = round(float(Descriptors.MolWt(mol)), 3)
    clogp = round(float(Crippen.MolLogP(canonical_taut)), 2)
    tpsa = round(float(rdMolDescriptors.CalcTPSA(canonical_taut)), 1)
    hbd = int(rdMolDescriptors.CalcNumHBD(canonical_taut))
    hba = int(rdMolDescriptors.CalcNumHBA(canonical_taut))
    rot_bonds = int(rdMolDescriptors.CalcNumRotatableBonds(canonical_taut))

    return {
        "valid": True,
        "canonicalSmiles": can_smi,
        "formula": formula,
        "exactMass": exact_mass,
        "molarMass": full_mol_wt,
        "parentMolarMass": mol_wt,
        "saltFragments": salt_fragments,
        "hasWater": any(s == "O" for s in salt_fragments),
        "clogP": clogp,
        "tpsa": tpsa,
        "hbd": hbd,
        "hba": hba,
        "rotatableBonds": rot_bonds,
        "numRings": int(rdMolDescriptors.CalcNumRings(canonical_taut)),
        "numAromaticRings": int(rdMolDescriptors.CalcNumAromaticRings(canonical_taut)),
    }


def _evaluate_3d_strain(smiles: str) -> Dict[str, Any]:
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        return {"ok": False, "reason": "parse_failed"}

    heavy = mol.GetNumHeavyAtoms()
    if heavy < 4 or heavy > 75:
        return {"ok": True, "skipped": True, "strainLevel": "none"}

    mol_h = Chem.AddHs(mol)
    params = AllChem.ETKDGv3()
    params.randomSeed = 42
    params.maxIterations = 250
    params.useSmallRingTorsions = True

    embed_status = AllChem.EmbedMolecule(mol_h, params)
    if embed_status != 0:
        params.useRandomCoords = True
        embed_status = AllChem.EmbedMolecule(mol_h, params)
    if embed_status != 0:
        return {
            "ok": False,
            "strainLevel": "impossible",
            "energyPerHeavy": None,
            "note": "3D ETKDGv3 could not embed a physically valid geometry (severe ring/bridgehead strain).",
        }

    energy: Optional[float] = None
    force_field = "MMFF94s"
    try:
        props = AllChem.MMFFGetMoleculeProperties(mol_h, mmffVariant="MMFF94s")
        if props is not None:
            ff = AllChem.MMFFGetMoleculeForceField(mol_h, props)
            if ff is not None:
                ff.Minimize(maxIts=250)
                energy = float(ff.CalcEnergy())
        if energy is None:
            force_field = "UFF"
            ff = AllChem.UFFGetMoleculeForceField(mol_h)
            if ff is not None:
                ff.Minimize(maxIts=250)
                energy = float(ff.CalcEnergy())
    except Exception:
        energy = None

    if energy is None:
        return {"ok": True, "strainLevel": "unknown", "energyPerHeavy": None}

    e_per_heavy = energy / max(1, heavy)
    num_rings = rdMolDescriptors.CalcNumRings(mol)

    if e_per_heavy > 14.0 and num_rings >= 1:
        level = "severe"
        note = f"Severe 3D {force_field} strain ({e_per_heavy:.1f} kcal/mol per heavy atom)."
    elif e_per_heavy > 8.5 and num_rings >= 1:
        level = "high"
        note = f"Elevated 3D {force_field} ring/steric strain ({e_per_heavy:.1f} kcal/mol per heavy atom)."
    else:
        level = "normal"
        note = None

    return {
        "ok": True,
        "forceField": force_field,
        "energyKcal": round(energy, 2),
        "energyPerHeavy": round(e_per_heavy, 2),
        "strainLevel": level,
        "note": note,
    }


def _compute_gasteiger_extrema(smiles: str) -> Optional[Dict[str, float]]:
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        return None
    try:
        AllChem.ComputeGasteigerCharges(mol)
        charges = []
        for atom in mol.GetAtoms():
            val = float(atom.GetProp("_GasteigerCharge"))
            if val == val:  # exclude NaN
                charges.append(val)
        if not charges:
            return None
        return {"minCharge": round(min(charges), 3), "maxCharge": round(max(charges), 3)}
    except Exception:
        return None


def _get_tlc_rule_stats() -> Dict[str, Dict[str, Any]]:
    stats: Dict[str, Dict[str, Any]] = {}
    with sqlite3.connect(DB_PATH) as conn:
        for rule_ids_json, obs in conn.execute(
            "SELECT rule_ids_json, observed_new_spot FROM tlc_feedback"
        ):
            try:
                rule_ids = json.loads(rule_ids_json)
            except Exception:
                continue
            for rid in rule_ids:
                if not isinstance(rid, str):
                    continue
                entry = stats.setdefault(rid, {"hits": 0, "misses": 0})
                if obs:
                    entry["hits"] += 1
                else:
                    entry["misses"] += 1
    for entry in stats.values():
        total = entry["hits"] + entry["misses"]
        entry["total"] = total
        entry["hitRate"] = round(entry["hits"] / total, 3) if total else 0.0
    return stats


def _tier_for_score(score: float) -> str:
    if score >= 0.56:
        return "High"
    if score >= 0.34:
        return "Medium"
    if score >= 0.16:
        return "Low"
    return "Speculative"


def _refine_single_well(well_result: Dict[str, Any], tlc_stats: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    species_list = well_result.get("species") or []
    if not species_list:
        return well_result

    refined_by_tautomer: Dict[str, Dict[str, Any]] = {}
    well_alerts = list(well_result.get("alerts") or [])
    strain_penalized_count = 0
    tlc_calibrated_count = 0

    for idx, sp in enumerate(species_list):
        sp_copy = dict(sp)
        smi = sp_copy.get("smiles", "")
        if not smi:
            continue

        std = _standardize_smiles(smi)
        taut_key = std["canonicalSmiles"] if std.get("valid") else sp_copy.get("tautomerKey", smi)
        sp_copy["tautomerKey"] = taut_key
        if std.get("valid"):
            sp_copy["clogP"] = std["clogP"]
            sp_copy["tpsa"] = std["tpsa"]

        alerts = list(sp_copy.get("alerts") or [])
        score = float(sp_copy.get("score", 0.0))

        # 3D conformer + MMFF94s strain check on top 14 candidates
        if idx < 14:
            strain = _evaluate_3d_strain(smi)
            level = strain.get("strainLevel")
            if level == "impossible":
                score *= 0.25
                strain_penalized_count += 1
                alerts.append({"kind": "python_3d_strain", "severity": "warn", "message": strain["note"]})
            elif level == "severe":
                score *= 0.45
                strain_penalized_count += 1
                alerts.append({"kind": "python_3d_strain", "severity": "warn", "message": strain["note"]})
            elif level == "high":
                score *= 0.78
                strain_penalized_count += 1
                alerts.append({"kind": "python_3d_strain", "severity": "info", "message": strain["note"]})

        # Empirical lab TLC feedback nudge
        chain = sp_copy.get("bestChain") or []
        rule_ids = [st.get("ruleId") for st in chain if isinstance(st, dict) and st.get("ruleId")]
        matched_rates = [
            (rid, tlc_stats[rid])
            for rid in rule_ids
            if rid in tlc_stats and tlc_stats[rid]["total"] >= 3
        ]
        if matched_rates:
            avg_rate = sum(s["hitRate"] for _, s in matched_rates) / len(matched_rates)
            n_obs = sum(s["total"] for _, s in matched_rates)
            if avg_rate >= 0.75:
                score = min(0.99, score * 1.12)
                tlc_calibrated_count += 1
                alerts.append(
                    {
                        "kind": "tlc_history",
                        "severity": "info",
                        "message": f"Lab TLC history: {int(round(avg_rate * 100))}% new-spot rate across {n_obs} logged checks.",
                    }
                )
            elif avg_rate <= 0.25:
                score *= 0.78
                tlc_calibrated_count += 1
                alerts.append(
                    {
                        "kind": "tlc_history",
                        "severity": "warn",
                        "message": f"Lab TLC history: low new-spot rate ({int(round(avg_rate * 100))}% across {n_obs} logged checks).",
                    }
                )

        sp_copy["score"] = round(max(0.0, min(0.99, score)), 4)
        sp_copy["tier"] = _tier_for_score(sp_copy["score"])
        sp_copy["alerts"] = alerts

        existing = refined_by_tautomer.get(taut_key)
        if existing is None:
            refined_by_tautomer[taut_key] = sp_copy
        else:
            existing["tautomerForms"] = int(existing.get("tautomerForms", 1)) + int(
                sp_copy.get("tautomerForms", 1)
            )
            if sp_copy["score"] > existing["score"]:
                sp_copy["tautomerForms"] = existing["tautomerForms"]
                refined_by_tautomer[taut_key] = sp_copy

    refined_list = sorted(refined_by_tautomer.values(), key=lambda x: x.get("score", 0.0), reverse=True)

    if strain_penalized_count > 0:
        well_alerts.append(
            {
                "kind": "python_3d_strain",
                "severity": "info",
                "message": f"Python 3D RDKit (MMFF94s) checked geometries and downgraded {strain_penalized_count} strained candidate(s).",
            }
        )
    if tlc_calibrated_count > 0:
        well_alerts.append(
            {
                "kind": "tlc_history",
                "severity": "info",
                "message": f"Adjusted {tlc_calibrated_count} candidate score(s) using your personal PC TLC history.",
            }
        )

    out = dict(well_result)
    out["species"] = refined_list
    out["alerts"] = well_alerts
    stats = dict(out.get("stats") or {})
    stats["highCount"] = sum(1 for s in refined_list if s.get("tier") == "High")
    stats["mediumCount"] = sum(1 for s in refined_list if s.get("tier") == "Medium")
    stats["lowCount"] = sum(1 for s in refined_list if s.get("tier") == "Low")
    stats["speculativeCount"] = sum(1 for s in refined_list if s.get("tier") == "Speculative")
    stats["pythonRefined"] = True
    out["stats"] = stats
    return out


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------
class StandardizeRequest(BaseModel):
    smiles: List[str] = Field(default_factory=list)


class InspectReagentRequest(BaseModel):
    smiles: str


class RefineWellRequest(BaseModel):
    wellResult: Dict[str, Any]


class RefinePlateRequest(BaseModel):
    wellResults: Dict[str, Dict[str, Any]]


class TlcFeedbackRequest(BaseModel):
    wellKey: str = "well"
    ruleIds: List[str] = Field(default_factory=list)
    observedNewSpot: bool
    solventSystem: Optional[str] = None
    measuredRf: Optional[float] = None
    substrates: Optional[List[str]] = None
    notes: Optional[str] = None


class BulkRunsRequest(BaseModel):
    runs: List[Dict[str, Any]] = Field(default_factory=list)


class BulkLibraryRequest(BaseModel):
    items: List[Dict[str, Any]] = Field(default_factory=list)


class IllustratedElnRequest(BaseModel):
    runName: str = "Robowski Run"
    hood: str = "right"
    mode: str = "grid"
    date: Optional[str] = None
    conditions: Dict[str, Any] = Field(default_factory=dict)
    reagents: List[Dict[str, Any]] = Field(default_factory=list)
    observations: List[Dict[str, Any]] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Health & status
# ---------------------------------------------------------------------------
@app.get("/health")
def health() -> Dict[str, Any]:
    counts = _counts_summary()
    return {
        "ok": True,
        "service": "robowski-studio-personal-backend",
        "version": "2.0.0",
        "rdkitVersion": rdkit.__version__,
        "dataDir": str(DATA_DIR.resolve()),
        **counts,
        "features": [
            "runs_sync",
            "library_sync",
            "tlc_images_sync",
            "archives_backup",
            "illustrated_eln_xlsx",
            "reagent_rdkit_inspect",
            "rdkit_3d_mmff94s_strain",
            "rdkit_canonical_tautomer",
            "sqlite_tlc_feedback",
            "tlc_plate_enhance",
            "robot_live_monitor",
            "robot_commands",
        ],
    }


# ---------------------------------------------------------------------------
# 1. Cross-PC Saved Runs CRUD (Setup + Combinations + ELN + TLC Metadata)
# ---------------------------------------------------------------------------
@app.get("/api/runs")
def api_list_runs() -> Dict[str, Any]:
    runs: List[Dict[str, Any]] = []
    with sqlite3.connect(DB_PATH) as conn:
        for (payload_json,) in conn.execute(
            "SELECT payload_json FROM saved_runs ORDER BY updated DESC"
        ):
            try:
                runs.append(json.loads(payload_json))
            except Exception:
                continue
    return {"success": True, "runs": runs}


@app.put("/api/runs/{run_id}")
async def api_put_run(run_id: str, request: Request) -> Dict[str, Any]:
    safe_id = _safe_token(run_id)
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Run payload must be a JSON object")
    body["id"] = safe_id
    name = str(body.get("name") or "Untitled run")
    updated = int(body.get("updated") or int(datetime.now(timezone.utc).timestamp() * 1000))
    body["updated"] = updated

    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            INSERT INTO saved_runs (id, name, updated, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                updated=excluded.updated,
                payload_json=excluded.payload_json
            """,
            (safe_id, name, updated, json.dumps(body)),
        )
        conn.commit()
    return {"success": True, "id": safe_id, "updated": updated}


@app.post("/api/runs/bulk")
def api_bulk_put_runs(req: BulkRunsRequest) -> Dict[str, Any]:
    saved = 0
    with sqlite3.connect(DB_PATH) as conn:
        for item in req.runs:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            safe_id = _safe_token(str(item["id"]))
            name = str(item.get("name") or "Untitled run")
            updated = int(item.get("updated") or int(datetime.now(timezone.utc).timestamp() * 1000))
            # Only overwrite if incoming timestamp is >= stored timestamp
            existing = conn.execute(
                "SELECT updated FROM saved_runs WHERE id = ?", (safe_id,)
            ).fetchone()
            if existing is not None and int(existing[0]) > updated:
                continue
            conn.execute(
                """
                INSERT INTO saved_runs (id, name, updated, payload_json)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name,
                    updated=excluded.updated,
                    payload_json=excluded.payload_json
                """,
                (safe_id, name, updated, json.dumps(item)),
            )
            saved += 1
        conn.commit()
    return {"success": True, "saved": saved}


@app.delete("/api/runs/{run_id}")
def api_delete_run(run_id: str) -> Dict[str, Any]:
    safe_id = _safe_token(run_id)
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("DELETE FROM saved_runs WHERE id = ?", (safe_id,))
        conn.commit()
    return {"success": True, "deleted": safe_id}


# ---------------------------------------------------------------------------
# 2. Cross-PC Reagent Library CRUD
# ---------------------------------------------------------------------------
@app.get("/api/library")
def api_list_library() -> Dict[str, Any]:
    items: List[Dict[str, Any]] = []
    with sqlite3.connect(DB_PATH) as conn:
        for (payload_json,) in conn.execute(
            "SELECT payload_json FROM reagent_library ORDER BY name COLLATE NOCASE ASC"
        ):
            try:
                items.append(json.loads(payload_json))
            except Exception:
                continue
    return {"success": True, "items": items}


@app.put("/api/library/{item_id}")
async def api_put_library_item(item_id: str, request: Request) -> Dict[str, Any]:
    safe_id = _safe_token(item_id)
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Library item must be a JSON object")
    body["id"] = safe_id
    name = str(body.get("name") or "Unnamed reagent")
    updated = int(datetime.now(timezone.utc).timestamp() * 1000)

    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            INSERT INTO reagent_library (id, name, updated, payload_json)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                name=excluded.name,
                updated=excluded.updated,
                payload_json=excluded.payload_json
            """,
            (safe_id, name, updated, json.dumps(body)),
        )
        conn.commit()
    return {"success": True, "id": safe_id}


@app.post("/api/library/bulk")
def api_bulk_put_library(req: BulkLibraryRequest) -> Dict[str, Any]:
    saved = 0
    now = int(datetime.now(timezone.utc).timestamp() * 1000)
    with sqlite3.connect(DB_PATH) as conn:
        for item in req.items:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            safe_id = _safe_token(str(item["id"]))
            name = str(item.get("name") or "Unnamed reagent")
            conn.execute(
                """
                INSERT INTO reagent_library (id, name, updated, payload_json)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name,
                    updated=excluded.updated,
                    payload_json=excluded.payload_json
                """,
                (safe_id, name, now, json.dumps(item)),
            )
            saved += 1
        conn.commit()
    return {"success": True, "saved": saved}


@app.delete("/api/library/{item_id}")
def api_delete_library_item(item_id: str) -> Dict[str, Any]:
    safe_id = _safe_token(item_id)
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("DELETE FROM reagent_library WHERE id = ?", (safe_id,))
        conn.commit()
    return {"success": True, "deleted": safe_id}


# ---------------------------------------------------------------------------
# 3. High-Res TLC Plate Image Disk Storage (Sync across PCs)
# ---------------------------------------------------------------------------
@app.put("/api/tlc-images/{uid}/{img_key}")
async def api_put_tlc_image(
    uid: str,
    img_key: str,
    file: UploadFile = File(...),
    name: str = Form("plate.png"),
) -> Dict[str, Any]:
    safe_uid = _safe_token(uid)
    safe_key = _safe_token(img_key)
    raw_bytes = await file.read()
    if len(raw_bytes) > 60 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="TLC image too large (>60 MB)")

    ext = Path(name).suffix.lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".npy", ".bin"}:
        ext = ".bin"
    rel_path = f"{safe_uid}/{safe_key}{ext}"
    target = (TLC_IMG_DIR / rel_path).resolve()
    if not str(target).startswith(str(TLC_IMG_DIR.resolve())):
        raise HTTPException(status_code=400, detail="Invalid path")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(raw_bytes)

    now = int(datetime.now(timezone.utc).timestamp() * 1000)
    content_type = file.content_type or "application/octet-stream"
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            INSERT INTO tlc_image_meta (uid, img_key, filename, content_type, disk_relpath, updated)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(uid, img_key) DO UPDATE SET
                filename=excluded.filename,
                content_type=excluded.content_type,
                disk_relpath=excluded.disk_relpath,
                updated=excluded.updated
            """,
            (safe_uid, safe_key, name[:200], content_type, rel_path, now),
        )
        conn.commit()
    return {"success": True, "uid": safe_uid, "key": safe_key, "bytes": len(raw_bytes)}


@app.get("/api/tlc-images/{uid}/{img_key}")
def api_get_tlc_image(uid: str, img_key: str) -> FileResponse:
    safe_uid = _safe_token(uid)
    safe_key = _safe_token(img_key)
    with sqlite3.connect(DB_PATH) as conn:
        row = conn.execute(
            "SELECT filename, content_type, disk_relpath FROM tlc_image_meta WHERE uid = ? AND img_key = ?",
            (safe_uid, safe_key),
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Image not found")
    filename, content_type, rel_path = row
    target = (TLC_IMG_DIR / rel_path).resolve()
    if not str(target).startswith(str(TLC_IMG_DIR.resolve())) or not target.exists():
        raise HTTPException(status_code=404, detail="Image file missing on disk")
    return FileResponse(
        path=str(target),
        media_type=content_type or "application/octet-stream",
        headers={"X-Robowski-Filename": filename},
    )


@app.delete("/api/tlc-images/{uid}/{img_key}")
def api_delete_tlc_image(uid: str, img_key: str) -> Dict[str, Any]:
    safe_uid = _safe_token(uid)
    safe_key = _safe_token(img_key)
    with sqlite3.connect(DB_PATH) as conn:
        row = conn.execute(
            "SELECT disk_relpath FROM tlc_image_meta WHERE uid = ? AND img_key = ?",
            (safe_uid, safe_key),
        ).fetchone()
        conn.execute(
            "DELETE FROM tlc_image_meta WHERE uid = ? AND img_key = ?",
            (safe_uid, safe_key),
        )
        conn.commit()
    if row:
        target = (TLC_IMG_DIR / row[0]).resolve()
        if str(target).startswith(str(TLC_IMG_DIR.resolve())) and target.exists():
            try:
                target.unlink()
            except Exception:
                pass
    return {"success": True}


# ---------------------------------------------------------------------------
# 4. One-Click Experiment Archive Backup to Personal PC Folder
# ---------------------------------------------------------------------------
@app.post("/api/archives/save")
async def api_save_archive(
    file: UploadFile = File(...),
    runName: str = Form("robowski_run"),
    filename: str = Form("experiment.robowski"),
) -> Dict[str, Any]:
    raw_bytes = await file.read()
    if len(raw_bytes) > 200 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Archive exceeds 200 MB limit")

    today = datetime.now().strftime("%Y-%m-%d")
    safe_run = _safe_token(runName, max_len=48)
    safe_file = _safe_token(filename, max_len=120)
    folder_name = f"{today}_{safe_run}"
    rel_path = f"{folder_name}/{safe_file}"
    target = (ARCHIVE_DIR / rel_path).resolve()
    if not str(target).startswith(str(ARCHIVE_DIR.resolve())):
        raise HTTPException(status_code=400, detail="Invalid archive path")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(raw_bytes)

    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            INSERT INTO saved_archives (timestamp, run_name, filename, disk_relpath, size_bytes)
            VALUES (?, ?, ?, ?, ?)
            """,
            (now, runName[:120], safe_file, rel_path, len(raw_bytes)),
        )
        conn.commit()

    return {
        "success": True,
        "savedPath": str(target),
        "relativePath": rel_path,
        "sizeBytes": len(raw_bytes),
    }


@app.get("/api/archives")
def api_list_archives() -> Dict[str, Any]:
    rows = []
    with sqlite3.connect(DB_PATH) as conn:
        for row in conn.execute(
            "SELECT id, timestamp, run_name, filename, disk_relpath, size_bytes FROM saved_archives ORDER BY id DESC LIMIT 100"
        ):
            rows.append(
                {
                    "id": row[0],
                    "timestamp": row[1],
                    "runName": row[2],
                    "filename": row[3],
                    "relativePath": row[4],
                    "sizeBytes": row[5],
                }
            )
    return {"success": True, "archives": rows}


# ---------------------------------------------------------------------------
# 5. Illustrated Excel ELN Export (with Embedded RDKit 2D Structure Drawings!)
# ---------------------------------------------------------------------------
def _smiles_to_png_stream(smiles: str, size: tuple[int, int] = (220, 140)) -> Optional[io.BytesIO]:
    if not smiles:
        return None
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        return None
    try:
        img = Draw.MolToImage(mol, size=size)
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        buf.seek(0)
        return buf
    except Exception:
        return None


@app.post("/api/export/eln-illustrated-xlsx")
def api_export_illustrated_eln(req: IllustratedElnRequest) -> Response:
    wb = Workbook()

    header_fill = PatternFill(start_color="1F4E78", end_color="1F4E78", fill_type="solid")
    header_font = Font(color="FFFFFF", bold=True, size=11)
    bold_font = Font(bold=True)

    # Sheet 1: Reagents with embedded 2D RDKit chemical structures
    ws_r = wb.active
    ws_r.title = "Reagents & Structures"
    headers = [
        "Code",
        "Name",
        "2D Structure",
        "Formula",
        "Molar Mass (g/mol)",
        "Stock (mM)",
        "Solvent",
        "SMILES",
        "Salts / Hydrates",
    ]
    ws_r.append(headers)
    for col_idx in range(1, len(headers) + 1):
        cell = ws_r.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center")
    ws_r.row_dimensions[1].height = 24

    col_widths = {1: 10, 2: 26, 3: 32, 4: 16, 5: 18, 6: 14, 7: 14, 8: 36, 9: 20}
    for col_idx, width in col_widths.items():
        ws_r.column_dimensions[ws_r.cell(row=1, column=col_idx).column_letter].width = width

    row_cursor = 2
    for rg in req.reagents:
        smi = str(rg.get("smiles") or "").strip()
        info = _standardize_smiles(smi) if smi else {"valid": False}
        formula = info.get("formula", "") if info.get("valid") else ""
        mw = rg.get("molarMass") or (info.get("molarMass") if info.get("valid") else "")
        salts = ", ".join(info.get("saltFragments") or []) if info.get("valid") else ""

        ws_r.append(
            [
                str(rg.get("code") or ""),
                str(rg.get("name") or ""),
                "",
                formula,
                mw,
                rg.get("stock", ""),
                str(rg.get("solvent") or ""),
                smi,
                salts,
            ]
        )
        for c in range(1, len(headers) + 1):
            ws_r.cell(row=row_cursor, column=c).alignment = Alignment(vertical="center", wrap_text=True)

        png_buf = _smiles_to_png_stream(smi, size=(210, 120))
        if png_buf is not None:
            ws_r.row_dimensions[row_cursor].height = 96
            xl_img = XLImage(png_buf)
            xl_img.width = 210
            xl_img.height = 120
            ws_r.add_image(xl_img, f"C{row_cursor}")
        else:
            ws_r.row_dimensions[row_cursor].height = 24
        row_cursor += 1

    # Sheet 2: Run Summary & Conditions
    ws_s = wb.create_sheet("Run Conditions")
    ws_s.append(["Field", "Value"])
    ws_s.cell(row=1, column=1).fill = header_fill
    ws_s.cell(row=1, column=1).font = header_font
    ws_s.cell(row=1, column=2).fill = header_fill
    ws_s.cell(row=1, column=2).font = header_font
    ws_s.column_dimensions["A"].width = 26
    ws_s.column_dimensions["B"].width = 48

    summary_rows = [
        ("Run Name", req.runName),
        ("Date", req.date or datetime.now().strftime("%Y-%m-%d")),
        ("Hood", req.hood),
        ("Design Mode", req.mode),
    ]
    for k, v in (req.conditions or {}).items():
        summary_rows.append((str(k), str(v)))
    for k, v in summary_rows:
        ws_s.append([k, v])
        ws_s.cell(row=ws_s.max_row, column=1).font = bold_font

    # Sheet 3: Well Observations (ELN)
    ws_o = wb.create_sheet("Well Observations (ELN)")
    obs_headers = ["Plate", "Well", "Outcome", "Tags", "TLC Rf / Notes", "Components"]
    ws_o.append(obs_headers)
    for col_idx in range(1, len(obs_headers) + 1):
        cell = ws_o.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
    for col_idx, w in [(1, 10), (2, 10), (3, 18), (4, 24), (5, 38), (6, 42)]:
        ws_o.column_dimensions[ws_o.cell(row=1, column=col_idx).column_letter].width = w

    for ob in req.observations:
        tags = ob.get("tags")
        tags_str = ", ".join(tags) if isinstance(tags, list) else str(tags or "")
        ws_o.append(
            [
                ob.get("plate", 1),
                str(ob.get("well") or ""),
                str(ob.get("outcome") or ""),
                tags_str,
                str(ob.get("notes") or ""),
                str(ob.get("components") or ""),
            ]
        )

    out_buf = io.BytesIO()
    wb.save(out_buf)
    out_buf.seek(0)
    safe_name = _safe_token(req.runName, max_len=48)
    date_part = req.date or datetime.now().strftime("%Y-%m-%d")
    dl_name = f"{safe_name}_ELN_Illustrated_{date_part}.xlsx"

    return Response(
        content=out_buf.getvalue(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{dl_name}"'},
    )


# ---------------------------------------------------------------------------
# 6. Chemistry Intelligence (Setup Reagent Check + 3D Reaction Predictor)
# ---------------------------------------------------------------------------
@app.post("/api/chemistry/inspect-reagent")
def api_inspect_reagent(req: InspectReagentRequest) -> Dict[str, Any]:
    std = _standardize_smiles(req.smiles)
    if not std.get("valid"):
        return {"success": False, "error": std.get("error", "Invalid SMILES")}
    return {"success": True, **std}


@app.post("/api/chemistry/standardize")
def api_standardize(req: StandardizeRequest) -> Dict[str, Any]:
    if len(req.smiles) > 200:
        raise HTTPException(status_code=400, detail="Maximum 200 SMILES per batch.")
    results = [_standardize_smiles(s) for s in req.smiles]
    return {"success": True, "results": results}


@app.post("/api/chemistry/refine-well")
def api_refine_well(req: RefineWellRequest) -> Dict[str, Any]:
    tlc_stats = _get_tlc_rule_stats()
    refined = _refine_single_well(req.wellResult, tlc_stats)
    return {"success": True, "result": refined}


@app.post("/api/chemistry/refine-plate")
def api_refine_plate(req: RefinePlateRequest) -> Dict[str, Any]:
    if len(req.wellResults) > 54:
        raise HTTPException(status_code=400, detail="Maximum 54 wells per plate request.")
    tlc_stats = _get_tlc_rule_stats()

    items = list(req.wellResults.items())
    futures = {
        key: _EXECUTOR.submit(_refine_single_well, well_res, tlc_stats)
        for key, well_res in items
    }
    results = {key: fut.result() for key, fut in futures.items()}
    return {"success": True, "results": results}


@app.post("/api/chemistry/charges")
def api_charges(req: StandardizeRequest) -> Dict[str, Any]:
    if len(req.smiles) > 100:
        raise HTTPException(status_code=400, detail="Maximum 100 SMILES per request.")
    return {"success": True, "results": [_compute_gasteiger_extrema(s) for s in req.smiles]}


# ---------------------------------------------------------------------------
# 7. TLC Photo Illumination Flattening (NumPy + Pillow)
# ---------------------------------------------------------------------------
@app.post("/api/tlc/enhance-plate")
async def api_enhance_tlc_plate(file: UploadFile = File(...)) -> Response:
    raw = await file.read()
    if len(raw) > 40 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Image too large (>40 MB)")
    try:
        img = Image.open(io.BytesIO(raw)).convert("RGB")
    except Exception:
        raise HTTPException(status_code=400, detail="Unsupported image format")

    # Estimate smooth lighting/vignette background via large Gaussian blur and divide it out
    blur_radius = max(12, min(img.width, img.height) // 18)
    bg = img.filter(ImageFilter.GaussianBlur(radius=blur_radius))

    arr = np.asarray(img, dtype=np.float32)
    bg_arr = np.maximum(np.asarray(bg, dtype=np.float32), 18.0)
    median_bg = np.median(bg_arr, axis=(0, 1), keepdims=True)
    flat = (arr / bg_arr) * median_bg

    # Gentle percentile contrast stretch (1st to 99.2th percentile) to make faint spots crisp
    lo = np.percentile(flat, 1.0)
    hi = np.percentile(flat, 99.2)
    if hi > lo + 1.0:
        flat = (flat - lo) / (hi - lo) * 255.0
    out_arr = np.clip(flat, 0, 255).astype(np.uint8)

    out_img = Image.fromarray(out_arr, mode="RGB")
    buf = io.BytesIO()
    out_img.save(buf, format="PNG")
    return Response(content=buf.getvalue(), media_type="image/png")


# ---------------------------------------------------------------------------
# 8. Permanent TLC Feedback Memory (SQLite)
# ---------------------------------------------------------------------------
@app.get("/api/tlc/feedback")
def api_get_tlc_feedback() -> Dict[str, Any]:
    counts = _counts_summary()
    return {
        "success": True,
        "totalObservations": counts["tlcObservations"],
        "ruleStats": _get_tlc_rule_stats(),
    }


@app.post("/api/tlc/feedback")
def api_post_tlc_feedback(req: TlcFeedbackRequest) -> Dict[str, Any]:
    now = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            INSERT INTO tlc_feedback
                (timestamp, well_key, rule_ids_json, observed_new_spot, solvent_system, measured_rf, substrates_json, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                now,
                req.wellKey,
                json.dumps(req.ruleIds[:12]),
                1 if req.observedNewSpot else 0,
                req.solventSystem,
                req.measuredRf,
                json.dumps(req.substrates) if req.substrates else None,
                req.notes,
            ),
        )
        conn.commit()
    return {
        "success": True,
        "totalObservations": _counts_summary()["tlcObservations"],
        "ruleStats": _get_tlc_rule_stats(),
    }


@app.get("/api/tlc/export.csv", response_class=PlainTextResponse)
def api_export_tlc_csv() -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(
        ["id", "timestamp", "well_key", "observed_new_spot", "rule_ids", "solvent_system", "measured_rf", "notes"]
    )
    with sqlite3.connect(DB_PATH) as conn:
        for row in conn.execute(
            "SELECT id, timestamp, well_key, observed_new_spot, rule_ids_json, solvent_system, measured_rf, notes FROM tlc_feedback ORDER BY id DESC"
        ):
            writer.writerow(row)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 9. Live Robot Status Monitor, Excel Progress & Safe Hardware Command Bridge
# ---------------------------------------------------------------------------
def _read_optional_config_file(filename: str) -> str:
    return _read_config_text_file_shared(filename, [BASE_DIR, Path.cwd(), BASE_DIR.parent])


def _get_control_pin() -> str:
    return (
        os.environ.get("ROBOWSKI_CONTROL_PIN", "").strip()
        or _read_optional_config_file("robot_pin.txt")
        or ROBOWSKI_CONTROL_PIN
    )


def _get_relay_token() -> str:
    configured = (
        os.environ.get("ROBOWSKI_RELAY_TOKEN", "").strip()
        or _read_optional_config_file("relay_token.txt")
        or ROBOWSKI_RELAY_TOKEN
    )
    if configured:
        return configured
    if _is_sim_agent_running():
        return _SIM_AGENT_EPHEMERAL_TOKEN
    return ""


ROBOT_NAME = os.environ.get("PIPETTER_NAME", "Robowski#2").strip() or "Robowski#2"
ROBOCHEM_DATA_ENV = os.environ.get("ROBOCHEM_DATA_PATH", "").strip()
ROBOWSKI_REPO_ENV = os.environ.get("ROBOWSKI_REPO_PATH", "").strip()
ROBOWSKI_STATUS_ENV = os.environ.get("ROBOWSKI_STATUS_PATH", "").strip()
ROBOWSKI_LOG_ENV = os.environ.get("ROBOWSKI_LOG_PATH", "").strip()
ROBOWSKI_ENABLE_HARDWARE = os.environ.get("ROBOWSKI_ENABLE_HARDWARE", "0").strip().lower() in {
    "1",
    "true",
    "yes",
    "on",
}
ROBOWSKI_CONTROL_PIN = (
    os.environ.get("ROBOWSKI_CONTROL_PIN", "").strip()
    or _read_optional_config_file("robot_pin.txt")
)
_PIN_RATE_LIMITER = PinRateLimiter(max_attempts=5, lockout_sec=300.0)
_LOCAL_EMERGENCY_STOP = threading.Event()

_BOTTLE_BOTTOM_Z = 2180.0
_BOTTLE_AREA_MM2 = (24.6 ** 2) * 3.14 / 4.0  # 475.0506 mm^2 (breadboard.py)
_JAR_BOTTOM_Z = 2120.0
_JAR_AREA_MM2 = 2122.0

try:
    ROBOWSKI_IDLE_RELEASE_SEC = max(0, int(os.environ.get("ROBOWSKI_IDLE_RELEASE_SEC", "300").strip() or "300"))
except ValueError:
    ROBOWSKI_IDLE_RELEASE_SEC = 300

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

_LONG_ROBOT_COMMANDS = {
    "init_hardware",
    "home_xy",
    "move_idle",
    "move_to_trash",
    "move_to_balance",
    "move_to_nanodrop",
    "pick_tip",
    "discard_tip",
    "change_tip",
    "check_liquid_level",
    "balance_read",
    "nanodrop_wash_cycle",
    "nanodrop_flush",
    "nanodrop_dry",
    "single_transfer",
}

_ROBOT_HW_LOCK = threading.Lock()
_PLATE_TRANSFER_STOP = threading.Event()
_ROBOT_HW: Dict[str, Any] = {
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
}

_CUSTOM_PLATES_PATH = DATA_DIR / "custom_plates.json"


def _normalize_plate_preset_input(raw: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return _normalize_plate_preset_raw(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _load_local_plate_presets() -> List[Dict[str, Any]]:
    if not _CUSTOM_PLATES_PATH.exists() or not _CUSTOM_PLATES_PATH.is_file():
        return []
    try:
        raw = json.loads(_CUSTOM_PLATES_PATH.read_text(encoding="utf-8"))
        items = raw.get("presets", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
        return [it for it in items if isinstance(it, dict) and it.get("id") and it.get("cornerA1")]
    except Exception:
        return []


def _save_local_plate_presets(presets: List[Dict[str, Any]]) -> None:
    _CUSTOM_PLATES_PATH.write_text(
        json.dumps({"version": 1, "presets": presets[:_MAX_CUSTOM_PRESETS]}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def _get_local_preset(preset_id: str) -> Optional[Dict[str, Any]]:
    pid = (preset_id or "").strip()
    if not pid or pid == "default_54":
        return None
    for p in _load_local_plate_presets():
        if p.get("id") == pid:
            return p
    return None


def _resolve_local_plate_container(
    brb: Any, plate_id: int, slot_id: int, preset_id: str = ""
) -> Tuple[Any, str, int, int, str]:
    plate_list = getattr(brb, "plate_list", None) or []
    if not (0 <= plate_id < len(plate_list)):
        raise RuntimeError(f"plate{plate_id} does not exist on this breadboard.")
    containers = getattr(plate_list[plate_id], "containers", None) or []
    if not containers:
        raise RuntimeError(f"plate{plate_id} has no containers defined in breadboard.py.")
    pid = (preset_id or "").strip()
    if pid and pid != "default_54":
        preset = _get_local_preset(pid)
        if preset is None:
            raise RuntimeError(f"Plate preset '{pid}' was not found.")
        if int(preset.get("plateSlot", -1)) != plate_id:
            raise RuntimeError(f"Preset '{preset['name']}' is for plate{preset['plateSlot']}, not plate{plate_id}.")
        xy = _compute_preset_well_xy(preset, slot_id)
        c = copy.deepcopy(containers[0])
        orig_xy = getattr(c, "xy", None)
        c.xy = [xy[0], xy[1]] if isinstance(orig_xy, list) else (xy[0], xy[1])
        return (c, f"{_format_well_name(slot_id, int(preset['cols']))} (#{slot_id})", int(preset["rows"]), int(preset["cols"]), str(preset["name"]))
    slot_count = len(containers)
    max_c = slot_count - 1
    if not (0 <= slot_id <= max_c):
        raise RuntimeError(f"Slot {slot_id} out of range for plate{plate_id} (0–{max_c}).")
    c = copy.deepcopy(containers[slot_id])
    if slot_count == 54:
        return (c, f"{_format_well_name(slot_id, 9)} (#{slot_id})", 6, 9, "54-vial (6×9)")
    if slot_count == 96:
        return (c, f"{_format_well_name(slot_id, 12)} (#{slot_id})", 8, 12, "96-well (8×12)")
    return (c, f"pos {slot_id}", 1, slot_count, f"plate{plate_id}")


def _read_local_gantry_xy(gt: Any) -> Optional[List[float]]:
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
                            _ROBOT_HW["currentXY"] = res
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
                        _ROBOT_HW["currentXY"] = res
                        return res
                except Exception:
                    pass
    cur = _ROBOT_HW.get("currentXY")
    if isinstance(cur, list) and len(cur) == 2:
        return [round(float(cur[0]), 3), round(float(cur[1]), 3)]
    return None

# Remote Robot PC Relay (allows tiny robot_pc_agent.py on the robot PC to push live status
# to this personal PC backend without installing Tailscale on the robot PC)
ROBOWSKI_RELAY_TOKEN = (
    os.environ.get("ROBOWSKI_RELAY_TOKEN", "").strip()
    or _read_optional_config_file("relay_token.txt")
)
_RELAY_LOCK = threading.Lock()
_RELAY_COND = threading.Condition(_RELAY_LOCK)
_RELAY_STATE: Dict[str, Any] = {
    "status": None,
    "pushedAt": 0.0,
    "requestedRunPath": None,
    "watchFolders": [],
    "watchFoldersSeq": 0,
    "preferredWatchFolder": None,
    "pendingCommand": None,  # signed dict: id, command, params, issuedAt, signature, createdAt, description
    "stopSignal": None,      # high-priority signed dict for emergency_stop / plate_transfer_stop
    "activeCommandId": None,
    "commands": {},          # id -> {"id", "command", "description", "state", "createdAt", "startedAt", "finishedAt", "result"}
    "waiters": {},           # command_id -> {"event": threading.Event, "result": dict | None}
    "pollGen": 0,            # bumped on each new long-poll so stale polls exit immediately
}

# Managed in-app Simulated Robot PC subprocess (started/stopped from the UI — zero CLI flags needed)
_SIM_AGENT_LOCK = threading.Lock()
_SIM_AGENT_PROC: Optional[subprocess.Popen[Any]] = None
_SIM_AGENT_EPHEMERAL_TOKEN: str = ""


def _is_sim_agent_running() -> bool:
    global _SIM_AGENT_PROC
    with _SIM_AGENT_LOCK:
        proc = _SIM_AGENT_PROC
        if proc is None:
            return False
        if proc.poll() is not None:
            _SIM_AGENT_PROC = None
            return False
        return True


def _stop_sim_agent_process() -> bool:
    global _SIM_AGENT_PROC, _SIM_AGENT_EPHEMERAL_TOKEN
    proc: Optional[subprocess.Popen[Any]] = None
    with _SIM_AGENT_LOCK:
        proc = _SIM_AGENT_PROC
        _SIM_AGENT_PROC = None
        _SIM_AGENT_EPHEMERAL_TOKEN = ""
    was_running = False
    if proc is not None:
        was_running = proc.poll() is None
        try:
            proc.terminate()
            proc.wait(timeout=3.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=2.0)
            except Exception:
                pass
    with _RELAY_LOCK:
        st = _RELAY_STATE.get("status")
        hw = st.get("hardware") if isinstance(st, dict) else None
        if isinstance(hw, dict) and hw.get("simulated"):
            _RELAY_STATE["status"] = None
            _RELAY_STATE["pushedAt"] = 0.0
            _RELAY_STATE["pendingCommand"] = None
            _RELAY_STATE["stopSignal"] = None
            _RELAY_STATE["activeCommandId"] = None
            _RELAY_COND.notify_all()
    return was_running


atexit.register(_stop_sim_agent_process)


def _get_robot_data_dir() -> Optional[Path]:
    if not ROBOCHEM_DATA_ENV:
        return None
    p = Path(ROBOCHEM_DATA_ENV).expanduser()
    return p.resolve() if p.exists() and p.is_dir() else None


def _get_pipetter_files_dir() -> Optional[Path]:
    candidates: List[Path] = []
    if ROBOWSKI_STATUS_ENV:
        candidates.append(Path(ROBOWSKI_STATUS_ENV).expanduser())
    data_dir = _get_robot_data_dir()
    if data_dir is not None:
        candidates.append(data_dir / "pipetter_files")
        candidates.append(data_dir.parent / "pipetter_files")
    if ROBOWSKI_REPO_ENV:
        repo = Path(ROBOWSKI_REPO_ENV).expanduser()
        candidates.append(repo / "pipetter_files")
        candidates.append(repo / "zeus-pipetter")
    for cand in candidates:
        if cand.exists() and cand.is_dir():
            return cand.resolve()
    return None


def _find_robot_log_file() -> Optional[Path]:
    if ROBOWSKI_LOG_ENV:
        p = Path(ROBOWSKI_LOG_ENV).expanduser()
        if p.exists() and p.is_file():
            return p.resolve()
    pf = _get_pipetter_files_dir()
    if pf is None:
        return None
    prefer = "main_roboski1.log" if "1" in ROBOT_NAME else "main_roboski2.log"
    other = "main_roboski2.log" if prefer == "main_roboski1.log" else "main_roboski1.log"
    for cand in (pf / prefer, pf / "main.log", pf / other):
        if cand.exists() and cand.is_file():
            return cand.resolve()
    logs = sorted(pf.glob("*.log"), key=lambda x: x.stat().st_mtime, reverse=True)
    return logs[0].resolve() if logs else None


def _find_tip_rack_json() -> Optional[Path]:
    pf = _get_pipetter_files_dir()
    sub = "roboski1" if "1" in ROBOT_NAME else "roboski2"
    other = "roboski2" if sub == "roboski1" else "roboski1"
    if pf is not None:
        for cand in (pf / sub / "tip_rack.json", pf / "tip_rack.json", pf / other / "tip_rack.json"):
            if cand.exists() and cand.is_file():
                return cand.resolve()
    if ROBOWSKI_REPO_ENV:
        cand = Path(ROBOWSKI_REPO_ENV).expanduser() / "zeus-pipetter" / "tip_rack.json"
        if cand.exists() and cand.is_file():
            return cand.resolve()
    return None


def _read_tip_racks() -> List[Dict[str, Any]]:
    path = _find_tip_rack_json()
    if path is None:
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return []
    out: List[Dict[str, Any]] = []
    for tip_type in ("50ul", "300ul", "1000ul"):
        rack = data.get(tip_type)
        if not isinstance(rack, dict):
            continue
        tips = rack.get("tips")
        if not isinstance(tips, list):
            continue
        total = len(tips)
        remaining = sum(1 for item in tips if isinstance(item, dict) and item.get("exists") is True)
        out.append(
            {
                "tipType": tip_type,
                "remaining": remaining,
                "total": total,
                "used": max(0, total - remaining),
            }
        )
    return out


def _translate_log_line(raw: str) -> Dict[str, Any]:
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
        summary = (
            f"Pre-wetting tip with {m.group(1)} µL of {m.group(2).strip()}"
            if m
            else "Pre-wetting new tip in stock bottle"
        )
    elif "prewet done" in lower:
        summary = "Tip pre-wet finished — continuing pipetting"
    elif "first dilution step" in lower and "done" in lower:
        m = re.search(r"step\s+(\d+)", lower)
        summary = f"Finished Plate A → B dilution step {int(m.group(1)) + 1 if m else ''}".strip()
    elif "second dilution step" in lower and "done" in lower:
        m = re.search(r"step\s+(\d+)", lower)
        summary = f"Finished Plate B → C dilution step {int(m.group(1)) + 1 if m else ''}".strip()
    elif "all dilution(s) are done" in lower or "all dilutions are done" in lower:
        summary = "All post-reaction plate dilutions are complete"
    elif "all reactions are done" in lower or "all events are completed" in lower:
        summary = "Run complete — all planned pipetting steps finished"
    elif "initial liquid level of the stock solutions from" in lower:
        m = re.search(r"from:\s*(.+)$", line, re.IGNORECASE)
        src = m.group(1).strip() if m else "volume"
        summary = f"Calculated starting liquid heights ({src})"
    elif "zeus is loaded" in lower:
        summary = "Connected to Zeus pipetting head"
    elif "pipetter is loaded" in lower:
        summary = "Connected to robot pipetter and ready"
    elif "zeuserror" in lower or "valueerror" in lower:
        summary = f"Robot stopped with an error: {line.split(':', 2)[-1].strip()[:140]}"
        level = "error"
    else:
        # Clean standard logger prefix "YYYY-MM-DD HH:MM:SS,mmm - name - LEVEL - message"
        parts = line.split(" - ")
        if len(parts) >= 4:
            summary = " - ".join(parts[3:]).strip()

    return {
        "timestamp": timestamp,
        "level": level,
        "summary": summary[:220],
        "raw": line[:400],
    }


def _tail_log_lines(log_path: Path, max_lines: int = 80) -> List[str]:
    try:
        size = log_path.stat().st_size
        read_size = min(size, 64 * 1024)
        with log_path.open("rb") as f:
            if size > read_size:
                f.seek(size - read_size)
            chunk = f.read().decode("utf-8", errors="replace")
        lines = [ln for ln in chunk.splitlines() if ln.strip()]
        return lines[-max_lines:]
    except Exception:
        return []


def _is_robowski_run_xlsx_file(fp: Path) -> bool:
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


def _list_recent_robot_runs(
    data_dir: Optional[Path], extra_roots: Optional[List[Path]] = None, limit: int = 40
) -> List[Dict[str, Any]]:
    roots: List[Path] = []
    seen_roots: set[str] = set()
    for r in ([data_dir] if data_dir is not None else []) + list(extra_roots or []):
        if r is None:
            continue
        try:
            rr = r.resolve()
            if rr.exists() and rr.is_dir():
                k = str(rr).lower()
                if k not in seen_roots:
                    seen_roots.add(k)
                    roots.append(rr)
        except OSError:
            continue

    found: List[tuple[float, Path, Path]] = []
    seen_files: set[str] = set()
    skip_dirs = {"__pycache__", "node_modules", ".git", ".venv", "venv"}
    for root_dir in roots:
        root_depth = len(root_dir.parts)
        try:
            for root, dirs, files in os.walk(root_dir):
                cur = Path(root)
                if len(cur.parts) - root_depth > 8:
                    dirs[:] = []
                    continue
                dirs[:] = [d for d in dirs if not d.startswith(".") and d.lower() not in skip_dirs]
                for fname in files:
                    if not fname.lower().endswith(".xlsx") or fname.startswith("~$"):
                        continue
                    p = (cur / fname).resolve()
                    fk = str(p).lower()
                    if fk in seen_files:
                        continue
                    try:
                        seen_files.add(fk)
                        found.append((p.stat().st_mtime, p, root_dir))
                    except OSError:
                        continue
        except Exception:
            continue

    found.sort(key=lambda item: item[0], reverse=True)
    robowski_runs: List[tuple[float, Path, Path]] = []
    other_runs: List[tuple[float, Path, Path]] = []
    for mtime, p, base in found[:200]:
        if _is_robowski_run_xlsx_file(p):
            robowski_runs.append((mtime, p, base))
            if len(robowski_runs) >= limit:
                break
        elif len(other_runs) < 12:
            other_runs.append((mtime, p, base))

    combined = robowski_runs
    if len(combined) < 12:
        combined = combined + other_runs[: max(0, 12 - len(combined))]

    out: List[Dict[str, Any]] = []
    for mtime, p, base in combined[:limit]:
        try:
            rel = str(p.relative_to(base)).replace("\\", "/")
        except Exception:
            rel = str(p)
        out.append(
            {
                "fileName": p.name,
                "relativePath": rel,
                "fullPath": str(p),
                "updatedIso": datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat(),
            }
        )
    return out


def _resolve_confined_run_xlsx(
    data_dir: Optional[Path], rel_path: str, extra_roots: Optional[List[Path]] = None
) -> Optional[Path]:
    if not rel_path or not rel_path.lower().endswith(".xlsx"):
        return None
    cleaned = rel_path.strip().strip('"').strip("'")
    roots = ([data_dir] if data_dir is not None else []) + list(extra_roots or [])
    for r in roots:
        if r is None:
            continue
        try:
            base = r.resolve()
            cand_raw = Path(cleaned)
            target = cand_raw.resolve() if cand_raw.is_absolute() else (base / cleaned).resolve()
            if str(target).startswith(str(base) + os.sep) and target.exists() and target.is_file():
                return target
        except OSError:
            continue
    return None


def _parse_full_status_dict(raw_val: Any) -> Optional[Dict[str, Any]]:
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


def _classify_step_state(val: Any) -> str:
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


def _parse_robot_run_xlsx(xlsx_path: Path, data_dir: Path) -> Optional[Dict[str, Any]]:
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
        wb = load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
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
        ws_rx = wb[sheet_name]
        rx_rows = list(ws_rx.iter_rows(values_only=True))
        if len(rx_rows) < 2:
            return None

        headers = [str(c or "").strip() for c in rx_rows[0]]
        col_lower = {h.lower(): i for i, h in enumerate(headers) if h}
        vol_substances = [h[4:].strip() for h in headers if h.lower().startswith("vol#") and len(h) > 4]
        vol_col_by_sub = {h[4:].strip().lower(): i for i, h in enumerate(headers) if h.lower().startswith("vol#") and len(h) > 4}
        status_col_by_sub = {
            h.split("#", 1)[1].strip().lower(): i
            for i, h in enumerate(headers)
            if "#" in h and h.split("#", 1)[0].strip().lower() in {"status", "done", "state"}
        }
        canonical_sub_name = {s.lower(): s for s in vol_substances}

        status_col = next(
            (col_lower[k] for k in ("status", "reaction_status", "run_status", "pipetting_status", "state") if k in col_lower),
            None,
        )
        full_status_col = next(
            (col_lower[k] for k in ("full_status", "fullstatus", "detailed_status") if k in col_lower),
            None,
        )
        barcode_col = col_lower.get("plate_barcode")
        dil_barcode_col = col_lower.get("plate_barcodes_for_dilution")
        dur_col = col_lower.get("reaction_duration")

        total_vials = 0
        completed_vials = 0
        in_progress_vials = 0
        not_started_vials = 0
        reagent_steps_done = 0
        reagent_steps_total = 0
        well_states: List[str] = []
        well_details: List[str] = []
        well_recipes: List[List[Dict[str, Any]]] = []
        sub_done: Dict[str, int] = {s: 0 for s in vol_substances}
        sub_total: Dict[str, int] = {s: 0 for s in vol_substances}
        extra_sub_order: List[str] = []
        plate_barcode: Optional[str] = None
        dilution_barcodes: List[str] = []
        reaction_duration: Optional[float] = None
        any_full_status_found = False

        for row in rx_rows[1:]:
            if not row or all(v is None or str(v).strip() == "" for v in row):
                continue
            total_vials += 1

            if plate_barcode is None and barcode_col is not None and barcode_col < len(row) and row[barcode_col] not in (None, ""):
                plate_barcode = str(row[barcode_col])
            if not dilution_barcodes and dil_barcode_col is not None and dil_barcode_col < len(row) and row[dil_barcode_col] not in (None, ""):
                raw_db = str(row[dil_barcode_col]).strip()
                if raw_db:
                    dilution_barcodes = [x.strip(" []'\"") for x in raw_db.split(",") if x.strip(" []'\"")]
            if reaction_duration is None and dur_col is not None and dur_col < len(row):
                try:
                    if row[dur_col] not in (None, ""):
                        reaction_duration = float(row[dur_col])
                except Exception:
                    pass

            row_nonzero_subs: List[str] = []
            row_recipe: List[Dict[str, Any]] = []
            for sub in vol_substances:
                ci = vol_col_by_sub.get(sub.lower())
                try:
                    if ci is not None and ci < len(row) and row[ci] is not None:
                        vol_val = float(row[ci])
                        if vol_val > 0.0:
                            row_nonzero_subs.append(sub)
                            row_recipe.append({"substance": sub, "volumeUl": round(vol_val, 1)})
                except Exception:
                    pass
            well_recipes.append(row_recipe)

            fs_raw = row[full_status_col] if (full_status_col is not None and full_status_col < len(row)) else None
            st_raw = row[status_col] if (status_col is not None and status_col < len(row)) else None
            col_state = _classify_step_state(st_raw)
            fs_dict = _parse_full_status_dict(fs_raw)

            done_here = 0
            active_here = 0
            req_here = 0
            done_names_here: List[str] = []

            if isinstance(fs_dict, dict) and fs_dict:
                any_full_status_found = True
                for raw_k, val in fs_dict.items():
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
                    st = _classify_step_state(val)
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
                    st = _classify_step_state(row[ci])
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
                for sub in row_nonzero_subs:
                    sub_total[sub] = sub_total.get(sub, 0) + 1
                    if col_state == "completed":
                        sub_done[sub] = sub_done.get(sub, 0) + 1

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
            ws_ss = wb["stock_solutions"]
            ss_rows = list(ws_ss.iter_rows(values_only=True))
            if len(ss_rows) >= 2:
                sh = [str(c or "").strip() for c in ss_rows[0]]
                si = {h: i for i, h in enumerate(sh)}
                for r in ss_rows[1:]:
                    if not r or r[0] in (None, ""):
                        continue
                    sub_name = str(r[si.get("substance", 0)]).strip()
                    plate_id = int(float(r[si.get("breadboard_plate_id", 1)] or 3))
                    cont_id = int(float(r[si.get("container_id", 2)] or 0))
                    solv = str(r[si.get("solvent", 3)] or "")
                    init_vol = float(r[si.get("volume", 5)] or 0.0)
                    h_raw = r[si.get("liquid_surface_height", 6)] if si.get("liquid_surface_height", 6) < len(r) else None
                    h_val: Optional[float] = None
                    try:
                        if h_raw not in (None, ""):
                            h_val = float(h_raw)
                    except Exception:
                        h_val = None

                    is_jar = plate_id >= 6
                    bottom_z = _JAR_BOTTOM_Z if is_jar else _BOTTLE_BOTTOM_Z
                    area = _JAR_AREA_MM2 if is_jar else _BOTTLE_AREA_MM2
                    rem_vol = init_vol
                    if h_val is not None and h_val < bottom_z:
                        rem_vol = max(0.0, ((bottom_z - h_val) / 10.0) * area)
                    pct_rem = round(min(100.0, (rem_vol / init_vol) * 100.0), 1) if init_vol > 0 else 0.0
                    stocks_live.append(
                        {
                            "substance": sub_name,
                            "plate": plate_id,
                            "containerId": cont_id,
                            "solvent": solv,
                            "initialVolumeUl": round(init_vol, 1),
                            "remainingVolumeUl": round(rem_vol, 1),
                            "surfaceHeightZ": round(h_val, 1) if h_val is not None else None,
                            "percentRemaining": pct_rem,
                        }
                    )

        substances = []
        ordered_subs = list(vol_substances) + [s for s in extra_sub_order if s not in vol_substances]
        for s_name in ordered_subs:
            tot = max(sub_total.get(s_name, 0), sub_done.get(s_name, 0))
            dn = sub_done.get(s_name, 0)
            if tot <= 0:
                continue
            substances.append(
                {
                    "substance": s_name,
                    "completed": dn,
                    "total": tot,
                    "percent": round((dn / tot) * 100.0, 1) if tot > 0 else 0.0,
                }
            )

        if reagent_steps_total > 0:
            pct_complete = round(min(100.0, (reagent_steps_done / reagent_steps_total) * 100.0), 1)
        elif total_vials > 0:
            pct_complete = round(((completed_vials + 0.5 * in_progress_vials) / total_vials) * 100.0, 1)
        else:
            pct_complete = 0.0

        try:
            rel = str(xlsx_path.resolve().relative_to(data_dir.resolve())).replace("\\", "/")
        except Exception:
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


def _disconnect_nanodrop_hardware() -> None:
    nd = _ROBOT_HW.get("nd")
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
    _ROBOT_HW["nd"] = None
    _ROBOT_HW["nanodropConnected"] = False
    _ROBOT_HW["nanodropLidClosed"] = True


def _disconnect_robot_hardware(position_label: str = "Disconnected (USB free for main.py)") -> None:
    _disconnect_nanodrop_hardware()
    pt = _ROBOT_HW.get("pt")
    gt = _ROBOT_HW.get("gt")
    zm = _ROBOT_HW.get("zm")
    for fn in (
        lambda: pt.close_ports_and_zeus() if pt is not None and hasattr(pt, "close_ports_and_zeus") else None,
        lambda: pt.balance.close() if pt is not None and getattr(pt, "balance", None) is not None else None,
        lambda: gt.close_gantry() if gt is not None and hasattr(gt, "close_gantry") else None,
        lambda: gt.serial.close() if gt is not None and getattr(gt, "serial", None) is not None else None,
        lambda: zm.remoteFrameNotifier.stop() if zm is not None and getattr(zm, "remoteFrameNotifier", None) is not None else None,
        lambda: zm.CANBus.shutdown() if zm is not None and getattr(zm, "CANBus", None) is not None else None,
    ):
        try:
            fn()
        except Exception:
            pass
    _ROBOT_HW.update(
        {
            "zm": None,
            "gt": None,
            "pt": None,
            "brb": None,
            "connected": False,
            "homed": False,
            "currentPosition": position_label,
            "lastActivityMono": 0.0,
            "lastError": None,
        }
    )


def _check_idle_auto_release() -> None:
    any_conn = bool(_ROBOT_HW.get("connected") or _ROBOT_HW.get("nanodropConnected"))
    if not any_conn or _ROBOT_HW.get("busy") or ROBOWSKI_IDLE_RELEASE_SEC <= 0:
        return
    last_mono = float(_ROBOT_HW.get("lastActivityMono") or 0.0)
    if last_mono <= 0.0:
        return
    if (time.monotonic() - last_mono) >= ROBOWSKI_IDLE_RELEASE_SEC:
        with _ROBOT_HW_LOCK:
            if (_ROBOT_HW.get("connected") or _ROBOT_HW.get("nanodropConnected")) and not _ROBOT_HW.get("busy"):
                mins = max(1, round(ROBOWSKI_IDLE_RELEASE_SEC / 60))
                _disconnect_robot_hardware(f"USB auto-released after {mins} min idle (ready for main.py)")
                _ROBOT_HW["lastCommand"] = "auto_release_idle"
                _ROBOT_HW["lastCommandAt"] = datetime.now(timezone.utc).isoformat()


def _hardware_state_snapshot() -> Dict[str, Any]:
    _check_idle_auto_release()
    idle_rem: Optional[int] = None
    if (_ROBOT_HW.get("connected") or _ROBOT_HW.get("nanodropConnected")) and ROBOWSKI_IDLE_RELEASE_SEC > 0:
        last_mono = float(_ROBOT_HW.get("lastActivityMono") or 0.0)
        elapsed = max(0.0, time.monotonic() - last_mono) if last_mono > 0 else 0.0
        idle_rem = max(0, int(round(ROBOWSKI_IDLE_RELEASE_SEC - elapsed)))
    pt_job = _ROBOT_HW.get("plateTransfer")
    local_brb = _ROBOT_HW.get("brb")
    local_deck = _introspect_deck_layout(local_brb) if local_brb is not None else _default_deck_layout_for_robot(ROBOT_NAME)
    cur_pin = _get_control_pin()
    cur_token = _get_relay_token()
    return {
        "controlEnabled": bool(ROBOWSKI_ENABLE_HARDWARE and cur_pin),
        "pinProtected": bool(cur_pin),
        "relayTokenConfigured": bool(cur_token),
        "connected": bool(_ROBOT_HW["connected"]),
        "homed": bool(_ROBOT_HW.get("homed", False)),
        "nanodropConnected": bool(_ROBOT_HW.get("nanodropConnected")),
        "nanodropId": str(_ROBOT_HW.get("nanodropId") or "nd_2000c"),
        "nanodropLidClosed": bool(_ROBOT_HW.get("nanodropLidClosed", True)),
        "busy": bool(_ROBOT_HW["busy"]),
        "currentTip": str(_ROBOT_HW["currentTip"] or ""),
        "currentPosition": str(_ROBOT_HW["currentPosition"] or "Unknown"),
        "currentXY": _ROBOT_HW.get("currentXY"),
        "currentZ": _ROBOT_HW.get("currentZ"),
        "lastCommand": _ROBOT_HW["lastCommand"],
        "lastCommandAt": _ROBOT_HW["lastCommandAt"],
        "lastError": _ROBOT_HW["lastError"],
        "idleReleaseSeconds": ROBOWSKI_IDLE_RELEASE_SEC,
        "idleSecondsRemaining": idle_rem,
        "plateTransfer": copy.deepcopy(pt_job) if isinstance(pt_job, dict) else None,
        "platePresets": _load_local_plate_presets(),
        "deckLayout": local_deck,
        "deckLayoutLive": local_brb is not None,
    }


def _client_key(request: Request) -> str:
    try:
        if request.client and request.client.host:
            return str(request.client.host)
    except Exception:
        pass
    return "unknown"


def _verify_control_pin(request: Request) -> None:
    expected_pin = _get_control_pin()
    if not expected_pin:
        raise HTTPException(
            status_code=503,
            detail=(
                "Control PIN is not configured on this Personal PC. "
                "Save a PIN (6+ characters recommended) in python_backend/robot_pin.txt "
                "or set ROBOWSKI_CONTROL_PIN to unlock live robot commands."
            ),
        )
    ck = _client_key(request)
    locked_sec = _PIN_RATE_LIMITER.check_locked(ck)
    if locked_sec is not None:
        raise HTTPException(
            status_code=429,
            detail=f"Too many wrong PIN attempts. Locked for {locked_sec} seconds.",
        )
    supplied = (request.headers.get("X-Robowski-Pin") or "").strip()
    if not supplied or not hmac.compare_digest(supplied, expected_pin):
        tries, lock_now = _PIN_RATE_LIMITER.record_failure(ck)
        if lock_now is not None:
            raise HTTPException(
                status_code=429,
                detail=f"Too many wrong PIN attempts. Locked for {lock_now} seconds.",
            )
        remaining = max(0, _PIN_RATE_LIMITER.max_attempts - tries)
        raise HTTPException(
            status_code=403,
            detail=f"Wrong or missing control PIN ({remaining} attempt(s) left before 5-minute lockout).",
        )
    _PIN_RATE_LIMITER.record_success(ck)


def _verify_relay_token(request: Request) -> None:
    expected_token = _get_relay_token()
    if not expected_token:
        raise HTTPException(
            status_code=503,
            detail=(
                "Relay token is not configured on this Personal PC backend. "
                "Save a shared secret in python_backend/relay_token.txt or set ROBOWSKI_RELAY_TOKEN."
            ),
        )
    supplied = (request.headers.get("X-Robowski-Agent-Token") or "").strip()
    if not supplied or not hmac.compare_digest(supplied, expected_token):
        raise HTTPException(status_code=403, detail="Invalid Robot PC helper token.")


def _prune_relay_commands_locked() -> None:
    cmds = _RELAY_STATE["commands"]
    if len(cmds) <= 50:
        return
    ordered = sorted(cmds.items(), key=lambda kv: float(kv[1].get("_createdTs", 0.0)))
    for old_id, _rec in ordered[:-50]:
        if old_id != _RELAY_STATE.get("activeCommandId"):
            cmds.pop(old_id, None)


def _active_command_snapshot_locked() -> Optional[Dict[str, Any]]:
    cid = _RELAY_STATE.get("activeCommandId")
    if not cid:
        return None
    rec = _RELAY_STATE["commands"].get(cid)
    if not isinstance(rec, dict) or rec.get("state") not in {"queued", "running"}:
        _RELAY_STATE["activeCommandId"] = None
        return None
    return {
        "id": rec["id"],
        "command": rec["command"],
        "description": rec["description"],
        "state": rec["state"],
        "createdAt": rec["createdAt"],
        "startedAt": rec["startedAt"],
    }


class RelayPushPayload(BaseModel):
    status: Dict[str, Any]
    waitSec: float = Field(default=0.0, ge=0.0, le=20.0)
    statusOnly: bool = False


class RelayAckPayload(BaseModel):
    commandId: str
    state: str = "running"


class RelayCommandResultPayload(BaseModel):
    commandId: str
    ok: bool
    executed: bool = True
    command: str = ""
    humanMessage: str = ""
    pythonSnippet: str = ""
    data: Optional[Dict[str, Any]] = None
    hardware: Optional[Dict[str, Any]] = None
    error: Optional[str] = None


@app.post("/api/robot/relay/push")
def api_robot_relay_push(payload: RelayPushPayload, request: Request) -> Dict[str, Any]:
    """
    Receives live status snapshots pushed by robot_pc_agent.py on the robot PC.
    When waitSec > 0, holds the HTTP connection open (long-polling) and wakes up in
    < 1 ms the instant a browser button queues a command or Software Stop.
    When statusOnly=True, updates live status without disturbing an active long-poll
    or popping queued commands.
    """
    _verify_relay_token(request)
    now = datetime.now(timezone.utc).timestamp()
    if payload.statusOnly:
        with _RELAY_LOCK:
            _RELAY_STATE["status"] = payload.status
            _RELAY_STATE["pushedAt"] = now
        return {"ok": True, "longPollSupported": True, "statusOnly": True}

    wait_sec = max(0.0, min(20.0, float(payload.waitSec or 0.0)))
    pending_out = None
    stop_out = None
    with _RELAY_LOCK:
        _RELAY_STATE["status"] = payload.status
        _RELAY_STATE["pushedAt"] = now
        _RELAY_STATE["pollGen"] = int(_RELAY_STATE.get("pollGen", 0)) + 1
        my_gen = _RELAY_STATE["pollGen"]
        # Release any earlier parked long-poll thread so only one stays open
        _RELAY_COND.notify_all()

        if (
            wait_sec > 0.0
            and _RELAY_STATE.get("stopSignal") is None
            and _RELAY_STATE.get("pendingCommand") is None
        ):
            deadline = time.monotonic() + wait_sec
            while (
                _RELAY_STATE.get("stopSignal") is None
                and _RELAY_STATE.get("pendingCommand") is None
                and _RELAY_STATE.get("pollGen") == my_gen
            ):
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    break
                _RELAY_COND.wait(timeout=remaining)

        now = datetime.now(timezone.utc).timestamp()
        now_iso = datetime.now(timezone.utc).isoformat()
        _RELAY_STATE["pushedAt"] = now
        req_run = _RELAY_STATE["requestedRunPath"]
        watch_folders = list(_RELAY_STATE.get("watchFolders") or [])
        watch_folders_seq = int(_RELAY_STATE.get("watchFoldersSeq") or 0)
        preferred_watch_folder = _RELAY_STATE.get("preferredWatchFolder")

        # Only the active long-poll (or a non-waiting push) pops queued commands
        if _RELAY_STATE.get("pollGen") == my_gen or wait_sec <= 0.0:
            # Priority 1: high-priority signed stop signal (never contains PIN)
            stop_sig = _RELAY_STATE.get("stopSignal")
            if stop_sig is not None:
                if now - float(stop_sig.get("createdAt", 0.0)) <= 60.0:
                    stop_out = {
                        "id": stop_sig["id"],
                        "command": stop_sig["command"],
                        "params": stop_sig["params"],
                        "issuedAt": stop_sig["issuedAt"],
                        "signature": stop_sig["signature"],
                    }
                _RELAY_STATE["stopSignal"] = None

            # Priority 2: queued normal command (signed with HMAC, NEVER includes PIN)
            pending = _RELAY_STATE["pendingCommand"]
            if pending is not None:
                cid = pending["id"]
                if now - float(pending.get("createdAt", 0.0)) <= 60.0:
                    pending_out = {
                        "id": cid,
                        "command": pending["command"],
                        "params": pending["params"],
                        "issuedAt": pending["issuedAt"],
                        "signature": pending["signature"],
                    }
                    rec = _RELAY_STATE["commands"].get(cid)
                    if isinstance(rec, dict) and rec.get("state") == "queued":
                        rec["state"] = "running"
                        rec["startedAt"] = now_iso
                else:
                    rec = _RELAY_STATE["commands"].get(cid)
                    if isinstance(rec, dict) and rec.get("state") == "queued":
                        rec["state"] = "failed"
                        rec["finishedAt"] = now_iso
                        rec["result"] = {
                            "commandId": cid,
                            "ok": False,
                            "executed": False,
                            "command": pending["command"],
                            "humanMessage": "Queued command expired before the Robot PC picked it up.",
                            "error": "Command expired",
                        }
                    if _RELAY_STATE.get("activeCommandId") == cid:
                        _RELAY_STATE["activeCommandId"] = None
                _RELAY_STATE["pendingCommand"] = None

    return {
        "ok": True,
        "longPollSupported": True,
        "requestedRunPath": req_run,
        "watchFolders": watch_folders,
        "watchFoldersSeq": watch_folders_seq,
        "preferredWatchFolder": preferred_watch_folder,
        "pendingCommand": pending_out,
        "stopSignal": stop_out,
    }


@app.post("/api/robot/relay/ack")
def api_robot_relay_ack(payload: RelayAckPayload, request: Request) -> Dict[str, Any]:
    """Marks a handed-off command as actively running on the Robot PC."""
    _verify_relay_token(request)
    now_iso = datetime.now(timezone.utc).isoformat()
    with _RELAY_LOCK:
        rec = _RELAY_STATE["commands"].get(payload.commandId)
        if isinstance(rec, dict) and rec.get("state") in {"queued", "running"}:
            rec["state"] = "running"
            if not rec.get("startedAt"):
                rec["startedAt"] = now_iso
    return {"ok": True}


@app.post("/api/robot/relay/result")
def api_robot_relay_result(payload: RelayCommandResultPayload, request: Request) -> Dict[str, Any]:
    """Receives execution result for a relayed hardware command from robot_pc_agent.py."""
    _verify_relay_token(request)
    now_ts = datetime.now(timezone.utc).timestamp()
    now_iso = datetime.now(timezone.utc).isoformat()
    dumped = payload.model_dump()
    final_state = "completed" if payload.ok else "failed"
    dumped["state"] = final_state
    with _RELAY_LOCK:
        _RELAY_STATE["pushedAt"] = now_ts
        rec = _RELAY_STATE["commands"].get(payload.commandId)
        if isinstance(rec, dict):
            rec["state"] = final_state
            rec["finishedAt"] = now_iso
            rec["result"] = dumped
        if _RELAY_STATE.get("activeCommandId") == payload.commandId:
            _RELAY_STATE["activeCommandId"] = None
        if isinstance(_RELAY_STATE["status"], dict):
            st = _RELAY_STATE["status"]
            if payload.hardware:
                st["hardware"] = payload.hardware
            if isinstance(payload.data, dict) and isinstance(payload.data.get("tipRacks"), list):
                st["tipRacks"] = payload.data["tipRacks"]
            hw_now = st.get("hardware") if isinstance(st.get("hardware"), dict) else {}
            pt_act = isinstance(hw_now.get("plateTransfer"), dict) and bool(hw_now["plateTransfer"].get("active"))
            nd_act = isinstance(hw_now.get("nativeDilution"), dict) and bool(hw_now["nativeDilution"].get("active"))
            sr_act = isinstance(hw_now.get("scriptRun"), dict) and bool(hw_now["scriptRun"].get("active"))
            if not hw_now.get("busy") and not pt_act and not nd_act and not sr_act:
                rname = str(st.get("robotName") or ROBOT_NAME)
                if payload.ok:
                    st["state"] = "idle"
                    st["headline"] = f"{rname} is idle and ready"
                    st["detail"] = payload.humanMessage or "Last command completed."
                else:
                    st["state"] = "error"
                    st["headline"] = f"{rname} command did not complete"
                    st["detail"] = payload.humanMessage or payload.error or "Command failed."
        waiter = _RELAY_STATE["waiters"].get(payload.commandId)
        if waiter is not None:
            waiter["result"] = dumped
            waiter["event"].set()
    return {"ok": True}


@app.get("/api/robot/command/{command_id}")
def api_robot_command_state(command_id: str) -> Dict[str, Any]:
    """Returns the explicit tracked state (queued, running, completed, failed, cancelled) of a command."""
    with _RELAY_LOCK:
        rec = _RELAY_STATE["commands"].get(command_id)
        if not isinstance(rec, dict):
            raise HTTPException(status_code=404, detail="Command ID not found.")
        return {
            "ok": True,
            "id": rec["id"],
            "command": rec["command"],
            "description": rec["description"],
            "state": rec["state"],
            "createdAt": rec["createdAt"],
            "startedAt": rec["startedAt"],
            "finishedAt": rec["finishedAt"],
            "result": rec["result"],
        }


@app.post("/api/robot/command/{command_id}/cancel")
def api_robot_command_cancel(command_id: str, request: Request) -> Dict[str, Any]:
    """Cancels a queued command before the Robot PC picks it up."""
    _verify_control_pin(request)
    now_iso = datetime.now(timezone.utc).isoformat()
    with _RELAY_LOCK:
        rec = _RELAY_STATE["commands"].get(command_id)
        if not isinstance(rec, dict):
            raise HTTPException(status_code=404, detail="Command ID not found.")
        state = rec.get("state")
        if state != "queued":
            raise HTTPException(
                status_code=409,
                detail=f"Cannot cancel command because it is already '{state}'. Use Software Stop to halt an active move.",
            )
        pending = _RELAY_STATE.get("pendingCommand")
        if isinstance(pending, dict) and pending.get("id") == command_id:
            _RELAY_STATE["pendingCommand"] = None
        if _RELAY_STATE.get("activeCommandId") == command_id:
            _RELAY_STATE["activeCommandId"] = None
        rec["state"] = "cancelled"
        rec["finishedAt"] = now_iso
        cancelled_result = {
            "commandId": command_id,
            "ok": False,
            "executed": False,
            "command": rec["command"],
            "state": "cancelled",
            "humanMessage": f"Cancelled queued command '{rec['description']}' before it reached the robot.",
        }
        rec["result"] = cancelled_result
        waiter = _RELAY_STATE["waiters"].get(command_id)
        if waiter is not None:
            waiter["result"] = cancelled_result
            waiter["event"].set()
    return {
        "ok": True,
        "cancelled": True,
        "commandId": command_id,
        "state": "cancelled",
        "humanMessage": cancelled_result["humanMessage"],
    }


class SimAgentStartRequest(BaseModel):
    hood: Optional[str] = None


@app.post("/api/robot/sim-agent/start")
def api_robot_sim_agent_start(
    request: Request,
    payload: Optional[SimAgentStartRequest] = None,
) -> Dict[str, Any]:
    """Starts robot_pc_agent.py --simulate right from the UI so users never need CLI flags."""
    global _SIM_AGENT_PROC, _SIM_AGENT_EPHEMERAL_TOKEN
    if _get_control_pin():
        _verify_control_pin(request)

    now = datetime.now(timezone.utc).timestamp()
    with _RELAY_LOCK:
        st = _RELAY_STATE.get("status")
        pushed_at = float(_RELAY_STATE.get("pushedAt") or 0.0)
        age = now - pushed_at if pushed_at > 0 else 9999.0
        hw = st.get("hardware") if isinstance(st, dict) else None
        if st is not None and age <= 30.0 and not (isinstance(hw, dict) and hw.get("simulated")):
            raise HTTPException(
                status_code=409,
                detail="A real Robot PC is currently connected. Stop the Robot PC helper first before starting the simulated test robot.",
            )

    if _is_sim_agent_running():
        return {
            "ok": True,
            "running": True,
            "alreadyRunning": True,
            "humanMessage": "Virtual Robot PC is already running.",
        }

    agent_script = BASE_DIR / "robot_pc_agent.py"
    if not agent_script.is_file():
        raise HTTPException(
            status_code=500,
            detail="robot_pc_agent.py was not found next to app.py on this Personal PC.",
        )

    configured_tok = (
        os.environ.get("ROBOWSKI_RELAY_TOKEN", "").strip()
        or _read_optional_config_file("relay_token.txt")
        or ROBOWSKI_RELAY_TOKEN
    )
    tok = configured_tok or secrets.token_urlsafe(24)

    req_port = request.url.port or int(os.environ.get("PORT", "8000"))
    server_url = f"http://127.0.0.1:{req_port}"
    hood_raw = (payload.hood if payload else "") or ""
    robot_name = "Roboski#1" if hood_raw.strip().lower() in {"left", "roboski#1", "robowski#1"} else (
        "Robowski#2" if hood_raw.strip().lower() in {"right", "robowski#2", "roboski#2"} else ROBOT_NAME
    )

    child_env = os.environ.copy()
    child_env["ROBOWSKI_RELAY_TOKEN"] = tok
    child_env["ROBOWSKI_SIMULATE"] = "1"
    child_env["PIPETTER_NAME"] = robot_name
    child_env["PYTHONUNBUFFERED"] = "1"

    prev_pushed = 0.0
    with _RELAY_LOCK:
        prev_pushed = float(_RELAY_STATE.get("pushedAt") or 0.0)

    sim_log_path = BASE_DIR / "sim_robot_agent.log"
    with _SIM_AGENT_LOCK:
        _SIM_AGENT_EPHEMERAL_TOKEN = "" if configured_tok else tok
        try:
            with open(sim_log_path, "w", encoding="utf-8") as sim_log_fp:
                _SIM_AGENT_PROC = subprocess.Popen(
                    [
                        sys.executable,
                        str(agent_script),
                        "--simulate",
                        "--enable-hardware",
                        "--server",
                        server_url,
                    ],
                    cwd=str(BASE_DIR),
                    env=child_env,
                    stdout=sim_log_fp,
                    stderr=subprocess.STDOUT,
                    text=True,
                )
        except Exception as exc:
            _SIM_AGENT_PROC = None
            _SIM_AGENT_EPHEMERAL_TOKEN = ""
            raise HTTPException(status_code=500, detail=f"Could not start Virtual Robot PC: {exc}") from exc

    # Wait briefly for the virtual agent's first live check-in so the UI updates immediately
    deadline = time.monotonic() + 4.0
    checked_in = False
    while time.monotonic() < deadline:
        with _SIM_AGENT_LOCK:
            proc = _SIM_AGENT_PROC
        if proc is None or proc.poll() is not None:
            err_tail = ""
            try:
                if sim_log_path.is_file():
                    err_tail = sim_log_path.read_text(encoding="utf-8", errors="replace").strip()[-400:]
            except Exception:
                err_tail = ""
            _stop_sim_agent_process()
            raise HTTPException(
                status_code=500,
                detail=f"Virtual Robot PC exited during startup{': ' + err_tail if err_tail else '.'}",
            )
        with _RELAY_LOCK:
            if float(_RELAY_STATE.get("pushedAt") or 0.0) > prev_pushed:
                checked_in = True
                break
        time.sleep(0.1)

    return {
        "ok": True,
        "running": True,
        "checkedIn": checked_in,
        "robotName": robot_name,
        "humanMessage": f"Virtual Robot PC ({robot_name}) started — every button now tests the full Personal PC ↔ Robot relay with zero physical hardware.",
    }


@app.post("/api/robot/sim-agent/stop")
def api_robot_sim_agent_stop(request: Request) -> Dict[str, Any]:
    """Stops the UI-managed simulated Robot PC subprocess cleanly."""
    if _get_control_pin():
        _verify_control_pin(request)
    was_running = _stop_sim_agent_process()
    return {
        "ok": True,
        "running": False,
        "wasRunning": was_running,
        "humanMessage": (
            "Virtual Robot PC stopped — ready for your real Robot PC whenever you start the USB helper."
            if was_running
            else "Virtual Robot PC was not running."
        ),
    }


class WatchFolderPayload(BaseModel):
    path: str
    action: str = Field(default="add")


@app.post("/api/robot/watch-folder")
def api_robot_watch_folder(payload: WatchFolderPayload, request: Request) -> Dict[str, Any]:
    """Adds or removes an extra run folder (or direct .xlsx path) to scan on the Robot PC — no CLI needed."""
    if _get_control_pin():
        _verify_control_pin(request)
    raw = (payload.path or "").strip().strip('"').strip("'")
    action = (payload.action or "add").strip().lower()
    if not raw or "\x00" in raw:
        raise HTTPException(status_code=400, detail="Please enter a folder path or .xlsx file path.")
    if len(raw) > 500:
        raise HTTPException(status_code=400, detail="Path is too long.")

    low = raw.lower().replace("/", "\\")
    blocked_prefixes = ("c:\\windows", "c:\\program files", "/etc", "/bin", "/usr", "/sbin", "/proc", "/sys", "\\\\")
    if any(low.startswith(bp) for bp in blocked_prefixes):
        raise HTTPException(status_code=400, detail="System or network UNC paths cannot be watched.")

    def _norm_key(p: str) -> str:
        return p.strip().replace("/", "\\").rstrip("\\").lower()

    is_xlsx = raw.lower().endswith(".xlsx")
    with _RELAY_LOCK:
        cur_list: List[str] = list(_RELAY_STATE.get("watchFolders") or [])
        if action == "remove":
            rem_key = _norm_key(raw)
            cur_list = [p for p in cur_list if _norm_key(p) != rem_key]
            _RELAY_STATE["watchFolders"] = cur_list
            req_cur = _RELAY_STATE.get("requestedRunPath")
            if isinstance(req_cur, str):
                req_key = _norm_key(req_cur)
                if req_key == rem_key or req_key.startswith(rem_key + "\\"):
                    _RELAY_STATE["requestedRunPath"] = None
            pref_cur = _RELAY_STATE.get("preferredWatchFolder")
            if isinstance(pref_cur, str) and _norm_key(pref_cur) == rem_key:
                _RELAY_STATE["preferredWatchFolder"] = cur_list[0] if cur_list else None
            msg = f"Removed watch path: {raw}"
        else:
            folder_entry = str(Path(raw).parent) if is_xlsx and ("\\" in raw or "/" in raw) else raw
            if folder_entry:
                f_key = _norm_key(folder_entry)
                cur_list = [folder_entry] + [p for p in cur_list if _norm_key(p) != f_key]
            _RELAY_STATE["watchFolders"] = cur_list[:12]
            _RELAY_STATE["preferredWatchFolder"] = folder_entry if folder_entry else None
            if is_xlsx:
                _RELAY_STATE["requestedRunPath"] = raw
                msg = f"Watching workbook directly: {Path(raw).name} (and its folder)"
            else:
                _RELAY_STATE["requestedRunPath"] = None
                msg = f"Now watching folder: {folder_entry}"
        _RELAY_STATE["watchFoldersSeq"] = int(_RELAY_STATE.get("watchFoldersSeq") or 0) + 1
        _RELAY_STATE["pollGen"] = int(_RELAY_STATE.get("pollGen") or 0) + 1
        _RELAY_COND.notify_all()

    return {
        "ok": True,
        "watchFolders": cur_list,
        "requestedRunPath": _RELAY_STATE.get("requestedRunPath"),
        "humanMessage": msg,
    }


@app.get("/api/robot/status")
def api_robot_status(run_path: Optional[str] = Query(default=None)) -> Dict[str, Any]:
    # Prefer live status pushed from the Robot PC helper if it has checked in
    with _RELAY_LOCK:
        if run_path is not None:
            cleaned_rp = run_path.strip()
            next_rp = None if (not cleaned_rp or cleaned_rp == "__auto__") else cleaned_rp
            if next_rp != _RELAY_STATE.get("requestedRunPath"):
                _RELAY_STATE["requestedRunPath"] = next_rp
                _RELAY_STATE["pollGen"] = int(_RELAY_STATE.get("pollGen") or 0) + 1
                _RELAY_COND.notify_all()
        relayed = copy.deepcopy(_RELAY_STATE["status"]) if _RELAY_STATE["status"] else None
        pushed_at = float(_RELAY_STATE["pushedAt"] or 0.0)
        active_cmd = _active_command_snapshot_locked()
        custom_watch_folders = list(_RELAY_STATE.get("watchFolders") or [])

    sim_managed = _is_sim_agent_running()
    if relayed is not None and pushed_at > 0:
        age = max(0, int(datetime.now(timezone.utc).timestamp() - pushed_at))
        agent_online = age <= 30
        relayed["relaySource"] = "robot_pc_agent"
        relayed["agentOnline"] = agent_online
        relayed["agentLastSeenSecondsAgo"] = age
        relayed["activeCommand"] = active_cmd
        relayed["simAgentManaged"] = sim_managed
        relayed["customWatchFolders"] = custom_watch_folders
        relayed["expectedAgentVersion"] = _EXPECTED_AGENT_VERSION
        if not agent_online:
            relayed["state"] = "not_configured"
            mins = max(1, age // 60)
            relayed["headline"] = f"Robot PC helper paused (last update {mins} min ago)"
            relayed["detail"] = (
                "The helper script on the robot PC hasn't checked in recently. "
                "Start robot_pc_agent.py on the robot PC to resume live updates."
            )
        return relayed

    data_dir = _get_robot_data_dir()
    extra_roots = [Path(p).expanduser() for p in custom_watch_folders if p]
    log_file = _find_robot_log_file()
    tip_racks = _read_tip_racks()
    available_runs = _list_recent_robot_runs(data_dir, extra_roots=extra_roots) if (data_dir is not None or extra_roots) else []

    active_run: Optional[Dict[str, Any]] = None
    if data_dir is not None or extra_roots:
        target_xlsx: Optional[Path] = None
        if run_path and run_path.strip() and run_path.strip() != "__auto__":
            target_xlsx = _resolve_confined_run_xlsx(data_dir, run_path.strip(), extra_roots=extra_roots)
        elif available_runs:
            target_xlsx = _resolve_confined_run_xlsx(data_dir, available_runs[0]["relativePath"], extra_roots=extra_roots)
        if target_xlsx is not None:
            active_run = _parse_robot_run_xlsx(target_xlsx, data_dir or target_xlsx.parent)

    raw_tail = _tail_log_lines(log_file, max_lines=60) if log_file is not None else []
    recent_activity = [_translate_log_line(ln) for ln in raw_tail[-25:]][::-1]

    last_updated_iso: Optional[str] = None
    seconds_ago: Optional[int] = None
    if log_file is not None:
        mtime = log_file.stat().st_mtime
        last_updated_iso = datetime.fromtimestamp(mtime, tz=timezone.utc).isoformat()
        seconds_ago = max(0, int(datetime.now(timezone.utc).timestamp() - mtime))

    # Build clear plain-English status for a common person
    state = "idle"
    headline = f"{ROBOT_NAME} is idle and ready"
    detail = "No active pipetting job detected right now."

    if data_dir is None and log_file is None and not _ROBOT_HW["connected"]:
        state = "not_configured"
        headline = "Waiting for the Robot PC helper to check in"
        detail = (
            "Your personal PC is connected. Run the tiny robot_pc_agent.py helper on the robot PC "
            "(it finds your Robowski folder automatically) to stream live vial progress, tip counts, and logs here."
        )
    elif _ROBOT_HW["busy"]:
        state = "running"
        headline = f"{ROBOT_NAME} is moving ({_ROBOT_HW['lastCommand'] or 'command in progress'})"
        detail = "Waiting for the current hardware action to finish safely."
    elif recent_activity and seconds_ago is not None and seconds_ago <= 180:
        latest = recent_activity[0]
        if latest["level"] == "error":
            state = "error"
            headline = f"{ROBOT_NAME} stopped with an error"
            detail = latest["summary"]
        elif "waiting for you" in latest["summary"].lower() or "empty" in latest["summary"].lower():
            state = "waiting_user"
            headline = f"{ROBOT_NAME} needs your help"
            detail = latest["summary"]
        elif "complete" in latest["summary"].lower() or "finished" in latest["summary"].lower():
            state = "idle"
            headline = latest["summary"]
            detail = f"Last log update {seconds_ago}s ago."
        else:
            state = "running"
            if active_run and active_run["totalVials"] > 0 and active_run["completedVials"] < active_run["totalVials"]:
                headline = (
                    f"{ROBOT_NAME} is running — {active_run['completedVials']} of {active_run['totalVials']} "
                    f"vials done ({active_run['percentComplete']}%)"
                )
            else:
                headline = f"{ROBOT_NAME} is actively working"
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
            headline = f"{ROBOT_NAME} is ready — {active_run['totalVials']} vials queued"
            detail = f"Latest workbook: {active_run['fileName']}"

    watched_local = [str(p) for p in ([data_dir] if data_dir else []) + extra_roots if p is not None and p.exists()]
    return {
        "ok": True,
        "robotName": ROBOT_NAME,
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
        "watchedFolders": watched_local,
        "customWatchFolders": custom_watch_folders,
        "recentActivity": recent_activity,
        "rawLogTail": raw_tail[-40:],
        "hardware": _hardware_state_snapshot(),
        "simAgentManaged": sim_managed,
        "expectedAgentVersion": _EXPECTED_AGENT_VERSION,
    }


class RobotCommandRequest(BaseModel):
    command: str
    params: Dict[str, Any] = Field(default_factory=dict)


def _command_snippet(cmd: str, p: Dict[str, Any]) -> tuple[str, str]:
    """Returns (plain_english_description, exact_python_snippet) for allowlisted commands."""
    if cmd == "init_hardware":
        return ("Connect to Zeus pipetter & gantry and home axes", "zm, gt, pt = initiate_hardware()")
    if cmd == "disconnect_hardware":
        return ("Release USB & CAN ports so main.py can use the robot", "pt.close_ports_and_zeus(); gt.close_gantry()")
    if cmd == "home_xy":
        return ("Raise arm safely and home X/Y to (0, 0)", "gt.home_xy()")
    if cmd == "recover_and_home":
        return ("Clear alarms, raise Z safely, verify no tip attached, and re-home X/Y", "gt.kill_alarm(); zm.move_zeus_to_traverse_height(); gt.home_xy()")
    if cmd == "move_idle":
        return ("Move pipetter arm to safe parking position", "gt.move_to_idle_position()")
    if cmd == "move_z_traverse":
        return ("Raise pipette arm up to safe travel height", "zm.move_zeus_to_traverse_height()")
    if cmd == "kill_alarm":
        return ("Clear GRBL gantry alarm lock", "gt.kill_alarm()")
    if cmd == "emergency_stop":
        return ("Trigger Zeus emergency stop", "zm.setEmergencyStop(1)")
    if cmd == "pick_tip":
        tt = str(p.get("tip_type", "300ul"))
        return (f"Pick up a fresh {tt.replace('ul', ' µL')} tip", f"pt.pick_tip('{tt}')")
    if cmd == "discard_tip":
        return ("Move to trash bin and eject current tip", "pt.discard_tip()")
    if cmd == "change_tip":
        tt = str(p.get("tip_type", "300ul"))
        return (f"Eject current tip and pick a fresh {tt.replace('ul', ' µL')} tip", f"pt.change_tip('{tt}')")
    if cmd == "check_tip_status":
        return ("Check whether a tip is currently attached", "zm.getTipPresenceStatus()")
    if cmd == "reload_tip_rack":
        tt = str(p.get("tip_type", "300ul"))
        return (f"Reset {tt.replace('ul', ' µL')} tip rack as full (96/96)", f"brb.load_new_tip_rack('{tt}')")
    if cmd == "mark_tips_used":
        tt = str(p.get("tip_type", "300ul"))
        cnt = int(p.get("count", 1))
        return (f"Mark next {cnt} tip(s) as used in {tt.replace('ul', ' µL')} rack", f"brb.mark_next_n_tip_as_used('{tt}', {cnt})")
    if cmd == "move_to_container":
        pl = int(p.get("plate_id", 0))
        ct = int(p.get("container_id", 0))
        return (f"Move arm over plate{pl}, position {ct}", f"gt.move_xy(brb.plate_list[{pl}].containers[{ct}].xy)")
    if cmd == "move_to_trash":
        return ("Move arm over the tip waste bin", "gt.move_to_trash_bin()")
    if cmd == "move_to_balance":
        return ("Move arm over the balance cuvette", "pt.move_to_balance()")
    if cmd == "move_to_nanodrop":
        return ("Move arm safely over the NanoDrop pedestal", "gt.move_xy(brb.nanodrop_pedestal.xy, ensure_traverse_height=True)")
    if cmd == "single_transfer":
        sp = int(p.get("src_plate", 3))
        ss = int(p.get("src_slot", 0))
        dp = int(p.get("dst_plate", 0))
        ds = int(p.get("dst_slot", 0))
        vol = float(p.get("volume_ul", 100.0))
        solv = str(p.get("solvent", "ethanol"))
        return (
            f"Transfer {vol:g} µL of {solv} from plate{sp} pos {ss} → plate{dp} pos {ds}",
            f"# Single transfer: {vol:g} uL {solv} plate{sp}[{ss}] -> plate{dp}[{ds}]\npt.transfer_liquid(transfer_event, purpose='reaction')",
        )
    if cmd == "plate_transfer_start":
        sp = int(p.get("src_plate", 0))
        dp = int(p.get("dst_plate", 1))
        vol = float(p.get("volume_ul", 50.0))
        solv = str(p.get("solvent", "ethanol"))
        pairs = p.get("pairs") if isinstance(p.get("pairs"), list) else None
        count = len(pairs) if pairs is not None else len(p.get("wells") if isinstance(p.get("wells"), list) else list(range(54)))
        return (
            f"Plate-to-plate transfer: {count} wells ({vol:g} µL {solv}) plate{sp} → plate{dp}",
            f"# Plate-to-plate transfer: {count} wells, {vol:g} uL {solv}, plate{sp} -> plate{dp}\n# Supports 54-vial, 96-well, 24-well & custom calibrated formats",
        )
    if cmd == "plate_transfer_pause":
        return ("Pause plate-to-plate transfer safely after current well", "# Pause signal sent to active plate-to-plate transfer loop")
    if cmd == "plate_transfer_resume":
        rtt = str(p.get("reload_tip_type", "") or "").strip()
        if rtt:
            return (
                f"Refill {rtt.replace('ul', ' µL')} tip rack & resume plate transfer",
                f"brb.load_new_tip_rack('{rtt}')\n# Resume paused plate-to-plate transfer",
            )
        return ("Resume paused plate-to-plate transfer", "# Resume signal sent to paused plate-to-plate transfer loop")
    if cmd == "plate_transfer_stop":
        return ("Stop plate-to-plate transfer cleanly after current vial", "# Stop signal sent to active plate-to-plate transfer loop")
    if cmd == "native_dilute_start":
        stages = p.get("stages") if isinstance(p.get("stages"), list) else []
        wells = p.get("wells") if isinstance(p.get("wells"), list) else list(range(54))
        return (
            f"Native {len(stages)}-stage dilution across {len(wells)} well(s)",
            f"# Native Multi-Stage Diluter: {len(stages)} stage(s), {len(wells)} well(s)\n# Live Z tracking, multi-pass >1000 uL splitting, pre-wet & mix via Zeus driver",
        )
    if cmd == "native_dilute_pause":
        return ("Pause native dilution safely after current well", "# Pause signal sent to active native dilution worker")
    if cmd == "native_dilute_resume":
        return ("Resume paused native dilution", "# Resume signal sent to paused native dilution worker")
    if cmd == "native_dilute_stop":
        return ("Stop native dilution cleanly after current well", "# Stop signal sent to active native dilution worker")
    if cmd == "inspect_reaction_xlsx":
        src = str(p.get("source_mode", "existing"))
        return (
            f"Pre-flight audit reaction workbook ({src})",
            "# Inspect reactions_with_run_info & stock_solutions for tip counts, bottle levels, and completed events",
        )
    if cmd == "native_reaction_start":
        seq = "by substance" if str(p.get("sequence", "by_solvent")) == "by_solvent" else "vial-by-vial"
        src = str(p.get("source_mode", "existing"))
        return (
            f"Start Native Reaction Runner ({src}, {seq})",
            f"# Native Reaction Runner ({seq}) with dual-layer Excel backup, atomic per-dispense Excel/checkpoint saves, and live Z tracking",
        )
    if cmd == "native_reaction_pause":
        return ("Pause native reaction safely after current dispense", "# Pause signal sent to active native reaction worker")
    if cmd == "native_reaction_resume":
        return ("Resume paused native reaction", "# Resume signal sent to paused native reaction worker")
    if cmd == "native_reaction_stop":
        return ("Stop native reaction cleanly after current dispense", "# Stop signal sent to active native reaction worker")
    if cmd == "native_reaction_skip_failed":
        return ("Skip failed dispense and continue native reaction", "# Skip failed dispense event and resume native reaction worker")
    if cmd == "native_reaction_retry_failed":
        return ("Retry failed dispense in native reaction", "# Retry failed dispense event in native reaction worker")
    if cmd == "native_reaction_skip_delay":
        return ("Skip active reagent delay timer now", "# Skip active reagent delay countdown in native reaction worker")
    if cmd == "resume_checkpoint":
        jt = str(p.get("job_type", "reaction"))
        return (
            f"Resume interrupted {jt.replace('_', ' ')} run from saved checkpoint",
            f"# Reload atomic checkpoint for {jt} and continue from next uncompleted step",
        )
    if cmd == "discard_checkpoint":
        jt = str(p.get("job_type", "reaction"))
        return (
            f"Discard saved checkpoint for {jt.replace('_', ' ')}",
            f"# Remove saved crash-recovery checkpoint file for {jt}",
        )
    if cmd == "save_plate_preset":
        name = str(p.get("name", "Custom plate")).strip()
        r = int(p.get("rows", 8))
        c = int(p.get("cols", 12))
        slot = int(p.get("plate_slot", 0))
        return (
            f"Save {r}×{c} plate preset '{name}' for plate{slot}",
            f"# Saved 3-corner calibration preset '{name}' ({r}x{c}) for plate{slot}",
        )
    if cmd == "delete_plate_preset":
        pid = str(p.get("id", "")).strip()
        return (f"Delete plate preset '{pid}'", f"# Deleted custom plate preset '{pid}'")
    if cmd == "move_to_plate_well":
        pl = int(p.get("plate_id", 0))
        wi = int(p.get("well_index", 0))
        return (
            f"Dry-run move safely over plate{pl} well #{wi}",
            f"gt.move_xy(calibrated_xy(plate{pl}, well={wi}), ensure_traverse_height=True)",
        )
    if cmd == "read_xy_position":
        return ("Read current gantry (X, Y) and Z position", "# Read live gantry XY & Zeus Z for 3-corner plate calibration")
    if cmd == "move_xy_rel":
        dx = float(p.get("dx", 0))
        dy = float(p.get("dy", 0))
        return (f"Jog arm by ({dx:+.1f} mm, {dy:+.1f} mm)", f"gt.move_xy_rel(({dx}, {dy}))")
    if cmd == "move_z":
        z = int(p.get("z", 880))
        return (f"Move pipette Z height to {z} ({z / 10:.1f} mm)", f"zm.move_z({z})")
    if cmd == "move_z_rel":
        dz = int(p.get("dz", 0))
        direction = "Lower" if dz > 0 else "Raise"
        return (f"{direction} pipette tip by {abs(dz) / 10:.1f} mm ({dz:+d} steps)", f"zm.move_z(zm.pos + ({dz}))")
    if cmd == "check_liquid_level":
        pl = int(p.get("plate_id", 3))
        ct = int(p.get("container_id", 0))
        return (
            f"Probe liquid height in plate{pl}, position {ct}",
            f"pt.check_volume_in_container(brb.plate_list[{pl}].containers[{ct}])",
        )
    if cmd == "balance_door_open":
        return ("Open analytical balance door", "pt.open_balance_door()")
    if cmd == "balance_door_close":
        return ("Close analytical balance door", "pt.close_balance_door()")
    if cmd == "balance_tare":
        return ("Tare analytical balance", "pt.balance_tare()")
    if cmd == "balance_read":
        return ("Read stable weight from balance", "pt.balance_stable_value()")
    if cmd == "read_instrument_status":
        return ("Read Zeus Z height, tip sensor, and error code", "zm.getAbsoluteZPosition(); zm.getTipPresenceStatus(); zm.getErrorCode()")
    if cmd == "nanodrop_connect":
        nid = str(p.get("nd_id", "nd_2000c"))
        return (f"Connect to NanoDrop Arduino ({nid})", f"nd = nanodrop.Nanodrop('{nid}')")
    if cmd == "nanodrop_disconnect":
        return ("Close NanoDrop valves and release COM port", "nd.close_all(); nd.close_serial()")
    if cmd == "nanodrop_lid_open":
        return ("Open NanoDrop pedestal lid", "nd.open_lid()")
    if cmd == "nanodrop_lid_close":
        return ("Close NanoDrop pedestal lid", "nd.close_lid()")
    if cmd == "nanodrop_lid_half_open":
        return ("Half-open NanoDrop pedestal lid", "nd.lid_full_close_to_half_open()")
    if cmd == "nanodrop_flush":
        return ("Flush NanoDrop pedestal with solvent + vacuum", "nd.flush_pedestal_not_async()")
    if cmd == "nanodrop_dry":
        return ("Dry NanoDrop pedestal with vacuum + air", "nd.dry_pedestal_not_async()")
    if cmd == "nanodrop_wash_cycle":
        return ("Run full NanoDrop wash, vacuum dry & blower cycle", "nd.wash_nanodrop_pedestal_with_blower()")
    if cmd == "nanodrop_close_all":
        return ("Close NanoDrop lid and all wash/vacuum/air/blower valves", "nd.close_all(); nd.close_blower()")
    if cmd == "run_robowski_script":
        script = str(p.get("script", "main_auto_liquid_height"))
        return (
            f"Run {script}.py on the Robot PC",
            f"python {script}.py  # launched via robowski_script_runner.py (unmodified repo)",
        )
    if cmd == "stop_robowski_script":
        return (
            "Stop running Robowski script immediately",
            "# Terminates the active main.py / diluter.py / measure_spectrum.py process",
        )
    raise HTTPException(status_code=400, detail=f"Unknown or unsupported robot command: {cmd}")


def _active_deck_layout() -> Optional[List[Dict[str, Any]]]:
    with _RELAY_LOCK:
        st = _RELAY_STATE.get("status")
        if isinstance(st, dict):
            hw = st.get("hardware")
            if isinstance(hw, dict) and isinstance(hw.get("deckLayout"), list) and hw["deckLayout"]:
                return hw["deckLayout"]
    local_brb = _ROBOT_HW.get("brb")
    if local_brb is not None:
        live = _introspect_deck_layout(local_brb)
        if live:
            return live
    return None


def _validate_command_params(cmd: str, params: Dict[str, Any]) -> Dict[str, Any]:
    try:
        return validate_robot_command_params(cmd, params, deck_layout=_active_deck_layout())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def _connect_local_robot_hardware_only() -> None:
    """Connects to local Zeus/Gantry/Pipetter WITHOUT auto-homing XY."""
    if _ROBOT_HW["connected"] and _ROBOT_HW["pt"] is not None:
        return
    if not ROBOWSKI_REPO_ENV:
        raise RuntimeError("ROBOWSKI_REPO_PATH is not set on this PC.")
    zeus_dir = Path(ROBOWSKI_REPO_ENV).expanduser().resolve()
    if (zeus_dir / "zeus-pipetter").is_dir():
        zeus_dir = (zeus_dir / "zeus-pipetter").resolve()
    if str(zeus_dir) not in sys.path:
        sys.path.insert(0, str(zeus_dir))
    work_dir = zeus_dir
    if not (zeus_dir / "config").is_dir() and (zeus_dir.parent / "config").is_dir():
        work_dir = zeus_dir.parent
    try:
        os.chdir(str(work_dir))
    except OSError:
        pass
    import breadboard as brb  # type: ignore
    import pipetter  # type: ignore
    import zeus  # type: ignore

    zm: Any = None
    gt: Any = None
    try:
        zm = zeus.ZeusModule(id=1)
        time.sleep(3)
        gt = pipetter.Gantry(zeus=zm)
        time.sleep(3)
        try:
            ser = getattr(gt, "serial", None)
            if ser is not None and hasattr(ser, "reset_input_buffer"):
                ser.reset_input_buffer()
                ser.write(b"\r\n\r\n")
                time.sleep(0.3)
                ser.reset_input_buffer()
        except Exception:
            pass
        pt = pipetter.Pipetter(zeus=zm, gantry=gt)
        time.sleep(1)
    except Exception:
        for fn in (
            lambda: gt.serial.close() if gt is not None and getattr(gt, "serial", None) is not None else None,
            lambda: zm.remoteFrameNotifier.stop() if zm is not None and getattr(zm, "remoteFrameNotifier", None) is not None else None,
            lambda: zm.CANBus.shutdown() if zm is not None and getattr(zm, "CANBus", None) is not None else None,
        ):
            try:
                fn()
            except Exception:
                pass
        raise
    _ROBOT_HW.update(
        {
            "zm": zm,
            "gt": gt,
            "pt": pt,
            "brb": brb,
            "connected": True,
            "homed": False,
            "currentTip": getattr(zm, "tip_on_zeus", "") or "",
            "currentPosition": "Connected (not homed yet)",
            "lastError": None,
        }
    )


def _safe_local_home_xy(zm: Any, gt: Any) -> None:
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
    gt.home_xy()
    _ROBOT_HW["homed"] = True
    _ROBOT_HW["currentPosition"] = "Home (0, 0)"
    _ROBOT_HW["currentXY"] = [0.0, 0.0]
    _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))


def _ensure_nanodrop_loaded(nd_id: str = "nd_2000c") -> Any:
    clean_id = "nd_2000" if nd_id == "nd_2000" else "nd_2000c"
    if _ROBOT_HW.get("nanodropConnected") and _ROBOT_HW.get("nd") is not None:
        if _ROBOT_HW.get("nanodropId") == clean_id:
            return _ROBOT_HW["nd"]
        _disconnect_nanodrop_hardware()
    if not ROBOWSKI_REPO_ENV:
        raise RuntimeError("ROBOWSKI_REPO_PATH is not set on this PC.")
    zeus_dir = Path(ROBOWSKI_REPO_ENV).expanduser().resolve()
    if (zeus_dir / "zeus-pipetter").is_dir():
        zeus_dir = (zeus_dir / "zeus-pipetter").resolve()
    if str(zeus_dir) not in sys.path:
        sys.path.insert(0, str(zeus_dir))
    import nanodrop  # type: ignore

    nd = nanodrop.Nanodrop(clean_id)
    if not hasattr(nd, "serial") or getattr(nd, "serial", None) is None:
        raise RuntimeError(f"NanoDrop Arduino ({clean_id}) did not connect.")
    _ROBOT_HW["nd"] = nd
    _ROBOT_HW["nanodropConnected"] = True
    _ROBOT_HW["nanodropId"] = clean_id
    _ROBOT_HW["nanodropLidClosed"] = bool(getattr(nd, "lid_closed", True))
    return nd


def _resolve_local_liquid_class(solvent: str, tip_type: str) -> int:
    try:
        import config as robowski_cfg  # type: ignore

        lc_dict = getattr(robowski_cfg, "liquid_class_dict", {})
        if isinstance(lc_dict, dict):
            for target in ({solvent, "empty", tip_type}, {solvent, tip_type}):
                for key, idx in lc_dict.items():
                    if target.issubset(set(str(key).split("_"))):
                        return int(idx)
    except Exception:
        pass
    return _FALLBACK_LIQUID_CLASS.get((solvent, tip_type), _FALLBACK_LIQUID_CLASS.get(("ethanol", tip_type), 13))


@app.post("/api/robot/command")
def api_robot_command(req: RobotCommandRequest, request: Request) -> Dict[str, Any]:
    cmd = (req.command or "").strip()
    clean = _validate_command_params(cmd, req.params or {})
    desc, snippet = _command_snippet(cmd, clean)

    # Check if a remote Robot PC helper is actively connected
    now = datetime.now(timezone.utc).timestamp()
    now_iso = datetime.now(timezone.utc).isoformat()
    with _RELAY_LOCK:
        relayed_status = _RELAY_STATE["status"]
        relayed_age = now - float(_RELAY_STATE["pushedAt"] or 0.0)
        agent_online = relayed_status is not None and relayed_age <= 30.0
        agent_control_enabled = bool(
            agent_online and isinstance(relayed_status.get("hardware"), dict) and relayed_status["hardware"].get("controlEnabled")
        )

    if agent_online:
        if not agent_control_enabled:
            return {
                "ok": True,
                "executed": False,
                "command": cmd,
                "humanMessage": (
                    f"Safe monitor mode: '{desc}' was not sent to the robot arm. "
                    "Save a shared relay token in relay_token.txt on both PCs and a PIN in robot_pin.txt on your Personal PC to unlock live buttons."
                ),
                "pythonSnippet": snippet,
                "hardware": relayed_status.get("hardware"),
            }

        # Verify user's PIN locally on Personal PC (with 5-try / 5-min lockout) and NEVER send the PIN over the relay.
        # For the UI-managed simulated robot (zero real hardware), allow dry-run clicks if no PIN file is set yet.
        relayed_simulated = bool(
            isinstance(relayed_status.get("hardware"), dict) and relayed_status["hardware"].get("simulated")
        )
        if not (relayed_simulated and _is_sim_agent_running() and not _get_control_pin()):
            _verify_control_pin(request)
        relay_tok = _get_relay_token()
        if not relay_tok:
            raise HTTPException(
                status_code=503,
                detail="Relay token is not configured on this Personal PC. Save it in python_backend/relay_token.txt.",
            )

        cmd_id = uuid.uuid4().hex
        issued_at = round(now, 3)
        signature = sign_relay_command(relay_tok, cmd_id, cmd, clean, issued_at)
        ev = threading.Event()
        is_stop_cmd = cmd in {
            "emergency_stop",
            "disconnect_hardware",
            "plate_transfer_pause",
            "plate_transfer_resume",
            "plate_transfer_stop",
            "native_dilute_stop",
            "native_dilute_pause",
            "native_dilute_resume",
            "native_reaction_stop",
            "native_reaction_pause",
            "native_reaction_resume",
            "native_reaction_skip_failed",
            "native_reaction_retry_failed",
            "native_reaction_skip_delay",
            "discard_checkpoint",
            "stop_robowski_script",
        }

        with _RELAY_LOCK:
            if not is_stop_cmd:
                active_id = _RELAY_STATE.get("activeCommandId")
                active_rec = _RELAY_STATE["commands"].get(active_id) if active_id else None
                if (
                    _RELAY_STATE["pendingCommand"] is not None
                    or (isinstance(active_rec, dict) and active_rec.get("state") in {"queued", "running"})
                ):
                    raise HTTPException(
                        status_code=409,
                        detail="Another robot command is currently queued or running. Wait for it to finish, click 'Release for main.py', or click Software Stop.",
                    )

            signed_envelope = {
                "id": cmd_id,
                "command": cmd,
                "params": clean,
                "issuedAt": issued_at,
                "signature": signature,
                "createdAt": now,
                "description": desc,
            }
            _RELAY_STATE["commands"][cmd_id] = {
                "id": cmd_id,
                "command": cmd,
                "description": desc,
                "state": "queued",
                "createdAt": now_iso,
                "startedAt": None,
                "finishedAt": None,
                "result": None,
                "_createdTs": now,
            }
            _prune_relay_commands_locked()
            if is_stop_cmd:
                # High-priority channel bypasses normal queue and busy checks
                _RELAY_STATE["stopSignal"] = signed_envelope
                if cmd in {"emergency_stop", "disconnect_hardware"}:
                    # Unblock any wedged previous command in the relay queue immediately
                    _RELAY_STATE["pendingCommand"] = None
                    prev_id = _RELAY_STATE.get("activeCommandId")
                    if prev_id and prev_id != cmd_id:
                        prev_rec = _RELAY_STATE["commands"].get(prev_id)
                        if isinstance(prev_rec, dict) and prev_rec.get("state") in {"queued", "running"}:
                            prev_rec["state"] = "stopped"
                            prev_rec["finishedAt"] = now_iso
                        _RELAY_STATE["activeCommandId"] = None
            else:
                _RELAY_STATE["pendingCommand"] = signed_envelope
                _RELAY_STATE["activeCommandId"] = cmd_id
            _RELAY_STATE["waiters"][cmd_id] = {"event": ev, "result": None}
            # Wake the Robot PC's long-poll immediately (< 1 ms) so commands fire right away
            _RELAY_COND.notify_all()

        wait_timeout = 8.0 if is_stop_cmd else (65.0 if cmd in _LONG_ROBOT_COMMANDS else 22.0)
        try:
            finished = ev.wait(timeout=wait_timeout)
            with _RELAY_LOCK:
                waiter = _RELAY_STATE["waiters"].pop(cmd_id, None)
                rec = _RELAY_STATE["commands"].get(cmd_id)
                cur_state = rec.get("state", "queued") if isinstance(rec, dict) else "queued"
            if finished and waiter and waiter.get("result"):
                res = waiter["result"]
                res.setdefault("commandId", cmd_id)
                res.setdefault("state", cur_state)
                if not res.get("pythonSnippet"):
                    res["pythonSnippet"] = snippet
                return res
            # Explicit tracked pending state instead of a misleading timeout error
            return {
                "ok": True,
                "executed": False,
                "pending": True,
                "commandId": cmd_id,
                "command": cmd,
                "state": cur_state,
                "humanMessage": (
                    f"Software Stop sent (ID #{cmd_id[:6]}) — waiting for Robot PC confirmation."
                    if is_stop_cmd
                    else f"'{desc}' is still {cur_state} on the Robot PC (ID #{cmd_id[:6]}). Watch the live status banner instead of clicking again."
                ),
                "pythonSnippet": snippet,
            }
        except Exception as exc:
            with _RELAY_LOCK:
                _RELAY_STATE["waiters"].pop(cmd_id, None)
            raise HTTPException(status_code=500, detail=str(exc))

    # Local direct hardware mode
    if not ROBOWSKI_ENABLE_HARDWARE:
        return {
            "ok": True,
            "executed": False,
            "command": cmd,
            "humanMessage": (
                f"Read-only monitor mode: '{desc}' was not sent to the physical robot. "
                "Run robot_pc_agent.py on the robot PC (with relay_token.txt + robot_pin.txt) "
                "to run live commands, or copy the Python snippet below."
            ),
            "pythonSnippet": snippet,
            "hardware": _hardware_state_snapshot(),
        }

    # Close PIN-less backdoor: local live hardware ALWAYS requires a configured PIN
    _verify_control_pin(request)

    # Pre-emptive Software Stop fires immediately WITHOUT waiting for _ROBOT_HW_LOCK
    if cmd == "emergency_stop":
        _LOCAL_EMERGENCY_STOP.set()
        _PLATE_TRANSFER_STOP.set()
        zm = _ROBOT_HW.get("zm")
        stop_err: Optional[str] = None
        if zm is not None and hasattr(zm, "setEmergencyStop"):
            try:
                zm.setEmergencyStop(1)
            except Exception as exc:
                stop_err = str(exc)
        job = _ROBOT_HW.get("plateTransfer")
        if isinstance(job, dict) and job.get("active"):
            job["message"] = "Software Stop triggered — halting transfer immediately."
        _ROBOT_HW["lastCommand"] = desc
        _ROBOT_HW["lastCommandAt"] = now_iso
        return {
            "ok": stop_err is None,
            "executed": True,
            "command": cmd,
            "humanMessage": (
                f"Software Stop flag set, but Zeus reported: {stop_err}. Use the physical E-stop if still moving."
                if stop_err
                else "Software Stop sent immediately to Zeus pipetter."
            ),
            "pythonSnippet": snippet,
            "error": stop_err,
            "hardware": _hardware_state_snapshot(),
        }

    if cmd == "plate_transfer_stop":
        job = _ROBOT_HW.get("plateTransfer")
        if isinstance(job, dict) and job.get("active"):
            _PLATE_TRANSFER_STOP.set()
            job["message"] = "Stop requested — finishing current vial cleanly before halting..."
            return {
                "ok": True,
                "executed": True,
                "command": cmd,
                "humanMessage": "Stop requested — the robot will finish the current vial and stop cleanly.",
                "pythonSnippet": snippet,
                "data": {"plateTransfer": copy.deepcopy(job)},
                "hardware": _hardware_state_snapshot(),
            }
        return {
            "ok": True,
            "executed": True,
            "command": cmd,
            "humanMessage": "No plate-to-plate transfer is running right now.",
            "pythonSnippet": snippet,
            "hardware": _hardware_state_snapshot(),
        }

    if not _ROBOT_HW_LOCK.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="Robot is busy finishing the previous command. Wait a moment or click Software Stop.")

    _LOCAL_EMERGENCY_STOP.clear()
    _ROBOT_HW["busy"] = True
    _ROBOT_HW["lastCommand"] = desc
    _ROBOT_HW["lastCommandAt"] = now_iso
    _ROBOT_HW["lastActivityMono"] = time.monotonic()
    result_data: Dict[str, Any] = {}
    human_msg = f"Completed: {desc}"
    try:
        # Release USB & CAN ports cleanly so main.py / diluter.py can use the robot
        if cmd == "disconnect_hardware":
            _disconnect_robot_hardware("Disconnected (USB free for main.py)")
            human_msg = "Released robot USB, CAN & NanoDrop ports — main.py can now connect normally."
        elif cmd == "nanodrop_disconnect":
            _disconnect_nanodrop_hardware()
            human_msg = "Released NanoDrop Arduino COM port — measure_spectrum.py can now connect normally."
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
            nd = _ensure_nanodrop_loaded(clean.get("nd_id", "nd_2000c"))
            if cmd == "nanodrop_connect":
                human_msg = f"Connected to NanoDrop ({_ROBOT_HW['nanodropId']})."
            elif cmd == "nanodrop_lid_open":
                nd.open_lid()
                _ROBOT_HW["nanodropLidClosed"] = False
                human_msg = "Opened NanoDrop pedestal lid."
            elif cmd == "nanodrop_lid_close":
                nd.close_lid()
                _ROBOT_HW["nanodropLidClosed"] = True
                human_msg = "Closed NanoDrop pedestal lid."
            elif cmd == "nanodrop_lid_half_open":
                if hasattr(nd, "lid_full_close_to_half_open") and _ROBOT_HW["nanodropId"] == "nd_2000c":
                    nd.lid_full_close_to_half_open()
                else:
                    nd.open_lid()
                _ROBOT_HW["nanodropLidClosed"] = False
                human_msg = "Moved NanoDrop lid to half-open position."
            elif cmd == "nanodrop_flush":
                nd.flush_pedestal_not_async()
                human_msg = "Flushed NanoDrop pedestal with solvent and vacuum."
            elif cmd == "nanodrop_dry":
                nd.dry_pedestal_not_async()
                human_msg = "Vacuum & air-dried NanoDrop pedestal."
            elif cmd == "nanodrop_wash_cycle":
                nd.wash_nanodrop_pedestal_with_blower()
                _ROBOT_HW["nanodropLidClosed"] = True
                human_msg = "Completed full NanoDrop wash, vacuum dry & blower cycle."
            elif cmd == "nanodrop_close_all":
                nd.close_all()
                if hasattr(nd, "close_blower"):
                    nd.close_blower()
                _ROBOT_HW["nanodropLidClosed"] = True
                human_msg = "Closed NanoDrop lid and all wash/vacuum/air/blower valves."
        # Handle pure JSON tip rack updates even before full hardware init if tip_rack.json is found
        elif cmd in {"reload_tip_rack", "mark_tips_used"} and not _ROBOT_HW["connected"]:
            rack_path = _find_tip_rack_json()
            if rack_path is None:
                raise RuntimeError("tip_rack.json not found. Check ROBOCHEM_DATA_PATH or ROBOWSKI_STATUS_PATH.")
            rack_data = json.loads(rack_path.read_text(encoding="utf-8"))
            tt = clean["tip_type"]
            if tt not in rack_data or "tips" not in rack_data[tt]:
                raise RuntimeError(f"Tip rack '{tt}' not found in tip_rack.json.")
            if cmd == "reload_tip_rack":
                for tip in rack_data[tt]["tips"]:
                    tip["exists"] = True
                human_msg = f"Marked {tt.replace('ul', ' µL')} tip rack as full (96/96 tips ready)."
            else:
                marked = 0
                for tip in rack_data[tt]["tips"]:
                    if marked >= clean["count"]:
                        break
                    if tip.get("exists"):
                        tip["exists"] = False
                        marked += 1
                human_msg = f"Marked {marked} tip(s) as used in the {tt.replace('ul', ' µL')} rack."
            rack_path.write_text(json.dumps(rack_data, ensure_ascii=False, indent=4), encoding="utf-8")
            result_data["tipRacks"] = _read_tip_racks()
        elif cmd == "save_plate_preset":
            preset = _normalize_plate_preset_input(clean)
            presets = _load_local_plate_presets()
            updated = False
            for idx_p, existing in enumerate(presets):
                if existing.get("id") == preset["id"]:
                    presets[idx_p] = preset
                    updated = True
                    break
            if not updated:
                if len(presets) >= _MAX_CUSTOM_PRESETS:
                    raise RuntimeError(f"Maximum of {_MAX_CUSTOM_PRESETS} custom plate presets reached.")
                presets.append(preset)
            _save_local_plate_presets(presets)
            result_data["preset"] = preset
            result_data["platePresets"] = presets
            human_msg = (
                f"Saved plate preset '{preset['name']}' ({preset['rows']}×{preset['cols']}) for plate{preset['plateSlot']} "
                f"— spacing {preset['colPitchMm']:.2f} × {preset['rowPitchMm']:.2f} mm."
            )
        elif cmd == "delete_plate_preset":
            presets = _load_local_plate_presets()
            new_presets = [p for p in presets if p.get("id") != clean["id"]]
            if len(new_presets) == len(presets):
                raise RuntimeError(f"Plate preset '{clean['id']}' not found.")
            _save_local_plate_presets(new_presets)
            result_data["platePresets"] = new_presets
            human_msg = f"Deleted plate preset '{clean['id']}'."
        else:
            if cmd in _COMMANDS_ALLOWED_WITHOUT_HOMING:
                _connect_local_robot_hardware_only()
            else:
                if not _ROBOT_HW["connected"] or not _ROBOT_HW.get("homed"):
                    raise RuntimeError(
                        "Robot is not connected & homed yet (or was released after being idle). "
                        "Verify the deck is clear and click 'Connect & Home' first."
                    )
            zm, gt, pt, brb = _ROBOT_HW["zm"], _ROBOT_HW["gt"], _ROBOT_HW["pt"], _ROBOT_HW["brb"]

            if cmd == "init_hardware":
                _safe_local_home_xy(zm, gt)
                human_msg = f"Connected to {ROBOT_NAME} and homed arm to (0, 0)."
            elif cmd == "home_xy":
                _safe_local_home_xy(zm, gt)
                human_msg = "Moved pipetter arm back to home (0, 0)."
            elif cmd == "recover_and_home":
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
                _safe_local_home_xy(zm, gt)
                human_msg = "Cleared alarms, verified no tip is attached, and re-homed arm to (0, 0)."
            elif cmd == "move_idle":
                gt.move_to_idle_position()
                _ROBOT_HW["currentPosition"] = "Park / Idle"
                _read_local_gantry_xy(gt)
                human_msg = "Parked pipetter arm out of the way."
            elif cmd == "move_z_traverse":
                zm.move_zeus_to_traverse_height()
                _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                human_msg = "Raised pipette head up to safe travel height."
            elif cmd == "kill_alarm":
                gt.kill_alarm()
                human_msg = "Cleared gantry alarm lock."
            elif cmd == "pick_tip":
                pt.pick_tip(clean["tip_type"])
                _ROBOT_HW["currentTip"] = clean["tip_type"]
                human_msg = f"Picked up a fresh {clean['tip_type'].replace('ul', ' µL')} tip."
            elif cmd == "discard_tip":
                pt.discard_tip()
                _ROBOT_HW["currentTip"] = ""
                _ROBOT_HW["currentPosition"] = "Trash bin"
                human_msg = "Ejected pipette tip into the waste bin."
            elif cmd == "change_tip":
                pt.change_tip(clean["tip_type"])
                _ROBOT_HW["currentTip"] = clean["tip_type"]
                human_msg = f"Switched to a fresh {clean['tip_type'].replace('ul', ' µL')} tip."
            elif cmd == "check_tip_status":
                present = bool(zm.getTipPresenceStatus())
                result_data["tipPresent"] = present
                human_msg = (
                    f"Tip sensor: a tip IS attached ({_ROBOT_HW['currentTip'] or 'attached'})."
                    if present
                    else "Tip sensor: no tip attached right now."
                )
            elif cmd == "reload_tip_rack":
                brb.load_new_tip_rack(clean["tip_type"])
                result_data["tipRacks"] = _read_tip_racks()
                human_msg = f"Reset {clean['tip_type'].replace('ul', ' µL')} tip rack to full (96/96)."
            elif cmd == "mark_tips_used":
                brb.mark_next_n_tip_as_used(clean["tip_type"], clean["count"])
                result_data["tipRacks"] = _read_tip_racks()
                human_msg = f"Skipped {clean['count']} used tip(s) in {clean['tip_type'].replace('ul', ' µL')} rack."
            elif cmd == "move_to_container":
                c = brb.plate_list[clean["plate_id"]].containers[clean["container_id"]]
                gt.move_xy(c.xy, ensure_traverse_height=True)
                try:
                    _ROBOT_HW["currentXY"] = [round(float(c.xy[0]), 3), round(float(c.xy[1]), 3)]
                except Exception:
                    pass
                _ROBOT_HW["currentPosition"] = f"plate{clean['plate_id']}, pos {clean['container_id']}"
                _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                result_data["xy"] = _ROBOT_HW.get("currentXY")
                human_msg = f"Moved arm over plate{clean['plate_id']}, position {clean['container_id']}."
            elif cmd == "move_to_plate_well":
                pl = clean["plate_id"]
                wi = clean["well_index"]
                if "corner_a1" in clean:
                    tmp_p = _normalize_plate_preset_input(
                        {
                            "name": "Test preview",
                            "plate_slot": pl,
                            "rows": clean["rows"],
                            "cols": clean["cols"],
                            "corner_a1": clean["corner_a1"],
                            "corner_top_right": clean["corner_top_right"],
                            "corner_bottom_left": clean["corner_bottom_left"],
                            "default_z": clean["default_z"],
                        }
                    )
                    xy = _compute_preset_well_xy(tmp_p, wi)
                    well_lbl = _format_well_name(wi, tmp_p["cols"])
                    gt.move_xy(xy, ensure_traverse_height=True)
                    _ROBOT_HW["currentXY"] = [xy[0], xy[1]]
                    _ROBOT_HW["currentPosition"] = f"plate{pl} {well_lbl} (test)"
                else:
                    c, well_lbl, _r, _c, pname = _resolve_local_plate_container(brb, pl, wi, clean.get("preset_id", "default_54"))
                    gt.move_xy(c.xy, ensure_traverse_height=True)
                    _ROBOT_HW["currentXY"] = [round(float(c.xy[0]), 3), round(float(c.xy[1]), 3)]
                    _ROBOT_HW["currentPosition"] = f"plate{pl} {well_lbl} ({pname})"
                _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                result_data["xy"] = _ROBOT_HW.get("currentXY")
                result_data["zPosition"] = _ROBOT_HW["currentZ"]
                human_msg = f"Moved safely at travel height over plate{pl} well {well_lbl}."
            elif cmd == "read_xy_position":
                xy = _read_local_gantry_xy(gt)
                z_pos = None
                try:
                    zp = zm.getAbsoluteZPosition()
                    if isinstance(zp, (int, float)):
                        z_pos = int(zp)
                        _ROBOT_HW["currentZ"] = z_pos
                except Exception:
                    z_pos = _ROBOT_HW.get("currentZ")
                result_data["xy"] = xy
                result_data["zPosition"] = z_pos
                human_msg = (
                    f"Current gantry position: X={xy[0]:.2f} mm, Y={xy[1]:.2f} mm, Z={z_pos or '—'}."
                    if xy is not None
                    else "Move to a plate slot or Home first so gantry coordinates are tracked."
                )
            elif cmd == "move_to_trash":
                gt.move_to_trash_bin()
                _ROBOT_HW["currentPosition"] = "Trash bin"
                _read_local_gantry_xy(gt)
                human_msg = "Moved arm over the tip trash bin."
            elif cmd == "move_to_balance":
                pt.move_to_balance()
                _ROBOT_HW["currentPosition"] = "Balance cuvette"
                _read_local_gantry_xy(gt)
                human_msg = "Moved arm over the balance cuvette."
            elif cmd == "move_to_nanodrop":
                if not hasattr(brb, "nanodrop_pedestal"):
                    raise RuntimeError("nanodrop_pedestal is not configured in breadboard.py.")
                gt.move_xy(brb.nanodrop_pedestal.xy, ensure_traverse_height=True)
                _ROBOT_HW["currentPosition"] = "NanoDrop pedestal"
                _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                human_msg = "Moved arm safely over the NanoDrop pedestal."
            elif cmd == "single_transfer":
                vol_ul = clean["volume_ul"]
                tip_type = (
                    clean["tip_type"]
                    if clean["tip_type"] != "auto"
                    else ("50ul" if vol_ul <= 50.0 else ("300ul" if vol_ul <= 300.0 else "1000ul"))
                )
                src_c, src_lbl, _sr, _sc, _sn = _resolve_local_plate_container(
                    brb, clean["src_plate"], clean["src_slot"], clean.get("src_preset_id", "default_54")
                )
                dst_c, dst_lbl, _dr, _dc, _dn = _resolve_local_plate_container(
                    brb, clean["dst_plate"], clean["dst_slot"], clean.get("dst_preset_id", "default_54")
                )
                src_c.liquid_surface_height = clean["src_z"]
                dst_c.liquid_surface_height = clean["dst_z"]

                if clean["pick_tip"]:
                    cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                    if not cur_tip:
                        pt.pick_tip(tip_type)
                    elif cur_tip != tip_type:
                        pt.change_tip(tip_type)
                    _ROBOT_HW["currentTip"] = tip_type
                elif not (getattr(zm, "tip_on_zeus", "") or ""):
                    raise RuntimeError("No pipette tip attached. Enable 'Pick fresh tip' or pick a tip first.")

                deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                lc_idx = _resolve_local_liquid_class(clean["solvent"], tip_type)
                max_tip_vol = int(tip_type[:-2])
                mix_vol_01 = min(int(round(vol_ul)), max_tip_vol) * 10 if clean["mix_after"] else 0

                ev = SimpleNamespace(
                    source_container=src_c,
                    destination_container=dst_c,
                    transfer_volume=vol_ul,
                    aspirationVolume=vol_ul,
                    tip_type=tip_type,
                    solvent=clean["solvent"],
                    substance=clean["solvent"],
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
                    disp_mixVolume=mix_vol_01,
                    disp_mixCycles=3 if clean["mix_after"] else 0,
                )
                if clean["prewet"] and hasattr(pt, "prewet_new_tip"):
                    pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=ev, use_calibration=False)
                pt.transfer_liquid(transfer_event=ev, purpose="reaction", use_calibration=False)
                zm.move_zeus_to_traverse_height()
                if clean["drop_tip"]:
                    pt.discard_tip()
                    _ROBOT_HW["currentTip"] = ""
                    _ROBOT_HW["currentPosition"] = "Trash bin"
                else:
                    _ROBOT_HW["currentPosition"] = f"plate{clean['dst_plate']}, pos {clean['dst_slot']}"
                _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                result_data["tipRacks"] = _read_tip_racks()
                human_msg = (
                    f"Transferred {vol_ul:g} µL of {clean['solvent']} from plate{clean['src_plate']} pos {clean['src_slot']} "
                    f"→ plate{clean['dst_plate']} pos {clean['dst_slot']}."
                )
            elif cmd == "plate_transfer_start":
                vol_ul = clean["volume_ul"]
                tip_type = (
                    clean["tip_type"]
                    if clean["tip_type"] != "auto"
                    else ("50ul" if vol_ul <= 50.0 else ("300ul" if vol_ul <= 300.0 else "1000ul"))
                )
                pairs = clean["pairs"]
                wells = [p[0] for p in pairs]
                src_plate = clean["src_plate"]
                dst_plate = clean["dst_plate"]
                src_preset_id = clean.get("src_preset_id", "default_54")
                dst_preset_id = clean.get("dst_preset_id", "default_54")
                src_p = _get_local_preset(src_preset_id)
                dst_p = _get_local_preset(dst_preset_id)
                src_rows = int(src_p["rows"]) if src_p else 6
                src_cols = int(src_p["cols"]) if src_p else 9
                dst_rows = int(dst_p["rows"]) if dst_p else 6
                dst_cols = int(dst_p["cols"]) if dst_p else 9
                src_name = str(src_p["name"]) if src_p else "54-vial (6×9)"
                dst_name = str(dst_p["name"]) if dst_p else "54-vial (6×9)"
                _PLATE_TRANSFER_STOP.clear()
                job_state: Dict[str, Any] = {
                    "active": True,
                    "state": "running",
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
                    "solvent": clean["solvent"],
                    "tipType": tip_type,
                    "changeTipEachVial": clean["change_tip_each_vial"],
                    "totalWells": len(pairs),
                    "completedWells": 0,
                    "currentWell": pairs[0][0],
                    "currentPair": pairs[0],
                    "failedWell": None,
                    "failedPair": None,
                    "wells": wells,
                    "pairs": pairs,
                    "completedList": [],
                    "completedPairs": [],
                    "startedAt": datetime.now(timezone.utc).isoformat(),
                    "finishedAt": None,
                    "message": f"Starting transfer of {len(pairs)} well(s): plate{src_plate} ({src_name}) → plate{dst_plate} ({dst_name})...",
                    "error": None,
                }
                _ROBOT_HW["plateTransfer"] = job_state

                def _local_worker() -> None:
                    deck_idx = {"50ul": 3, "300ul": 0, "1000ul": 1}[tip_type]
                    lc_idx = _resolve_local_liquid_class(clean["solvent"], tip_type)
                    max_tip_vol = int(tip_type[:-2])
                    mix_vol_01 = min(int(round(vol_ul)), max_tip_vol) * 10 if clean["mix_after"] else 0
                    try:
                        if not clean["change_tip_each_vial"]:
                            cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                            if not cur_tip:
                                pt.pick_tip(tip_type)
                            elif cur_tip != tip_type:
                                pt.change_tip(tip_type)
                            _ROBOT_HW["currentTip"] = tip_type

                        for idx_i, pair in enumerate(pairs):
                            if _PLATE_TRANSFER_STOP.is_set() or _LOCAL_EMERGENCY_STOP.is_set():
                                job_state["state"] = "stopped"
                                job_state["message"] = f"Stopped after {job_state['completedWells']} of {len(pairs)} wells."
                                break
                            src_w, dst_w = pair[0], pair[1]
                            src_code = _format_well_name(src_w, src_cols)
                            dst_code = _format_well_name(dst_w, dst_cols)
                            job_state["currentWell"] = src_w
                            job_state["currentPair"] = [src_w, dst_w]
                            job_state["message"] = f"Transferring {src_code} → {dst_code} ({idx_i + 1} of {len(pairs)})"
                            _ROBOT_HW["lastActivityMono"] = time.monotonic()

                            if clean["change_tip_each_vial"]:
                                cur_tip = getattr(zm, "tip_on_zeus", "") or ""
                                if cur_tip:
                                    pt.change_tip(tip_type)
                                else:
                                    pt.pick_tip(tip_type)
                                _ROBOT_HW["currentTip"] = tip_type

                            src_c, _sl, _sr2, _sc2, _sn2 = _resolve_local_plate_container(brb, src_plate, src_w, src_preset_id)
                            dst_c, _dl, _dr2, _dc2, _dn2 = _resolve_local_plate_container(brb, dst_plate, dst_w, dst_preset_id)
                            src_c.liquid_surface_height = clean["src_z"]
                            dst_c.liquid_surface_height = clean["dst_z"]
                            ev = SimpleNamespace(
                                source_container=src_c,
                                destination_container=dst_c,
                                transfer_volume=vol_ul,
                                aspirationVolume=vol_ul,
                                tip_type=tip_type,
                                solvent=clean["solvent"],
                                substance=clean["solvent"],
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
                                disp_mixVolume=mix_vol_01,
                                disp_mixCycles=3 if clean["mix_after"] else 0,
                            )
                            if clean["prewet"] and hasattr(pt, "prewet_new_tip") and (clean["change_tip_each_vial"] or idx_i == 0):
                                pt.prewet_new_tip(zm=zm, pt=pt, pipetting_event=ev, use_calibration=False)
                            pt.transfer_liquid(transfer_event=ev, purpose="reaction", use_calibration=False)
                            zm.move_zeus_to_traverse_height()
                            job_state["completedList"].append(src_w)
                            job_state["completedPairs"].append([src_w, dst_w])
                            job_state["completedWells"] = len(job_state["completedPairs"])
                            _ROBOT_HW["currentPosition"] = f"plate{dst_plate} {dst_code}"
                            _ROBOT_HW["currentZ"] = int(getattr(zm, "pos", None) or getattr(zm, "ZeusTraversePosition", 880))
                            _ROBOT_HW["lastActivityMono"] = time.monotonic()
                        else:
                            job_state["state"] = "completed"
                            job_state["currentWell"] = None
                            job_state["currentPair"] = None
                            job_state["message"] = f"Completed all {len(pairs)} wells (plate{src_plate} {src_name} → plate{dst_plate} {dst_name})."
                        if clean["drop_tip_at_end"] and (getattr(zm, "tip_on_zeus", "") or ""):
                            pt.discard_tip()
                            _ROBOT_HW["currentTip"] = ""
                            _ROBOT_HW["currentPosition"] = "Trash bin"
                    except Exception as exc:
                        try:
                            zm.move_zeus_to_traverse_height()
                        except Exception:
                            pass
                        job_state["state"] = "error"
                        job_state["failedWell"] = job_state.get("currentWell")
                        job_state["failedPair"] = job_state.get("currentPair")
                        job_state["error"] = str(exc)
                        job_state["message"] = f"Stopped with error at well #{job_state.get('currentWell')}: {exc}"
                        _ROBOT_HW["lastError"] = str(exc)
                    finally:
                        job_state["active"] = False
                        job_state["finishedAt"] = datetime.now(timezone.utc).isoformat()
                        _ROBOT_HW["busy"] = False
                        _ROBOT_HW["lastActivityMono"] = time.monotonic()
                        _ROBOT_HW_LOCK.release()

                threading.Thread(target=_local_worker, daemon=True).start()
                result_data["plateTransfer"] = copy.deepcopy(job_state)
                human_msg = f"Started plate-to-plate transfer: {len(pairs)} wells ({vol_ul:g} µL {clean['solvent']}, plate{src_plate} → plate{dst_plate})."
            elif cmd == "move_xy_rel":
                dx = float(clean["dx"])
                dy = float(clean["dy"])
                allow_low_z = bool(clean.get("allow_low_z")) and abs(dx) <= 10.0 and abs(dy) <= 10.0
                trav_z = int(getattr(zm, "ZeusTraversePosition", 880) or 880)
                cur_z = int(getattr(zm, "pos", None) or _ROBOT_HW.get("currentZ") or trav_z)
                lifted_and_returned_z: Optional[int] = None
                try:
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
                        moved_direct = False
                        cur_xy_now = _read_local_gantry_xy(gt)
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
                            prev_z = cur_z
                            try:
                                live_z = zm.getAbsoluteZPosition() if hasattr(zm, "getAbsoluteZPosition") else None
                                if isinstance(live_z, (int, float)) and int(live_z) > trav_z:
                                    prev_z = int(live_z)
                            except Exception:
                                pass
                            zm.move_zeus_to_traverse_height()
                            _ROBOT_HW["currentZ"] = trav_z
                            gt.move_xy_rel((dx, dy))
                            if prev_z > trav_z + 20:
                                safe_prev_z = max(500, min(2200, prev_z))
                                zm.move_z(safe_prev_z)
                                _ROBOT_HW["currentZ"] = safe_prev_z
                                lifted_and_returned_z = safe_prev_z
                    else:
                        raise
                cur_xy = _ROBOT_HW.get("currentXY")
                if isinstance(cur_xy, list) and len(cur_xy) == 2:
                    _ROBOT_HW["currentXY"] = [round(float(cur_xy[0]) + dx, 3), round(float(cur_xy[1]) + dy, 3)]
                _read_local_gantry_xy(gt)
                result_data["xy"] = _ROBOT_HW.get("currentXY")
                result_data["zPosition"] = _ROBOT_HW.get("currentZ")
                _ROBOT_HW["currentPosition"] = f"Jogged ({dx:+.1f}, {dy:+.1f}) mm"
                if lifted_and_returned_z is not None:
                    human_msg = (
                        f"Lifted safely, jogged X {dx:+.1f} mm, Y {dy:+.1f} mm, "
                        f"and dipped back to z = {lifted_and_returned_z} ({lifted_and_returned_z / 10:.1f} mm)."
                    )
                else:
                    human_msg = f"Moved arm by X {dx:+.1f} mm, Y {dy:+.1f} mm."
            elif cmd == "move_z":
                zm.move_z(clean["z"])
                _ROBOT_HW["currentZ"] = clean["z"]
                result_data["zPosition"] = clean["z"]
                human_msg = f"Moved pipette height to z = {clean['z']} ({clean['z'] / 10:.1f} mm)."
            elif cmd == "move_z_rel":
                cur_z = int(getattr(zm, "pos", None) or _ROBOT_HW.get("currentZ") or getattr(zm, "ZeusTraversePosition", 880))
                new_z = max(500, min(2200, cur_z + clean["dz"]))
                zm.move_z(new_z)
                _ROBOT_HW["currentZ"] = new_z
                result_data["zPosition"] = new_z
                direction = "Lowered" if clean["dz"] > 0 else "Raised"
                human_msg = f"{direction} tip to z = {new_z} ({new_z / 10:.1f} mm)."
            elif cmd == "check_liquid_level":
                c = brb.plate_list[clean["plate_id"]].containers[clean["container_id"]]
                res = pt.check_volume_in_container(c)
                surf = res[0] if isinstance(res, tuple) and len(res) >= 1 else getattr(c, "liquid_surface_height", None)
                true_ul = (
                    round(max(0.0, ((float(c.bottomPosition) - float(surf)) / 10.0) * float(c.area)), 1)
                    if surf and hasattr(c, "bottomPosition") and hasattr(c, "area")
                    else None
                )
                result_data["surfaceHeightZ"] = surf
                result_data["volumeUl"] = true_ul
                _ROBOT_HW["currentTip"] = "300ul"
                if not surf:
                    human_msg = f"No liquid detected in plate{clean['plate_id']} pos {clean['container_id']} (bottle may be empty or non-conductive solvent)."
                else:
                    ml_str = f" (~{round(true_ul / 1000.0, 2)} mL)" if true_ul is not None else ""
                    human_msg = f"Measured plate{clean['plate_id']} pos {clean['container_id']}: height z={surf}{ml_str}."
            elif cmd == "balance_door_open":
                pt.open_balance_door()
                human_msg = "Opened balance chamber door."
            elif cmd == "balance_door_close":
                pt.close_balance_door()
                human_msg = "Closed balance chamber door."
            elif cmd == "balance_tare":
                pt.balance_tare()
                human_msg = "Tared analytical balance to 0.000 g."
            elif cmd == "balance_read":
                w = pt.balance_stable_value()
                result_data["weightGrams"] = w
                human_msg = f"Stable balance reading: {w} g."
            elif cmd == "read_instrument_status":
                z_pos = zm.getAbsoluteZPosition()
                if isinstance(z_pos, (int, float)):
                    _ROBOT_HW["currentZ"] = int(z_pos)
                tip_on = bool(zm.getTipPresenceStatus())
                err_code = zm.getErrorCode()
                result_data = {"zPosition": z_pos, "tipPresent": tip_on, "errorCode": err_code}
                human_msg = f"Zeus Z={z_pos}, tip {'attached' if tip_on else 'none'}, error={err_code or 'none'}."
            elif cmd in {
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
            }:
                raise RuntimeError(
                    "Native Reaction Runner and Checkpoint Recovery run via the Robot PC helper (robot_pc_agent.py v2.3.0+)."
                )

        _ROBOT_HW["lastError"] = None
        pt_active_now = isinstance(_ROBOT_HW.get("plateTransfer"), dict) and bool(_ROBOT_HW["plateTransfer"].get("active"))
        if not pt_active_now:
            _ROBOT_HW["busy"] = False
        return {
            "ok": True,
            "executed": True,
            "command": cmd,
            "humanMessage": human_msg,
            "pythonSnippet": snippet,
            "data": result_data,
            "hardware": _hardware_state_snapshot(),
        }
    except Exception as exc:
        friendly = _format_friendly_hardware_error(cmd, exc)
        _ROBOT_HW["lastError"] = friendly
        pt_active_now = isinstance(_ROBOT_HW.get("plateTransfer"), dict) and bool(_ROBOT_HW["plateTransfer"].get("active"))
        if not pt_active_now:
            _ROBOT_HW["busy"] = False
        return {
            "ok": False,
            "executed": True,
            "command": cmd,
            "humanMessage": friendly,
            "pythonSnippet": snippet,
            "error": friendly,
            "hardware": _hardware_state_snapshot(),
        }
    finally:
        pt_active = isinstance(_ROBOT_HW.get("plateTransfer"), dict) and bool(_ROBOT_HW["plateTransfer"].get("active"))
        if not pt_active:
            _ROBOT_HW["busy"] = False
            if _ROBOT_HW.get("connected") or _ROBOT_HW.get("nanodropConnected"):
                _ROBOT_HW["lastActivityMono"] = time.monotonic()
            _ROBOT_HW_LOCK.release()


if __name__ == "__main__":
    import uvicorn

    host = os.environ.get("ROBOWSKI_HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run("app:app", host=host, port=port, reload=False, timeout_keep_alive=65)
