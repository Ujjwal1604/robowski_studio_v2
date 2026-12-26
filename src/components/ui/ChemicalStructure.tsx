import React, { useEffect, useRef, useState } from 'react';
import SmilesDrawer from 'smiles-drawer';
import {
  getRDKitInstance,
  getCachedRDKitInstance,
  drawSmilesWithRDKit,
  computeMolecularWeightFromSmiles,
} from '../../utils/rdkit';

function getIsDarkTheme(): boolean {
  if (typeof document === 'undefined') return false;
  const attr = document.documentElement.getAttribute('data-theme');
  if (attr === 'dark') return true;
  if (attr === 'light') return false;
  return (
    typeof window !== 'undefined' &&
    !!window.matchMedia &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function useIsDarkTheme(): boolean {
  const [isDark, setIsDark] = useState<boolean>(getIsDarkTheme);

  useEffect(() => {
    const update = () => setIsDark(getIsDarkTheme());
    update();

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(update);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme'],
      });
    }

    const mq = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : null;
    mq?.addEventListener?.('change', update);

    return () => {
      observer?.disconnect();
      mq?.removeEventListener?.('change', update);
    };
  }, []);

  return isDark;
}

export interface ChemicalResolutionResult {
  smiles: string;
  mw?: number;
  density?: number;
  iupac?: string;
  cid?: number;
}

interface ChemicalStructureProps {
  smiles?: string | null;
  iupac?: string | null;
  name?: string | null;
  width?: number;
  height?: number;
  className?: string;
  allowZoom?: boolean;
  highlightBonds?: number[];
  highlightAtoms?: number[];
  highlightColor?: [number, number, number, number];
  onResolvedSmiles?: (smiles: string, mw?: number, density?: number, iupac?: string) => void;
}

// In-memory cache for resolved chemical names to avoid redundant network calls
const RESOLVED_NAME_CACHE = new Map<string, ChemicalResolutionResult>();

export async function resolveChemicalNameToSmiles(
  query: string
): Promise<ChemicalResolutionResult | null> {
  const clean = query.trim();
  if (!clean || clean.length < 2) return null;
  const key = clean.toLowerCase();
  if (RESOLVED_NAME_CACHE.has(key)) {
    return RESOLVED_NAME_CACHE.get(key)!;
  }

  // 1. Try PubChem PUG REST API
  try {
    // Do NOT ask for CID here. PubChem rejects it as a property name and returns 400 for the
    // whole request, which silently dropped every lookup through to the Cactus fallback -
    // and Cactus has no density, IUPAC name or molecular weight. The CID comes back anyway.
    const url = `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encodeURIComponent(clean)}/property/ConnectivitySMILES,IsomericSMILES,MolecularWeight,IUPACName/JSON`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      const props = data?.PropertyTable?.Properties?.[0];
      const smiles =
        props?.CanonicalSMILES ||
        props?.ConnectivitySMILES ||
        props?.IsomericSMILES ||
        props?.SMILES;

      if (smiles) {
        let mw = props?.MolecularWeight ? Number(props.MolecularWeight) : undefined;
        let density: number | undefined = undefined;

        // Try extracting experimental density from PubChem if CID is available
        if (props?.CID) {
          try {
            const densityUrl = `https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/compound/${props.CID}/JSON?heading=Density`;
            const densityRes = await fetch(densityUrl);
            if (densityRes.ok) {
              const viewData = await densityRes.json();
              const infoList =
                viewData?.Record?.Section?.[0]?.Section?.[0]?.Section?.[0]?.Information || [];
              for (const item of infoList) {
                for (const swm of item?.Value?.StringWithMarkup || []) {
                  const str = swm?.String || '';
                  const m =
                    str.match(/([0-9]+\.[0-9]+)\s*(?:g\/cm3|g\/ml|at|@|\(|$)/i) ||
                    str.match(/^([0-9]+\.[0-9]+)$/);
                  if (m) {
                    const parsed = parseFloat(m[1]);
                    // Floor 0.6: anything lower is a powder's bulk (tap) density, which counts the
                    // air between the grains and is not the density of the solid itself.
                    // Ceiling 6.0: covers dense reagents such as iodine (4.93 g/cm3), which the
                    // old 3.8 ceiling silently threw away.
                    if (parsed >= 0.6 && parsed <= 6.0) {
                      density = parsed;
                      break;
                    }
                  }
                }
                if (density !== undefined) break;
              }
            }
          } catch {}
        }

        // If MW was not provided by PubChem, compute directly from SMILES using RDKit
        if (!mw) {
          try {
            const rdkit = await getRDKitInstance();
            if (rdkit) {
              const computed = computeMolecularWeightFromSmiles(rdkit, smiles);
              if (computed) mw = computed;
            }
          } catch {}
        }

        const result: ChemicalResolutionResult = {
          smiles,
          mw,
          density,
          iupac: props?.IUPACName,
          cid: props?.CID,
        };
        RESOLVED_NAME_CACHE.set(key, result);
        return result;
      }
    }
  } catch {}

  // 2. Fallback to NCI Cactus Resolver
  try {
    const cactusUrl = `https://cactus.nci.nih.gov/chemical/structure/${encodeURIComponent(clean)}/smiles`;
    const res = await fetch(cactusUrl);
    if (res.ok) {
      const text = await res.text();
      const smiles = text.trim();
      if (smiles && !smiles.includes('<!DOCTYPE') && !smiles.includes('Page not found')) {
        let mw: number | undefined = undefined;
        try {
          const rdkit = await getRDKitInstance();
          if (rdkit) {
            const computed = computeMolecularWeightFromSmiles(rdkit, smiles);
            if (computed) mw = computed;
          }
        } catch {}

        const result: ChemicalResolutionResult = { smiles, mw };
        RESOLVED_NAME_CACHE.set(key, result);
        return result;
      }
    }
  } catch {}

  return null;
}

