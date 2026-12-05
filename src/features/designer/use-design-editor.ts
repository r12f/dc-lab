import { isRepeatable, traitsOf } from '../../domain/device/categories';
import type { Library } from '../../domain/library/library';
import type { CableRun, Mount, Placement, RackDesign, CableEndpoint } from '../../domain/design/types';
import { basePlacementId, defaultMount, duplicatePlacement, needsSideSlot, nextLabel, newPlacement, placementInstanceId, placementProblem, sameMount } from '../../domain/design/placement';
import { reconcileDesignPorts } from '../../domain/design/cross-rack';
import { repeatCount } from '../../domain/design/sizing';
import { uniqueId, uniqueIdAllocator } from '../../domain/ids';
import { cleanAbbr } from '../../domain/design/abbr';
import { useAppStore } from '../../state/store';

/** Commands on one rack design (command-style API over the store). */
export function useDesignEditor(lib: Library, design: RackDesign | undefined) {
  const update = useAppStore((s) => s.update);
  const mutate = (fn: (d: RackDesign) => RackDesign) =>
    design &&
    update('rackDesigns', design.id, (d) => {
      const next = fn(d);
      return next === d ? d : reconcileDesignPorts(lib, next);
    });

  /** Places a device; returns an error message or the new placement id. */
  const addDevice = (deviceId: string, mount?: Mount): { error?: string; id?: string } => {
    const device = lib.devices.get(deviceId);
    if (!design || !device) return { error: 'Unknown device' };
    const target = mount ?? defaultMount(lib, design, device);
    if (!target) {
      return {
        error: device.height.units === 0
          ? 'No free side slot for a 0U device'
          : needsSideSlot(device) ? 'No free side slot that takes this device and is tall enough' : 'No free space in rack',
      };
    }
    const problem = placementProblem(lib, design, device, target);
    if (problem) return { error: problem };
    const id = uniqueId('p', design.placements.map((p) => p.id));
    const label = nextLabel(design, traitsOf(device.category).labelPrefix);
    const placement = newPlacement(id, deviceId, label, target);
    mutate((d) => ({ ...d, placements: [...d.placements, placement] }));
    return { id };
  };

  const moveTo = (placementId: string, mount: Mount): string | undefined => {
    const p = design?.placements.find((x) => x.id === placementId);
    const device = p && lib.devices.get(p.deviceId);
    if (!design || !p || !device) return 'Unknown placement';
    if (sameMount(p.mount, mount)) return undefined;
    const problem = placementProblem(lib, design, device, mount, placementId);
    if (!problem) {
      updatePlacement(placementId, (x) => {
        if (sameMount(x.mount, mount)) return x;
        if (mount.kind === 'side' && x.repeat !== undefined) {
          const { repeat: _repeat, ...rest } = x;
          void _repeat;
          return { ...rest, mount };
        }
        return { ...x, mount };
      });
    }
    return problem;
  };

  /** Sets how many copies a repeatable placement stacks; returns the problem when they do not fit. */
  const setRepeat = (placementId: string, repeat: number): string | undefined => {
    const p = design?.placements.find((x) => x.id === placementId);
    const device = p && lib.devices.get(p.deviceId);
    if (!design || !p || !device) return 'Unknown placement';
    if (p.mount.kind !== 'rack' || !isRepeatable(device)) return undefined;
    const nextRepeat = repeat > 1 ? repeat : undefined;
    if (p.repeat === nextRepeat) return undefined;
    const problem = placementProblem(lib, design, device, p.mount, placementId, repeat);
    if (!problem) {
      const prevN = repeatCount(device, p.repeat, p.mount);
      const nextN = repeatCount(device, repeat, p.mount);
      mutate((d) => {
        const placements = d.placements.map((x) =>
          x.id === placementId ? { ...x, repeat: nextRepeat } : x,
        );
        if (nextN <= prevN || !d.crossRack?.length || p.mount.kind !== 'rack') {
          return { ...d, placements };
        }
        // When growing `Repeat`, any port/leg marked cross-rack across all existing copies extends to the new copies.
        const prevIds = Array.from({ length: prevN }, (_, k) => placementInstanceId(placementId, k));
        const byPort = new Map<string, { portRef: string; connector?: number; holders: Set<string> }>();
        for (const m of d.crossRack) {
          if (basePlacementId(m.placementId) !== placementId) continue;
          const pk = `${m.portRef}|${m.connector ?? ''}`;
          let entry = byPort.get(pk);
          if (!entry) {
            entry = { portRef: m.portRef, connector: m.connector, holders: new Set() };
            byPort.set(pk, entry);
          }
          entry.holders.add(m.placementId);
        }
        const added: CableEndpoint[] = [];
        for (const entry of byPort.values()) {
          if (!prevIds.every((id) => entry.holders.has(id))) continue;
          for (let k = prevN; k < nextN; k++) {
            added.push({
              placementId: placementInstanceId(placementId, k),
              portRef: entry.portRef,
              ...(entry.connector !== undefined ? { connector: entry.connector } : {}),
            });
          }
        }
        return added.length ? { ...d, placements, crossRack: [...d.crossRack, ...added] } : { ...d, placements };
      });
    }
    return problem;
  };

  const updatePlacement = (id: string, fn: (p: Placement) => Placement) =>
    mutate((d) => {
      let changed = false;
      const placements = d.placements.map((p) => {
        if (p.id !== id) return p;
        const next = fn(p);
        if (next !== p) changed = true;
        return next;
      });
      return changed ? { ...d, placements } : d;
    });

  /** Copies a placement next to it; returns an error message or the new placement id. */
  const duplicatePlacementCmd = (id: string): { error?: string; id?: string } => {
    if (!design) return { error: 'No design' };
    const copy = duplicatePlacement(lib, design, id, uniqueId('p', design.placements.map((p) => p.id)));
    if (!copy) return { error: 'No free space in rack for a copy' };
    mutate((d) => ({ ...d, placements: [...d.placements, copy] }));
    return { id: copy.id };
  };

  const removePlacement = (id: string) =>
    mutate((d) => ({
      ...d,
      placements: d.placements.filter((p) => p.id !== id),
      crossRack: d.crossRack?.filter((e) => basePlacementId(e.placementId) !== id),
      cables: d.cables.filter((c) => [...c.from, ...c.to].every((t) => basePlacementId(t.placementId) !== id)),
    }));

  /** Adds a run and returns its id. */
  const addCable = (cable: Omit<CableRun, 'id'>): string => {
    const id = uniqueId('c', design?.cables.map((c) => c.id) ?? []);
    mutate((d) => ({ ...d, cables: [...d.cables, { ...cable, id }] }));
    return id;
  };
  /** Adds several runs in one change (ids unique among each other); returns their ids. */
  const addCables = (cables: Omit<CableRun, 'id'>[]): string[] => {
    const allocCableId = uniqueIdAllocator(design?.cables.map((c) => c.id) ?? []);
    const ids = cables.map(() => allocCableId('c'));
    mutate((d) => ({ ...d, cables: [...d.cables, ...cables.map((c, i) => ({ ...c, id: ids[i] }))] }));
    return ids;
  };
  const updateCable = (id: string, fn: (c: CableRun) => CableRun) =>
    mutate((d) => ({ ...d, cables: d.cables.map((c) => (c.id === id ? fn(c) : c)) }));
  const removeCable = (id: string) => mutate((d) => ({ ...d, cables: d.cables.filter((c) => c.id !== id) }));

  const setCrossRack = (crossRack: CableEndpoint[]) => mutate((d) => ({ ...d, crossRack }));
  const rename = (name: string) => mutate((d) => ({ ...d, name }));
  const setAbbr = (text: string) => mutate((d) => ({ ...d, abbr: cleanAbbr(text) }));
  /** Switches the rack template this design mounts into, pruning any BOM SKU pick for the previous rack frame. */
  const setTemplate = (templateId: string) =>
    mutate((d) => {
      if (d.templateId === templateId) return d;
      const prevId = d.templateId;
      const bomItems =
        d.bomItems && Object.hasOwn(d.bomItems, prevId)
          ? (() => {
              const { [prevId]: _drop, ...rest } = d.bomItems;
              void _drop;
              return Object.keys(rest).length ? rest : undefined;
            })()
          : d.bomItems;
      const bomSiAdjustable =
        d.bomSiAdjustable && Object.hasOwn(d.bomSiAdjustable, prevId)
          ? (() => {
              const { [prevId]: _drop, ...rest } = d.bomSiAdjustable;
              void _drop;
              return Object.keys(rest).length ? rest : undefined;
            })()
          : d.bomSiAdjustable;
      const { fallbackTileWidth: _fw, ...rest } = d;
      void _fw;
      return {
        ...rest,
        templateId,
        ...(lib.racks.get(templateId) || d.fallbackTileWidth === undefined ? {} : { fallbackTileWidth: d.fallbackTileWidth }),
        bomItems,
        bomSiAdjustable,
      };
    });
  /** Picks the item (vendor product) a BOM line uses; the Generic item clears the pick. */
  const pickBomItem = (pickKey: string, itemId: string | undefined) => mutate((d) => {
    const { [pickKey]: _old, ...rest } = d.bomItems ?? {};
    void _old;
    const bomItems = itemId ? { ...rest, [pickKey]: itemId } : rest;
    return { ...d, bomItems: Object.keys(bomItems).length ? bomItems : undefined };
  });
  /** Marks a BOM line as adjustable by the system integrator (or not). */
  const setSiAdjustable = (siKey: string, on: boolean) => mutate((d) => {
    const { [siKey]: _old, ...rest } = d.bomSiAdjustable ?? {};
    void _old;
    const next = on ? { ...rest, [siKey]: true } : rest;
    return { ...d, bomSiAdjustable: Object.keys(next).length ? next : undefined };
  });

  return { addDevice, moveTo, setRepeat, updatePlacement, duplicatePlacement: duplicatePlacementCmd, removePlacement, addCable, addCables, updateCable, removeCable, setCrossRack, rename, setAbbr, setTemplate, pickBomItem, setSiAdjustable };
}

type FullDesignEditor = ReturnType<typeof useDesignEditor>;
export type DesignEditor = Omit<FullDesignEditor, 'setTemplate'> & { setTemplate?: FullDesignEditor['setTemplate'] };
