import type { DeviceDefinition } from './types';
import { canHaveZeroHeight, categoryPickerLabel } from './categories';
import { isModeFeasible, validateProfile } from './breakout';
import { PSU_GROUP_ID } from './ports';
import { isFiberConnector } from '../ports/form-factors';

export function validateDevice(device: DeviceDefinition): string[] {
  const errors: string[] = [];
  if (!device.id) errors.push('Missing id');
  if (device.height.units < 0) errors.push('Height must be >= 0');
  else if (device.height.units === 0 && !canHaveZeroHeight(device.category)) {
    errors.push(`${categoryPickerLabel(device.category)} height must be at least 1 ${device.height.system}`);
  }
  if (device.power.typicalW < 0) errors.push('Typical power must be >= 0');
  if (device.power.maxW < 0) errors.push('Max power must be >= 0');
  if (device.power.maxW < device.power.typicalW) errors.push('Max power is below typical power');
  if (device.category === 'pdu' && device.pdu) {
    if (device.pdu.voltageV < 0) errors.push('PDU voltage must be >= 0');
    if (device.pdu.inputCurrentA < 0) errors.push('PDU input current must be >= 0');
  }
  const ownGroups = device.ports.filter((g) => !g.passThroughOf);
  const ownIds = new Set<string>(ownGroups.map((g) => g.id));
  const seenOwnIds = new Set<string>();
  const claimedRearIds = new Set<string>();
  for (const g of ownGroups) {
    if (seenOwnIds.has(g.id)) errors.push(`Duplicate port group id "${g.id}"`);
    seenOwnIds.add(g.id);
    // A pass-through group's other-face id must be non-empty and must not clash with PSU, an own group, or another twin.
    if (g.passThrough) {
      const twin = g.passThrough.rearId.trim();
      if (!twin) {
        errors.push(`${g.label}: other-face group id is required`);
      } else if (twin === PSU_GROUP_ID || ownIds.has(twin) || claimedRearIds.has(twin)) {
        errors.push(`${g.label}: other-face id "${twin}" is already used`);
      }
      if (twin) claimedRearIds.add(twin);
    }
    if (isFiberConnector(g.formFactor) && !g.cableGender) errors.push(`${g.label}: set which ${g.formFactor} cable gender it takes (male / female)`);
    for (const m of g.breakoutModes) {
      if (!isModeFeasible(g, m)) errors.push(`${g.label}: ${m} exceeds ${g.speedGbps}G`);
    }
  }
  for (const p of device.breakoutProfiles) {
    errors.push(...validateProfile(device, p).map((e) => `Profile ${p.name}: ${e}`));
  }
  return errors;
}
