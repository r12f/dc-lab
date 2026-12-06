import { BUILTIN_CATALOG } from '../catalog';
import { newDesign } from '../domain/design/factory';
import type { RackDesign } from '../domain/design/types';
import { isCoolingCategory, normalizeDeviceForCategory, traitsOf } from '../domain/device/categories';
import { normalizePortGroup } from '../domain/device/ports';
import {
  DEVICE_SCHEMA,
  type DeviceCategory,
  type DeviceDefinition,
  type DevicePower,
  type PduInput,
  type PortGroup,
  type PortRole,
  type PsuSpec,
} from '../domain/device/types';
import { Library, type CatalogSet } from '../domain/library/library';
import { isMultiFiber } from '../domain/optics/connectors';
import { emptyProject, type Project } from '../domain/project/types';
import { newRack, normalizeRack, type RackTemplate } from '../domain/rack/types';
import type { Height } from '../domain/units';

const ROLE_DEFAULTS: Record<PortRole, Pick<PortGroup, 'id' | 'label' | 'formFactor' | 'count' | 'speedGbps' | 'lanes' | 'face'>> = {
  data: { id: 'data', label: 'DATA', formFactor: 'OSFP', count: 4, speedGbps: 800, lanes: 8, face: 'front' },
  service: { id: 'service', label: 'SERVICE', formFactor: 'SFP+', count: 2, speedGbps: 10, lanes: 1, face: 'front' },
  mgmt: { id: 'mgmt', label: 'MGMT', formFactor: 'RJ45', count: 1, speedGbps: 1, lanes: 1, face: 'front' },
  console: { id: 'console', label: 'CONSOLE', formFactor: 'RJ45', count: 1, speedGbps: 0, lanes: 1, face: 'front' },
  laser: { id: 'laser', label: 'ELSFP', formFactor: 'ELSFP', count: 4, speedGbps: 0, lanes: 0, face: 'front' },
  outlet: { id: 'outlets', label: 'OUTLETS', formFactor: 'C13', count: 6, speedGbps: 0, lanes: 0, face: 'front' },
  inlet: { id: 'inlet', label: 'INLET', formFactor: 'C14', count: 2, speedGbps: 0, lanes: 0, face: 'rear' },
};

export function portGroup(overrides: Partial<PortGroup> = {}): PortGroup {
  const role: PortRole = overrides.role ?? 'data';
  const roleDefaults = ROLE_DEFAULTS[role];
  const formFactor = overrides.formFactor ?? (overrides.opticalEngine ? 'MMC-16' : roleDefaults.formFactor);
  const raw: PortGroup = {
    ...roleDefaults,
    role,
    formFactor,
    rows: 1,
    breakoutModes: [],
    ...overrides,
  };
  if (isMultiFiber(raw.formFactor) && !('cableGender' in overrides)) {
    raw.cableGender = 'male';
  }
  return normalizePortGroup(raw);
}

export interface DeviceOverrides extends Omit<Partial<DeviceDefinition>, 'height' | 'power' | 'psus' | 'pdu' | 'cooling'> {
  height?: Partial<Height>;
  power?: Partial<DevicePower>;
  psus?: Partial<PsuSpec> | undefined;
  pdu?: Partial<PduInput> | undefined;
  cooling?: Partial<{ capacityKw: number; pumpW: number }> | undefined;
}

function defaultPowerFor(category: DeviceCategory): DevicePower {
  const traits = traitsOf(category);
  if (traits.passive || traits.filler) return { typicalW: 0, maxW: 0 };
  if (traits.suppliesPower) return { typicalW: 50, maxW: 100, capacityW: 15000 };
  return { typicalW: 300, maxW: 500 };
}

function defaultPortsFor(category: DeviceCategory): PortGroup[] {
  const traits = traitsOf(category);
  if (traits.filler || traits.facility) return [];
  if (category === 'pdu') {
    return [portGroup({ role: 'outlet', bank: 'A', phase: 'L1', breakerA: 20 })];
  }
  if (category === 'patch-panel' || category === 'sidepod-patch-panel') {
    return [
      portGroup({
        id: 'lc',
        label: 'LC',
        role: 'data',
        formFactor: 'LC',
        count: 12,
        speedGbps: 0,
        lanes: 2,
        passThrough: { rearId: 'lc-r', rearLabel: 'LC (rear)' },
      }),
    ];
  }
  if (category === 'power-shelf' || category === 'cdu' || category === 'chiller') return [];
  return [portGroup()];
}

function defaultPsusFor(category: DeviceCategory): PsuSpec | undefined {
  const traits = traitsOf(category);
  if (traits.passive || traits.filler || traits.facility || category === 'pdu') return undefined;
  if (category === 'power-shelf') return { count: 2, layout: 'row', inlet: 'Busbar', ratedW: 5000 };
  return { count: 2, inlet: 'C14', ratedW: 1000 };
}

