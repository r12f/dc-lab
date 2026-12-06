import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { layoutDiagram } from '../../domain/topo/diagram';
import { parseVirtual } from '../../domain/topo/virtual';
import { TopoDiagramView } from './topo-diagram';

describe('TopoDiagramView', () => {
  it('renders SVG rule labels and link paths for <key>.index filtered diagrams', () => {
    const v = parseVirtual(`schema: dc-lab/topology@1
name: su-index-filter
device_set_groups:
  server:
    role: server
    count: 16
    partitions: [ { key: su, count: 2 }, { key: rack, count: 4 } ]
    ports: { oob: oob1 }
  collector:
    role: mgmt
    count: 2
    partitions: [ { key: su, count: 2 } ]
    ports: { down: p{1-8} }
topo:
  - name: collector-rack-subset
    from: { group: collector, key: "\${su}", ports: down }
    to:   { group: server,    key: "\${su}", filters: { su.index: 5-8 }, ports: oob }
    pattern: { type: mesh, per_pair: 1 }
`);
    const diagram = layoutDiagram(v);
    const svg = renderToStaticMarkup(
      <TopoDiagramView topo={v} diagram={diagram} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(svg).toContain('collector-rack-subset · 8 links');
    expect(svg).toMatch(/<g pointer-events="none"><path [^>]*d="M /);
  });
});
