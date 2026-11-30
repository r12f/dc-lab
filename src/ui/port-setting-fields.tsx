import type { Library } from '../domain/library/library';
import type { PortGroup, PortSetting } from '../domain/device/types';
import type { ResolvedPort } from '../domain/device/port-settings';
import { isModeAllowed, modesOf, speedLabel } from '../domain/device/breakout';
import { supportsBreakoutModes } from '../domain/device/ports';
import { ROLE_TRAITS } from '../domain/device/roles';
import { cableConnector, compatibleCables, compatibleOptics, directAttachType, isEnginePort, moduleType, moduleTypeLabel, modulesOfType, pickOptic, portCableFits, reachOptions } from '../domain/ports/optic-match';
import { reachOrder } from '../domain/optics/grouping';
import { SelectField } from './fields';

const INHERIT = '__inherit';
const NONE = '';

interface Props {
  lib: Library;
  group: PortGroup;
  value: PortSetting;
  onChange(value: PortSetting): void;
  /** What the port resolves to with `value` applied (drives option filtering). */
  effective?: ResolvedPort;
  /** What the port resolves to without `value` (shown as "inherit (…)"). */
  inherited?: ResolvedPort;
  /**
   * Breakout profile: only cage + connector matter — no cable pick, no DAC/AEC/AOC reach (an empty cage's
   * connector is the cage itself; direct-attach cables are chosen in the Rack Designer cabling view).
   */
  profile?: boolean;
}

const field = (v: string | undefined) => (v === undefined ? INHERIT : v);
const unfield = (v: string) => (v === INHERIT ? undefined : v);

/**
 * Speed → Module Type → Module → (cable) for one port or group.
 * - Module Type: None, or a reach class the cage takes at <= port speed (2xDR4, 2xLR4, DR4…; variants such as
 *   "2xDR4 LPO" / "2 km" and PSM4 fold into their type). The cable connector follows from it and is shown.
 *   None leaves the cage empty: the connector is the cage form factor (OSFP, QSFP-DD…).
 * - Module (when a type is set): every module of that type the cage takes (QSFP-DD takes QSFP56 / QSFP28, not
 *   the reverse) at <= port speed — "auto" picks the one at the breakout's speed.
 * Rack Designer (not `profile`) also offers DAC / AEC / AOC and the cable. CPO/NPO ports pick the engine reach.
 */