export function device(overrides: DeviceOverrides = {}): DeviceDefinition {
  const category: DeviceCategory = overrides.category ?? 'switch';
  const basePower = defaultPowerFor(category);
  const typicalW = overrides.power?.typicalW ?? basePower.typicalW;
  const maxW = overrides.power?.maxW ?? Math.max(basePower.maxW, typicalW);
  const capacityW = overrides.power && 'capacityW' in overrides.power ? overrides.power.capacityW : basePower.capacityW;
  const power: DevicePower = {
    typicalW,
    maxW,
    ...(capacityW !== undefined ? { capacityW } : {}),
  };

  const height: Height = {
    units: overrides.height?.units ?? 1,
    system: overrides.height?.system ?? 'RU',
  };

  const basePsu = defaultPsusFor(category);
  let psus: PsuSpec | undefined;
  if ('psus' in overrides) {
    psus = overrides.psus
      ? { count: 2, inlet: 'C14', ratedW: 1000, ...basePsu, ...overrides.psus }
      : undefined;
  } else {
    psus = basePsu;
  }

  let pdu: PduInput | undefined;
  if ('pdu' in overrides) {
    pdu = overrides.pdu
      ? { phases: 3, voltageV: 415, inputCurrentA: 32, inputPlug: 'IEC 60309 32A', ...overrides.pdu }
      : undefined;
  } else if (category === 'pdu') {
    pdu = { phases: 3, voltageV: 415, inputCurrentA: 32, inputPlug: 'IEC 60309 32A' };
  }

  let cooling: { capacityKw: number; pumpW: number } | undefined;
  if ('cooling' in overrides) {
    cooling = overrides.cooling ? { capacityKw: 100, pumpW: 500, ...overrides.cooling } : undefined;
  } else if (isCoolingCategory(category)) {
    cooling = { capacityKw: 100, pumpW: 500 };
  }

  const breakoutProfiles = overrides.breakoutProfiles ?? [
    { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
  ];
  const defaultProfileId = overrides.defaultProfileId ?? breakoutProfiles[0]?.id;

  const {
    height: _h,
    power: _pw,
    psus: _ps,
    pdu: _pd,
    cooling: _cl,
    ports: _pt,
    breakoutProfiles: _bp,
    defaultProfileId: _dp,
    ...rest
  } = overrides;
  void _h;
  void _pw;
  void _ps;
  void _pd;
  void _cl;
  void _pt;
  void _bp;
  void _dp;

  const raw: DeviceDefinition = {
    schema: DEVICE_SCHEMA,
    id: 'dev-1',
    name: 'Test Device',
    category,
    height,
    depthMm: 600,
    weightKg: 10,
    power,
    ports: overrides.ports ?? defaultPortsFor(category),
    breakoutProfiles,
    ...(defaultProfileId !== undefined ? { defaultProfileId } : {}),
    ...(psus !== undefined ? { psus } : {}),
    ...(pdu !== undefined ? { pdu } : {}),
    ...(cooling !== undefined ? { cooling } : {}),
    ...rest,
  };

  return normalizeDeviceForCategory(raw);
}

export function rackFrame(overrides: Partial<RackTemplate> = {}): RackTemplate {
  const base = newRack(overrides.id ?? 'rack-1');
  return normalizeRack({
    ...base,
    name: overrides.name ?? 'Test Rack Frame',
    ...overrides,
  });
}

export function rackDesign(overrides: Partial<RackDesign> = {}): RackDesign {
  const base = newDesign(
    overrides.id ?? 'design-1',
    overrides.name ?? 'Test Rack',
    overrides.templateId ?? 'rack-1',
    overrides.abbr ?? 'TR',
  );
  return {
    ...base,
    ...overrides,
  };
}

export function project(overrides: Partial<Project> = {}): Project {
  const base = emptyProject(overrides.name ?? 'Test project');
  return {
    ...base,
    ...overrides,
  };
}

export interface LibraryOverrides extends Partial<Project> {
  builtin?: Partial<CatalogSet>;
}

export function library(overrides: LibraryOverrides = {}): Library {
  const { builtin, ...projectOverrides } = overrides;
  const builtinCatalog: CatalogSet = {
    devices: builtin?.devices ?? [],
    racks: builtin?.racks ?? [...BUILTIN_CATALOG.racks],
    optics: builtin?.optics ?? [...BUILTIN_CATALOG.optics],
    cableMedia: builtin?.cableMedia ?? [...BUILTIN_CATALOG.cableMedia],
  };
  const proj = project(projectOverrides);
  return new Library(
    builtinCatalog,
    proj,
    proj.hiddenBuiltins,
    proj.builtinProperties,
    proj.builtinProfiles,
  );
}
