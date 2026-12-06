import { describe, expect, it } from 'vitest';
import { BUILTIN_CATALOG_FOR_TESTS } from './catalog-fixture';
import { Library } from '../library/library';
import { emptyProject } from '../project/types';
import { cageOf, dataPorts, topoHardware } from '../topo/hardware';
import { parseVirtual, topologyBom } from '../topo/virtual';
import { layoutFace, SMALL_PORT, type Box } from '../../features/devices/drawing/faceplate-layout';
import { newDesign } from '../design/factory';
import { newPlacement } from '../design/placement';
import { applicableCables, placementConnectors, planAssignments, planCable } from '../design/cable-assign';
import { PSU_GROUP_ID } from '../device/ports';
import { computeRackMetrics } from '../design/metrics';
import { designIssues } from '../design/issues';
import { migrateProjectJson } from '../project/migrate';
import { normalizeProject } from '../project/serializer';

function boxesOverlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe('GPU compute generations, MGX power shelves, 2RU 3-phase PDU, and racks', () => {
  const lib = new Library(BUILTIN_CATALOG_FOR_TESTS, emptyProject());

  it('resolves unprefixed p1..p4 to backend (be/1..4) and fe1..feN to frontend (fe/1..N) across compute devices', () => {
    for (const id of [
      'gpu-server-8ru-4x800g',
      'gpu-tray-1ru-lc-4x800g',
    ]) {
      const d = lib.devices.get(id)!;
      const data = dataPorts(d);
      // Every data/mgmt/console port group id ends with a letter so `portNumber` never merges group digits with port index.
      for (const g of d.ports.filter((p) => p.role !== 'outlet')) {
        expect(g.id, `${id}:${g.id}`).toMatch(/[a-z]$/i);
      }
      expect(cageOf(d, data, 'p1')?.ref, id).toBe('be/1');
      expect(cageOf(d, data, 'p4')?.ref, id).toBe('be/4');
      expect(cageOf(d, data, 'fe1')?.ref, id).toBe('fe/1');
      expect(cageOf(d, data, 'fe2')?.ref, id).toBe('fe/2');
      // Management RJ45 ports are excluded from `dataPorts`.
      expect(data.every((p) => p.group.role === 'data'), id).toBe(true);
    }
    const srv = lib.devices.get('gpu-server-8ru-4x800g')!;
    const srvData = dataPorts(srv);
    expect(srvData).toHaveLength(10); // 4 be + 4 fe + 2 ibmgmt
    expect(cageOf(srv, srvData, 'ibmgmt1')?.ref).toBe('ibmgmt/1');
    expect(cageOf(srv, srvData, 'ibmgmt2')?.ref).toBe('ibmgmt/2');
  });

  it('produces zero overlapping port or PSU boxes on both faces of every fixture device', () => {
    for (const d of BUILTIN_CATALOG_FOR_TESTS.devices) {
      const f0 = layoutFace(d, 'front');
      const r0 = layoutFace(d, 'rear');
      const sharedW = Math.max(f0.width, r0.width);
      for (const face of ['front', 'rear'] as const) {
        const layout = layoutFace(d, face, sharedW);
        const boxes: { tag: string; box: Box }[] = [
          ...layout.ports.map((p) => ({ tag: p.ref, box: p })),
          ...layout.psus.map((p, i) => ({ tag: `psu/${i + 1}`, box: p })),
        ];
        for (const { tag, box } of boxes) {
          expect(box.x, `${d.id} ${face} ${tag}`).toBeGreaterThanOrEqual(0);
          expect(box.y, `${d.id} ${face} ${tag}`).toBeGreaterThanOrEqual(0);
          expect(box.x + box.w, `${d.id} ${face} ${tag}`).toBeLessThanOrEqual(layout.width);
          expect(box.y + box.h, `${d.id} ${face} ${tag}`).toBeLessThanOrEqual(layout.height);
        }
        for (let i = 0; i < boxes.length; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            expect(
              boxesOverlap(boxes[i].box, boxes[j].box),
              `${d.id} ${face}: ${boxes[i].tag} overlaps ${boxes[j].tag}`,
            ).toBe(false);
          }
        }
        for (const p of layout.ports) {
          if (p.group.role === 'mgmt' || p.group.role === 'console' || p.group.role === 'outlet') {
            expect({ w: p.w, h: p.h }, `${d.id} ${p.ref}`).toEqual(SMALL_PORT);
          }
        }
      }
    }
  });

  it('assembles a 4-server 800mm rack with 2x 2RU 3-phase PDUs and 24 C19-C20 cords with zero design issues', () => {
    const design = newDesign('gpu-8ru-rack', '8RU GPU Rack', 'server-48ru-800');
    const pdu1 = newPlacement('pdu1', 'pdu-horizontal-2ru-3ph', 'PDU1', { kind: 'rack', position: 1, face: 'front' });
    const pdu2 = newPlacement('pdu2', 'pdu-horizontal-2ru-3ph', 'PDU2', { kind: 'rack', position: 3, face: 'front' });
    design.placements.push(pdu1, pdu2);
    const servers = Array.from({ length: 4 }, (_, s) =>
      newPlacement(`srv${s + 1}`, 'gpu-server-8ru-4x800g', `GPU${s + 1}`, {
        kind: 'rack',
        position: 5 + s * 9,
        face: 'front',
      }),
    );
    design.placements.push(...servers);

    // Rear face exposes all 24 C19 outlets across the two 2RU PDUs and all 24 C20 PSU inlets across the four 8RU servers.
    const outlets = [pdu1, pdu2].flatMap((pdu) =>
      placementConnectors(lib, design, pdu, 'rear').filter((e) => e.portRef.startsWith('bank-')),
    );
    const inlets = servers.flatMap((srv) =>
      placementConnectors(lib, design, srv, 'rear').filter((e) => e.portRef.startsWith(`${PSU_GROUP_ID}/`)),
    );
    expect(outlets).toHaveLength(24);
    expect(inlets).toHaveLength(24);
    expect(outlets.every((e) => e.connector === undefined)).toBe(true);
    expect(inlets.every((e) => e.connector === undefined)).toBe(true);
    expect(applicableCables(lib, design, [inlets[0]], [outlets[0]]).map((c) => c.id)).toEqual(['power-c19-c20']);
    expect(planCable(lib, design, [inlets[0]], [outlets[0]], 'power-c19-c20', 'left').reversed).toBeFalsy();

    const leftPlan = planAssignments(lib, design, inlets.slice(0, 12), outlets.slice(0, 12), 'power-c19-c20', 'left');
    expect(leftPlan.error).toBeUndefined();
    design.cables.push(...leftPlan.runs.map((r, i) => ({ ...r, id: `pwr-l-${i + 1}` })));

    const rightPlan = planAssignments(lib, design, inlets.slice(12), outlets.slice(12), 'power-c19-c20', 'right');
    expect(rightPlan.error).toBeUndefined();
    design.cables.push(...rightPlan.runs.map((r, i) => ({ ...r, id: `pwr-r-${i + 1}` })));

    expect(design.cables).toHaveLength(24);
    const metrics = computeRackMetrics(lib, design);
    expect(metrics.usedUnits).toBe(36);
    expect(metrics.maxW).toBe(40800);
    expect(metrics.supplyCapacityW).toBe(69200);
    expect(metrics.deviceWeightKg).toBe(548);
    expect(metrics.warnings).toEqual([]);
    expect(designIssues(lib, design).count).toBe(0);
  });

  it('migrates gpu-tray-1ru-lc across all 6 project sites in migrateProjectJson and normalizeProject', () => {
    const topoBlockYaml = [
      'topology: mgx-pod',
      'version: 1',
      'device_set_groups:',
      '  compute:',
      '    role: GPU tray',
      '    count: 72',
      '    device_type: gpu-tray-1ru-lc   # legacy tray id',
      '    ports:',
      '      be: p{1-4}',
      '      fe: fe{1-2}',
      '  aux: { role: Canary, count: 2, device_type: gpu-tray-1ru-lc, ports: { be: p{1-4} } }',
      '',
    ].join('\n');

    const raw = {
      name: 'Legacy MGX Project',
      hiddenBuiltins: ['gpu-tray-1ru-lc', 'gpu-tray-1ru-lc--generic'],
      variants: [
        {
          id: 'gpu-tray-1ru-lc--generic',
          name: 'Legacy Generic Tray',
          target: 'device',
          itemId: 'gpu-tray-1ru-lc',
          vendor: 'Generic',
          model: 'Legacy Generic Tray',
          properties: { sku: 'GEN-1' },
        },
        {
          id: 'custom-tray-v1',
          name: 'Custom Tray SKU',
          target: 'device',
          itemId: 'gpu-tray-1ru-lc',
          vendor: 'Custom',
          model: 'CT-1',
        },
      ],
      builtinProperties: {
        'gpu-tray-1ru-lc': { assetTag: 'OLD-TYPE' },
        'gpu-tray-1ru-lc--generic': { sku: 'OLD-GENERIC' },
      },
      builtinProfiles: {
        'gpu-tray-1ru-lc': {
          defaultProfileId: 'be-2x800g',
          breakoutProfiles: [
            { id: 'default', name: 'Default', groupDefaults: {}, overrides: {} },
            {
              id: 'be-2x800g',
              name: 'Dual-plane 2x800G',
              groupDefaults: { be: { mode: '2x800G', reach: '2xDR4-2' } },
              overrides: {},
            },
          ],
        },
      },
      rackDesigns: [
        {
          id: 'r1',
          name: 'MGX Rack 1',
          templateId: 'mgx-48ru',
          placements: [
            {
              id: 't1',
              deviceId: 'gpu-tray-1ru-lc',
              label: 'SRV1',
              mount: { kind: 'rack', position: 1, face: 'front' },
              portSettings: {},
              groupSettings: {},
            },
          ],
          bomItems: {
            'gpu-tray-1ru-lc': 'gpu-tray-1ru-lc--generic',
          },
          bomSiAdjustable: {
            'gpu-tray-1ru-lc': true,
          },
          cables: [],
        },
      ],
      topologies: [
        {
          id: 'topo-1',
          name: 'MGX Pod',
          source: topoBlockYaml,
          bom: {
            items: {
              'gpu-tray-1ru-lc': 'gpu-tray-1ru-lc--generic',
            },
          },
        },
        {
          id: 'topo-draft',
          name: 'Draft',
          source: '# comment: device_type: gpu-tray-1ru-lc\ndevice_set_groups:\n  broken: [unclosed\n  c:\n    device_type: "gpu-tray-1ru-lc" # keep comment\n  proto:\n    device_type: constructor\n',
          bom: {
            devices: { c: 'gpu-tray-1ru-lc' },
            items: { 'gpu-tray-1ru-lc': 'custom-tray-v1' },
          },
        },
      ],
    };

    // Check `hiddenBuiltins` rename (and Object.prototype key safety) directly on `migrateProjectJson`.
    const migratedRaw = migrateProjectJson({
      ...raw,
      hiddenBuiltins: [...raw.hiddenBuiltins, 'constructor', 'constructor--generic'],
    });
    expect(migratedRaw.hiddenBuiltins).toEqual([
      'gpu-tray-1ru-lc-4x1600g',
      'gpu-tray-1ru-lc-4x1600g--generic',
      'constructor',
      'constructor--generic',
    ]);

    const baseTray = lib.devices.get('gpu-tray-1ru-lc-4x800g')!;
    const migratedTrayDef = {
      ...structuredClone(baseTray),
      id: 'gpu-tray-1ru-lc-4x1600g',
      ports: baseTray.ports.map((g) =>
        g.id === 'be' ? { ...g, speedGbps: 1600, breakoutModes: ['2x800G', '4x400G', '8x200G'] } : g,
      ),
    };
    const project = normalizeProject({
      ...raw,
      devices: [migratedTrayDef],
    });

    // 1. placements & variants (itemId + --generic id)
    expect(project.rackDesigns[0].placements[0].deviceId).toBe('gpu-tray-1ru-lc-4x1600g');
    expect(project.variants.map((v) => [v.id, v.itemId])).toEqual([
      ['gpu-tray-1ru-lc-4x1600g--generic', 'gpu-tray-1ru-lc-4x1600g'],
      ['custom-tray-v1', 'gpu-tray-1ru-lc-4x1600g'],
    ]);

    // 2. builtinProperties for present device merged into its Generic item and removed from builtinProperties
    expect(project.builtinProperties).toEqual({});
    expect(project.variants.find((v) => v.id === 'gpu-tray-1ru-lc-4x1600g--generic')?.properties).toEqual({
      assetTag: 'OLD-TYPE',
      sku: 'GEN-1',
    });

    // 3. rackDesigns[].bomItems (key & --generic value) & rackDesigns[].bomSiAdjustable
    expect(project.rackDesigns[0].bomItems).toEqual({
      'gpu-tray-1ru-lc-4x1600g': 'gpu-tray-1ru-lc-4x1600g--generic',
    });
    expect(project.rackDesigns[0].bomSiAdjustable).toEqual({
      'gpu-tray-1ru-lc-4x1600g': true,
    });

    // 4. builtinProfiles folded into project device (plus reach rename `2xDR4-2` -> `2xDR4+`)
    expect(project.builtinProfiles).toEqual({});
    const mergedTray = project.devices.find((d) => d.id === 'gpu-tray-1ru-lc-4x1600g')!;
    expect(mergedTray.defaultProfileId).toBe('be-2x800g');
    expect(mergedTray.breakoutProfiles[1].groupDefaults.be.reach).toBe('2xDR4+');

    // 5. topologies[].source bom: items (both current & legacy bom shapes)
    expect(topologyBom(project.topologies[0].source)?.items).toEqual({
      'gpu-tray-1ru-lc-4x1600g': 'gpu-tray-1ru-lc-4x1600g--generic',
    });
    expect(topologyBom(project.topologies[1].source)?.items).toEqual({
      'gpu-tray-1ru-lc-4x1600g': 'custom-tray-v1',
    });

    // 6. topologies[].source (block line with comment preserved, inline flow entry, and draft fallback)
    const migratedSrc = project.topologies[0].source;
    expect(migratedSrc).toContain('    device_type: gpu-tray-1ru-lc-4x1600g   # legacy tray id');
    expect(migratedSrc).toContain('device_type: gpu-tray-1ru-lc-4x1600g, ports:');
    expect(migratedSrc).not.toMatch(/gpu-tray-1ru-lc(?!-4x1600g)/);
    expect(project.topologies[1].source).toContain('# comment: device_type: gpu-tray-1ru-lc');
    expect(project.topologies[1].source).toContain('device_type: "gpu-tray-1ru-lc-4x1600g" # keep comment');
    expect(project.topologies[1].source).toContain('device_type: constructor\n');

    // Migrated topology compiles cleanly with zero hardware problems.
    const vt = parseVirtual(migratedSrc);
    expect(vt.problems).toEqual([]);
    const hw = topoHardware(new Library(BUILTIN_CATALOG_FOR_TESTS, project, [], project.builtinProperties, project.builtinProfiles), vt);
    for (const g of hw.values()) expect(g.problems).toEqual([]);
  });
});
