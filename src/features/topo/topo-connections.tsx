import { memo, useMemo } from 'react';
import type { Library } from '../../domain/library/library';
import { GENERIC_SUFFIX } from '../../domain/items/types';
import { variantLabel } from '../../domain/items/variants';
import type { CableMedia } from '../../domain/optics/types';
import { formatValue, valueOf } from '../../domain/properties/properties';
import type { PropertyDef } from '../../domain/properties/types';
import { cableBomPropertyDefs, cableBomToCsv, type CableBomRow } from '../../domain/topo/bom';
import { connectionsToCsv, expandTopoConnections } from '../../domain/topo/connections';
import { topoDeviceIdMap } from '../../domain/topo/devices';
import { compatibleLinkCables, topoHardware, type GroupHardware } from '../../domain/topo/hardware';
import type { VirtualTopo } from '../../domain/topo/virtual';
import { formatPower } from '../../domain/units';
import { downloadText } from '../../io/download';
import { Button } from '../../ui/button';
import { Section } from '../../ui/fields';

const fmt = (n: number) => n.toLocaleString('en-US');

function endpointSummary(lib: Library, group: string, deviceType: string | undefined, pool: string): string {
  const dev = deviceType ? (lib.devices.get(deviceType)?.name ?? `${deviceType} (unknown)`) : 'no device_type';
  return `${group} · ${dev} · ${pool}`;
}

const compatibleCache = new WeakMap<
  VirtualTopo,
  {
    readonly lib: Library;
    readonly hw: ReadonlyMap<string, GroupHardware>;
    readonly byLink: ReadonlyMap<number, readonly CableMedia[]>;
  }
>();

function getCompatibleCablesByLink(
  lib: Library,
  topo: VirtualTopo,
  resolvedHw: ReadonlyMap<string, GroupHardware>,
): ReadonlyMap<number, readonly CableMedia[]> {
  const hit = compatibleCache.get(topo);
  if (hit && hit.lib === lib && hit.hw === resolvedHw) return hit.byLink;
  const byLink = new Map<number, readonly CableMedia[]>();
  for (const vl of topo.links) {
    byLink.set(vl.index, compatibleLinkCables(lib, topo, vl, resolvedHw));
  }
  compatibleCache.set(topo, { lib, hw: resolvedHw, byLink });
  return byLink;
}

export interface TopoConnectionsProps {
  lib: Library;
  topo: VirtualTopo;
  hardware?: ReadonlyMap<string, GroupHardware>;
  totalLinks?: number;
  cableBom: readonly CableBomRow[];
  filename: string;
  defs?: readonly PropertyDef[];
  /** Whether the current YAML text parses cleanly (`false` disables the inline `Cable` `<select>`). */
  yamlValid?: boolean;
  /** Callback when the user changes a link spec's `Cable` (`CableMedia` id, or `undefined` for `no cable`). */
  onLinkCable?(linkIndex: number, cableId: string | undefined): void;
  onPick(pickKey: string, itemId: string | undefined, cableId?: string): void;
  /** Optional download handler (defaults to browser `downloadText`). */
  download?(filename: string, text: string, mime?: string): void;
}

