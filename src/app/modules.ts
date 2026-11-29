import type { ComponentType } from 'react';
import type { ModuleTab } from '../state/ui-slice';
import { DevicesModule } from '../features/devices/devices-module';
import { RacksModule } from '../features/racks/racks-module';
import { OpticsModule } from '../features/optics/optics-module';
import { DesignerModule } from '../features/designer/designer-module';
import { LayoutModule } from '../features/layout/layout-module';
import { TopoModule } from '../features/topo/topo-module';

export type IntegrationLevel = 'L10' | 'L11' | 'L12';

export interface ModuleDef {
  id: ModuleTab;
  label: string;
  level: IntegrationLevel;
  component: ComponentType;
}

export interface ModuleLevelGroup {
  level: IntegrationLevel;
  title: string;
  modules: readonly ModuleDef[];
}

export const LEVEL_DESCRIPTIONS: Record<IntegrationLevel, string> = {
  L10: 'L10 — Device & interconnect catalog (Devices, Optics & Cables)',
  L11: 'L11 — Rack templates & rack-level integration (Racks, Rack Designer)',
  L12: 'L12 — Data center floor layout & cluster topology (DC Layout, Topo Builder)',
};

/** Module registry: tab order, integration level, and the component rendered for each. */
export const MODULES: ModuleDef[] = [
  { id: 'devices', label: 'Devices', level: 'L10', component: DevicesModule },
  { id: 'optics', label: 'Optics & Cables', level: 'L10', component: OpticsModule },
  { id: 'racks', label: 'Racks', level: 'L11', component: RacksModule },
  { id: 'designer', label: 'Rack Designer', level: 'L11', component: DesignerModule },
  { id: 'layout', label: 'DC Layout', level: 'L12', component: LayoutModule },
  { id: 'topo', label: 'Topo Builder', level: 'L12', component: TopoModule },
];

const LEVEL_ORDER: readonly IntegrationLevel[] = ['L10', 'L11', 'L12'];

/** Modules grouped in left-to-right integration level order (`L10`, `L11`, `L12`). */
export const MODULE_GROUPS: readonly ModuleLevelGroup[] = LEVEL_ORDER.map((level) => ({
  level,
  title: LEVEL_DESCRIPTIONS[level],
  modules: MODULES.filter((m) => m.level === level),
}));
