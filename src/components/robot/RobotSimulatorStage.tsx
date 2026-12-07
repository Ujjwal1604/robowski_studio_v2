import React, { useMemo, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Play,
  RotateCcw,
  Square,
  Trash2,
} from 'lucide-react';
import {
  SIM_DECK_LAYOUT,
  formatSimWellName,
  getDeckSlotXY,
  type SimSnapshot,
  type SimSpeed,
} from '../../engine/robotSimulator';
import { surfaceHeightExact } from '../../engine/deckTiming';
import type { RobotPlatePreset } from '../../engine/predictor/backendClient';

interface RobotSimulatorStageProps {
  snapshot: SimSnapshot;
  speed: SimSpeed;
  onChangeSpeed: (s: SimSpeed) => void;
  hasPlannedRun: boolean;
  replayingPlan: boolean;
  replayProgress: { done: number; total: number; label: string } | null;
  onStartPlanReplay: () => void;
  onStopPlanReplay: () => void;
  onResetDeck: () => void;
  onClearLog: () => void;
  onSelectDeckSlot?: (plateId: number, slotId: number) => void;
}

// Map Robowski#2 front-facing physical gantry mm (X: 0 left -> -510 right, Y: 0 back -> -415 front)
const SVG_W = 560;
const SVG_H = 472;
function toSvgX(mmX: number): number {
  return 24 - mmX;
}
function toSvgY(mmY: number): number {
  return 34 - mmY;
}

function isSaneDeckXY(xy: unknown): xy is [number, number] {
  return (
    Array.isArray(xy) &&
    xy.length >= 2 &&
    Number.isFinite(xy[0]) &&
    Number.isFinite(xy[1]) &&
    xy[0] >= -650 &&
    xy[0] <= 60 &&
    xy[1] >= -550 &&
    xy[1] <= 60
  );
}

interface PlateVisualGeom {
  x: number;
  y: number;
  w: number;
  h: number;
  svgPts: Array<[number, number]>;
}

function tipColor(tip: string): string {
  if (tip === '50ul') return '#0ea5e9';
  if (tip === '300ul') return '#f59e0b';
  if (tip === '1000ul') return '#3b82f6';
  return '#64748b';
}

// Physical 3D-printed holder colors from Robowski#2 hood
const HOLDER_PALETTE: Record<number, { border: string; headerBg: string; headerText: string; badge?: string }> = {
  0: { border: '#16a34a', headerBg: '#16a34a22', headerText: '#15803d', badge: '0' }, // Green carrier #0
  1: { border: '#dc2626', headerBg: '#dc262620', headerText: '#b91c1c', badge: '1' }, // Red/green carrier #1
  2: { border: '#dc2626', headerBg: '#dc262620', headerText: '#b91c1c', badge: '2' }, // Red carrier #2
  3: { border: '#2563eb', headerBg: '#2563eb20', headerText: '#1d4ed8' }, // Blue/yellow 8-bottle holder
  4: { border: '#dc2626', headerBg: '#dc262620', headerText: '#b91c1c' }, // Red/green 8-bottle holder
  5: { border: '#475569', headerBg: '#33415524', headerText: '#334155' }, // Black/red 8-bottle holder
  6: { border: '#db2777', headerBg: '#f472b622', headerText: '#be185d' }, // White/pink 2-jar holder
  7: { border: '#d97706', headerBg: '#f59e0b24', headerText: '#b45309' }, // Yellow/red holder
};