function renderTopoConnections(
  {
    lib,
    topo,
    totalLinks,
    cableBom,
    filename,
    defs = [],
    yamlValid = true,
    onLinkCable,
    onPick,
    download = downloadText,
  }: TopoConnectionsProps,
  resolvedHw: ReadonlyMap<string, GroupHardware>,
  compatibleByLink: ReadonlyMap<number, readonly CableMedia[]>,
  cableProps: readonly PropertyDef[],
) {
  const linkCount = totalLinks ?? topo.links.reduce((n, l) => n + (l.links ?? 0), 0);
  const opticLabel = (id?: string) => (id ? (lib.optics.get(id)?.name ?? `${id} (unknown)`) : 'not set');

  const handleExportLinkBom = () => {
    download(`${filename}-link-bom.csv`, cableBomToCsv(lib, cableBom, defs), 'text/csv');
  };

  const handleExportConnections = () => {
    if (linkCount === 0) return;
    const rows = expandTopoConnections(lib, topo, resolvedHw, topoDeviceIdMap(topo));
    const cablePnByLink = new Map(cableBom.map((row) => [row.linkIndex, row.perCable !== undefined ? row.vendorModel : '']));
    download(`${filename}-connections.csv`, connectionsToCsv(rows, cablePnByLink), 'text/csv');
  };

  return (
    <Section title="Link BOM">
      <div className="table-scroll">
        <table className="table topo-bom-hw topo-cable-bom">
          <thead>
            <tr>
              <th>Link</th>
              <th>From</th>
              <th>From Mode</th>
              <th>From Optic</th>
              <th>To</th>
              <th>To Mode</th>
              <th>To Optic</th>
              <th className="num">Links</th>
              <th>Cable</th>
              <th>Vendor / Model (PN)</th>
              {cableProps.map((def) => (
                <th key={def.id}>{def.name}</th>
              ))}
              <th className="num">Qty</th>
              <th className="num">Power/pcs</th>
              <th className="num">Total W</th>
            </tr>
          </thead>
          <tbody>
            {cableBom.length > 0 ? cableBom.map((r) => {
              const cableId = r.cableId ?? '';
              const compatible = compatibleByLink.get(r.linkIndex) ?? [];
              const invalidCableLabel = cableId && !compatible.some((c) => c.id === cableId)
                ? (lib.cableMedia.get(cableId) ? `${lib.cableMedia.get(cableId)!.name} (incompatible)` : `${cableId} (unknown)`)
                : undefined;
              const cableTitle = !yamlValid
                ? 'Fix the YAML problems first'
                : (lib.cableMedia.get(cableId || undefined)?.name ?? 'Cable joining both ends of this link');

              return (
                <tr key={`${r.linkIndex}\u0000${r.link}`} title={r.derivation || undefined}>
                  <td>{r.link}</td>
                  <td>{endpointSummary(lib, r.fromGroup, r.fromDeviceType, r.fromPool)}</td>
                  <td>{r.fromMode}</td>
                  <td className={r.fromOpticId ? undefined : 'muted'}>{opticLabel(r.fromOpticId)}</td>
                  <td>{endpointSummary(lib, r.toGroup, r.toDeviceType, r.toPool)}</td>
                  <td>{r.toMode}</td>
                  <td className={r.toOpticId ? undefined : 'muted'}>{opticLabel(r.toOpticId)}</td>
                  <td className="num">{r.links !== undefined ? fmt(r.links) : ''}</td>
                  <td>
                    <select
                      className="bom-pick"
                      aria-label={`Cable for ${r.link}`}
                      title={cableTitle}
                      value={cableId}
                      disabled={!yamlValid}
                      onChange={(e) => onLinkCable?.(r.linkIndex, e.target.value || undefined)}
                    >
                      <option value="">no cable</option>
                      {invalidCableLabel && <option value={cableId}>{invalidCableLabel}</option>}
                      {compatible.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {r.pickKey && r.cableId ? (
                      <select
                        className="bom-pick"
                        aria-label={`Cable PN for ${r.link}`}
                        title="Item (vendor / PN) bought for this cable"
                        value={r.itemId ?? ''}
                        onChange={(e) =>
                          onPick(
                            r.pickKey!,
                            e.target.value.endsWith(GENERIC_SUFFIX) ? undefined : e.target.value,
                            r.cableId,
                          )
                        }
                      >
                        {lib.variants.of(r.cableId).map((x) => (
                          <option key={x.id} value={x.id}>
                            {x.id.endsWith(GENERIC_SUFFIX) ? 'Generic' : variantLabel(x) || x.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="muted">{r.vendorModel}</span>
                    )}
                  </td>
                  {cableProps.map((def) => (
                    <td key={def.id}>{r.cableId ? formatValue(def, valueOf(r, def)) : ''}</td>
                  ))}
                  <td className="num">
                    {r.cableId ? (
                      <div className="topo-cable-qty">
                        <span>{fmt(r.qty)}</span>
                        {r.derivation && <small>{r.derivation}</small>}
                      </div>
                    ) : ''}
                  </td>
                  <td className="num">{r.unitW ? formatPower(r.unitW) : ''}</td>
                  <td className="num">{r.totalW ? formatPower(r.totalW) : ''}</td>
                </tr>
              );
            }) : (
              <tr><td colSpan={13 + cableProps.length} className="muted">No links defined.</td></tr>
            )}
          </tbody>
        </table>
        <div className="topo-conn-actions">
          <Button onClick={handleExportLinkBom}>
            Export Link BOM CSV
          </Button>
          <Button disabled={linkCount === 0} onClick={handleExportConnections}>
            Export Connections CSV
          </Button>
        </div>
      </div>
    </Section>
  );
}

/** Memoized React `Link BOM` component that memoizes `compatibleLinkCables` on `[lib, topo, resolvedHw]`. */
export const MemoTopoConnectionsSection = memo(function MemoTopoConnectionsSection(props: TopoConnectionsProps) {
  const { lib, topo, hardware, defs = [] } = props;
  const resolvedHw = useMemo(() => hardware ?? topoHardware(lib, topo), [hardware, lib, topo]);
  const compatibleByLink = useMemo(() => getCompatibleCablesByLink(lib, topo, resolvedHw), [lib, topo, resolvedHw]);
  const cableProps = useMemo(() => cableBomPropertyDefs(defs), [defs]);
  return renderTopoConnections(props, resolvedHw, compatibleByLink, cableProps);
});

/** Direct-callable and JSX-renderable `Link BOM` section (also memoizes compatible cables per `(lib, topo, hardware)`). */
export function TopoConnectionsSection(props: TopoConnectionsProps) {
  const { lib, topo, hardware, defs = [] } = props;
  const resolvedHw = hardware ?? topoHardware(lib, topo);
  const compatibleByLink = getCompatibleCablesByLink(lib, topo, resolvedHw);
  const cableProps = cableBomPropertyDefs(defs);
  return renderTopoConnections(props, resolvedHw, compatibleByLink, cableProps);
}
