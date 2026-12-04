import { genderedConnector } from '../../../domain/optics/connectors';
import { groupConnector } from '../../../domain/device/port-label';
import { isStackedLayout, portName, stackedConnectorRow } from '../../../domain/device/ports';
import type { PortBox } from './faceplate-layout';
import type { DrawingContext } from './types';
import { LEG_STYLE, modeColor, roleColor, speedLabel } from './port-style';
import { useTheme } from '../../../theme/use-theme';
import { ROLE_TRAITS } from '../../../domain/device/roles';
import { formFactorSpec } from '../../../domain/ports/form-factors';
import { portConnectors } from '../../../domain/ports/optic-match';
import { portLabel } from '../../../domain/device/port-label';
import { portLegs, type PortLeg } from '../../../domain/ports/legs';
import { paint } from '../../../theme/paint';

/**
 * One port of any device, three lines: index; form factor + breakout ("OSFP 8x100G"); then for data/service
 * ports one cell per cable connector, each "connector / reach" ("MPO-12 / DR4 | MPO-12 / DR4" for a 2xDR4
 * module).
 */
/** Largest font (down to 6) at which bold `text` fits the port width (bold glyphs ≈ 0.68 em). */
function fitFont(text: string, width: number, max: number): number {
  return Math.max(6, Math.min(max, (width - 6) / (text.length * 0.68)));
}

const CELL_TOP = 31;
const INSET = 3;
const GAP = 2;

/**
 * One cell per cable connector along the bottom of a port, side by side: connector type on top, reach below
 * ("MPO-12" / "DR4"). An empty cage is one cell with the cage itself as the connector ("OSFP": DAC / AEC / AOC
 * plug in there). Filled with the attached cable's color.
 */
function LegCells({ box, legs, color, light }: { box: PortBox; legs: PortLeg[]; color?: string; light: boolean }) {
  const ls = LEG_STYLE[light ? 'light' : 'dark'];
  const n = legs.length;
  // Stacked connectors (housing slots): one above the other, in the group's order (1 at the bottom or at the top).
  const stacked = isStackedLayout(box.group) && n > 1;
  const w = stacked ? box.w - INSET * 2 : (box.w - INSET * 2 - GAP * (n - 1)) / n;
  const top = box.y + CELL_TOP;
  const areaH = box.h - CELL_TOP - INSET;
  const h = stacked ? (areaH - GAP * (n - 1)) / n : areaH;
  const ink = color ? '#0f172a' : ls.emptyInk;
  const fit = (s: string, max: number) => Math.max(5, Math.min(max, (w - 3) / Math.max(1, s.length * 0.6)));
  return (
    <g pointerEvents="none">
      {legs.map((l, i) => {
        const x = stacked ? box.x + INSET : box.x + INSET + i * (w + GAP);
        const y = stacked ? top + stackedConnectorRow(box.group, i + 1, n) * (h + GAP) : top;
        const reach = stacked ? '' : l.reach ?? '';
        // A tall stack leaves cells too short for the connector type (already on the port's second line): each
        // shows its connector number instead, sized to the cell, so the order (1 at the top or bottom) reads.
        const compact = stacked && h < 12;
        const label = compact ? String(l.index ?? i + 1) : genderedConnector(l.connector, l.cableGender);
        const size = compact ? Math.max(4, Math.min(8, h - 1)) : fit(label, 8);
        return (
          <g key={i}>
            <rect x={x} y={y} width={w} height={h} rx={2} fill={color ? ls.tint(color) : ls.empty} stroke={ls.line} strokeWidth={0.8} />
            <text x={x + w / 2} y={compact ? y + h / 2 + size * 0.35 : y + h * (reach ? 0.42 : 0.62)} fontSize={size} textAnchor="middle" fill={ink} fontWeight={700}>{label}</text>
            {reach && <text x={x + w / 2} y={y + h * 0.85} fontSize={fit(reach, 8)} textAnchor="middle" fill={ink} fontWeight={500}>{reach}</text>}
          </g>
        );
      })}
    </g>
  );
}

