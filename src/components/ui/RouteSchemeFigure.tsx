import React, { useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, Image as ImageIcon, Maximize2, X } from 'lucide-react';
import {
  ParsedSubstrate,
  PredictedSpecies,
  WellConditionConfig,
} from '../../engine/predictor/types';
import { buildRouteScheme } from '../../utils/routeScheme';
import { copySvgAsPng, downloadSvgAsPng, downloadSvgFile } from '../../utils/chartExport';
import { drawSmilesWithRDKit } from '../../utils/rdkit';

/**
 * The route from the starting material to a predicted product, drawn as a reaction scheme and
 * ready to be pasted into a talk.
 *
 * It is drawn on WHITE whatever the app theme is doing, and the structures are drawn black. A
 * figure that is going onto someone else's slide should not arrive in this app's dark theme.
 */

interface RouteSchemeFigureProps {
  species: PredictedSpecies;
  substrates: ParsedSubstrate[];
  condition: WellConditionConfig;
  rdkit: any;
  wellLabel?: string;
  toast: (msg: string) => void;
}

/** Pulls the drawable body and the coordinate system out of an RDKit SVG. */
function splitRdkitSvg(svg: string | null): { inner: string; viewBox: string } | null {
  if (!svg) return null;
  const open = svg.indexOf('<svg');
  if (open < 0) return null;
  const openEnd = svg.indexOf('>', open);
  const close = svg.lastIndexOf('</svg>');
  if (openEnd < 0 || close < 0) return null;
  const head = svg.slice(open, openEnd);
  const vb = /viewBox=['"]([^'"]+)['"]/.exec(head);
  const w = /width=['"]([\d.]+)/.exec(head);
  const h = /height=['"]([\d.]+)/.exec(head);
  return {
    inner: svg.slice(openEnd + 1, close),
    viewBox: vb ? vb[1] : `0 0 ${w ? w[1] : 170} ${h ? h[1] : 128}`,
  };
}

const FONT = 'Inter, system-ui, -apple-system, BlinkMacSystemFont, sans-serif';
const INK = '#0f172a';
const MUTED = '#64748b';

export const RouteSchemeFigure: React.FC<RouteSchemeFigureProps> = ({
  species,
  substrates,
  condition,
  rdkit,
  wellLabel,
  toast,
}) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);

  const scheme = useMemo(
    () =>
      buildRouteScheme(species, substrates, condition, {
        maxStepsPerRow: 3,
        // The formula comes out of the InChI's first layer. RDKit's descriptors carry weights but
        // no formula, and an intermediate labelled only "intermediate" tells an audience nothing.
        formulaOf: (smi) => {
          if (!rdkit || !smi) return null;
          let mol: any = null;
          try {
            mol = rdkit.get_mol(smi);
            if (!mol || !mol.is_valid()) return null;
            const inchi: string = mol.get_inchi() || '';
            const layer = inchi.split('/')[1] || '';
            return /^[A-Za-z0-9]+$/.test(layer) ? layer : null;
          } catch {
            return null;
          } finally {
            try {
              mol?.delete?.();
            } catch {}
          }
        },
      }),
    [species, substrates, condition, rdkit]
  );

  const pictures = useMemo(() => {
    const out = new Map<string, { inner: string; viewBox: string } | null>();
    for (const m of scheme.molecules) {
      if (out.has(m.smiles)) continue;
      out.set(
        m.smiles,
        splitRdkitSvg(
          drawSmilesWithRDKit(rdkit, m.smiles, {
            width: Math.round(m.width),
            height: Math.round(m.height),
            isDark: false,
            bondLineWidth: 1.6,
          })
        )
      );
    }
    return out;
  }, [scheme, rdkit]);

  const stem = `route-${species.formula}${wellLabel ? `-${wellLabel}` : ''}`;

  const run = async (what: 'copy' | 'png' | 'svg') => {
    const el = svgRef.current;
    if (!el || busy) return;
    setBusy(true);
    try {
      if (what === 'copy') {
        const { method } = await copySvgAsPng(el, stem, { scale: 3 });
        if (method === 'clipboard') {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1800);
          toast('Route copied — paste it straight into your slides.');
        } else {
          toast('Clipboard blocked by the browser, so the image was downloaded instead.');
        }
      } else if (what === 'png') {
        await downloadSvgAsPng(el, stem, { scale: 3 });
        toast('Route saved as PNG.');
      } else {
        downloadSvgFile(el, stem);
        toast('Route saved as SVG (vector, for Illustrator or PowerPoint).');
      }
    } catch (e: any) {
      toast(`Could not export the route: ${e?.message || e}`);
    } finally {
      setBusy(false);
    }
  };

  const figure = (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${scheme.width} ${scheme.height}`}
      width="100%"
      style={{
        display: 'block',
        background: '#ffffff',
        borderRadius: '8px',
        maxHeight: expanded ? '72vh' : undefined,
        fontFamily: FONT,
      }}
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect x={0} y={0} width={scheme.width} height={scheme.height} fill="#ffffff" />

      <text x={26} y={28} fontSize={15} fontWeight={700} fill={INK} fontFamily={FONT}>
        {scheme.title}
      </text>
      <text x={26} y={47} fontSize={11.5} fill={MUTED} fontFamily={FONT}>
        {scheme.subtitle}
      </text>

      {/* Predicted share, top right. Called "predicted", never "yield", because it is a model
          number and an audience will otherwise read it as something that was measured. */}
      <g transform={`translate(${scheme.width - 26}, 20)`}>
        <text x={0} y={12} fontSize={21} fontWeight={700} textAnchor="end" fill={INK} fontFamily={FONT}>
          {scheme.shareLabel}
        </text>
        <text x={0} y={28} fontSize={10} textAnchor="end" fill={MUTED} fontFamily={FONT}>
          predicted · {scheme.tier}
        </text>
      </g>

      <line
        x1={26}
        y1={56}
        x2={scheme.width - 26}
        y2={56}
        stroke="#e2e8f0"
        strokeWidth={1}
      />

      {scheme.molecules.map((m, i) => {
        const pic = pictures.get(m.smiles) || null;
        return (
          <g key={`m${i}`}>
            {pic ? (
              <svg
                x={m.x}
                y={m.y}
                width={m.width}
                height={m.height}
                viewBox={pic.viewBox}
                preserveAspectRatio="xMidYMid meet"
                dangerouslySetInnerHTML={{ __html: pic.inner }}
              />
            ) : (
              <text
                x={m.x + m.width / 2}
                y={m.y + m.height / 2}
                fontSize={10}
                textAnchor="middle"
                fill={MUTED}
                fontFamily={FONT}
              >
                (structure unavailable)
              </text>
            )}
            <text
              x={m.x + m.width / 2}
              y={m.y + m.height + 15}
              fontSize={12}
              fontWeight={700}
              textAnchor="middle"
              fill={INK}
              fontFamily={FONT}
            >
              {m.caption}
              {m.isCarryOver ? ' (from above)' : ''}
            </text>
            {m.subCaption && (
              <text
                x={m.x + m.width / 2}
                y={m.y + m.height + 29}
                fontSize={10}
                textAnchor="middle"
                fill={MUTED}
                fontFamily={FONT}
              >
                {m.subCaption}
              </text>
            )}
          </g>
        );
      })}

      {scheme.arrows.map((a, i) => {
        const x1 = a.x + 14;
        const x2 = a.x + a.width - 14;
        return (
          <g key={`a${i}`}>
            <line x1={x1} y1={a.y} x2={x2} y2={a.y} stroke={INK} strokeWidth={1.5} />
            <polygon
              points={`${x2},${a.y} ${x2 - 9},${a.y - 4.5} ${x2 - 9},${a.y + 4.5}`}
              fill={INK}
            />
            {a.above.map((t, j) => (
              <text
                key={`u${j}`}
                x={(x1 + x2) / 2}
                y={a.y - 9 - j * 13}
                fontSize={10.5}
                textAnchor="middle"
                fill={INK}
                fontFamily={FONT}
              >
                {t}
              </text>
            ))}
            {a.below.map((t, j) => (
              <text
                key={`d${j}`}
                x={(x1 + x2) / 2}
                y={a.y + 16 + j * 13}
                fontSize={10.5}
                textAnchor="middle"
                fill={MUTED}
                fontFamily={FONT}
              >
                {t}
              </text>
            ))}
          </g>
        );
      })}

      {scheme.note && (
        <text x={26} y={scheme.height - 10} fontSize={11} fill={MUTED} fontFamily={FONT}>
          {scheme.note}
        </text>
      )}
    </svg>
  );

  const buttons = (
    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
      <button
        type="button"
        className="btn sm"
        disabled={busy}
        onClick={() => run('copy')}
        title="Copy the scheme as an image, ready to paste into slides"
        style={{ height: '26px', fontSize: '11.5px', padding: '0 10px' }}
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
        <span style={{ marginLeft: '5px' }}>{copied ? 'Copied' : 'Copy image'}</span>
      </button>
      <button
        type="button"
        className="btn sm"
        disabled={busy}
        onClick={() => run('png')}
        title="Download as a PNG at 3x resolution"
        style={{ height: '26px', fontSize: '11.5px', padding: '0 10px' }}
      >
        <ImageIcon size={12} />
        <span style={{ marginLeft: '5px' }}>PNG</span>
      </button>
      <button
        type="button"
        className="btn sm"
        disabled={busy}
        onClick={() => run('svg')}
        title="Download as vector SVG, to edit in Illustrator or PowerPoint"
        style={{ height: '26px', fontSize: '11.5px', padding: '0 10px' }}
      >
        <Download size={12} />
        <span style={{ marginLeft: '5px' }}>SVG</span>
      </button>
      <button
        type="button"
        className="btn sm"
        onClick={() => setExpanded((v) => !v)}
        title={expanded ? 'Close the large view' : 'Show the scheme large, for presenting'}
        style={{ height: '26px', fontSize: '11.5px', padding: '0 10px' }}
      >
        {expanded ? <X size={12} /> : <Maximize2 size={12} />}
        <span style={{ marginLeft: '5px' }}>{expanded ? 'Close' : 'Present'}</span>
      </button>
    </div>
  );

  if (expanded) {
    return (
      <div
        role="dialog"
        aria-label="Route scheme"
        onClick={() => setExpanded(false)}
        style={{
          position: 'fixed',
          inset: 0,
          zIndex: 7000,
          background: 'rgba(15, 23, 42, 0.72)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '28px',
        }}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            background: 'var(--panel)',
            borderRadius: '12px',
            padding: '14px',
            maxWidth: '96vw',
            width: 'min(1500px, 96vw)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
            boxShadow: '0 24px 60px rgba(0,0,0,0.4)',
          }}
        >
          {buttons}
          {figure}
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <span className="mono" style={{ fontSize: '11.5px', fontWeight: 700, color: 'var(--fg2)' }}>
          Route from the starting material
        </span>
        {buttons}
      </div>
      <div style={{ overflowX: 'auto', border: '1px solid var(--line)', borderRadius: '8px' }}>
        {figure}
      </div>
    </div>
  );
};
