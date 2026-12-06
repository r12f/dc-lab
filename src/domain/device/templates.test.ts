import { describe, expect, it } from 'vitest';
import { library } from '../../test/builders';
import { compatibleCables } from '../ports/optic-match';
import { DEVICE_TEMPLATES } from './templates';
import { validateDevice } from './validate';

describe('DEVICE_TEMPLATES CPO and NPO switch defaults', () => {
  it('initializes valid cableGender on CPO and NPO switch templates with zero validation errors', () => {
    const lib = library();
    const cpo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-cpo')!.build('new-switch-cpo');
    const npo = DEVICE_TEMPLATES.find((t) => t.id === 'switch-npo')!.build('new-switch-npo');

    expect(validateDevice(cpo)).toEqual([]);
    expect(validateDevice(npo)).toEqual([]);
    expect(cpo.ports[0].cableGender).toBe('male');
    expect(npo.ports[0].cableGender).toBe('male');

    const cpoCableIds = compatibleCables(lib, cpo.ports[0], undefined, '2xDR4', '2x400G').map((c) => c.id);
    expect(cpoCableIds).toContain('mmc16-2xmpo8-y-smf');
    expect(cpoCableIds).not.toContain('mmc-smf');

    const laserPort = cpo.ports.find((p) => p.role === 'laser')!;
    expect(compatibleCables(lib, laserPort)).toEqual([]);
  });
});
