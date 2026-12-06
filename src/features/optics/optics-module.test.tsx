import { describe, expect, it } from 'vitest';
import { project } from '../../test/builders';
import { renderModule } from '../../test/ui';
import { toKey as toOpticCatalogKey } from './catalog-ref';
import { OpticsModule } from './optics-module';

describe('OpticsModule sidebar direct-attach cable grouping', () => {
  it('renders DAC › OSFP speeds high to low (1.6T above 800G) and connector-family breakout folders', async () => {
    const view = await renderModule(<OpticsModule />, {
      project: project(),
      tab: 'optics',
      selected: { optics: toOpticCatalogKey({ catalog: 'cable', id: 'dac-1600g' }) },
    });

    const labels = view.container
      .querySelectorAll('.tree-folder .sidebar-item-name')
      .map((el) => el.textContent);

    const dacIdx = labels.indexOf('DAC');
    const aecIdx = labels.indexOf('AEC');
    expect(dacIdx).toBeGreaterThanOrEqual(0);
    expect(aecIdx).toBeGreaterThan(dacIdx);

    const dacSubtree = labels.slice(dacIdx + 1, aecIdx);
    expect(dacSubtree).toEqual([
      'OSFP',
      '1.6T',
      '800G',
      'QSFP-DD',
      'QSFP-DD<->2xQSFP',
      'QSFP',
      'SFP',
    ]);
    expect(dacSubtree.indexOf('1.6T')).toBeLessThan(dacSubtree.indexOf('800G'));
    expect(dacSubtree).not.toContain('QSFP-DD<->QSFP56');
    expect(dacSubtree).not.toContain('QSFP28');
    expect(dacSubtree).not.toContain('SFP28');
  });
});
