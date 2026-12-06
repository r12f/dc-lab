import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, layoutDiagram, type DiagramView, type GroupBox } from '../../domain/topo/diagram';
import { setLinkField } from '../../domain/topo/edit';
import { SAMPLE_TOPOLOGY } from '../../domain/topo/sample';
import { parseVirtual } from '../../domain/topo/virtual';
import type { FakeElement } from '../../test/dom';
import { render } from '../../test/ui';
import { TopoDiagramView } from './topo-diagram';

describe('TopoDiagramView rendering, memoization, and pointer drag fallbacks', () => {
  it('renders intra-group mesh, missing map key rule text, multi-var sets, 1-device set boxes, and uneven pool usage', () => {
    const intraV = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 4, ports: { peer: osfp{1-8} } }
topo:
  - { name: t0-mesh, from: { group: t0, ports: peer }, to: { group: t0, ports: peer }, pattern: { type: mesh, per_pair: 1 } }
`);
    const intraHtml = renderToStaticMarkup(
      <TopoDiagramView topo={intraV} diagram={layoutDiagram(intraV)} view={{}} onView={() => {}} onSelect={() => {}} />,
    );
    expect(intraHtml).toContain('t0-mesh · 6 links');
    expect(intraHtml).toContain('peer 3/8 used');
    expect(intraHtml).toContain('<path ');

    const partialMapV = parseVirtual(
      setLinkField(SAMPLE_TOPOLOGY, 2, ['map'], [
        { from: ['1', '2'], to: '1' },
        { from: ['3', '4'], to: '2' },
      ]),
    );
    const partialMapHtml = renderToStaticMarkup(
      <TopoDiagramView
        topo={partialMapV}
        diagram={layoutDiagram(partialMapV, DEFAULT_OPTIONS)}
        view={{}}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(partialMapHtml).toContain('t1 plane → t2 (map needs to.key) · round-robin ? over ? x2');
    expect(partialMapHtml).not.toContain('1 t2  (map)');

    const multiVarV = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 8, partitions: [ { key: su, count: 2 }, { key: plane, count: 4, per: su } ], ports: { up: p{1-4} } }
  t1: { role: leaf, count: 4, partitions: [ { key: plane, count: 4 } ], ports: { down: p{1-8} } }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}.\${plane}", ports: up }
    to:   { group: t1, key: "\${plane}", ports: down }
    map:
      - { from: ["1.1", "2.1"], to: "1" }
      - { from: ["1.2", "2.2"], to: "2" }
      - { from: ["1.3", "2.3"], to: "3" }
      - { from: ["1.4", "2.4"], to: "4" }
    pattern: { type: mesh, per_pair: 1 }
`);
    const multiVarHtml = renderToStaticMarkup(
      <TopoDiagramView
        topo={multiVarV}
        diagram={layoutDiagram(multiVarV, DEFAULT_OPTIONS)}
        view={{}}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(multiVarHtml).toContain('su 1 · 4 dev');
    expect(multiVarHtml).toContain('su 2 · 4 dev');
    expect(multiVarHtml).not.toContain('0 dev');

    const oneDevV = parseVirtual(`device_set_groups:
  t0: { role: tor, count: 128, partitions: [ { key: su, count: 4 }, { key: plane, count: 32, per: su } ], ports: { up: u{1-32} } }
  t1: { role: leaf, count: 32, partitions: [ { key: plane, count: 32 } ], ports: { down: d{1-4} } }
  t0_uneven: { role: tor, count: 80, partitions: [ { key: pod, sizes: { a: 48, b: 16, c: 16 } }, { key: plane, count: 8, per: pod } ], ports: { up: p{1-8} } }
topo:
  - { name: t0-t1, from: { group: t0, key: "\${plane}", ports: up }, to: { group: t1, key: "\${plane}", ports: down }, pattern: { type: mesh, per_pair: 1 } }
`);
    const oneDevHtml = renderToStaticMarkup(
      <TopoDiagramView
        topo={oneDevV}
        diagram={layoutDiagram(oneDevV, { partition: { t0: 'su>plane', t0_uneven: 'pod>plane' }, ports: true })}
        view={{}}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(oneDevHtml).toContain('by su 4 x 32 › plane 32 x 1');
    expect(oneDevHtml).toContain('by plane 32 x 1');
    expect(oneDevHtml).toContain('plane 1 · 1 dev');
    expect(oneDevHtml).toContain('plane 32 · 1 dev');
    expect(oneDevHtml).toContain('by pod › plane<');
    expect(oneDevHtml).not.toContain('8 x 3.3');

    const unevenRrV = parseVirtual(`device_set_groups:
  leaf:  { role: leaf,  count: 16, partitions: [ { key: su, count: 2 } ],                  ports: { up: "qsfpdd1" } }
  spine: { role: spine, count: 6,  partitions: [ { key: su, sizes: { "1": 4, "2": 2 } } ], ports: { down: "qsfpdd{1-8}" } }
topo:
  - { name: leaf-spine, from: { group: leaf, key: "\${su}", ports: up }, to: { group: spine, key: "\${su}", ports: down }, pattern: { type: round-robin, per_pair: 1 } }
`);
    const unevenRrHtml = renderToStaticMarkup(
      <TopoDiagramView
        topo={unevenRrV}
        diagram={layoutDiagram(unevenRrV, DEFAULT_OPTIONS)}
        view={{}}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(unevenRrHtml).toContain('▼ down 4/8 used');
    expect(unevenRrHtml).toContain('each leaf 1 up · each spine ≤ 4 down');

    const unevenMapV = parseVirtual(`device_set_groups:
  t0: { role: tor,   count: 16, partitions: [ { key: su, sizes: { "1": 8, "2-3": 4 } } ], ports: { up: "qsfpdd1" } }
  t1: { role: spine, count: 2,  partitions: [ { key: pod, count: 2 } ],                   ports: { down: "qsfpdd{1-16}" } }
topo:
  - name: t0-t1
    from: { group: t0, key: "\${su}", ports: up }
    to:   { group: t1, key: "\${pod}", ports: down }
    map: [ { from: ["1"], to: "1" }, { from: ["2", "3"], to: "2" } ]
    pattern: { type: mesh, per_pair: 1 }
`);
    const unevenMapHtml = renderToStaticMarkup(
      <TopoDiagramView
        topo={unevenMapV}
        diagram={layoutDiagram(unevenMapV, DEFAULT_OPTIONS)}
        view={{}}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(unevenMapHtml).toContain('▼ down 8/16 used');
    expect(unevenMapHtml).toContain('each t0 1 up · each t1 8 down');
  });

  it('memoizes unchanged Group subtrees when selecting a link', async () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const baseDiagram = layoutDiagram(v, DEFAULT_OPTIONS);
    let serverBoxCaptionReads = 0;
    const baseBox: GroupBox = baseDiagram.boxes[0]!;
    const instrumentedBox: GroupBox = {
      ...baseBox,
      get caption() {
        serverBoxCaptionReads += 1;
        return baseBox.caption;
      },
    };
    const instrumentedDiagram = {
      ...baseDiagram,
      boxes: [instrumentedBox, ...baseDiagram.boxes.slice(1)],
    };

    const view = await render(
      <TopoDiagramView
        topo={v}
        diagram={instrumentedDiagram}
        view={{}}
        selection={undefined}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(serverBoxCaptionReads).toBeGreaterThan(0);
    const readsAfterMount = serverBoxCaptionReads;

    view.rerender(
      <TopoDiagramView
        topo={v}
        diagram={instrumentedDiagram}
        view={{}}
        selection={{ kind: 'link', index: 0 }}
        onView={() => {}}
        onSelect={() => {}}
      />,
    );
    expect(serverBoxCaptionReads).toBe(readsAfterMount);
  });

  it('drags boxes cleanly when getScreenCTM returns null or DOMPoint is unavailable', async () => {
    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const diagram = layoutDiagram(v, DEFAULT_OPTIONS);
    const views: DiagramView[] = [];
    const mounted = await render(
      <TopoDiagramView
        topo={v}
        diagram={diagram}
        view={{}}
        onView={(next) => views.push(next)}
        onSelect={() => {}}
      />,
    );

    const svg = mounted.container.querySelector('svg.drawing')!;
    const dragRect = mounted.container.queryAll(
      (el: FakeElement) => el.tagName === 'rect' && el.textContent.includes('Drag to move'),
    )[0]!;

    const origCtm = svg.getScreenCTM.bind(svg);
    svg.getScreenCTM = () => null;
    act(() => {
      dragRect.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
      mounted.doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 1, clientX: 150, clientY: 130 });
      mounted.doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 1, clientX: 150, clientY: 130 });
    });
    expect(views[views.length - 1]?.offsets?.server).toEqual({ dx: 50, dy: 30 });

    svg.getScreenCTM = origCtm;
    const g = globalThis as Record<string, unknown>;
    const savedDomPoint = g.DOMPoint;
    g.DOMPoint = undefined;
    try {
      act(() => {
        dragRect.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 200, clientY: 200 });
        mounted.doc.defaultView.dispatch('pointermove', { buttons: 1, pointerId: 2, clientX: 240, clientY: 225 });
        mounted.doc.defaultView.dispatch('pointerup', { button: 0, pointerId: 2, clientX: 240, clientY: 225 });
      });
    } finally {
      g.DOMPoint = savedDomPoint;
    }
    expect(views[views.length - 1]?.offsets?.server).toEqual({ dx: 40, dy: 25 });
  });
});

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
