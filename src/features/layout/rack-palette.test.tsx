import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { library, rackDesign, rackFrame } from '../../test/builders';
import { RackPalette } from './rack-palette';

describe('RackPalette', () => {
  const frame = rackFrame({ id: 'net-48', name: 'Network Rack 48RU', units: 48 });
  const lib = library({ racks: [frame] });
  const designs = [
    rackDesign({ id: 'a', name: 'Rack AA', abbr: 'AA', templateId: frame.id }),
    rackDesign({ id: 'b', name: 'Rack BB', abbr: 'BB', templateId: frame.id }),
  ];
  const renderPalette = (picked: string | undefined, freeTiles: number, assignableRacks = freeTiles) =>
    renderToStaticMarkup(
      <RackPalette
        lib={lib}
        designs={designs}
        picked={picked}
        onPick={() => {}}
        freeTiles={freeTiles}
        assignableRacks={assignableRacks}
        onAssign={() => ({ error: false, lines: [] })}
      />,
    );

  it('lists every rack design as a draggable item under its frame name', () => {
    const html = renderPalette(undefined, 0);
    expect(html.match(/class="palette-item[^"]*" [^>]*draggable="true"/g)?.length).toBe(2);
    expect(html).toContain('Network Rack 48RU');
  });

  it('enables Assign when a rack is picked and fittable tiles are selected while reserving its slot', () => {
    expect(renderPalette(undefined, 2)).toContain('visibility:hidden');
    const html = renderPalette('b', 2, 2);
    expect(html).toContain('visibility:visible');
    expect(html).toMatch(/<button[^>]*>Assign 2 racks<\/button>/);
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Assign/);
    expect(renderPalette('b', 0, 0)).toMatch(/<button[^>]*disabled[^>]*>Assign rack<\/button>/);
  });

  it('labels the button with assignableRacks and disables it when free tiles cannot fit the picked design', () => {
    const doubleWide = renderPalette('b', 20, 10);
    expect(doubleWide).toMatch(/<button[^>]*>Assign 10 racks<\/button>/);
    expect(doubleWide).toContain('20 free tiles selected');

    const singleFit = renderPalette('b', 2, 1);
    expect(singleFit).toMatch(/<button[^>]*>Assign rack<\/button>/);
    expect(singleFit).not.toMatch(/<button[^>]*disabled[^>]*>Assign/);

    const noRoom = renderPalette('b', 1, 0);
    expect(noRoom).toMatch(/<button[^>]*disabled[^>]*>Assign rack<\/button>/);
    expect(noRoom).toContain('no room in selected tiles');
  });
});
