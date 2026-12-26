/**
 * RDKit WebAssembly wrapper for publication-quality 2D chemical structure rendering.
 * Uses Schrödinger CoordGen + ChemDraw-style rigid-subtree clash resolution and
 * ACS-style MolDraw2DSVG layout proportions to prevent overlapping bonds.
 */

let rdkitInstance: any = null;
let rdkitInitPromise: Promise<any> | null = null;

function configureRDKitDefaults(inst: any): void {
  try {
    if (inst && typeof inst.prefer_coordgen === 'function') {
      inst.prefer_coordgen(true);
    }
  } catch {
    // Ignore if older RDKit build does not expose prefer_coordgen
  }
}

export function getCachedRDKitInstance(): any {
  if (rdkitInstance) return rdkitInstance;
  if (typeof window !== 'undefined' && (window as any).RDKit) {
    rdkitInstance = (window as any).RDKit;
    configureRDKitDefaults(rdkitInstance);
    return rdkitInstance;
  }
  return null;
}

export async function getRDKitInstance(): Promise<any> {
  if (rdkitInstance) return rdkitInstance;
  if (rdkitInitPromise) return rdkitInitPromise;

  rdkitInitPromise = new Promise((resolve) => {
    // 1. Check if already initialized on window
    if (typeof window !== 'undefined' && (window as any).RDKit) {
      rdkitInstance = (window as any).RDKit;
      configureRDKitDefaults(rdkitInstance);
      resolve(rdkitInstance);
      return;
    }

    // 2. Check for global initRDKitModule loaded via script tag
    const initFn =
      typeof window !== 'undefined'
        ? (window as any).initRDKitModule
        : undefined;

    const isNode = typeof window === 'undefined';
    const locateOptions = isNode
      ? {}
      : {
          locateFile: () => './rdkit/RDKit_minimal.wasm',
        };

    if (typeof initFn === 'function') {
      initFn(locateOptions)
        .then((inst: any) => {
          configureRDKitDefaults(inst);
          rdkitInstance = inst;
          if (typeof window !== 'undefined') (window as any).RDKit = inst;
          resolve(inst);
        })
        .catch((err: any) => {
          console.warn('[RDKit] Failed to load via window.initRDKitModule:', err);
          resolve(null);
        });
      return;
    }

    // 3. Fallback: dynamic import of npm package
    import('@rdkit/rdkit')
      .then((mod) => {
        const factory = mod.default || mod;
        if (typeof factory === 'function') {
          factory(locateOptions)
            .then((inst: any) => {
              configureRDKitDefaults(inst);
              rdkitInstance = inst;
              if (typeof window !== 'undefined') (window as any).RDKit = inst;
              resolve(inst);
            })
            .catch((err: any) => {
              console.warn('[RDKit] Failed to initialize via import:', err);
              resolve(null);
            });
        } else {
          resolve(null);
        }
      })
      .catch((err) => {
        console.warn('[RDKit] Module import failed:', err);
        resolve(null);
      });
  });

  return rdkitInitPromise;
}

// ---------------------------------------------------------------------------
// ChemDraw-style 2D Layout Cleanup (CoordGen + Rigid-Subtree Unclashing)
// ---------------------------------------------------------------------------

type Pt2D = [number, number];

interface ParsedLayout {
  pts: Pt2D[];
  bonds: [number, number][];
  bondOrders: number[];
  adj: number[][];
}

function segmentsProperlyIntersect(a: Pt2D, b: Pt2D, c: Pt2D, d: Pt2D): boolean {
  const ccw = (p1: Pt2D, p2: Pt2D, p3: Pt2D) =>
    (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0]);
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
}

function pointToSegmentDist(p: Pt2D, a: Pt2D, b: Pt2D): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

function parseLayoutFromMol(mol: any): ParsedLayout | null {
  try {
    const parsed = JSON.parse(mol.get_json());
    const m0 = parsed?.molecules?.[0];
    const coords = m0?.conformers?.[0]?.coords;
    if (!Array.isArray(coords) || coords.length === 0) return null;
    const pts: Pt2D[] = coords.map((c: number[]) => [Number(c[0]) || 0, Number(c[1]) || 0]);
    const rawBonds = Array.isArray(m0?.bonds) ? m0.bonds : [];
    const bonds: [number, number][] = [];
    const bondOrders: number[] = [];
    const adj: number[][] = Array.from({ length: pts.length }, () => []);
    for (const b of rawBonds) {
      const u = b?.atoms?.[0];
      const v = b?.atoms?.[1];
      if (typeof u !== 'number' || typeof v !== 'number') continue;
      bonds.push([u, v]);
      bondOrders.push(Number(b.bo) || 1);
      adj[u].push(v);
      adj[v].push(u);
    }
    return { pts, bonds, bondOrders, adj };
  } catch {
    return null;
  }
}