export function PortGlyph({ box, ctx }: { box: PortBox; ctx: DrawingContext }) {
  const r = ctx.resolve(box.ref);
  const pluggable = ROLE_TRAITS[box.group.role].pluggable;
  const isLaser = box.group.role === 'laser';
  const light = useTheme().scheme === 'light';
  const optic = r?.optic;
  const fill = pluggable && r
    ? modeColor(r.mode, light)
    : isLaser && !optic
      ? (light ? '#f5f6f8' : '#e2e8f0')
      : roleColor(box.group.role, light);
  const sel = ctx.selectedPorts.has(box.ref);
  const cable = r?.cableId ? ctx.lib.cableMedia.get(r.cableId) : undefined;
  const laserBadge = optic ? (optic.powerW > 0 ? `ELS ${optic.powerW}W` : 'ELS') : '';
  const fiberPort = formFactorSpec(box.group.formFactor).kind === 'fiber';
  const cx = box.x + box.w / 2;
  const speed = r ? speedLabel(r.mode) : '';
  const iface = portLabel(box.group, r?.mode);
  const conns = pluggable && r ? portConnectors(box.group, optic) : undefined;
  // Per-connector view: a 2xDR4 module at 8x100G is two legs, each "4x100G DR4" on an MPO-12.
  const legs = pluggable && r ? portLegs(box.group, r) : [];
  const multi = legs.length > 1;
  const engine = box.group.opticalEngine ? ` · ${box.group.opticalEngine.toUpperCase()}` : '';
  const tip = [
    `${box.group.label} ${portName(box.group, box.index)} (${box.ref}) · ${groupConnector(box.group)}${box.group.heatSink ? ` ${box.group.heatSink}` : ''}${engine} · ${ROLE_TRAITS[box.group.role].label}`,
    speed ? `Speed ${speed}` : '',
    r?.reach ? `Reach ${r.reach}` : '',
    optic ? `Module ${optic.name}${r?.autoOptic ? ' (auto)' : ''}` : '',
    ...(multi ? legs.map((l) => `Connector ${l.index}: ${l.label}`) : [conns ? `Connectors ${conns.count}x ${genderedConnector(conns.connector, conns.cableGender)}` : '']),
    cable ? `Cable ${cable.name}` : '',
  ].filter(Boolean).join('\n');
  // Text never spills into the next port: the font shrinks to fit (never stretched or squeezed).
  const t = (y: number, size: number, fill: string, text: string, bold = false) => {
    const em = bold ? 0.68 : 0.6;
    const fit = Math.min(size, (box.w - 6) / Math.max(1, text.length * em));
    return (
      <text x={cx} y={box.y + y} fontSize={Math.max(5, fit)} textAnchor="middle" fill={fill} fontWeight={bold ? 700 : 500} pointerEvents="none">{text}</text>
    );
  };
  return (
    <g style={{ cursor: 'pointer' }} onClick={(e) => ctx.onPortClick?.(box.ref, e.ctrlKey || e.metaKey || e.shiftKey)}>
      <title>{tip}</title>
      {/* Fiber ports (CPO/NPO) are drawn rounded to set them apart from module cages. */}
      <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={fiberPort ? 12 : 3} fill={fill}
        stroke={sel ? paint.selection : '#0f172a'} strokeWidth={sel ? 3 : 1} />
      {pluggable ? (
        <>
          {t(15, 12, '#0f172a', portName(box.group, box.index), true)}
          {t(27, fitFont(iface, box.w, 10), '#1e293b', iface, true)}
          {legs.length > 0 && <LegCells box={box} legs={legs} color={cable?.color} light={light} />}
        </>
      ) : isLaser && optic ? (
        <>
          {t(10, 9.5, '#0f172a', box.group.count > 1 ? portName(box.group, box.index) : box.group.label, true)}
          {t(19.5, fitFont(iface, box.w, 8.5), '#1e293b', iface, true)}
          <rect x={box.x + INSET} y={box.y + 22} width={box.w - INSET * 2} height={box.h - 24} rx={2}
            fill={light ? '#ede9fe' : '#1e293b'} stroke={light ? '#94a3b8' : '#334155'} strokeWidth={0.8} pointerEvents="none" />
          {t(29.5, fitFont(laserBadge, box.w - INSET * 2, 7.5), light ? '#0f172a' : '#e2e8f0', laserBadge, true)}
        </>
      ) : (
        <>
          {t(box.h / 2 - 2, 10, '#0f172a', box.group.count > 1 ? portName(box.group, box.index) : box.group.label, true)}
          {t(box.h / 2 + 10, fitFont(iface, box.w, 9), '#334155', iface)}
        </>
      )}
    </g>
  );
}
