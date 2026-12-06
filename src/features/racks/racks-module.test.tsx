import { describe, expect, it } from 'vitest';
import { genericVariantId } from '../../domain/items/types';
import { project, rackFrame } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { toItemKey } from '../items/item-key';
import { RacksModule } from './racks-module';

describe('RacksModule', () => {
  it('disables Sidebar Duplicate when a Generic rack item is selected', async () => {
    const customRack = rackFrame({ id: 'new-rack', name: 'Acme Open Rack' });
    const view = await renderModule(<RacksModule />, {
      project: project({ racks: [customRack] }),
      tab: 'racks',
      selected: { racks: toItemKey(genericVariantId(customRack.id)) },
    });

    expect(view.container.querySelector('button[aria-label="Duplicate"]')!.disabled).toBe(true);
  });
});