export function evaluate2DLayoutClashScore(layout: ParsedLayout): {
  crossings: number;
  atomClashes: number;
  bondClashes: number;
  penalty: number;
} {
  const { pts, bonds, adj } = layout;
  if (bonds.length === 0) return { crossings: 0, atomClashes: 0, bondClashes: 0, penalty: 0 };

  let sumLen = 0;
  for (const [u, v] of bonds) {
    sumLen += Math.hypot(pts[u][0] - pts[v][0], pts[u][1] - pts[v][1]);
  }
  const bl = sumLen / bonds.length || 1;

  let crossings = 0;
  let atomClashes = 0;
  let bondClashes = 0;
  let penalty = 0;

  for (let i = 0; i < bonds.length; i++) {
    const [u1, v1] = bonds[i];
    for (let k = i + 1; k < bonds.length; k++) {
      const [u2, v2] = bonds[k];
      if (u1 === u2 || u1 === v2 || v1 === u2 || v1 === v2) continue;
      if (segmentsProperlyIntersect(pts[u1], pts[v1], pts[u2], pts[v2])) {
        crossings++;
        penalty += 25;
      }
    }
  }

  for (let i = 0; i < pts.length; i++) {
    const neighbors = adj[i];
    for (let k = i + 1; k < pts.length; k++) {
      if (neighbors.includes(k)) continue;
      const d = Math.hypot(pts[i][0] - pts[k][0], pts[i][1] - pts[k][1]) / bl;
      if (d < 0.72) {
        atomClashes++;
        penalty += (0.72 - d) * 18;
      }
    }
    for (const [u, v] of bonds) {
      if (i === u || i === v) continue;
      const d = pointToSegmentDist(pts[i], pts[u], pts[v]) / bl;
      if (d < 0.4) {
        bondClashes++;
        penalty += (0.4 - d) * 15;
      }
    }
  }

  return { crossings, atomClashes, bondClashes, penalty };
}

interface RotatableSubtree {
  pivot: number;
  root: number;
  subtree: number[];
}

function findRotatableSubtrees(layout: ParsedLayout): RotatableSubtree[] {
  const { pts, bonds, bondOrders, adj } = layout;
  const n = pts.length;
  const result: RotatableSubtree[] = [];

  for (let bi = 0; bi < bonds.length; bi++) {
    // Only non-ring single bonds (never flip double bonds / E,Z geometry)
    if (bondOrders[bi] !== 1) continue;
    const [u, v] = bonds[bi];

    // Check whether (u, v) is a bridge (cut edge) via BFS from v avoiding edge (u, v)
    const visited = new Set<number>([v]);
    const queue: number[] = [v];
    let reachesU = false;
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nb of adj[cur]) {
        if ((cur === v && nb === u) || (cur === u && nb === v)) continue;
        if (nb === u) {
          reachesU = true;
          break;
        }
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
      if (reachesU) break;
    }
    if (reachesU) continue; // Ring bond

    let pivot = u;
    let root = v;
    let subtree = Array.from(visited);
    if (subtree.length > n / 2) {
      const other: number[] = [];
      for (let i = 0; i < n; i++) {
        if (!visited.has(i)) other.push(i);
      }
      pivot = v;
      root = u;
      subtree = other;
    }
    // Single terminal atoms (length 1) cannot change bond crossings via reflection
    if (subtree.length >= 2) {
      result.push({ pivot, root, subtree });
    }
  }
  return result;
}

