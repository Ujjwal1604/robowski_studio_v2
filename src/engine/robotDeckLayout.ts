// Robowski Studio - Dynamic Breadboard Deck Layout Resolver
// Adapts automatically to the live `brb.plate_list` reported by whichever Robot PC is connected
// (Roboski#1, Robowski#2, or any custom deck), with accurate offline/simulator fallbacks.
import type { RobotDeckPlateInfo, RobotHardwareState } from './predictor/backendClient';

function makePlateInfo(
  plateId: number,
  containerName: string,
  kind: RobotDeckPlateInfo['kind'],
  kindLabel: string,
  slotCount: number,
  bottomPosition: number,
  areaMm2: number,
  volumeMaxUl: number
): RobotDeckPlateInfo {
  const maxSlot = Math.max(0, slotCount - 1);
  return {
    plateId,
    containerName,
    kind,
    kindLabel,
    slotCount,
    maxSlot,
    bottomPosition,
    areaMm2,
    volumeMaxUl,
    label:
      slotCount > 0
        ? `plate${plateId} (${kindLabel} 0–${maxSlot})`
        : `plate${plateId} (${kindLabel || 'Removed'})`,
  };
}

/**
 * Fallback breadboard layouts used when offline or in Simulator mode.
 * When connected to a real Robot PC, `hw.deckLayout` introspected from the machine's live
 * `breadboard.plate_list` always takes precedence.
 *
 * Physical hood assignment:
 * - left  = Roboski#1: plate0–2 vials (0–53), plate3 removed, plate4 jars (0–1), plate5–6 bottles (0–7), plate7 jars (0–1)
 * - right = Robowski#2: plate0–2 vials (0–53), plate3–5 bottles (0–7), plate6–7 jars (0–1)
 */
export function defaultDeckLayoutForHood(hood: 'left' | 'right'): RobotDeckPlateInfo[] {
  if (hood === 'left') {
    // Roboski#1 (Left hood)
    return [
      makePlateInfo(0, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
      makePlateInfo(1, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
      makePlateInfo(2, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
      makePlateInfo(3, 'removed', 'other', 'Removed', 0, 2190, 0, 0),
      makePlateInfo(4, 'jar_100ml', 'jar', 'Jars', 2, 2120, 2122.0, 100000),
      makePlateInfo(5, 'bottle_20ml', 'bottle', 'Bottles', 8, 2180, 475.1, 40000),
      makePlateInfo(6, 'bottle_20ml', 'bottle', 'Bottles', 8, 2180, 475.1, 40000),
      makePlateInfo(7, 'jar_100ml', 'jar', 'Jars', 2, 2120, 2122.0, 100000),
    ];
  }
  // Robowski#2 (Right hood)
  return [
    makePlateInfo(0, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
    makePlateInfo(1, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
    makePlateInfo(2, 'vial_2ml', 'vial', 'Vials', 54, 2190, 75.0, 2000),
    makePlateInfo(3, 'bottle_20ml', 'bottle', 'Bottles', 8, 2180, 475.1, 40000),
    makePlateInfo(4, 'bottle_20ml', 'bottle', 'Bottles', 8, 2180, 475.1, 40000),
    makePlateInfo(5, 'bottle_20ml', 'bottle', 'Bottles', 8, 2180, 475.1, 40000),
    makePlateInfo(6, 'jar_100ml', 'jar', 'Jars', 2, 2120, 2122.0, 100000),
    makePlateInfo(7, 'jar_100ml', 'jar', 'Jars', 2, 2120, 2122.0, 100000),
  ];
}

export function resolveActiveDeckLayout(
  hw: RobotHardwareState | null | undefined,
  hood: 'left' | 'right'
): RobotDeckPlateInfo[] {
  if (hw?.deckLayout && hw.deckLayout.length > 0 && hw.deckLayoutLive) {
    return hw.deckLayout;
  }
  if (hw?.deckLayout && hw.deckLayout.length > 0 && hw.connected) {
    return hw.deckLayout;
  }
  return defaultDeckLayoutForHood(hood);
}

export function getDeckPlateInfo(
  layout: RobotDeckPlateInfo[],
  plateId: number
): RobotDeckPlateInfo | undefined {
  return layout.find((p) => p.plateId === plateId);
}

export function getMaxSlotForDeckPlate(layout: RobotDeckPlateInfo[], plateId: number): number {
  const info = getDeckPlateInfo(layout, plateId);
  if (info) return Math.max(0, info.maxSlot);
  return plateId <= 2 ? 53 : plateId <= 5 ? 7 : 1;
}

export function formatDeckSummary(layout: RobotDeckPlateInfo[]): string {
  const groups = new Map<string, number[]>();
  for (const p of layout) {
    const key = p.slotCount === 0 ? 'removed' : p.kindLabel.toLowerCase();
    const list = groups.get(key) || [];
    list.push(p.plateId);
    groups.set(key, list);
  }
  const parts: string[] = [];
  for (const [kind, ids] of groups.entries()) {
    const sorted = [...ids].sort((a, b) => a - b);
    const isContiguous =
      sorted.length > 1 && sorted.every((id, i) => i === 0 || id === sorted[i - 1] + 1);
    const rangeStr =
      sorted.length === 1
        ? `plate${sorted[0]}`
        : isContiguous
        ? `plate${sorted[0]}–${sorted[sorted.length - 1]}`
        : sorted.map((id) => `plate${id}`).join(', ');
    parts.push(`${rangeStr} ${kind}`);
  }
  return parts.join(' · ');
}
