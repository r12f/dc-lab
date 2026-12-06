import type { ReactNode } from 'react';
import { ItemTabs } from '../items/item-tabs';
import type { DeviceDefinition } from '../../domain/device/types';
import { effectiveCatalogProperties } from '../../domain/items/variants';
import type { Library } from '../../domain/library/library';
import { serializeDevice } from '../../domain/project/serializer';
import { validateDevice } from '../../domain/device/validate';
import { ItemSource } from '../../ui/item-source';
import { WarningList } from '../../ui/stat-grid';
import { Button } from '../../ui/button';
import { downloadText } from '../../io/download';
import { useAppStore } from '../../state/store';
import { DeviceGeneralForm } from './device-general-form';
import { PowerInputForm } from './power-input-form';
import { PortGroupsEditor } from './port-groups-editor';
import { BreakoutProfilesEditor } from './breakout-profiles-editor';

interface Props {
  lib: Library;
  device: DeviceDefinition;
  onChange(device: DeviceDefinition): void;
  profileId?: string;
  onProfileChange(id: string | undefined): void;
  selectedPorts: ReadonlySet<string>;
  onSelectPorts(refs: string[]): void;
  /** Item editor or item list, shown in the Items tab. */
  header?: ReactNode;
  itemCount?: number;
  /** An item (not the item type) is selected: the Items tab is shown. */
  itemSelected?: boolean;
  /** Selected item id (`dc-lab/item@1`) when `itemSelected` is true. */
  selectedItemId?: string;
  /** Back to the item type (deselects the item). */
  onLeaveItem?(): void;
}

export function DeviceInspector(props: Props) {
  return (
    <ItemTabs items={props.header} itemCount={props.itemCount ?? 0} itemSelected={!!props.itemSelected}
      selectedItemId={props.selectedItemId}
      ownerSection="devices"
      onLeaveItem={() => props.onLeaveItem?.()}>
      <ItemTypeBody {...props} />
    </ItemTabs>
  );
}

function ItemTypeBody(props: Props) {
  const { device, onChange } = props;
  return (
    <>
      <ItemSource section="devices" itemId={device.id} />
      <WarningList warnings={validateDevice(device)} />
      <DeviceGeneralForm device={device} onChange={onChange} />
      <PowerInputForm device={device} onChange={onChange} />
      <PortGroupsEditor device={device} onChange={onChange} />
      <BreakoutProfilesEditor {...props} />
      <Button
        onClick={() => {
          const { propertyDefs } = useAppStore.getState().project;
          downloadText(
            `${device.id}.json`,
            serializeDevice(device, effectiveCatalogProperties(props.lib.variants, device.id), propertyDefs, props.lib.variants.of(device.id)),
          );
        }}
      >
        Export device JSON
      </Button>
    </>
  );
}