function reflectSubtreeAcrossBond(pts: Pt2D[], pivot: number, root: number, subtree: number[]): Pt2D[] {
  const out: Pt2D[] = pts.map((p) => [p[0], p[1]]);
  const px = pts[pivot][0];
  const py = pts[pivot][1];
  const ax = pts[root][0] - px;
  const ay = pts[root][1] - py;
  const len = Math.hypot(ax, ay);
  if (len < 1e-9) return out;
  const ux = ax / len;
  const uy = ay / len;
  for (const idx of subtree) {
    if (idx === root) continue;
    const vx = pts[idx][0] - px;
    const vy = pts[idx][1] - py;
    const proj = vx * ux + vy * uy;
    out[idx] = [px + 2 * proj * ux - vx, py + 2 * proj * uy - vy];
  }
  return out;
}

function rotateSubtreeAroundPivot(pts: Pt2D[], pivot: number, subtree: number[], deg: number): Pt2D[] {
  const out: Pt2D[] = pts.map((p) => [p[0], p[1]]);
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const px = pts[pivot][0];
  const py = pts[pivot][1];
  for (const idx of subtree) {
    const vx = pts[idx][0] - px;
    const vy = pts[idx][1] - py;
    out[idx] = [px + vx * c - vy * s, py + vx * s + vy * c];
  }
  return out;
}

function minPivotAngleDeg(pts: Pt2D[], pivot: number, root: number, adj: number[][]): number {
  const px = pts[pivot][0];
  const py = pts[pivot][1];
  const rx = pts[root][0] - px;
  const ry = pts[root][1] - py;
  const rLen = Math.hypot(rx, ry);
  if (rLen < 1e-9) return 0;
  let minDeg = 180;
  for (const nb of adj[pivot]) {
    if (nb === root) continue;
    const bx = pts[nb][0] - px;
    const by = pts[nb][1] - py;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-9) continue;
    const cos = Math.max(-1, Math.min(1, (rx * bx + ry * by) / (rLen * bLen)));
    const deg = (Math.acos(cos) * 180) / Math.PI;
    if (deg < minDeg) minDeg = deg;
  }
  return minDeg;
}

function formatV2KCoord(v: number): string {
  const clamped = Math.max(-9999, Math.min(9999, Number.isFinite(v) ? v : 0));
  return clamped.toFixed(4).padStart(10, ' ');
}

function rewriteV2KMolblockCoords(molblock: string, pts: Pt2D[]): string | null {
  const lines = molblock.split(/\r?\n/);
  if (lines.length < 4 + pts.length) return null;
  const atomCount = parseInt(lines[3].slice(0, 3).trim(), 10);
  if (atomCount !== pts.length) return null;
  const out = lines.slice();
  for (let i = 0; i < pts.length; i++) {
    const lineIdx = 4 + i;
    const line = out[lineIdx];
    if (!line || line.length < 30) return null;
    out[lineIdx] = formatV2KCoord(pts[i][0]) + formatV2KCoord(pts[i][1]) + line.slice(20);
  }
  return out.join('\n');
}

/**
 * Generates clean, ChemDraw-style 2D coordinates on a freshly parsed RDKit molecule
 * while strictly preserving atom and bond indices (so highlightBonds remain exact).
 * Returns the molecule to render (may be a newly constructed mol; caller deletes returned mol).
 */