export const RobotSimulatorStage: React.FC<RobotSimulatorStageProps> = ({
  snapshot,
  speed,
  onChangeSpeed,
  hasPlannedRun,
  replayingPlan,
  replayProgress,
  onStartPlanReplay,
  onStopPlanReplay,
  onResetDeck,
  onClearLog,
  onSelectDeckSlot,
}) => {
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState<'all' | 'accidents' | 'warnings'>('all');

  const hw = snapshot.hardware;
  const presets = hw.platePresets || [];
  const presetBySlot = useMemo(() => {
    const m = new Map<number, RobotPlatePreset>();
    for (const p of presets) {
      if (!m.has(p.plateSlot)) m.set(p.plateSlot, p);
    }
    return m;
  }, [presets]);

  const activeKey = inspectedKey || snapshot.activeVesselKey || '3:0';
  const activeVessel = snapshot.containers[activeKey] || null;
  const activeSurfaceZ = activeVessel
    ? Math.round(surfaceHeightExact(activeVessel.kind, activeVessel.volumeUl))
    : null;

  const crashCount = useMemo(
    () => snapshot.accidents.filter((a) => a.severity === 'crash').length,
    [snapshot.accidents]
  );
  const hazardCount = useMemo(
    () => snapshot.accidents.filter((a) => a.severity === 'hazard').length,
    [snapshot.accidents]
  );
  const warningCount = useMemo(
    () => snapshot.accidents.filter((a) => a.severity === 'warning').length,
    [snapshot.accidents]
  );

  const headX = toSvgX(hw.currentXY?.[0] ?? 0);
  const headY = toSvgY(hw.currentXY?.[1] ?? 0);
  const calCoords = snapshot.calibratedCoords ?? null;

  // Compute exact 1:1 SVG positions & holder frames matching calibratedCoords / custom presets
  const deckGeom = useMemo(() => {
    const plates: Record<number, PlateVisualGeom> = {};
    let minViewX = 8;
    let minViewY = 10;
    let maxViewX = SVG_W - 8;
    let maxViewY = SVG_H - 10;
    const includeRect = (rx: number, ry: number, rw: number, rh: number) => {
      minViewX = Math.min(minViewX, rx - 8);
      minViewY = Math.min(minViewY, ry - 8);
      maxViewX = Math.max(maxViewX, rx + rw + 8);
      maxViewY = Math.max(maxViewY, ry + rh + 8);
    };

    for (let pid = 0; pid <= 7; pid += 1) {
      const fallbackBox = SIM_DECK_LAYOUT[`plate${pid}`] || SIM_DECK_LAYOUT.plate0;
      const preset = pid <= 2 ? presetBySlot.get(pid) || null : null;
      const calSlots = calCoords?.plates?.[String(pid)]?.slots;
      const total =
        pid <= 2
          ? preset
            ? preset.rows * preset.cols
            : Array.isArray(calSlots) && calSlots.length > 0
            ? calSlots.length
            : 54
          : pid <= 5
          ? Array.isArray(calSlots) && calSlots.length > 0
            ? calSlots.length
            : 8
          : Array.isArray(calSlots) && calSlots.length > 0
          ? calSlots.length
          : 2;

      const rawPts: Array<[number, number]> = Array.from({ length: total }, (_, idx) =>
        getDeckSlotXY(pid, idx, preset, calCoords)
      );
      const hasDynamicGeom =
        (Boolean(preset) || Boolean(Array.isArray(calSlots) && calSlots.length > 0)) &&
        rawPts.length > 0 &&
        rawPts.every(isSaneDeckXY);

      if (hasDynamicGeom) {
        const svgPts: Array<[number, number]> = rawPts.map(([mx, my]) => [toSvgX(mx), toSvgY(my)]);
        let minSx = Infinity;
        let maxSx = -Infinity;
        let minSy = Infinity;
        let maxSy = -Infinity;
        for (const [sx, sy] of svgPts) {
          if (sx < minSx) minSx = sx;
          if (sx > maxSx) maxSx = sx;
          if (sy < minSy) minSy = sy;
          if (sy > maxSy) maxSy = sy;
        }
        const padX = pid >= 6 ? 24 : pid >= 3 ? 14 : 9;
        const padTop = pid >= 6 ? 36 : pid >= 3 ? 28 : 21;
        const padBottom = pid >= 6 ? 22 : pid >= 3 ? 14 : 8;
        const x = minSx - padX;
        const y = minSy - padTop;
        const w = Math.max(pid >= 6 ? 78 : 64, maxSx - minSx + padX * 2);
        const h = Math.max(46, maxSy - minSy + padTop + padBottom);
        plates[pid] = { x, y, w, h, svgPts };
        includeRect(x, y, w, h);
      } else {
        const x = toSvgX(fallbackBox.x + fallbackBox.w);
        const y = toSvgY(fallbackBox.y + fallbackBox.h);
        const svgPts: Array<[number, number]> = rawPts.map(([mx, my]) => [toSvgX(mx), toSvgY(my)]);
        plates[pid] = { x, y, w: fallbackBox.w, h: fallbackBox.h, svgPts };
        includeRect(x, y, fallbackBox.w, fallbackBox.h);
      }
    }

    const trashBox = SIM_DECK_LAYOUT.trash;
    const trashCal = calCoords?.trash;
    const trash = isSaneDeckXY(trashCal)
      ? {
          w: 72,
          h: 60,
          x: toSvgX(trashCal[0]) - 36,
          y: toSvgY(trashCal[1]) - 32,
          cx: toSvgX(trashCal[0]),
          cy: toSvgY(trashCal[1]),
        }
      : {
          w: trashBox.w,
          h: trashBox.h,
          x: toSvgX(trashBox.x + trashBox.w),
          y: toSvgY(trashBox.y + trashBox.h),
          cx: toSvgX(trashBox.x + trashBox.w / 2),
          cy: toSvgY(trashBox.y + trashBox.h / 2),
        };

    // Keep Tip Trash clear of any calibrated plate directly below it (e.g. plate5)
    for (let pid = 0; pid <= 7; pid += 1) {
      const p = plates[pid];
      if (!p) continue;
      const overlapsX = !(trash.x + trash.w < p.x - 2 || trash.x > p.x + p.w + 2);
      if (overlapsX && p.y > trash.cy && trash.y + trash.h > p.y - 6) {
        trash.h = Math.max(42, p.y - 6 - trash.y);
      }
    }

    const balBox = SIM_DECK_LAYOUT.balance;
    const balCal = calCoords?.balance;
    const hasCalBalance = isSaneDeckXY(balCal);

    // If Balance has calibrated XY, resolve it before bed so trash can trim if tightly adjacent
    const calBalance = hasCalBalance
      ? (() => {
          const panCx = toSvgX(balCal[0]);
          const panCy = toSvgY(balCal[1]);
          const panR = 12;
          let left = panCx - 33;
          let right = panCx + 33;
          let top = panCy - 35;
          let bottom = panCy + 26;

          const overlapsTrashY = !(bottom < trash.y - 2 || top > trash.y + trash.h + 2);
          if (overlapsTrashY && left < trash.x + trash.w + 6) {
            const desiredLeft = Math.min(panCx - panR - 5, trash.x + trash.w + 6);
            left = Math.max(left, desiredLeft);
            if (trash.x + trash.w + 6 > left) {
              const maxTrashRight = Math.max(trash.cx + 18, left - 6);
              trash.w = Math.max(46, maxTrashRight - trash.x);
            }
          }

          for (let pid = 0; pid <= 7; pid += 1) {
            const p = plates[pid];
            if (!p) continue;
            const overlapsX = !(right < p.x - 2 || left > p.x + p.w + 2);
            const overlapsY = !(bottom < p.y - 2 || top > p.y + p.h + 2);
            if (overlapsX && overlapsY) {
              if (p.y > panCy) {
                bottom = Math.min(bottom, Math.max(panCy + panR + 4, p.y - 6));
              } else if (p.y + p.h < panCy) {
                top = Math.max(top, Math.min(panCy - panR - 14, p.y + p.h + 6));
              } else if (p.x + p.w < panCx) {
                left = Math.max(left, Math.min(panCx - panR - 5, p.x + p.w + 6));
              }
            }
          }

          return {
            w: Math.max(46, right - left),
            h: Math.max(48, bottom - top),
            x: left,
            y: top,
            panCx,
            panCy,
            panR,
          };
        })()
      : null;

    includeRect(trash.x, trash.y, trash.w, trash.h);

    // Compute dynamic black anodized breadboard bed bounding all 8 plates + Tip Trash
    // Keep a clean gap below the 3 red tip rack towers (bottom at SVG y=136)
    let bedMinX = Infinity;
    let bedMinY = Infinity;
    let bedMaxX = -Infinity;
    let bedMaxY = -Infinity;
    for (let pid = 0; pid <= 7; pid += 1) {
      const p = plates[pid];
      if (!p) continue;
      bedMinX = Math.min(bedMinX, p.x);
      bedMinY = Math.min(bedMinY, p.y);
      bedMaxX = Math.max(bedMaxX, p.x + p.w);
      bedMaxY = Math.max(bedMaxY, p.y + p.h);
    }
    bedMinX = Math.min(bedMinX, trash.x);
    bedMinY = Math.min(bedMinY, trash.y);
    bedMaxX = Math.max(bedMaxX, trash.x + trash.w);
    bedMaxY = Math.max(bedMaxY, trash.y + trash.h);
    const bedTop = bedMinY >= 141 ? Math.max(141, Math.floor(bedMinY - 6)) : Math.floor(bedMinY - 6);
    const bedBottom = Math.ceil(bedMaxY + 8);
    const bed = {
      x: Math.floor(bedMinX - 8),
      y: bedTop,
      w: Math.ceil(bedMaxX - bedMinX + 16),
      h: Math.max(60, bedBottom - bedTop),
    };
    includeRect(bed.x, bed.y, bed.w, bed.h);

    const ndBox = SIM_DECK_LAYOUT.nanodrop;
    const ndCal = calCoords?.nanodrop;
    const hasCalNanoDrop = isSaneDeckXY(ndCal);
    const nanodrop = hasCalNanoDrop
      ? (() => {
          const nw = 78;
          const nh = 104;
          const pedCx = toSvgX(ndCal[0]);
          const pedCy = toSvgY(ndCal[1]);
          return {
            w: nw,
            h: nh,
            x: pedCx - nw / 2,
            y: pedCy - 60,
            pedCx,
            pedCy,
          };
        })()
      : (() => {
          const nx = Math.max(toSvgX(ndBox.x + ndBox.w), bed.x + bed.w + 14);
          const ny = toSvgY(ndBox.y + ndBox.h);
          return {
            w: ndBox.w,
            h: ndBox.h,
            x: nx,
            y: ny,
            pedCx: nx + ndBox.w / 2,
            pedCy: ny + 74,
          };
        })();
    includeRect(nanodrop.x, nanodrop.y, nanodrop.w, nanodrop.h);

    // When Balance has no calibrated coordinate, park it cleanly in the right-side instrument column
    // outside the black breadboard bed (aligned with NanoDrop) so it never overlaps Tip Trash or plate5
    const balance =
      calBalance ||
      (() => {
        const bw = hasCalNanoDrop ? nanodrop.w : balBox.w;
        const bh = hasCalNanoDrop ? 100 : balBox.h;
        const minRightOfBed = bed.x + bed.w + 14;
        const bx =
          nanodrop.x >= minRightOfBed - 4
            ? nanodrop.x
            : Math.max(toSvgX(balBox.x + balBox.w), minRightOfBed);
        const preferredY = Math.max(bed.y, toSvgY(balBox.y + balBox.h));
        const by =
          nanodrop.y > preferredY + bh + 12
            ? preferredY
            : Math.max(bed.y, nanodrop.y - bh - 12);
        return {
          w: bw,
          h: bh,
          x: bx,
          y: by,
          panCx: bx + bw / 2,
          panCy: by + bh / 2 + 3,
          panR: hasCalNanoDrop ? 14 : 17,
        };
      })();
    includeRect(balance.x, balance.y, balance.w, balance.h);

    includeRect(headX - 12, headY - 12, 24, 24);

    // Ensure stainless optical table, gantry rails & front guide bar wrap the entire dynamic deck tightly
    const tableW = Math.max(SVG_W, Math.ceil(maxViewX + 10));
    const tableH = Math.max(SVG_H, Math.ceil(maxViewY + 18));
    const viewMinX = Math.min(6, Math.floor(minViewX));
    const viewMinY = Math.min(8, Math.floor(minViewY));

    return {
      plates,
      bed,
      trash,
      balance,
      nanodrop,
      hasCalBalance,
      hasCalNanoDrop,
      tableW,
      tableH,
      viewBox: `${viewMinX} ${viewMinY} ${tableW - viewMinX} ${tableH - viewMinY}`,
    };
  }, [calCoords, presetBySlot, headX, headY]);

  // Z-axis cross-section mapping: Z=500 -> y=20, Z=2250 -> y=220
  const zToBarY = (z: number) => {
    const clamped = Math.max(500, Math.min(2250, z));
    return 20 + ((clamped - 500) / (2250 - 500)) * 200;
  };
  const currentZ = hw.currentZ ?? 880;
  const tipBottomY = zToBarY(currentZ);
  const traverseY = zToBarY(880);
  const vesselFloorY = zToBarY(activeVessel?.bottomZ ?? 2180);
  const liquidTopY =
    activeVessel && activeVessel.volumeUl > 0 && activeSurfaceZ != null
      ? Math.max(zToBarY(1050), Math.min(vesselFloorY, zToBarY(activeSurfaceZ)))
      : vesselFloorY;

  const trailPoints = snapshot.trail
    .map((pt) => `${toSvgX(pt.xy[0]).toFixed(1)},${toSvgY(pt.xy[1]).toFixed(1)}`)
    .join(' ');

  const visibleLogItems = useMemo(() => {
    if (logFilter === 'accidents') {
      return snapshot.accidents
        .filter((a) => a.severity === 'crash' || a.severity === 'hazard')
        .map((a) => ({
          id: a.id,
          ts: a.ts,
          severity: a.severity,
          title: a.title,
          detail: a.detail,
        }));
    }
    if (logFilter === 'warnings') {
      return snapshot.accidents.map((a) => ({
        id: a.id,
        ts: a.ts,
        severity: a.severity,
        title: a.title,
        detail: a.detail,
      }));
    }
    return snapshot.log.map((l) => ({
      id: l.id,
      ts: l.ts,
      severity: l.level === 'crash' ? 'crash' : l.level === 'warning' ? 'warning' : 'info',
      title: l.command.replace(/_/g, ' '),
      detail: l.message,
    }));
  }, [logFilter, snapshot.accidents, snapshot.log]);

  const handleVesselClick = (plateId: number, slotId: number) => {
    setInspectedKey(`${plateId}:${slotId}`);
    if (onSelectDeckSlot) onSelectDeckSlot(plateId, slotId);
  };

  return (
    <div
      className="card"
      style={{
        marginBottom: '20px',
        border: '1px solid color-mix(in srgb, var(--acc) 45%, var(--line))',
      }}
    >
      {/* Header & Controls */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          gap: '12px',
          flexWrap: 'wrap',
          paddingBottom: '12px',
          borderBottom: '1px solid var(--line)',
          marginBottom: '14px',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '16px', fontWeight: 700 }}>
            Virtual Robot Simulator (1-to-1 Deck &amp; Safety Check)
          </h2>
          <div
            className="mono"
            style={{
              marginTop: '4px',
              fontSize: '12px',
              color: 'var(--mut)',
              display: 'flex',
              flexWrap: 'wrap',
              gap: '6px',
            }}
          >
            <span>X {(hw.currentXY?.[0] ?? 0).toFixed(1)} mm</span>
            <span aria-hidden="true">·</span>
            <span>Y {(hw.currentXY?.[1] ?? 0).toFixed(1)} mm</span>
            <span aria-hidden="true">·</span>
            <span>Z {currentZ}</span>
            <span aria-hidden="true">·</span>
            <span>Tip {hw.currentTip ? hw.currentTip.replace('ul', ' µL') : 'None'}</span>
            <span aria-hidden="true">·</span>
            <span style={{ color: hw.homed ? 'var(--ok)' : 'var(--warn)', fontWeight: 600 }}>
              {hw.homed ? 'Homed' : hw.connected ? 'Not homed' : 'Disconnected'}
            </span>
            {snapshot.calibratedSyncActive && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  style={{ color: 'var(--ok)', fontWeight: 600 }}
                  title={`Using real calibrated coordinates (${snapshot.calibratedSyncSource || 'cached'}) from ${snapshot.calibratedSyncRobot || 'Robot PC'}`}
                >
                  Calibrated 1:1 ({snapshot.calibratedSyncSource === 'live' ? 'live' : 'synced'})
                </span>
              </>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          {/* Speed Selector */}
          <div
            role="group"
            aria-label="Simulation speed"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              padding: '2px',
              borderRadius: '6px',
              background: 'var(--soft)',
              border: '1px solid var(--line)',
              flexWrap: 'wrap',
            }}
          >
            {(
              [
                { v: 0.25 as SimSpeed, label: '0.25×', title: 'Quarter-speed gantry motion (very slow)' },
                { v: 0.5 as SimSpeed, label: '0.5×', title: 'Half-speed gantry motion (slow)' },
                { v: 1 as SimSpeed, label: '1×', title: 'Real-time physical gantry speed' },
                { v: 5 as SimSpeed, label: '5×', title: '5× fast gantry motion' },
                { v: 20 as SimSpeed, label: '20×', title: '20× turbo gantry motion' },
                { v: 0 as SimSpeed, label: 'Instant', title: 'Instant (skip gantry travel animation)' },
              ]
            ).map((opt) => (
              <button
                key={opt.v}
                type="button"
                title={opt.title}
                onClick={() => onChangeSpeed(opt.v)}
                style={{
                  border: 'none',
                  borderRadius: '4px',
                  padding: '4px 8px',
                  fontSize: '11.5px',
                  fontWeight: speed === opt.v ? 700 : 500,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  background: speed === opt.v ? 'var(--panel)' : 'transparent',
                  color: speed === opt.v ? 'var(--fg)' : 'var(--mut)',
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {hasPlannedRun &&
            (!replayingPlan ? (
              <button
                type="button"
                className="btn sm pri"
                onClick={onStartPlanReplay}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                title="Replay every solvent and stock addition from your currently planned reaction on the virtual deck"
              >
                <Play size={13} />
                <span>Simulate Planned Run</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn sm"
                onClick={onStopPlanReplay}
                style={{
                  background: 'var(--bad)',
                  color: '#ffffff',
                  borderColor: 'var(--bad)',
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                }}
              >
                <Square size={12} />
                <span>Stop Replay</span>
              </button>
            ))}

          <button
            type="button"
            className="btn sm"
            onClick={onResetDeck}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
          >
            <RotateCcw size={12} />
            <span>Reset Deck</span>
          </button>
        </div>
      </div>

      {/* Live Replay Progress Line */}
      {replayProgress && (
        <div
          style={{
            marginBottom: '12px',
            padding: '8px 12px',
            borderRadius: '6px',
            background: 'var(--soft)',
            border: '1px solid var(--line)',
            fontSize: '12px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
          }}
        >
          <span>{replayProgress.label}</span>
          <span className="mono" style={{ fontWeight: 700 }}>
            {replayProgress.done} / {replayProgress.total} steps
          </span>
        </div>
      )}

      {/* Dual Visual Stage: Full-Width Top-Down 1-to-1 Breadboard + Side Z-Axis Cross-Section */}
      <div className="robot-sim-visual-grid">
        {/* Left: Top-Down 1-to-1 Robowski Breadboard */}
        <div style={{ minWidth: 0 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'baseline',
              marginBottom: '6px',
              fontSize: '12px',
              color: 'var(--mut)',
            }}
          >
            <strong style={{ color: 'var(--fg)', fontSize: '12.5px' }}>
              Top-Down Breadboard Map ({snapshot.hood === 'left' ? 'Roboski#1' : 'Robowski#2'})
            </strong>
            <span>Click any bottle, jar, or vial to inspect volume &amp; Z</span>
          </div>

          <div
            style={{
              borderRadius: '8px',
              border: '1px solid var(--line)',
              background: 'var(--bg)',
              padding: '6px',
              overflow: 'hidden',
            }}
          >
            <svg
              viewBox={deckGeom.viewBox}
              style={{ width: '100%', height: 'auto', display: 'block' }}
              role="img"
              aria-label="Top-down Robowski#2 breadboard simulation canvas matching physical hood layout"
            >
              {/* Stainless optical table surface (TMC CleanTop) — dynamically sizes to fit calibrated instruments */}
              <rect
                x="10"
                y="14"
                width={deckGeom.tableW - 20}
                height={deckGeom.tableH - 24}
                rx="8"
                fill="var(--bg)"
                stroke="var(--line)"
                strokeWidth="1"
              />

              {/* Subtle 50 mm breadboard grid */}
              {Array.from(
                { length: Math.max(11, Math.floor((deckGeom.tableW - 36) / 50) + 1) },
                (_, i) => -i * 50
              ).map((gx) => (
                <line
                  key={`gx_${gx}`}
                  x1={toSvgX(gx)}
                  y1={24}
                  x2={toSvgX(gx)}
                  y2={deckGeom.tableH - 22}
                  stroke="var(--line)"
                  strokeWidth="0.5"
                  opacity="0.35"
                />
              ))}
              {Array.from(
                { length: Math.max(9, Math.floor((deckGeom.tableH - 50) / 50) + 1) },
                (_, i) => -i * 50
              ).map((gy) => (
                <line
                  key={`gy_${gy}`}
                  x1={16}
                  y1={toSvgY(gy)}
                  x2={deckGeom.tableW - 16}
                  y2={toSvgY(gy)}
                  stroke="var(--line)"
                  strokeWidth="0.5"
                  opacity="0.35"
                />
              ))}

              {/* Back X-axis aluminum gantry rail + left stepper motor */}
              <rect x="18" y="21" width={deckGeom.tableW - 36} height="9" rx="2" fill="var(--soft)" stroke="var(--line)" strokeWidth="0.9" />
              <rect x="14" y="18" width="16" height="15" rx="2" fill="#334155" opacity="0.85" />
              <text x={deckGeom.tableW - 20} y="18" textAnchor="end" fontSize="8.5" fontFamily="monospace" fill="var(--mut)">
                BACK GANTRY RAIL (Y=0)
              </text>

              {/* Front guide bar */}
              <rect x="18" y={deckGeom.tableH - 26} width={deckGeom.tableW - 36} height="5" rx="2" fill="var(--soft)" stroke="var(--line)" strokeWidth="0.8" />
              <text x={deckGeom.tableW / 2} y={deckGeom.tableH - 8} textAnchor="middle" fontSize="8.5" fontFamily="monospace" fill="var(--mut)">
                FRONT OF HOOD (TMC CleanTop)
              </text>

              {/* Home marker (0, 0) at back-left */}
              <g transform={`translate(${toSvgX(0)}, ${toSvgY(0)})`}>
                <circle r="4" fill="none" stroke="var(--acc)" strokeWidth="1.2" />
                <text x="7" y="9" textAnchor="start" fontSize="8.5" fontFamily="monospace" fill="var(--mut)">
                  Home (0,0)
                </text>
              </g>

              {/* Back Row: 3 Red Tip Rack Towers (left -> right: 1000 µL, 300 µL, 50 µL) */}
              {(['1000ul', '300ul', '50ul'] as const).map((tt) => {
                const box = SIM_DECK_LAYOUT[`rack_${tt}`];
                const rack = snapshot.tipRacks.find((r) => r.tipType === tt);
                const rem = rack?.remaining ?? 96;
                const pct = Math.max(0, Math.min(1, rem / 96));
                const x = toSvgX(box.x + box.w);
                const y = toSvgY(box.y + box.h);
                const shortBadge = tt.toUpperCase();
                return (
                  <g key={tt}>
                    <rect
                      x={x}
                      y={y}
                      width={box.w}
                      height={box.h}
                      rx="5"
                      fill="var(--soft)"
                      stroke={rem === 0 ? 'var(--bad)' : '#dc2626'}
                      strokeWidth={rem === 0 ? '1.8' : '1.2'}
                    />
                    {/* Red tower header strip with yellow tip label (matches photo) */}
                    <rect
                      x={x + 1}
                      y={y + 1}
                      width={box.w - 2}
                      height="16"
                      rx="4"
                      fill="#dc2626"
                      opacity="0.16"
                    />
                    <rect
                      x={x + 5}
                      y={y + 3}
                      width="40"
                      height="12"
                      rx="2"
                      fill="#facc15"
                      opacity="0.92"
                    />
                    <text
                      x={x + 25}
                      y={y + 12}
                      textAnchor="middle"
                      fontSize="8.5"
                      fontWeight="800"
                      fontFamily="monospace"
                      fill="#1e293b"
                    >
                      {shortBadge}
                    </text>
                    <text
                      x={x + box.w - 6}
                      y={y + 12.5}
                      textAnchor="end"
                      fontSize="9.5"
                      fontWeight="700"
                      fontFamily="monospace"
                      fill={rem <= 10 ? 'var(--bad)' : 'var(--fg)'}
                    >
                      {rem}/96
                    </text>
                    {/* Remaining tip bar */}
                    <rect
                      x={x + 7}
                      y={y + 22}
                      width={box.w - 14}
                      height="7"
                      rx="2.5"
                      fill="var(--panel)"
                      stroke="var(--line)"
                      strokeWidth="0.6"
                    />
                    <rect
                      x={x + 7}
                      y={y + 22}
                      width={Math.max(0, (box.w - 14) * pct)}
                      height="7"
                      rx="2.5"
                      fill={rem <= 10 ? 'var(--bad)' : tipColor(tt)}
                      opacity="0.9"
                    />
                    {/* Tip grid dots */}
                    {Array.from({ length: 24 }, (_, idx) => {
                      const col = idx % 8;
                      const row = Math.floor(idx / 8);
                      const filled = idx < Math.round(pct * 24);
                      return (
                        <circle
                          key={idx}
                          cx={x + 13 + col * 12.2}
                          cy={y + 38 + row * 10}
                          r="2.2"
                          fill={filled ? tipColor(tt) : 'var(--line)'}
                          opacity={filled ? 0.8 : 0.35}
                        />
                      );
                    })}
                  </g>
                );
              })}

              {/* Black Anodized Slotted Breadboard Bed — dynamically wraps all 8 plates + Tip Trash */}
              <rect
                x={deckGeom.bed.x}
                y={deckGeom.bed.y}
                width={deckGeom.bed.w}
                height={deckGeom.bed.h}
                rx="6"
                fill="#0f172a"
                fillOpacity="0.11"
                stroke="#334155"
                strokeWidth="1.2"
                strokeOpacity="0.45"
              />
              {/* Subtle horizontal rail slots matching the black anodized deck */}
              {Array.from(
                { length: Math.max(4, Math.floor((deckGeom.bed.h - 24) / 30)) },
                (_, i) => deckGeom.bed.y + 22 + i * 30
              ).map((sy) => (
                <line
                  key={`slot_${sy}`}
                  x1={deckGeom.bed.x + 5}
                  y1={sy}
                  x2={deckGeom.bed.x + deckGeom.bed.w - 5}
                  y2={sy}
                  stroke="#334155"
                  strokeWidth="1"
                  opacity="0.12"
                />
              ))}

              {/* Tip Trash (Black box in Row 3 Col 3, right in front of 50 µL tips) */}
              {(() => {
                const { x, y, w, h } = deckGeom.trash;
                return (
                  <g>
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="5"
                      fill="#1e293b"
                      fillOpacity="0.88"
                      stroke="#475569"
                      strokeWidth="1.2"
                    />
                    <rect
                      x={x + 8}
                      y={y + 20}
                      width={w - 16}
                      height={h - 28}
                      rx="3"
                      fill="#0f172a"
                      stroke="#334155"
                      strokeWidth="0.9"
                    />
                    <text x={x + 7} y={y + 13.5} fontSize="9.2" fontWeight="700" fill="#e2e8f0">
                      Tip Trash
                    </text>
                    <text
                      x={x + w / 2}
                      y={y + h / 2 + 8}
                      textAnchor="middle"
                      fontSize="7.8"
                      fontFamily="monospace"
                      fill="#94a3b8"
                    >
                      DROP CHUTE
                    </text>
                  </g>
                );
              })()}

              {/* Right-Side Instruments: Analytical Balance & NanoDrop 2000c */}
              {(() => {
                const { x: bx, y: by, w: bw, h: bh, panCx, panCy, panR } = deckGeom.balance;
                const { x: nx, y: ny, w: nw, h: nh, pedCx, pedCy } = deckGeom.nanodrop;
                return (
                  <g>
                    {/* Analytical Balance (glass draft shield) */}
                    {(() => {
                      const showDraftLabel = by + bh - (panCy + panR) >= 12;
                      return (
                        <g>
                          <title>
                            {deckGeom.hasCalBalance && calCoords?.balance
                              ? `Analytical Balance · Calibrated (${calCoords.balance[0].toFixed(1)}, ${calCoords.balance[1].toFixed(1)} mm)`
                              : 'Analytical Balance · Estimated position (connect Robot PC with updated agent to sync balance_location)'}
                          </title>
                          <rect
                            x={bx}
                            y={by}
                            width={bw}
                            height={bh}
                            rx="6"
                            fill="var(--soft)"
                            stroke="var(--line)"
                            strokeWidth="1.2"
                          />
                          <rect
                            x={bx + 5}
                            y={by + 16}
                            width={Math.max(12, bw - 10)}
                            height={Math.max(12, bh - (showDraftLabel ? 27 : 20))}
                            rx="4"
                            fill="#e0f2fe"
                            fillOpacity="0.22"
                            stroke="#94a3b8"
                            strokeWidth="1"
                            strokeDasharray="3 2"
                          />
                          <circle
                            cx={panCx}
                            cy={panCy}
                            r={panR}
                            fill="var(--panel)"
                            stroke="var(--line)"
                            strokeWidth="1.2"
                          />
                          <circle
                            cx={panCx}
                            cy={panCy}
                            r={Math.max(5, panR - 4.5)}
                            fill="none"
                            stroke="var(--mut)"
                            strokeWidth="0.7"
                          />
                          <text x={bx + bw / 2} y={by + 12} textAnchor="middle" fontSize="9.2" fontWeight="700" fill="var(--fg2)">
                            Balance
                          </text>
                          {showDraftLabel && (
                            <text x={bx + bw / 2} y={by + bh - 3} textAnchor="middle" fontSize="7" fontFamily="monospace" fill="var(--mut)">
                              DRAFT SHIELD
                            </text>
                          )}
                        </g>
                      );
                    })()}

                    {/* NanoDrop 2000c (white instrument + pedestal + pneumatic arm) */}
                    <g>
                      <title>
                        {deckGeom.hasCalNanoDrop && calCoords?.nanodrop
                          ? `NanoDrop 2000c · Calibrated pedestal (${calCoords.nanodrop[0].toFixed(1)}, ${calCoords.nanodrop[1].toFixed(1)} mm)`
                          : 'NanoDrop 2000c · Default position'}
                      </title>
                      <rect
                        x={nx}
                        y={ny}
                        width={nw}
                        height={nh}
                        rx="7"
                        fill="var(--panel)"
                        stroke="var(--line)"
                        strokeWidth="1.3"
                      />
                      <rect
                        x={nx + 7}
                        y={ny + 18}
                        width={nw - 14}
                        height="24"
                        rx="4"
                        fill="var(--soft)"
                        stroke="var(--line)"
                        strokeWidth="0.9"
                      />
                      <circle
                        cx={pedCx}
                        cy={pedCy}
                        r="11"
                        fill="var(--soft)"
                        stroke="#38bdf8"
                        strokeWidth="1.4"
                      />
                      <circle cx={pedCx} cy={pedCy} r="3.2" fill="#0ea5e9" />
                      <text x={nx + nw / 2} y={ny + 12.5} textAnchor="middle" fontSize="9.2" fontWeight="700" fill="var(--fg)">
                        NanoDrop
                      </text>
                      <text x={nx + nw / 2} y={ny + 33} textAnchor="middle" fontSize="7.4" fontFamily="monospace" fill="var(--mut)">
                        ARM LID
                      </text>
                      <text x={nx + nw / 2} y={pedCy + 22} textAnchor="middle" fontSize="7.4" fontFamily="monospace" fill="var(--mut)">
                        PEDESTAL
                      </text>
                      <text x={nx + nw / 2} y={ny + nh - 5} textAnchor="middle" fontSize="7.2" fontFamily="monospace" fill="#0284c7">
                        2000c · UV-Vis
                      </text>
                    </g>
                  </g>
                );
              })()}

              {/* Solvent Jars: Plate 6 (white/pink) & Plate 7 (yellow/red) */}
              {[6, 7].map((pid) => {
                const g = deckGeom.plates[pid];
                const pal = HOLDER_PALETTE[pid];
                const { x, y, w, h, svgPts } = g;
                return (
                  <g key={pid}>
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="5"
                      fill="var(--panel)"
                      stroke={pal.border}
                      strokeWidth="1.4"
                    />
                    <rect
                      x={x + 1}
                      y={y + 1}
                      width={w - 2}
                      height="16"
                      rx="4"
                      fill={pal.headerBg}
                    />
                    <text x={x + 6} y={y + 12.5} fontSize="9.5" fontWeight="700" fill={pal.headerText}>
                      plate{pid} · Jars
                    </text>
                    {svgPts.map(([cx, cy], slot) => {
                      const c = snapshot.containers[`${pid}:${slot}`];
                      const vol = c?.volumeUl ?? 0;
                      const pct = c ? Math.min(1, vol / c.capacityUl) : 0;
                      const isSel = activeKey === `${pid}:${slot}`;
                      return (
                        <g
                          key={slot}
                          style={{ cursor: 'pointer' }}
                          onClick={() => handleVesselClick(pid, slot)}
                        >
                          <circle
                            cx={cx}
                            cy={cy}
                            r="18"
                            fill="var(--bg)"
                            stroke={isSel ? 'var(--acc)' : 'var(--line)'}
                            strokeWidth={isSel ? '2' : '1.1'}
                          />
                          {pct > 0 && (
                            <circle
                              cx={cx}
                              cy={cy}
                              r={Math.max(4, 16 * Math.sqrt(pct))}
                              fill="#0ea5e9"
                              opacity="0.38"
                            />
                          )}
                          <text
                            x={cx}
                            y={cy + 3.2}
                            textAnchor="middle"
                            fontSize="9"
                            fontFamily="monospace"
                            fontWeight="600"
                            fill="var(--fg)"
                          >
                            {vol > 0 ? `${(vol / 1000).toFixed(0)}mL` : `J${slot}`}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* Stock Bottles: Plate 3 (blue/yellow), Plate 4 (red/green), Plate 5 (black/red) */}
              {[3, 4, 5].map((pid) => {
                const g = deckGeom.plates[pid];
                const pal = HOLDER_PALETTE[pid];
                const { x, y, w, h, svgPts } = g;
                return (
                  <g key={pid}>
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="5"
                      fill="var(--panel)"
                      stroke={pal.border}
                      strokeWidth="1.4"
                    />
                    <rect
                      x={x + 1}
                      y={y + 1}
                      width={w - 2}
                      height="16"
                      rx="4"
                      fill={pal.headerBg}
                    />
                    <text x={x + 6} y={y + 12.5} fontSize="9.5" fontWeight="700" fill={pal.headerText}>
                      plate{pid} · Bottles
                    </text>
                    {svgPts.map(([cx, cy], slot) => {
                      const c = snapshot.containers[`${pid}:${slot}`];
                      const vol = c?.volumeUl ?? 0;
                      const pct = c ? Math.min(1, vol / Math.max(1, c.initialVolumeUl || 20000)) : 0;
                      const isSel = activeKey === `${pid}:${slot}`;
                      const isLow = c && vol > 0 && vol <= c.deadVolumeUl;
                      return (
                        <g
                          key={slot}
                          style={{ cursor: 'pointer' }}
                          onClick={() => handleVesselClick(pid, slot)}
                        >
                          <circle
                            cx={cx}
                            cy={cy}
                            r="10.2"
                            fill="var(--bg)"
                            stroke={isSel ? 'var(--acc)' : isLow ? 'var(--bad)' : 'var(--line)'}
                            strokeWidth={isSel ? '1.9' : '1'}
                          />
                          {vol > 0 && (
                            <circle
                              cx={cx}
                              cy={cy}
                              r={Math.max(3, 8.8 * Math.sqrt(Math.max(0.1, pct)))}
                              fill={isLow ? 'var(--bad)' : '#3b82f6'}
                              opacity="0.42"
                            />
                          )}
                          <text
                            x={cx}
                            y={cy + 3.2}
                            textAnchor="middle"
                            fontSize="8.5"
                            fontFamily="monospace"
                            fontWeight="600"
                            fill="var(--fg)"
                          >
                            {slot}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                );
              })}

              {/* Reaction / Custom Plates: Plate 0 (green #0), Plate 1 (red #1), Plate 2 (red #2) */}
              {[0, 1, 2].map((pid) => {
                const g = deckGeom.plates[pid];
                const pal = HOLDER_PALETTE[pid];
                const preset = presetBySlot.get(pid) || null;
                const rows = preset ? preset.rows : 6;
                const cols = preset ? preset.cols : 9;
                const total = g.svgPts.length;
                const { x, y, w, h, svgPts } = g;
                const rWell = total >= 96 ? 2.2 : 3.4;

                return (
                  <g key={pid}>
                    <rect
                      x={x}
                      y={y}
                      width={w}
                      height={h}
                      rx="5"
                      fill="var(--panel)"
                      stroke={pal.border}
                      strokeWidth="1.5"
                    />
                    <rect
                      x={x + 1}
                      y={y + 1}
                      width={w - 2}
                      height="15"
                      rx="4"
                      fill={pal.headerBg}
                    />
                    {/* Yellow plate number sticker (0, 1, 2) matching physical holders */}
                    {pal.badge && (
                      <>
                        <rect x={x + 4} y={y + 2.5} width="12" height="11.5" rx="2" fill="#facc15" />
                        <text
                          x={x + 10}
                          y={y + 11.5}
                          textAnchor="middle"
                          fontSize="8.5"
                          fontWeight="800"
                          fontFamily="monospace"
                          fill="#1e293b"
                        >
                          {pal.badge}
                        </text>
                      </>
                    )}
                    <text x={x + 20} y={y + 12} fontSize="9.3" fontWeight="700" fill={pal.headerText}>
                      plate{pid} · {preset ? `${rows}×${cols}` : `${total} vials`}
                    </text>
                    {svgPts.map(([wx, wy], idx) => {
                      const c = snapshot.containers[`${pid}:${idx}`];
                      const vol = c?.volumeUl ?? 0;
                      const overflow = c ? vol > c.capacityUl : false;
                      const isSel = activeKey === `${pid}:${idx}`;
                      const isA1 = idx === 0;
                      return (
                        <circle
                          key={idx}
                          cx={wx}
                          cy={wy}
                          r={rWell}
                          style={{ cursor: 'pointer' }}
                          onClick={() => handleVesselClick(pid, idx)}
                          fill={
                            overflow
                              ? 'var(--bad)'
                              : vol > 0
                              ? '#10b981'
                              : 'var(--bg)'
                          }
                          fillOpacity={vol > 0 ? Math.min(0.95, 0.35 + (vol / Math.max(1, c?.capacityUl || 1000)) * 0.65) : 1}
                          stroke={isSel ? 'var(--acc)' : isA1 ? pal.border : 'var(--line)'}
                          strokeWidth={isSel ? '1.5' : isA1 ? '1.15' : '0.6'}
                        >
                          <title>
                            plate{pid} {formatSimWellName(idx, cols)} (#{idx}){isA1 ? ' · Origin A1' : ''}: {Math.round(vol)} µL
                          </title>
                        </circle>
                      );
                    })}
                  </g>
                );
              })}

              {/* Motion trail polyline */}
              {snapshot.trail.length > 1 && (
                <polyline
                  points={trailPoints}
                  fill="none"
                  stroke="var(--acc)"
                  strokeWidth="1.2"
                  strokeDasharray="3 3"
                  opacity="0.55"
                />
              )}

              {/* Last accident highlight marker */}
              {snapshot.lastAccidentXY && (
                <g
                  transform={`translate(${toSvgX(snapshot.lastAccidentXY[0])}, ${toSvgY(
                    snapshot.lastAccidentXY[1]
                  )})`}
                >
                  <circle r="11" fill="none" stroke="var(--bad)" strokeWidth="1.8" strokeDasharray="3 2" />
                </g>
              )}

              {/* Moving Y-Axis FUYU Linear Arm (slides left/right along back & front rails via rAF) */}
              <g transform={`translate(${headX}, 0)`}>
                <rect
                  x={-4}
                  y={22}
                  width="8"
                  height={deckGeom.tableH - 46}
                  rx="2"
                  fill="var(--acc)"
                  opacity="0.14"
                />
                <line
                  x1={0}
                  y1={22}
                  x2={0}
                  y2={deckGeom.tableH - 22}
                  stroke="var(--acc)"
                  strokeWidth="1.25"
                  opacity="0.52"
                />
                {/* Top & bottom carriage sliders riding the X rails */}
                <rect x={-7} y={19} width="14" height="7" rx="2" fill="var(--acc)" opacity="0.65" />
                <rect x={-7} y={deckGeom.tableH - 26} width="14" height="7" rx="2" fill="var(--acc)" opacity="0.65" />
              </g>
              <line
                x1={16}
                y1={headY}
                x2={deckGeom.tableW - 16}
                y2={headY}
                stroke="var(--acc)"
                strokeWidth="0.85"
                strokeDasharray="3 3"
                opacity="0.32"
              />

              {/* Real-time rAF-Animated Zeus R2 Pipetter Head Reticle */}
              <g transform={`translate(${headX}, ${headY})`}>
                {/* Active phase halo (aspirate = sky blue, dispense = emerald, tip pick/drop = amber) */}
                {(snapshot.activeLiquidPhase === 'aspirating' ||
                  snapshot.activeLiquidPhase === 'dispensing' ||
                  snapshot.activeLiquidPhase === 'tip_action') && (
                  <circle
                    r="15"
                    fill={
                      snapshot.activeLiquidPhase === 'aspirating'
                        ? 'rgba(14, 165, 233, 0.22)'
                        : snapshot.activeLiquidPhase === 'dispensing'
                        ? 'rgba(16, 185, 129, 0.24)'
                        : 'rgba(245, 158, 11, 0.22)'
                    }
                    stroke={
                      snapshot.activeLiquidPhase === 'aspirating'
                        ? '#0284c7'
                        : snapshot.activeLiquidPhase === 'dispensing'
                        ? '#059669'
                        : '#d97706'
                    }
                    strokeWidth="1.4"
                    strokeDasharray="3 2"
                  />
                )}
                {/* Plunged Z ring when tip is lowered below traverse height */}
                {currentZ > 920 && (
                  <circle
                    r="12"
                    fill="none"
                    stroke="var(--fg)"
                    strokeWidth="1"
                    opacity="0.45"
                  />
                )}
                <circle
                  r="9"
                  fill="var(--panel)"
                  stroke={
                    snapshot.emergencyStopped
                      ? 'var(--bad)'
                      : snapshot.activeLiquidPhase === 'aspirating'
                      ? '#0284c7'
                      : snapshot.activeLiquidPhase === 'dispensing'
                      ? '#059669'
                      : 'var(--acc)'
                  }
                  strokeWidth="2.3"
                />
                <circle
                  r="4.2"
                  fill={hw.currentTip ? tipColor(hw.currentTip) : 'var(--mut)'}
                />
                {/* Blue liquid droplet dot inside head whenever tip is carrying liquid */}
                {snapshot.tipLiquidUl > 0.5 && (
                  <circle
                    cx="7"
                    cy="-7"
                    r="3.6"
                    fill="#0284c7"
                    stroke="var(--panel)"
                    strokeWidth="1.2"
                  />
                )}
              </g>
            </svg>
          </div>
        </div>

        {/* Right / Bottom: Side-View Z-Axis Column & Active Vessel Inspector */}
        <div className="robot-sim-side-col">
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
            <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--fg)' }}>
              Side-View Z-Axis &amp; Liquid Level
            </div>

            <div
              style={{
                borderRadius: '8px',
                border: '1px solid var(--line)',
                background: 'var(--bg)',
                padding: '8px 10px',
              }}
            >
              <svg
                viewBox="0 0 220 245"
                className="robot-sim-side-z-svg"
                role="img"
                aria-label="Side-view Z height and vessel liquid level"
              >
              {/* Z scale labels */}
              <text x="8" y={traverseY + 3} fontSize="9" fontFamily="monospace" fill="var(--ok)">
                Z=880
              </text>
              <line
                x1="46"
                y1={traverseY}
                x2="212"
                y2={traverseY}
                stroke="var(--ok)"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <text x="210" y={traverseY - 11} textAnchor="end" fontSize="8" fill="var(--ok)">
                Safe Traverse
              </text>

              {/* Vessel silhouette */}
              {activeVessel && (
                <g>
                  {/* Container walls */}
                  <rect
                    x="86"
                    y={zToBarY(1050)}
                    width={activeVessel.kind === 'jar' ? 80 : activeVessel.kind === 'bottle' ? 58 : 34}
                    height={Math.max(12, vesselFloorY - zToBarY(1050))}
                    rx="3"
                    fill="var(--panel)"
                    stroke="var(--line)"
                    strokeWidth="1.4"
                    transform={`translate(${
                      activeVessel.kind === 'jar' ? -16 : activeVessel.kind === 'bottle' ? -5 : 7
                    }, 0)`}
                  />
                  {/* Liquid fill inside container */}
                  {activeVessel.volumeUl > 0 && (
                    <rect
                      x="88"
                      y={liquidTopY}
                      width={
                        (activeVessel.kind === 'jar' ? 80 : activeVessel.kind === 'bottle' ? 58 : 34) - 4
                      }
                      height={Math.max(2, vesselFloorY - liquidTopY)}
                      fill={activeVessel.volumeUl > activeVessel.capacityUl ? 'var(--bad)' : '#0ea5e9'}
                      opacity="0.42"
                      transform={`translate(${
                        activeVessel.kind === 'jar' ? -16 : activeVessel.kind === 'bottle' ? -5 : 7
                      }, 0)`}
                    />
                  )}
                  {/* Vessel floor danger line */}
                  <line
                    x1="46"
                    y1={vesselFloorY}
                    x2="212"
                    y2={vesselFloorY}
                    stroke="var(--bad)"
                    strokeWidth="1.2"
                    strokeDasharray="4 2"
                  />
                  <text x="8" y={vesselFloorY + 3} fontSize="9" fontFamily="monospace" fill="var(--bad)">
                    Z={activeVessel.bottomZ}
                  </text>
                  <text x="210" y={vesselFloorY + 15} textAnchor="end" fontSize="8" fill="var(--bad)">
                    Bottom Floor
                  </text>
                </g>
              )}

              {/* Pipette shaft & tip (driven directly by rAF Z animation) */}
              <g>
                {/* Upper Zeus Z-drive shaft */}
                <rect x="106" y="6" width="8" height={Math.max(12, tipBottomY - 40)} fill="#64748b" rx="2" />
                {/* Tip cone (if mounted) */}
                {hw.currentTip ? (
                  <>
                    <polygon
                      points={`104,${Math.max(18, tipBottomY - 34)} 116,${Math.max(18, tipBottomY - 34)} 112,${tipBottomY} 108,${tipBottomY}`}
                      fill={tipColor(hw.currentTip)}
                      opacity="0.88"
                    />
                    {snapshot.tipLiquidUl > 0 && (
                      <polygon
                        points={`107,${Math.max(22, tipBottomY - 14)} 113,${Math.max(22, tipBottomY - 14)} 111.5,${tipBottomY} 108.5,${tipBottomY}`}
                        fill="#0284c7"
                      />
                    )}
                  </>
                ) : (
                  <rect x="103" y={Math.max(14, tipBottomY - 10)} width="14" height="8" rx="1.5" fill="#94a3b8" />
                )}
                {/* Current Z readout pointer with clean backdrop so dashed lines never strike through text */}
                <line x1="118" y1={tipBottomY} x2="136" y2={tipBottomY} stroke="var(--fg)" strokeWidth="1" />
                <rect
                  x="137"
                  y={tipBottomY - 7}
                  width="48"
                  height="14"
                  rx="3"
                  fill="var(--bg)"
                  stroke="var(--line)"
                  strokeWidth="0.7"
                />
                <text x="161" y={tipBottomY + 3} textAnchor="middle" fontSize="9" fontFamily="monospace" fontWeight="700" fill="var(--fg)">
                  Z={currentZ}
                </text>
              </g>
            </svg>
          </div>
          </div>

          {/* Inspected Vessel Details */}
          {activeVessel && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 }}>
              <div style={{ fontSize: '12.5px', fontWeight: 700, color: 'var(--fg)' }}>
                Selected Vessel
              </div>
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: '8px',
                  background: 'var(--soft)',
                  border: '1px solid var(--line)',
                  fontSize: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '4px',
                  flex: 1,
                }}
              >
                <div style={{ fontWeight: 700, color: 'var(--fg)' }}>{activeVessel.label}</div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--fg2)' }}>
                Volume: <strong>{Math.round(activeVessel.volumeUl)} µL</strong> / {activeVessel.capacityUl} µL
              </div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                Meniscus Z: {activeSurfaceZ ?? '—'} · Floor Z: {activeVessel.bottomZ}
              </div>
              <div className="mono" style={{ fontSize: '11.5px', color: 'var(--mut)' }}>
                Dead vol: {activeVessel.deadVolumeUl} µL
              </div>
              {activeVessel.contaminants.length > 0 && (
                <div style={{ fontSize: '11.5px', color: 'var(--fg2)', marginTop: '2px' }}>
                  Contains: {activeVessel.contaminants.join(', ')}
                </div>
              )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Accident & Activity Log */}
      <div
        style={{
          marginTop: '14px',
          paddingTop: '12px',
          borderTop: '1px solid var(--line)',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '10px',
            flexWrap: 'wrap',
            marginBottom: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <strong style={{ fontSize: '13px' }}>Accident &amp; Event Log</strong>
            <span className="mono" style={{ fontSize: '12px', color: 'var(--mut)' }}>
              <span style={{ color: crashCount > 0 ? 'var(--bad)' : 'var(--mut)', fontWeight: crashCount > 0 ? 700 : 400 }}>
                Crashes: {crashCount}
              </span>
              {' · '}
              <span style={{ color: hazardCount > 0 ? 'var(--bad)' : 'var(--mut)', fontWeight: hazardCount > 0 ? 700 : 400 }}>
                Hazards: {hazardCount}
              </span>
              {' · '}
              <span style={{ color: warningCount > 0 ? 'var(--warn)' : 'var(--mut)', fontWeight: warningCount > 0 ? 700 : 400 }}>
                Warnings: {warningCount}
              </span>
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <div
              role="group"
              aria-label="Filter simulation log"
              style={{
                display: 'inline-flex',
                padding: '2px',
                borderRadius: '6px',
                background: 'var(--soft)',
                border: '1px solid var(--line)',
              }}
            >
              {(
                [
                  ['all', 'All'],
                  ['accidents', `Accidents (${crashCount + hazardCount})`],
                  ['warnings', `Issues (${snapshot.accidents.length})`],
                ] as const
              ).map(([key, lbl]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setLogFilter(key)}
                  style={{
                    border: 'none',
                    borderRadius: '4px',
                    padding: '3px 8px',
                    fontSize: '11.5px',
                    fontWeight: logFilter === key ? 700 : 500,
                    cursor: 'pointer',
                    background: logFilter === key ? 'var(--panel)' : 'transparent',
                    color: logFilter === key ? 'var(--fg)' : 'var(--mut)',
                  }}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn sm"
              onClick={onClearLog}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            >
              <Trash2 size={12} />
              <span>Clear</span>
            </button>
          </div>
        </div>

        <div
          style={{
            maxHeight: '180px',
            overflowY: 'auto',
            borderRadius: '6px',
            border: '1px solid var(--line)',
            background: 'var(--bg)',
          }}
        >
          {visibleLogItems.length === 0 ? (
            <div style={{ padding: '14px', fontSize: '12px', color: 'var(--mut)', textAlign: 'center' }}>
              {logFilter === 'all'
                ? 'No virtual actions yet — click Connect & Home or Simulate Planned Run to start.'
                : 'No accidents or warnings detected so far.'}
            </div>
          ) : (
            visibleLogItems.map((item) => {
              const isBad = item.severity === 'crash' || item.severity === 'hazard';
              const isWarn = item.severity === 'warning';
              return (
                <div
                  key={item.id}
                  style={{
                    padding: '7px 10px',
                    borderBottom: '1px solid var(--line2)',
                    fontSize: '12px',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '8px',
                    background: isBad
                      ? 'color-mix(in srgb, var(--bad) 8%, transparent)'
                      : isWarn
                      ? 'color-mix(in srgb, var(--warn) 7%, transparent)'
                      : 'transparent',
                  }}
                >
                  <span className="mono" style={{ fontSize: '11px', color: 'var(--mut)', flexShrink: 0 }}>
                    {item.ts}
                  </span>
                  {isBad ? (
                    <AlertOctagon size={14} style={{ color: 'var(--bad)', flexShrink: 0, marginTop: '1px' }} />
                  ) : isWarn ? (
                    <AlertTriangle size={14} style={{ color: 'var(--warn)', flexShrink: 0, marginTop: '1px' }} />
                  ) : null}
                  <div style={{ minWidth: 0 }}>
                    <strong
                      style={{
                        color: isBad ? 'var(--bad)' : isWarn ? 'var(--warn)' : 'var(--fg)',
                        marginRight: '6px',
                      }}
                    >
                      {item.title}
                    </strong>
                    <span style={{ color: 'var(--fg2)' }}>{item.detail}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
