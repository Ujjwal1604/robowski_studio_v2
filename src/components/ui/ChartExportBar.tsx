import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  Download,
  FileCode2,
  FileSpreadsheet,
  Image as ImageIcon,
  Sparkles,
  Table2,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import {
  buildInteractiveChartTableText,
  copyInteractiveChartHtml,
  copySvgAsPng,
  copyTextToClipboard,
  downloadInteractiveChartCsv,
  downloadInteractiveChartHtml,
  downloadSvgAsPng,
  downloadSvgFile,
  type InteractiveChartSpec,
} from '../../utils/chartExport';

export interface ChartExportBarProps {
  svgRef: React.RefObject<SVGSVGElement | null>;
  filename: string;
  title: string;
  subtitle?: string;
  interactiveSpec?: InteractiveChartSpec | (() => InteractiveChartSpec | null) | null;
  compact?: boolean;
}

export const ChartExportBar: React.FC<ChartExportBarProps> = ({
  svgRef,
  filename,
  title,
  subtitle,
  interactiveSpec,
  compact = false,
}) => {
  const { toast } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copiedFlag, setCopiedFlag] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const resolveSpec = (): InteractiveChartSpec | null => {
    if (!interactiveSpec) return null;
    return typeof interactiveSpec === 'function' ? interactiveSpec() : interactiveSpec;
  };

  const flashCopied = () => {
    setCopiedFlag(true);
    window.setTimeout(() => setCopiedFlag(false), 1600);
  };

  const handleCopyPng = async () => {
    const svg = svgRef.current;
    if (!svg || busy) return;
    setBusy(true);
    setOpen(false);
    try {
      const res = await copySvgAsPng(svg, filename, { title, subtitle });
      flashCopied();
      if (res.method === 'clipboard') {
        toast(`Copied "${title}" as high-res PNG to clipboard.`);
      } else {
        toast(`Clipboard image blocked by browser — downloaded "${title}" as PNG instead.`);
      }
    } catch (err: any) {
      toast(`Could not copy chart image: ${err?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadPng = async () => {
    const svg = svgRef.current;
    if (!svg || busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await downloadSvgAsPng(svg, filename, { title, subtitle });
      toast(`Downloaded high-res PNG: ${title}`);
    } catch (err: any) {
      toast(`PNG download failed: ${err?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadSvg = () => {
    const svg = svgRef.current;
    if (!svg) return;
    setOpen(false);
    try {
      downloadSvgFile(svg, filename, { title, subtitle });
      toast(`Downloaded vector SVG: ${title}`);
    } catch (err: any) {
      toast(`SVG download failed: ${err?.message || 'unknown error'}`);
    }
  };

  const handleDownloadInteractiveHtml = () => {
    setOpen(false);
    try {
      const spec = resolveSpec();
      downloadInteractiveChartHtml({
        svgEl: svgRef.current,
        spec,
        filenameStem: filename,
        title,
        subtitle,
      });
      toast(`Downloaded interactive HTML curve: ${title}`);
    } catch (err: any) {
      toast(`Interactive HTML export failed: ${err?.message || 'unknown error'}`);
    }
  };

  const handleCopyInteractiveHtml = async () => {
    setOpen(false);
    try {
      const spec = resolveSpec();
      const ok = await copyInteractiveChartHtml({
        svgEl: svgRef.current,
        spec,
        title,
        subtitle,
      });
      if (ok) {
        flashCopied();
        toast(`Copied standalone interactive HTML for "${title}".`);
      } else {
        toast('Could not copy HTML to clipboard.');
      }
    } catch (err: any) {
      toast(`Copy interactive HTML failed: ${err?.message || 'unknown error'}`);
    }
  };

  const handleCopyTsv = async () => {
    setOpen(false);
    const spec = resolveSpec();
    if (!spec) return;
    const tsv = buildInteractiveChartTableText(spec, '\t');
    const ok = await copyTextToClipboard(tsv);
    if (ok) {
      flashCopied();
      toast('Copied curve data (TSV) — paste directly into Excel, Origin, or Prism.');
    } else {
      toast('Could not copy curve data to clipboard.');
    }
  };

  const handleDownloadCsv = () => {
    setOpen(false);
    const spec = resolveSpec();
    if (!spec) return;
    downloadInteractiveChartCsv(spec, filename);
    toast(`Downloaded curve data CSV: ${title}`);
  };

  const hasDataSpec = Boolean(interactiveSpec);

  const menuItemStyle: React.CSSProperties = {
    width: '100%',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    padding: '7px 10px',
    border: 'none',
    background: 'transparent',
    color: 'var(--fg)',
    textAlign: 'left',
    cursor: 'pointer',
    borderRadius: 5,
    fontSize: 12,
    lineHeight: 1.25,
  };

  return (
    <div
      ref={wrapRef}
      style={{
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        flexShrink: 0,
      }}
    >
      <button
        type="button"
        className="btn sm"
        onClick={handleCopyPng}
        disabled={busy}
        title="Copy graph as high-resolution PNG image to clipboard"
        style={{
          height: compact ? 24 : 26,
          padding: compact ? '0 7px' : '0 8px',
          fontSize: 11,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          color: copiedFlag ? 'var(--ok)' : undefined,
        }}
      >
        {copiedFlag ? <Check size={12} /> : <Copy size={12} />}
        <span>{copiedFlag ? 'Copied' : compact ? 'Copy' : 'Copy PNG'}</span>
      </button>

      <button
        type="button"
        className="btn sm"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Download PNG, vector SVG, interactive HTML curve, or raw curve data"
        style={{
          height: compact ? 24 : 26,
          padding: compact ? '0 6px' : '0 7px',
          fontSize: 11,
          display: 'inline-flex',
          alignItems: 'center',
          gap: 3,
        }}
      >
        <Download size={12} />
        {!compact && <span>Export</span>}
        <ChevronDown size={11} />
      </button>

      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            right: 0,
            zIndex: 60,
            width: 248,
            padding: 5,
            borderRadius: 8,
            border: '1px solid var(--line)',
            background: 'var(--panel)',
            boxShadow: '0 8px 24px rgba(15, 23, 42, 0.16)',
            display: 'flex',
            flexDirection: 'column',
            gap: 1,
          }}
        >
          <button
            type="button"
            role="menuitem"
            style={menuItemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            onClick={handleCopyPng}
          >
            <Copy size={13} style={{ marginTop: 2, color: 'var(--acc)', flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600 }}>Copy Image (PNG)</div>
              <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                Paste into PowerPoint, Word, ELN
              </div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            style={menuItemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            onClick={handleDownloadPng}
          >
            <ImageIcon size={13} style={{ marginTop: 2, color: 'var(--fg2)', flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600 }}>Download PNG (3× Hi-Res)</div>
              <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                Crisp retina raster graphic
              </div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            style={menuItemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            onClick={handleDownloadSvg}
          >
            <FileCode2 size={13} style={{ marginTop: 2, color: 'var(--fg2)', flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600 }}>Download Vector SVG</div>
              <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                Editable in Illustrator / BioRender
              </div>
            </div>
          </button>

          <div style={{ height: 1, background: 'var(--line2)', margin: '3px 6px' }} />

          <button
            type="button"
            role="menuitem"
            style={menuItemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            onClick={handleDownloadInteractiveHtml}
          >
            <Sparkles size={13} style={{ marginTop: 2, color: '#0d9488', flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600 }}>Download Interactive Curve (.html)</div>
              <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                Zoom, hover crosshair &amp; trace toggles
              </div>
            </div>
          </button>

          <button
            type="button"
            role="menuitem"
            style={menuItemStyle}
            onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            onClick={handleCopyInteractiveHtml}
          >
            <Code2 size={13} style={{ marginTop: 2, color: 'var(--fg2)', flexShrink: 0 }} />
            <div>
              <div style={{ fontWeight: 600 }}>Copy Interactive HTML</div>
              <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                Self-contained embeddable chart
              </div>
            </div>
          </button>

          {hasDataSpec && (
            <>
              <div style={{ height: 1, background: 'var(--line2)', margin: '3px 6px' }} />
              <button
                type="button"
                role="menuitem"
                style={menuItemStyle}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                onClick={handleCopyTsv}
              >
                <Table2 size={13} style={{ marginTop: 2, color: 'var(--fg2)', flexShrink: 0 }} />
                <div>
                  <div style={{ fontWeight: 600 }}>Copy Curve Data (TSV)</div>
                  <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                    Paste into Excel, Origin, or Prism
                  </div>
                </div>
              </button>

              <button
                type="button"
                role="menuitem"
                style={menuItemStyle}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--soft)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                onClick={handleDownloadCsv}
              >
                <FileSpreadsheet size={13} style={{ marginTop: 2, color: 'var(--fg2)', flexShrink: 0 }} />
                <div>
                  <div style={{ fontWeight: 600 }}>Download Curve CSV</div>
                  <div style={{ fontSize: 10.5, color: 'var(--mut)' }}>
                    XY table of plotted series
                  </div>
                </div>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
