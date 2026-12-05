import type { ReactNode } from 'react';
import { ItemTabs } from '../items/item-tabs';
import type { DeviceDefinition } from '../../domain/device/types';
import { effectiveCatalogProperties } from '../../domain/items/variants';
import type { Library } from '../../domain/library/library';
import { serializeDevice } from '../../domain/project/serializer';
import { validateDevice } from '../../domain/device/validate';
import { ReadOnlyNotice } from '../../ui/read-only-notice';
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
  readOnly: boolean;
  onChange(device: DeviceDefinition): void;
  onDuplicate(): void;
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
  /** True when the selected item is a library-synthesized generic item of a built-in device. */
  selectedItemBuiltin?: boolean;
  /** Back to the item type (deselects the item). */
  onLeaveItem?(): void;
  /** Built-in device: saves profile edits to the project. */
  onProfilesChange?(device: DeviceDefinition): void;
  onResetProfiles?(): void;
}

export function DeviceInspector(props: Props) {
  return (
    <ItemTabs items={props.header} itemCount={props.itemCount ?? 0} itemSelected={!!props.itemSelected}
      selectedItemId={props.selectedItemId} selectedItemBuiltin={props.selectedItemBuiltin}
      ownerSection="devices"
      onLeaveItem={() => props.onLeaveItem?.()}>
      <ItemTypeBody {...props} />
    </ItemTabs>
  );
}

function ItemTypeBody(props: Props) {
  const { device, readOnly, onChange, onDuplicate } = props;
  return (
    <>
      <ItemSource section="devices" itemId={device.id} builtin={readOnly} />
      {readOnly && <ReadOnlyNotice onDuplicate={onDuplicate} />}
      <WarningList warnings={validateDevice(device)} />
      <fieldset disabled={readOnly} className="plain">
        <DeviceGeneralForm device={device} onChange={onChange} />
      </fieldset>
      <fieldset disabled={readOnly} className="plain">
        <PowerInputForm device={device} onChange={onChange} />
        <PortGroupsEditor device={device} onChange={onChange} />
      </fieldset>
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