export function prepareClean2DMol(rdkit: any, smiles: string): any | null {
  configureRDKitDefaults(rdkit);
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smiles.trim());
    if (!mol || !mol.is_valid()) {
      mol?.delete?.();
      return null;
    }

    const numAtoms = typeof mol.get_num_atoms === 'function' ? mol.get_num_atoms() : 0;
    const numBonds = typeof mol.get_num_bonds === 'function' ? mol.get_num_bonds() : 0;

    // 1. Primary layout via Schrödinger CoordGen
    if (typeof mol.set_new_coords === 'function') {
      mol.set_new_coords(true);
    }

    let bestLayout = parseLayoutFromMol(mol);
    let bestScore = bestLayout ? evaluate2DLayoutClashScore(bestLayout).penalty : 0;

    // 2. If CoordGen produced any overlap/crossing on a non-trivial molecule, compare with RDKit native layout
    if (bestLayout && bestScore >= 0.5 && numAtoms <= 160 && typeof mol.set_new_coords === 'function') {
      let altMol: any = null;
      try {
        altMol = rdkit.get_mol(smiles.trim());
        if (altMol && altMol.is_valid()) {
          altMol.set_new_coords(false);
          const altLayout = parseLayoutFromMol(altMol);
          const altScore = altLayout ? evaluate2DLayoutClashScore(altLayout).penalty : Infinity;
          if (altLayout && altScore < bestScore - 0.25) {
            mol.delete();
            mol = altMol;
            altMol = null;
            bestLayout = altLayout;
            bestScore = altScore;
          }
        }
      } finally {
        altMol?.delete?.();
      }
    }

    // 3. ChemDraw-style rigid-subtree unclashing if any overlap/crossing still remains
    if (bestLayout && bestScore >= 0.5 && numAtoms >= 6 && numAtoms <= 140) {
      let currentPts = bestLayout.pts;
      let currentScore = bestScore;
      let modified = false;
      const rotSubtrees = findRotatableSubtrees(bestLayout);

      if (rotSubtrees.length > 0) {
        // Pass A: Pure 180° dihedral flips (100% exact bond lengths and bond angles)
        for (let pass = 0; pass < 3 && currentScore >= 0.5; pass++) {
          let improved = false;
          for (const { pivot, root, subtree } of rotSubtrees) {
            const flipped = reflectSubtreeAcrossBond(currentPts, pivot, root, subtree);
            const sc = evaluate2DLayoutClashScore({ ...bestLayout, pts: flipped }).penalty;
            if (sc < currentScore - 0.15) {
              currentPts = flipped;
              currentScore = sc;
              modified = true;
              improved = true;
            }
          }
          if (!improved) break;
        }

        // Pass B: Gentle exocyclic angle splay only if severe overlap / crossing still persists
        if (currentScore >= 4.0) {
          const splayAngles = [25, -25, 45, -45, 60, -60];
          for (let pass = 0; pass < 2 && currentScore >= 4.0; pass++) {
            let improved = false;
            for (const { pivot, root, subtree } of rotSubtrees) {
              for (const deg of splayAngles) {
                const rotated = rotateSubtreeAroundPivot(currentPts, pivot, subtree, deg);
                if (minPivotAngleDeg(rotated, pivot, root, bestLayout.adj) < 55) continue;
                const sc = evaluate2DLayoutClashScore({ ...bestLayout, pts: rotated }).penalty;
                if (sc < currentScore - 0.5) {
                  currentPts = rotated;
                  currentScore = sc;
                  modified = true;
                  improved = true;
                }
              }
            }
            if (!improved) break;
          }
        }
      }

      if (modified && typeof mol.get_v2Kmolblock === 'function') {
        const mb = mol.get_v2Kmolblock();
        const updatedMb = rewriteV2KMolblockCoords(mb, currentPts);
        if (updatedMb) {
          let cleanedMol: any = null;
          try {
            cleanedMol = rdkit.get_mol(updatedMb);
            if (
              cleanedMol &&
              cleanedMol.is_valid() &&
              cleanedMol.get_num_atoms() === numAtoms &&
              cleanedMol.get_num_bonds() === numBonds
            ) {
              mol.delete();
              mol = cleanedMol;
              cleanedMol = null;
            }
          } finally {
            cleanedMol?.delete?.();
          }
        }
      }
    }

    // 4. Straighten principal axis horizontally (ChemDraw Clean Up orientation)
    if (typeof mol.straighten_depiction === 'function') {
      try {
        mol.straighten_depiction();
      } catch {
        // Non-fatal
      }
    }

    return mol;
  } catch {
    try {
      mol?.delete?.();
    } catch {}
    return null;
  }
}

// Small bounded LRU cache for cleaned SVGs so re-renders are instant
const SVG_CACHE = new Map<string, string>();
const MAX_SVG_CACHE = 400;

export interface RdkitDrawOptions {
  width: number;
  height: number;
  isDark?: boolean;
  bondLineWidth?: number;
  highlightBonds?: number[];
  highlightAtoms?: number[];
  highlightColor?: [number, number, number, number];
}

/**
 * Draws a molecule into a clean, ChemDraw-proportioned SVG string using RDKit's MolDraw2D.
 */