export const ChemicalStructure: React.FC<ChemicalStructureProps> = ({
  smiles,
  iupac,
  name,
  width = 54,
  height = 38,
  className = '',
  allowZoom = true,
  highlightBonds,
  highlightAtoms,
  highlightColor,
  onResolvedSmiles,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [activeSmiles, setActiveSmiles] = useState<string>(smiles || '');
  const [modalInputSmiles, setModalInputSmiles] = useState<string>('');
  const [resolving, setResolving] = useState(false);
  const [renderError, setRenderError] = useState(false);
  const [rdkitSvg, setRdkitSvg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const isDark = useIsDarkTheme();

  // Sync external smiles prop
  useEffect(() => {
    setActiveSmiles(smiles || '');
  }, [smiles]);

  // Attempt auto-resolution if no SMILES is provided but an IUPAC or chemical name exists
  useEffect(() => {
    if (activeSmiles) return;
    const candidate = (iupac || name || '').trim();
    if (!candidate || candidate.length < 2) return;

    // Check if the candidate itself is a SMILES string
    if (
      /^[CNOPSFIBrclH0-9=\-#+()\[\]\\/@:]+$/.test(candidate) &&
      candidate.length > 2 &&
      /[A-Z]/.test(candidate)
    ) {
      setActiveSmiles(candidate);
      if (onResolvedSmiles) onResolvedSmiles(candidate);
      return;
    }

    // Check in cache first
    const cached = RESOLVED_NAME_CACHE.get(candidate.toLowerCase());
    if (cached) {
      setActiveSmiles(cached.smiles);
      if (onResolvedSmiles) onResolvedSmiles(cached.smiles, cached.mw);
      return;
    }
  }, [activeSmiles, iupac, name, onResolvedSmiles]);

  // Render SMILES to publication-quality SVG using RDKit WebAssembly (with SmilesDrawer as graceful fallback)
  useEffect(() => {
    let isCancelled = false;
    if (!activeSmiles) {
      setRdkitSvg(null);
      setRenderError(false);
      return;
    }

    const renderWithRdkit = (rdkit: any): boolean => {
      if (!rdkit) return false;
      const svg = drawSmilesWithRDKit(rdkit, activeSmiles, {
        width,
        height,
        isDark,
        bondLineWidth: width >= 200 ? 2.1 : 1.8,
        highlightBonds,
        highlightAtoms,
        highlightColor,
      });
      if (svg) {
        const clean = svg.replace(/<\?xml.*?\?>/i, '').replace(/<!--.*?-->/g, '').trim();
        setRdkitSvg(clean);
        setRenderError(false);
        return true;
      }
      return false;
    };

    // Render immediately if RDKit WASM is already cached (avoids 1-frame stale color flash on theme toggle)
    const cachedRdkit = getCachedRDKitInstance();
    if (cachedRdkit && renderWithRdkit(cachedRdkit)) {
      return () => {
        isCancelled = true;
      };
    }

    // 1. Try RDKit WebAssembly engine first (standard Python/C++ publication layout)
    getRDKitInstance()
      .then((rdkit) => {
        if (isCancelled) return;
        if (renderWithRdkit(rdkit)) return;
        renderSmilesDrawerFallback();
      })
      .catch(() => {
        if (!isCancelled) renderSmilesDrawerFallback();
      });

    function renderSmilesDrawerFallback() {
      if (!svgRef.current || isCancelled) return;
      try {
        while (svgRef.current.firstChild) {
          svgRef.current.removeChild(svgRef.current.firstChild);
        }

        const options = {
          width,
          height,
          bondThickness: 1.2,
          bondLength: 14,
          shortBondLength: 0.85,
          bondSpacing: 0.18 * 14,
          atomVisualization: 'default',
          isomeric: true,
          compactDrawing: true,
          themes: {
            light: {
              C: '#111827',
              O: '#dc2626',
              N: '#2563eb',
              F: '#059669',
              CL: '#16a34a',
              BR: '#b45309',
              I: '#c2410c',
              P: '#ea580c',
              S: '#d97706',
              B: '#ca8a04',
              SI: '#ca8a04',
              H: '#4b5563',
              BACKGROUND: 'transparent',
            },
            dark: {
              C: '#ffffff',
              O: '#f87171',
              N: '#60a5fa',
              F: '#34d399',
              CL: '#4ade80',
              BR: '#fb923c',
              I: '#f97316',
              P: '#fb923c',
              S: '#fbbf24',
              B: '#fde047',
              SI: '#fde047',
              H: '#9ca3af',
              BACKGROUND: 'transparent',
            },
          },
        };

        const drawer = new SmilesDrawer.SvgDrawer(options);
        SmilesDrawer.parse(
          activeSmiles,
          (tree: any) => {
            if (!svgRef.current || isCancelled) return;
            drawer.draw(tree, svgRef.current, isDark ? 'dark' : 'light');
            setRdkitSvg(null);
            setRenderError(false);
          },
          () => {
            if (!isCancelled) setRenderError(true);
          }
        );
      } catch {
        if (!isCancelled) setRenderError(true);
      }
    }

    return () => {
      isCancelled = true;
    };
  }, [activeSmiles, width, height, isDark, highlightBonds, highlightAtoms, highlightColor]);

  const handleManualResolve = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const candidate = (iupac || name || '').trim();
    if (!candidate) {
      if (allowZoom) {
        setModalInputSmiles(activeSmiles);
        setZoomOpen(true);
      }
      return;
    }
    setResolving(true);
    try {
      const res = await resolveChemicalNameToSmiles(candidate);
      if (res?.smiles) {
        setActiveSmiles(res.smiles);
        if (onResolvedSmiles) onResolvedSmiles(res.smiles, res.mw);
      } else if (allowZoom) {
        setModalInputSmiles(activeSmiles);
        setZoomOpen(true);
      }
    } finally {
      setResolving(false);
    }
  };

  const openInspector = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (allowZoom) {
      setModalInputSmiles(activeSmiles);
      setZoomOpen(true);
    }
  };

  // If no SMILES is set
  if (!activeSmiles) {
    const candidateName = (iupac || name || '').trim();
    return (
      <>
        <div
          className={`chem-struct-empty ${className}`}
          style={{
            width,
            maxWidth: '100%',
            height,
            maxHeight: '100%',
            boxSizing: 'border-box',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'var(--soft)',
            borderRadius: '6px',
            border: '1px solid var(--line)',
            position: 'relative',
            overflow: 'hidden',
            cursor: 'pointer',
            transition: 'background 0.15s ease, border-color 0.15s ease',
          }}
          onClick={handleManualResolve}
          title={
            candidateName
              ? `Click to resolve structure for ${candidateName} (or enter SMILES)`
              : 'Click to enter SMILES structure'
          }
        >
          {resolving ? (
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--acc)"
              strokeWidth="2.5"
              strokeLinecap="round"
              className="animate-spin"
              style={{ animation: 'spin 0.8s linear infinite' }}
            >
              <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83" />
            </svg>
          ) : (
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--mut)"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ opacity: 0.65 }}
            >
              {/* Benzene ring outline icon */}
              <polygon points="12 2 21 7.5 21 16.5 12 22 3 16.5 3 7.5" />
              <circle cx="12" cy="12" r="4.5" />
            </svg>
          )}
        </div>

        {/* Modal when user clicks empty structure */}
        {zoomOpen && (
          <StructureModal
            name={name}
            iupac={iupac}
            activeSmiles={activeSmiles}
            modalInputSmiles={modalInputSmiles}
            setModalInputSmiles={setModalInputSmiles}
            onClose={() => setZoomOpen(false)}
            onSave={(newSmi) => {
              setActiveSmiles(newSmi);
              if (onResolvedSmiles) onResolvedSmiles(newSmi);
              setZoomOpen(false);
            }}
            onResolveCandidate={async () => {
              const q = (modalInputSmiles || iupac || name || '').trim();
              if (!q) return;
              setResolving(true);
              try {
                const res = await resolveChemicalNameToSmiles(q);
                if (res?.smiles) {
                  setModalInputSmiles(res.smiles);
                  setActiveSmiles(res.smiles);
                  if (onResolvedSmiles) onResolvedSmiles(res.smiles, res.mw);
                }
              } finally {
                setResolving(false);
              }
            }}
            resolving={resolving}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div
        className={`chem-struct-wrapper ${className}`}
        style={{
          width,
          maxWidth: '100%',
          height,
          maxHeight: '100%',
          boxSizing: 'border-box',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--panel)',
          borderRadius: '6px',
          border: '1px solid var(--line)',
          padding: '2px',
          cursor: allowZoom ? 'pointer' : 'default',
          position: 'relative',
          overflow: 'hidden',
          transition: 'border-color 0.15s ease, box-shadow 0.15s ease',
        }}
        onClick={openInspector}
        title={`2D structure: ${activeSmiles} (click to inspect)`}
      >
        {renderError ? (
          <div style={{ fontSize: '9px', color: 'var(--mut)', textAlign: 'center', padding: '2px' }}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="var(--bad)"
              strokeWidth="2"
            >
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          </div>
        ) : rdkitSvg ? (
          <div
            style={{
              width: '100%',
              height: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              pointerEvents: 'none',
            }}
            dangerouslySetInnerHTML={{ __html: rdkitSvg }}
          />
        ) : (
          <svg
            ref={svgRef}
            width={width - 4}
            height={height - 4}
            viewBox={`0 0 ${width - 4} ${height - 4}`}
            style={{ display: 'block', maxWidth: '100%', maxHeight: '100%' }}
          />
        )}
      </div>

      {/* Enlarged Structure Modal */}
      {zoomOpen && (
        <StructureModal
          name={name}
          iupac={iupac}
          activeSmiles={activeSmiles}
          modalInputSmiles={modalInputSmiles}
          setModalInputSmiles={setModalInputSmiles}
          highlightBonds={highlightBonds}
          highlightAtoms={highlightAtoms}
          highlightColor={highlightColor}
          onClose={() => setZoomOpen(false)}
          onSave={(newSmi) => {
            setActiveSmiles(newSmi);
            if (onResolvedSmiles) onResolvedSmiles(newSmi);
            setZoomOpen(false);
          }}
          onResolveCandidate={async () => {
            const q = (modalInputSmiles || iupac || name || '').trim();
            if (!q) return;
            setResolving(true);
            try {
              const res = await resolveChemicalNameToSmiles(q);
              if (res?.smiles) {
                setModalInputSmiles(res.smiles);
                setActiveSmiles(res.smiles);
                if (onResolvedSmiles) onResolvedSmiles(res.smiles, res.mw);
              }
            } finally {
              setResolving(false);
            }
          }}
          resolving={resolving}
        />
      )}
    </>
  );
};

// Modal Inspector Component
interface StructureModalProps {
  name?: string | null;
  iupac?: string | null;
  activeSmiles: string;
  modalInputSmiles: string;
  setModalInputSmiles: (s: string) => void;
  highlightBonds?: number[];
  highlightAtoms?: number[];
  highlightColor?: [number, number, number, number];
  onClose: () => void;
  onSave: (s: string) => void;
  onResolveCandidate: () => Promise<void>;
  resolving: boolean;
}

const StructureModal: React.FC<StructureModalProps> = ({
  name,
  iupac,
  activeSmiles,
  modalInputSmiles,
  setModalInputSmiles,
  highlightBonds,
  highlightAtoms,
  highlightColor,
  onClose,
  onSave,
  onResolveCandidate,
  resolving,
}) => {
  const [copied, setCopied] = useState(false);
  const displaySmiles = modalInputSmiles || activeSmiles;

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(14, 21, 19, 0.65)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: 'var(--panel)',
          borderRadius: '14px',
          border: '1px solid var(--line)',
          boxShadow: 'var(--shadow-lg)',
          maxWidth: '580px',
          width: '100%',
          padding: '24px',
          position: 'relative',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '16px' }}>
          <div>
            <h3 style={{ margin: 0, fontSize: '17px', fontWeight: 600, color: 'var(--fg)', letterSpacing: '-0.01em' }}>
              {name || 'Chemical Structure'}
            </h3>
            {iupac && (
              <div style={{ fontSize: '12px', color: 'var(--mut)', marginTop: '2px', lineHeight: 1.4 }}>
                {iupac}
              </div>
            )}
          </div>
          <button
            type="button"
            className="ib"
            onClick={onClose}
            aria-label="Close"
            style={{ width: '28px', height: '28px', borderRadius: '7px' }}
          >
            ✕
          </button>
        </div>

        {/* 2D Canvas Area */}
        <div
          style={{
            width: '100%',
            height: '300px',
            background: 'var(--bg)',
            borderRadius: '10px',
            border: '1px solid var(--line)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            marginBottom: '16px',
            padding: '12px',
          }}
        >
          {displaySmiles ? (
            <ModalEnlargedStructure
              smiles={displaySmiles}
              width={500}
              height={276}
              highlightBonds={highlightBonds}
              highlightAtoms={highlightAtoms}
              highlightColor={highlightColor}
            />
          ) : (
            <div style={{ textAlign: 'center', color: 'var(--mut)', fontSize: '13px' }}>
              No SMILES structure specified.
            </div>
          )}
        </div>

        {/* SMILES Input & Controls */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label className="lbl" style={{ margin: 0, fontSize: '11px' }}>
              Canonical SMILES
            </label>
            <div style={{ display: 'flex', gap: '6px' }}>
              {displaySmiles && (
                <button
                  type="button"
                  className="btn sm"
                  style={{ fontSize: '11px', height: '26px', padding: '0 8px' }}
                  onClick={() => {
                    navigator.clipboard.writeText(displaySmiles);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 2000);
                  }}
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                disabled={resolving}
                style={{ fontSize: '11px', height: '26px', padding: '0 8px' }}
                onClick={onResolveCandidate}
              >
                {resolving ? 'Resolving...' : 'PubChem Lookup'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              className="f mono"
              placeholder="e.g. c1ccccc1C=O"
              style={{ fontSize: '12px', height: '34px', flex: 1 }}
              value={modalInputSmiles}
              onChange={(e) => setModalInputSmiles(e.target.value)}
            />
            {modalInputSmiles !== activeSmiles && (
              <button
                type="button"
                className="btn sm pri"
                style={{ height: '34px', padding: '0 12px' }}
                onClick={() => onSave(modalInputSmiles)}
              >
                Save
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

// Enlarged high-res vector drawer for modal
const ModalEnlargedStructure: React.FC<{
  smiles: string;
  width: number;
  height: number;
  highlightBonds?: number[];
  highlightAtoms?: number[];
  highlightColor?: [number, number, number, number];
}> = ({
  smiles,
  width,
  height,
  highlightBonds,
  highlightAtoms,
  highlightColor,
}) => {
  const modalSvgRef = useRef<SVGSVGElement | null>(null);
  const [modalRdkitSvg, setModalRdkitSvg] = useState<string | null>(null);
  const isDark = useIsDarkTheme();

  useEffect(() => {
    let isCancelled = false;
    if (!smiles) {
      setModalRdkitSvg(null);
      return;
    }

    const renderWithRdkit = (rdkit: any): boolean => {
      if (!rdkit) return false;
      const svg = drawSmilesWithRDKit(rdkit, smiles, {
        width,
        height,
        isDark,
        bondLineWidth: 2.0,
        highlightBonds,
        highlightAtoms,
        highlightColor,
      });
      if (svg) {
        const clean = svg.replace(/<\?xml.*?\?>/i, '').replace(/<!--.*?-->/g, '').trim();
        setModalRdkitSvg(clean);
        return true;
      }
      return false;
    };

    const cachedRdkit = getCachedRDKitInstance();
    if (cachedRdkit && renderWithRdkit(cachedRdkit)) {
      return () => {
        isCancelled = true;
      };
    }

    // Try RDKit WebAssembly engine first
    getRDKitInstance()
      .then((rdkit) => {
        if (isCancelled) return;
        if (renderWithRdkit(rdkit)) return;
        renderFallback();
      })
      .catch(() => {
        if (!isCancelled) renderFallback();
      });

    function renderFallback() {
      if (!modalSvgRef.current || isCancelled) return;
      try {
        while (modalSvgRef.current.firstChild) {
          modalSvgRef.current.removeChild(modalSvgRef.current.firstChild);
        }

        const options = {
          width,
          height,
          bondThickness: 1.5,
          bondLength: 20,
          shortBondLength: 0.85,
          bondSpacing: 0.18 * 20,
          atomVisualization: 'default',
          isomeric: true,
          compactDrawing: false,
          themes: {
            light: {
              C: '#111827',
              O: '#dc2626',
              N: '#2563eb',
              F: '#059669',
              CL: '#16a34a',
              BR: '#b45309',
              I: '#c2410c',
              P: '#ea580c',
              S: '#d97706',
              B: '#ca8a04',
              SI: '#ca8a04',
              H: '#4b5563',
              BACKGROUND: 'transparent',
            },
            dark: {
              C: '#ffffff',
              O: '#f87171',
              N: '#60a5fa',
              F: '#34d399',
              CL: '#4ade80',
              BR: '#fb923c',
              I: '#f97316',
              P: '#fb923c',
              S: '#fbbf24',
              B: '#fde047',
              SI: '#fde047',
              H: '#9ca3af',
              BACKGROUND: 'transparent',
            },
          },
        };

        const drawer = new SmilesDrawer.SvgDrawer(options);
        SmilesDrawer.parse(
          smiles,
          (tree: any) => {
            if (!modalSvgRef.current || isCancelled) return;
            drawer.draw(tree, modalSvgRef.current, isDark ? 'dark' : 'light');
            setModalRdkitSvg(null);
          },
          () => {}
        );
      } catch {}
    }

    return () => {
      isCancelled = true;
    };
  }, [smiles, width, height, isDark, highlightBonds, highlightAtoms, highlightColor]);

  if (modalRdkitSvg) {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }}
        dangerouslySetInnerHTML={{ __html: modalRdkitSvg }}
      />
    );
  }

  return (
    <svg
      ref={modalSvgRef}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ display: 'block', maxWidth: '100%', maxHeight: '100%' }}
    />
  );
};
