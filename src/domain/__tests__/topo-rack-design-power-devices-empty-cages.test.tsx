import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { synthesizeDcLayoutFromTopo } from '../layout/from-topo';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { setGroupField } from '../topo/edit';
import {
  hardwareProblems,
  isItRackDesign,
  isLaserSourceOptic,
  isTopoGroupDevice,
  rackDesignProblems,
  topoHardware,
} from '../topo/hardware';
import { SAMPLE_TOPOLOGY } from '../topo/sample';
import { parseVirtual } from '../topo/virtual';
import { TopoEditor } from '../../features/topo/topo-editor';
import { compatibleGroupRackDesigns, TopoInspector } from '../../features/topo/topo-inspector';

function selectOptionsOf(html: string, ariaLabel: string): string[] {
  const escaped = ariaLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<select[^>]*aria-label="${escaped}"[^>]*>([\\s\\S]*?)<\\/select>`).exec(html);
  if (!match) return [];
  return [...match[1].matchAll(/<option[^>]*>([\s\S]*?)<\/option>/g)].map((m) => m[1]);
}

describe('Topo Builder IT rack-design validation, non-power device filtering, and empty-cage optic guard', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('excludes infrastructure (CDU/power/chiller) and 0-placement rack designs in TopoInspector and flags explicit non-IT rack_design in problems', () => {
    const cduWithSwitch = {
      ...newDesign('cdu-cooling-sidecar', 'CDU Cooling Sidecar', 'cdu-rack-sidecar', 'CDU'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const emptyItRack = newDesign('empty-it-rack', 'Empty IT Rack', 'network-42ru-600', 'NET');
    const pduOnlyItRack = {
      ...newDesign('pdu-only-it-rack', 'PDU-Only IT Rack', 'network-42ru-600', 'PDU'),
      placements: [
        newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const validTorRack = {
      ...newDesign('tor-switch-rack', 'ToR Switch Rack', 'network-42ru-600', 'TOR'),
      placements: [
        newPlacement('sw1', 'switch-64x800g-osfp', 'SW1', { kind: 'rack', position: 1, face: 'front' }),
      ],
    };
    const designs = [cduWithSwitch, emptyItRack, pduOnlyItRack, validTorRack];

    expect(isItRackDesign(lib, cduWithSwitch)).toBe(false);
    expect(isItRackDesign(lib, validTorRack)).toBe(true);

    // Neither `deviceType = undefined` nor `deviceType = switch-64x800g-osfp` offers CDU or 0-IT-placement racks:
    expect(compatibleGroupRackDesigns(lib, designs, undefined).map((x) => [x.design.id, x.count])).toEqual([
      ['tor-switch-rack', 1],
    ]);
    expect(
      compatibleGroupRackDesigns(lib, designs, 'switch-64x800g-osfp').map((x) => [x.design.id, x.count]),
    ).toEqual([['tor-switch-rack', 1]]);

    // Setting `rack_design: cdu-cooling-sidecar` in YAML marks it `(incompatible)` in TopoInspector AND reports a problem in TopoEditor:
    let src = setGroupField(SAMPLE_TOPOLOGY, 't0', ['device_type'], 'switch-64x800g-osfp');
    src = setGroupField(src, 't0', ['rack_design'], 'cdu-cooling-sidecar');
    const v = parseVirtual(src);
    const hw = topoHardware(lib, v);
    const problems = hardwareProblems(lib, v, hw, designs);

    expect(problems.map((p) => p.message)).toContain(
      'group t0: rack_design "CDU Cooling Sidecar" (cdu-cooling-sidecar) uses an infrastructure (cdu) rack template instead of an IT rack template',
    );

    // Agrees with `synthesizeDcLayoutFromTopo`:
    const synth = synthesizeDcLayoutFromTopo({ topo: v, rackDesigns: designs, lib });
    expect(synth.warnings).toContain(
      'Group "t0": rack design "CDU Cooling Sidecar" (cdu-cooling-sidecar) uses an infrastructure (cdu) rack template instead of an IT rack template.',
    );

    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        rackDesigns={designs}
        source={src}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(inspHtml, 'Rack design')).toEqual([
      'Auto (match from Rack Designer)',
      'CDU Cooling Sidecar (incompatible)',
      'ToR Switch Rack (1 placement)',
    ]);

    const editorHtml = renderToStaticMarkup(<TopoEditor value={src} problems={problems} onChange={() => {}} />);
    expect(editorHtml).not.toContain('No problems.');
    expect(editorHtml).toContain('uses an infrastructure (cdu) rack template instead of an IT rack template');

    // Empty IT rack without `device_type` also reports a clear problem when referenced explicitly:
    const emptyBoundSrc = setGroupField(SAMPLE_TOPOLOGY, 't0', ['rack_design'], 'empty-it-rack');
    const emptyBoundV = parseVirtual(emptyBoundSrc);
    expect(rackDesignProblems(lib, emptyBoundV, designs).map((p) => p.message)).toEqual([
      'group t0: rack_design "Empty IT Rack" (empty-it-rack) has no rack-mounted IT device placements',
    ]);
  });

  it('omits PDU, Power Shelf, cooling, facility, and filler devices from Category and Device type while keeping network, compute, patch, OCS, tester, and console equipment', () => {
    const eligibleCategories = new Set(
      lib.devices
        .items()
        .filter(isTopoGroupDevice)
        .map((d) => d.category),
    );
    expect([...eligibleCategories].sort()).toEqual([
      'console-server',
      'ocs',
      'other',
      'patch-panel',
      'server',
      'switch',
      'tester',
    ]);
    expect(eligibleCategories.has('pdu')).toBe(false);
    expect(eligibleCategories.has('power-shelf')).toBe(false);
    expect(eligibleCategories.has('dc-pdu')).toBe(false);
    expect(eligibleCategories.has('cdu')).toBe(false);
    expect(eligibleCategories.has('chiller')).toBe(false);
    expect(eligibleCategories.has('blanking-panel')).toBe(false);

    const v = parseVirtual(SAMPLE_TOPOLOGY);
    const hw = topoHardware(lib, v);
    const inspHtml = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={v}
        hardware={hw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    const catOptions = selectOptionsOf(inspHtml, 'Device category');
    expect(catOptions).not.toContain('PDU');
    expect(catOptions).not.toContain('PDU (room-level)');
    expect(catOptions).not.toContain('Power Shelf');
    expect(catOptions).not.toContain('CDU');
    expect(catOptions).not.toContain('Chiller');
    expect(catOptions).toContain('Switch');
    expect(catOptions).toContain('Server');
    expect(catOptions).toContain('Patch / Fiber Housing');
    expect(catOptions).toContain('OCS');
    expect(catOptions).toContain('Console Server');

    const devOptions = selectOptionsOf(inspHtml, 'Device type');
    expect(devOptions.some((o) => o.includes('PDU'))).toBe(false);
    expect(devOptions.some((o) => o.includes('Power Shelf'))).toBe(false);
  });

  it('offers zero transceivers when a device pool resolves zero cages, excludes ELSFP laser modules, and flags incompatible pool optics in problems', () => {
    const elsfp = lib.optics.get('elsfp-laser')!;
    expect(isLaserSourceOptic(elsfp)).toBe(true);

    // 1. Unset `device_type` still excludes ELSFP laser source modules from `Pool ... optic`:
    const sampleV = parseVirtual(SAMPLE_TOPOLOGY);
    const sampleInsp = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={SAMPLE_TOPOLOGY}
        virtual={sampleV}
        hardware={topoHardware(lib, sampleV)}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(sampleInsp, 'Pool down optic')).not.toContain('ELSFP external laser source');

    // 2. Out-of-range pool on a valid switch (`etp{65-68}` on a 64-port switch) resolves 0 cages -> offers ONLY `no optic`:
    const outOfRangeSrc = `device_set_groups:
  t0:
    role: tor
    count: 2
    device_type: switch-64x800g-osfp
    ports:
      valid_up: etp{1-4}
      oob_extra: etp{65-68}
`;
    const oorV = parseVirtual(outOfRangeSrc);
    const oorHw = topoHardware(lib, oorV);
    const oorInsp = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={outOfRangeSrc}
        virtual={oorV}
        hardware={oorHw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(oorInsp, 'Pool valid_up optic').length).toBeGreaterThan(1);
    expect(selectOptionsOf(oorInsp, 'Pool oob_extra optic')).toEqual(['no optic']);

    // 3. Hand-edited YAML with a PDU or out-of-range pool carrying `optic: osfp-800g-2xdr4-lpo-ihs` marks both `(incompatible)` and reports problems:
    const badPduOpticSrc = `device_set_groups:
  t0:
    role: tor
    count: 1
    device_type: pdu-vertical-3ph
    ports:
      down:
        ports: etp{1-4}
        optic: osfp-800g-2xdr4-lpo-ihs
`;
    const badV = parseVirtual(badPduOpticSrc);
    const badHw = topoHardware(lib, badV);
    const badMsgs = hardwareProblems(lib, badV, badHw).map((p) => p.message);
    expect(badMsgs).toContain(
      'group t0: device type "0U 3-Phase PDU 34.6kW 415V 60A" (pdu-vertical-3ph) is PDU hardware, not a topology device',
    );
    expect(badMsgs).toContain(
      'group t0: pool down: 800G OSFP 2xDR4 LPO IHS cannot be used because pool down resolves no cages on 0U 3-Phase PDU 34.6kW 415V 60A',
    );

    const badInsp = renderToStaticMarkup(
      <TopoInspector
        lib={lib}
        source={badPduOpticSrc}
        virtual={badV}
        hardware={badHw}
        selection={{ kind: 'group', name: 't0' }}
        onSelect={() => {}}
        onSource={() => {}}
      />,
    );
    expect(selectOptionsOf(badInsp, 'Device type')[1]).toBe('0U 3-Phase PDU 34.6kW 415V 60A (incompatible)');
    expect(selectOptionsOf(badInsp, 'Pool down optic')).toEqual([
      'no optic',
      '800G OSFP 2xDR4 LPO IHS (incompatible)',
    ]);
  });
});