export function drawSmilesWithRDKit(
  rdkit: any,
  smiles: string,
  options: RdkitDrawOptions
): string | null {
  if (!rdkit || !smiles || !smiles.trim()) return null;

  const trimmed = smiles.trim();
  const {
    width,
    height,
    isDark = false,
    bondLineWidth = 1.8,
    highlightBonds,
    highlightAtoms,
    highlightColor,
  } = options;

  const w = Math.max(40, Math.round(width));
  const h = Math.max(30, Math.round(height));
  const cacheKey = `${trimmed}|${w}x${h}|${isDark ? 1 : 0}|${bondLineWidth}|${(highlightBonds || []).join(',')}|${(highlightAtoms || []).join(',')}|${(highlightColor || []).join(',')}`;

  const cached = SVG_CACHE.get(cacheKey);
  if (cached) return cached;

  let mol: any = null;
  try {
    mol = prepareClean2DMol(rdkit, trimmed);
    if (!mol || !mol.is_valid()) {
      mol?.delete?.();
      return null;
    }

    // Cap bond length on tiny molecules (e.g. formaldehyde C=O) so they look crisp and proportional
    // while RDKit automatically scales down larger molecules to fit cleanly inside the canvas.
    const fixedBondLength = Math.min(34, Math.max(18, Math.round(Math.min(w, h) * 0.22)));

    const details: Record<string, any> = {
      width: w,
      height: h,
      bondLineWidth,
      fixedBondLength,
      padding: 0.08,
      multipleBondOffset: 0.18,
      minFontSize: 10,
      maxFontSize: 15,
      additionalAtomLabelPadding: 0.08,
      clearBackground: false,
      backgroundColour: [1, 1, 1, 0], // transparent background
      legend: '',
    };

    if (highlightBonds && highlightBonds.length > 0) {
      details.bonds = highlightBonds;
      details.atoms = highlightAtoms ?? [];
      details.highlightColour =
        highlightColor ?? (isDark ? [0.07, 0.45, 0.38, 1.0] : [0.55, 0.94, 0.80, 1.0]);
      details.highlightBondWidthMultiplier = 18;
    }

    let svg: string = mol.get_svg_with_highlights(JSON.stringify(details));
    mol.delete();

    if (!svg) return null;

    // For dark mode: turn pure black bonds/labels (#000000) into crisp white (#ffffff),
    // while leaving element colors (red Oxygen #FF0000, blue Nitrogen #0000FF, yellow Sulfur, etc.) intact.
    if (isDark) {
      svg = svg
        .replace(/(stroke|fill)\s*:\s*#000000\b/gi, '$1:#ffffff')
        .replace(/(stroke|fill)\s*=\s*(['"])#000000\2/gi, '$1=$2#ffffff$2');
    }

    if (SVG_CACHE.size >= MAX_SVG_CACHE) {
      const oldestKey = SVG_CACHE.keys().next().value;
      if (oldestKey !== undefined) SVG_CACHE.delete(oldestKey);
    }
    SVG_CACHE.set(cacheKey, svg);

    return svg;
  } catch (err) {
    try {
      mol?.delete?.();
    } catch {}
    console.warn('[RDKit] drawSmiles error for', smiles, err);
    return null;
  }
}

/**
 * Computes exact average molecular weight (g/mol) directly from a SMILES string offline using RDKit.
 */
export function computeMolecularWeightFromSmiles(
  rdkit: any,
  smiles: string
): number | null {
  if (!rdkit || !smiles || !smiles.trim()) return null;
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smiles.trim());
    if (!mol || !mol.is_valid()) {
      mol?.delete?.();
      return null;
    }
    const desc = JSON.parse(mol.get_descriptors());
    mol.delete();
    return desc.amw ? Math.round(desc.amw * 1000) / 1000 : null;
  } catch {
    try {
      mol?.delete?.();
    } catch {}
    return null;
  }
}

/**
 * Standard InChI from a SMILES, offline. Used as the key for looking a substance up in Wikidata:
 * an InChI names one structure, while a name can be shared by a salt, a hydrate and a free base.
 */
export function computeInchiFromSmiles(rdkit: any, smiles: string): string | null {
  if (!rdkit || !smiles || !smiles.trim()) return null;
  let mol: any = null;
  try {
    mol = rdkit.get_mol(smiles.trim());
    if (!mol || !mol.is_valid()) {
      mol?.delete?.();
      return null;
    }
    const inchi = mol.get_inchi?.() || '';
    mol.delete();
    return inchi && inchi.startsWith('InChI=') ? inchi : null;
  } catch {
    try {
      mol?.delete?.();
    } catch {}
    return null;
  }
}
