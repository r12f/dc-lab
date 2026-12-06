import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { emptyProject } from '../../../domain/project/types';
import { useAppStore } from '../../../state/store';
import { toKey as toOpticCatalogKey } from '../catalog-ref';
import { OpticsModule } from '../optics-module';

function folderLabels(html: string): string[] {
  const labels: string[] = [];
  const re = /class="tree-folder"[^>]*>.*?<span class="sidebar-item-name">([^<]*)<\/span>/g;
  for (const m of html.matchAll(re)) {
    labels.push(m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  }
  return labels;
}

describe('OpticsModule sidebar direct-attach cable grouping', () => {
  it('renders DAC › OSFP speeds high to low (1.6T above 800G) and connector-family breakout folders', () => {
    const initial = useAppStore.getInitialState();
    const prevProject = initial.project;
    const prevSelected = initial.selected;

    try {
      const nextSelected = {
        ...prevSelected,
        optics: toOpticCatalogKey({ catalog: 'cable', id: 'dac-1600g' }),
      };
      useAppStore.setState({ project: emptyProject(), selected: nextSelected });
      Object.assign(initial, {
        project: useAppStore.getState().project,
        selected: useAppStore.getState().selected,
      });

      const html = renderToStaticMarkup(<OpticsModule />);
      const labels = folderLabels(html);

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
    } finally {
      Object.assign(initial, { project: prevProject, selected: prevSelected });
      useAppStore.setState({ project: prevProject, selected: prevSelected });
    }
  });
});