export function PortSettingFields({ lib, group, value, onChange, effective, inherited, profile }: Props) {
  if (group.role === 'laser') return <LaserModuleField lib={lib} group={group} value={value} onChange={onChange} inherited={inherited} />;
  if (!ROLE_TRAITS[group.role].pluggable) {
    return <p className="muted">{`${ROLE_TRAITS[group.role].label} ports have no speed or reach settings.`}</p>;
  }
  const inh = (s?: string) => `inherit (${s ?? 'none'})`;
  const connector = connectorText(group, effective);
  const set = (patch: PortSetting) => onChange({ ...value, ...patch });
  if (!supportsBreakoutModes(group) || group.passThroughOf) {
    if (profile) {
      return <p className="muted">Passive fiber ports have no speed or reach settings.</p>;
    }
    const passiveCables = compatibleCables(lib, group, undefined, undefined, undefined);
    const stalePassiveCable =
      value.cableId && !passiveCables.some((c) => c.id === value.cableId)
        ? lib.cableMedia.get(value.cableId)
        : undefined;
    const stalePassiveMissingId =
      value.cableId && !stalePassiveCable && !passiveCables.some((c) => c.id === value.cableId)
        ? value.cableId
        : undefined;
    const inheritedPassiveCable =
      inherited?.cableId && passiveCables.some((c) => c.id === inherited.cableId)
        ? lib.cableMedia.get(inherited.cableId)?.name
        : undefined;
    return (
      <>
        <p className="muted">{`Connector Type: ${connector}`}</p>
        <SelectField label={`Cable (fits ${connector})`}
          value={field(value.cableId)}
          options={[
            { value: INHERIT, label: inh(inheritedPassiveCable) },
            { value: NONE, label: 'none' },
            ...(stalePassiveCable ? [{ value: stalePassiveCable.id, label: `${stalePassiveCable.name} (incompatible)` }] : []),
            ...(stalePassiveMissingId ? [{ value: stalePassiveMissingId, label: `${stalePassiveMissingId} (unknown)` }] : []),
            ...passiveCables.map((c) => ({ value: c.id, label: c.name })),
          ]}
          onChange={(v) => set({ cableId: unfield(v) })} />
      </>
    );
  }
  const engine = Boolean(group.opticalEngine);
  const mode = effective?.mode ?? value.mode ?? modesOf(group)[0];
  const types = reachOptions(lib, group, mode).filter((r) => !profile || !directAttachType(r))
    .sort((x, y) => Number(!!directAttachType(y)) - Number(!!directAttachType(x)) || reachOrder(x) - reachOrder(y));
  const type = effective?.reach && !directAttachType(effective.reach) ? moduleType(effective.reach) : undefined;
  const label = (r?: string) => (r && !directAttachType(r) ? moduleTypeLabel(moduleType(r), group.speedGbps) : r);
  const modules = type && !engine ? modulesOfType(lib, group, type) : [];
  const staleModule =
    !engine && value.opticId && !modules.some((o) => o.id === value.opticId)
      ? lib.optics.get(value.opticId)
      : undefined;
  const staleMissingId =
    !engine && value.opticId && !staleModule && !modules.some((o) => o.id === value.opticId)
      ? value.opticId
      : undefined;
  const cables = compatibleCables(lib, group, effective?.optic, effective?.reach, mode);
  const staleCable =
    !profile && value.cableId && !cables.some((c) => c.id === value.cableId)
      ? lib.cableMedia.get(value.cableId)
      : undefined;
  const staleMissingCableId =
    !profile && value.cableId && !staleCable && !cables.some((c) => c.id === value.cableId)
      ? value.cableId
      : undefined;
  const inheritedCable =
    inherited?.cableId && cables.some((c) => c.id === inherited.cableId)
      ? lib.cableMedia.get(inherited.cableId)?.name
      : undefined;
  const setWithCableCheck = (patch: PortSetting) => {
    const merged: PortSetting = { ...value, ...patch };
    if (profile || !merged.cableId) {
      onChange(merged);
      return;
    }
    const nextMode =
      (merged.mode && isModeAllowed(group, merged.mode) ? merged.mode : inherited?.mode) ?? modesOf(group)[0];
    const inheritedPinnedOpticId = inherited && !inherited.autoOptic ? inherited.optic?.id : undefined;
    const rawOpticId = merged.opticId !== undefined ? merged.opticId || undefined : inheritedPinnedOpticId;
    const rawReach = merged.reach !== undefined ? merged.reach || undefined : inherited?.reach;
    const nextOptic = isEnginePort(group) ? undefined : pickOptic(lib, group, nextMode, rawReach, rawOpticId);
    const nextReach = group.role === 'laser' ? undefined : rawReach ?? nextOptic?.reach;
    const media = lib.cableMedia.get(merged.cableId);
    if (!media || !portCableFits(group, media, nextOptic, nextReach, nextMode)) {
      onChange({ ...merged, cableId: undefined });
      return;
    }
    onChange(merged);
  };

  return (
    <>
      <SelectField label="Speed / breakout" value={field(value.mode)}
        options={[{ value: INHERIT, label: inh(inherited && speedLabel(inherited.mode)) }, ...modesOf(group).map((m) => ({ value: m, label: speedLabel(m) || m }))]}
        onChange={(v) => setWithCableCheck({ mode: unfield(v), opticId: undefined })} />
      <SelectField label={engine ? `Reach (${group.opticalEngine!.toUpperCase()} engine)` : 'Module Type'} value={field(engine ? value.reach : label(value.reach))}
        options={[
          { value: INHERIT, label: inh(inherited?.reach ? label(inherited.reach) : inherited ? 'None' : undefined) },
          { value: NONE, label: engine ? 'unset' : 'None' },
          ...types.map((r) => ({ value: r, label: r })),
        ]}
        onChange={(v) => setWithCableCheck({ reach: unfield(v), opticId: undefined })} />
      {(modules.length > 0 || Boolean(staleModule || staleMissingId)) && (
        <SelectField label="Module" value={field(value.opticId)}
          options={[
            { value: INHERIT, label: effective?.optic && effective.autoOptic ? `auto: ${effective.optic.name}` : inh(inherited?.optic?.name) },
            ...(staleModule ? [{ value: staleModule.id, label: `${staleModule.name} (incompatible)` }] : []),
            ...(staleMissingId ? [{ value: staleMissingId, label: `${staleMissingId} (unknown)` }] : []),
            ...modules.map((o) => ({ value: o.id, label: `${o.name}${o.formFactor !== group.formFactor ? ` (${o.formFactor} in ${group.formFactor})` : ''}` })),
          ]}
          onChange={(v) => setWithCableCheck({ opticId: unfield(v) })} />
      )}
      <p className="muted">{`Connector Type: ${connector}`}</p>
      {!profile && (
        <SelectField label={`Cable (fits ${connector})`}
          value={field(value.cableId)}
          options={[
            { value: INHERIT, label: inh(inheritedCable) },
            { value: NONE, label: 'none' },
            ...(staleCable ? [{ value: staleCable.id, label: `${staleCable.name} (incompatible)` }] : []),
            ...(staleMissingCableId ? [{ value: staleMissingCableId, label: `${staleMissingCableId} (unknown)` }] : []),
            ...cables.map((c) => ({ value: c.id, label: c.name })),
          ]}
          onChange={(v) => set({ cableId: unfield(v) })} />
      )}
      {!engine && missingModule(lib, group, mode, effective) && <p className="muted">{missingModule(lib, group, mode, effective)}</p>}
    </>
  );
}

