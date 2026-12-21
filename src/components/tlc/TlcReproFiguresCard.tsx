import React, { useMemo, useState } from 'react';
import { Download, FileCode2, Image as ImageIcon, Presentation } from 'lucide-react';
import type {
  PlateAnalysisResult,
  PlateReproducibilityReport,
  TlcChannelViewMode,
} from '../../engine/tlcAnalysisPipeline';
import {
  buildReproFigureData,
  plateOverviewSvg,
  reproInteractiveHtml,
  shortPlateName,
  similarityFigureSvg,
  wellFigureSvg,
} from '../../engine/tlcReproFigures';
import { renderSvgMarkupToPngBlob, sanitizeFileStem } from '../../utils/chartExport';
import { useApp } from '../../context/AppContext';

function saveBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** "Figures for Slides": static PNG/SVG figures and an interactive HTML page of the comparison. */
export const TlcReproFiguresCard: React.FC<{
  report: PlateReproducibilityReport;
  analysisA: PlateAnalysisResult;
  analysisB: PlateAnalysisResult;
  channelMode: TlcChannelViewMode;
  selectedContainerId: number | null;
  /** Which figure the preview starts on. */
  initialPreview?: 'plate' | 'similarity';
}> = ({ report, analysisA, analysisB, channelMode, selectedContainerId, initialPreview }) => {
  const { toast } = useApp();
  const [nameA, setNameA] = useState('');
  const [nameB, setNameB] = useState('');
  const [linedUp, setLinedUp] = useState(true);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<'plate' | 'similarity'>(initialPreview ?? 'plate');
  const hasLineUp = report.alignment.some((a) => a.applied);

  const data = useMemo(
    () => buildReproFigureData({ report, analysisA, analysisB, channelMode, nameA, nameB }),
    [report, analysisA, analysisB, channelMode, nameA, nameB]
  );
  const overview = useMemo(() => plateOverviewSvg(data, { linedUp }), [data, linedUp]);
  const hasChannels = data.wells.some((w) => Object.keys(w.byChannel).length > 0);
  const similarity = useMemo(() => (hasChannels ? similarityFigureSvg(data, { linedUp }) : null), [data, linedUp, hasChannels]);
  const shown = preview === 'similarity' && similarity ? similarity : overview;
  const wellCid =
    selectedContainerId != null && data.wells.some((w) => w.containerId === selectedContainerId)
      ? selectedContainerId
      : data.wells[0]?.containerId ?? null;
  const wellName = data.wells.find((w) => w.containerId === wellCid)?.well ?? '';
  const stem = sanitizeFileStem(`${data.nameA}_vs_${data.nameB}`);

  const savePng = async (fig: { svg: string; width: number; height: number } | null, name: string) => {
    if (!fig || busy) return;
    setBusy(true);
    try {
      saveBlob(`${name}.png`, await renderSvgMarkupToPngBlob(fig.svg, fig.width, fig.height, 3));
      toast(`Downloaded ${name}.png`);
    } catch (err: any) {
      toast(`PNG download failed: ${err?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };
  const saveSvg = (fig: { svg: string } | null, name: string) => {
    if (!fig) return;
    saveBlob(`${name}.svg`, new Blob([fig.svg], { type: 'image/svg+xml;charset=utf-8' }));
    toast(`Downloaded ${name}.svg`);
  };
  const saveHtml = () => {
    saveBlob(`${stem}_interactive.html`, new Blob([reproInteractiveHtml(data)], { type: 'text/html;charset=utf-8' }));
    toast('Downloaded interactive HTML: opens in any browser, no app needed.');
  };

  const btn: React.CSSProperties = { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12 };
  return (
    <div className="card" style={{ padding: 14, marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <Presentation size={16} />
        <div style={{ fontWeight: 700, fontSize: 14 }}>Figures for Slides</div>
      </div>
      <div style={{ fontSize: 12, color: 'var(--fg2)', marginBottom: 10 }}>
        Clean figures of this comparison for talks and reports: the whole plate at a glance, one well in detail, or an
        interactive page you can send to anyone.
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 10 }}>
        <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
          Plate A name
          <input
            style={{ width: 170, fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--fg)' }}
            value={nameA}
            placeholder={shortPlateName(report.labelA)}
            onChange={(e) => setNameA(e.target.value)}
          />
        </label>
        <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
          Plate B name
          <input
            style={{ width: 170, fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg)', color: 'var(--fg)' }}
            value={nameB}
            placeholder={shortPlateName(report.labelB)}
            onChange={(e) => setNameB(e.target.value)}
          />
        </label>
        {hasLineUp && (
          <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center', cursor: 'pointer' }}>
            <input type="checkbox" checked={linedUp} onChange={(e) => setLinedUp(e.target.checked)} />
            Line up Plate B
          </label>
        )}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <span style={{ fontSize: 12, fontWeight: 600, alignSelf: 'center' }}>Whole plate:</span>
        <button type="button" className="btn sm" style={btn} disabled={busy} onClick={() => savePng(overview, `${stem}_plate`)}>
          <ImageIcon size={13} /> PNG
        </button>
        <button type="button" className="btn sm" style={btn} onClick={() => saveSvg(overview, `${stem}_plate`)}>
          <Download size={13} /> SVG
        </button>
        <span style={{ fontSize: 12, fontWeight: 600, alignSelf: 'center', marginLeft: 10 }}>
          Well {wellName || '—'}:
        </span>
        <button
          type="button"
          className="btn"
          style={btn}
          disabled={busy || wellCid == null}
          onClick={() => savePng(wellCid != null ? wellFigureSvg(data, wellCid, { linedUp }) : null, `${stem}_${wellName}`)}
        >
          <ImageIcon size={13} /> PNG
        </button>
        <button
          type="button"
          className="btn"
          style={btn}
          disabled={wellCid == null}
          onClick={() => saveSvg(wellCid != null ? wellFigureSvg(data, wellCid, { linedUp }) : null, `${stem}_${wellName}`)}
        >
          <Download size={13} /> SVG
        </button>
        <span
          style={{ fontSize: 12, fontWeight: 600, alignSelf: 'center', marginLeft: 10 }}
          title={
            hasChannels
              ? 'Whole-densitogram similarity per light channel: well maps, spread across wells and example wells'
              : 'Needs exports that include lane curves (Export CSV from the TLC Map, made after 17 Dec 2026)'
          }
        >
          Densitogram similarity:
        </span>
        <button type="button" className="btn sm" style={btn} disabled={busy || !similarity} onClick={() => savePng(similarity, `${stem}_densitogram_similarity`)}>
          <ImageIcon size={13} /> PNG
        </button>
        <button type="button" className="btn sm" style={btn} disabled={!similarity} onClick={() => saveSvg(similarity, `${stem}_densitogram_similarity`)}>
          <Download size={13} /> SVG
        </button>
        <button type="button" className="btn sm pri" style={{ ...btn, marginLeft: 10 }} onClick={saveHtml}>
          <FileCode2 size={13} /> Interactive HTML
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
        <div className="seg sm">
          <button type="button" className={preview === 'plate' ? 'on' : ''} onClick={() => setPreview('plate')}>
            Plate overview
          </button>
          <button
            type="button"
            className={preview === 'similarity' ? 'on' : ''}
            disabled={!similarity}
            onClick={() => setPreview('similarity')}
            title={similarity ? undefined : 'Needs exports that include lane curves'}
          >
            Densitogram similarity
          </button>
        </div>
        <span style={{ fontSize: 11, color: 'var(--fg2)' }}>
          {similarity
            ? 'Preview. Pick a different well in the 54-well grid below to change the single-well figure.'
            : 'Densitogram similarity needs exports with lane curves: re-export older plates with Export CSV.'}
        </span>
      </div>
      <div
        style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden', background: '#fff' }}
        // Figure markup is generated by our own code from the loaded plate data (names are escaped).
        dangerouslySetInnerHTML={{
          __html: shown.svg.replace('<svg ', '<svg style="display:block;width:100%;height:auto" '),
        }}
      />
    </div>
  );
};