/** The port's cable connector(s): the module's ("2x MPO-12", "LC"), else the reach's, else the cage itself ("OSFP"). */
function connectorText(group: PortGroup, eff?: ResolvedPort): string {
  if (isEnginePort(group)) return group.formFactor;
  if (eff?.optic?.fiberConnector) return eff.optic.fiberConnector;
  return cableConnector(group, undefined, eff?.reach) ?? group.formFactor;
}

/** External laser source cages (CPO): only a cage-compatible module choice (matching form factor + heat sink). */
function LaserModuleField({ lib, group, value, onChange, inherited }: Omit<Props, 'effective'>) {
  const modules = compatibleOptics(lib, group, '');
  const staleModule =
    value.opticId && !modules.some((o) => o.id === value.opticId)
      ? lib.optics.get(value.opticId)
      : undefined;
  const staleMissingId =
    value.opticId && !staleModule && !modules.some((o) => o.id === value.opticId)
      ? value.opticId
      : undefined;
  return (
    <SelectField label={`Laser module (${group.formFactor})`} value={field(value.opticId)}
      options={[
        { value: INHERIT, label: `inherit (${inherited?.optic?.name ?? 'none'})` },
        { value: NONE, label: 'none (empty cage)' },
        ...(staleModule ? [{ value: staleModule.id, label: `${staleModule.name} (incompatible)` }] : []),
        ...(staleMissingId ? [{ value: staleMissingId, label: `${staleMissingId} (unknown)` }] : []),
        ...modules.map((o) => ({ value: o.id, label: `${o.name}${o.formFactor !== group.formFactor ? ` (${o.formFactor} in ${group.formFactor})` : ''}` })),
      ]}
      onChange={(v) => onChange({ ...value, opticId: unfield(v) })} />
  );
}

/** Hint when the chosen speed/reach has no module in the catalog. */
function missingModule(lib: Library, group: PortGroup, mode: string, eff?: ResolvedPort): string | undefined {
  if (!eff?.reach || eff.optic || directAttachType(eff.reach)) return undefined;
  return compatibleOptics(lib, group, mode).length
    ? `No ${eff.reach} module for ${group.formFactor} at ${mode} in the catalog.`
    : `No module in the catalog fits ${group.formFactor} at ${mode}.`;
}
