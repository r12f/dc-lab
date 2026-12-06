import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_CATALOG } from '../catalog';
import { withPassThrough } from '../domain/device/ports';
import { DEVICE_TEMPLATES } from '../domain/device/templates';
import { CABLE_SCHEMA, OPTIC_SCHEMA } from '../domain/optics/types';
import { parseOpenedFile, serializeDevice, serializeProject } from '../domain/project/serializer';
import { RACK_SCHEMA } from '../domain/rack/types';
import { projectFiles, setCanWriteBackOverride } from '../io/gateway';
import { useAppStore } from '../state/store';
import { device, project } from '../test/builders';
import { cleanup, findButtonByText, render } from '../test/ui';
import { TopBar } from './top-bar';

const origOpenFolder = projectFiles.openFolder;
const origOpenFile = projectFiles.openFile;
const origPickSaveFolder = projectFiles.pickSaveFolder;
const origLastModified = projectFiles.lastModified;
const origWriteFolder = projectFiles.writeFolder;
const origDirectoryOf = projectFiles.directoryOf;

afterEach(async () => {
  cleanup();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  projectFiles.openFolder = origOpenFolder;
  projectFiles.openFile = origOpenFile;
  projectFiles.pickSaveFolder = origPickSaveFolder;
  projectFiles.lastModified = origLastModified;
  projectFiles.writeFolder = origWriteFolder;
  projectFiles.directoryOf = origDirectoryOf;
  setCanWriteBackOverride(undefined);
  vi.restoreAllMocks();
  const clean = project();
  useAppStore.getState().setProject(clean);
  useAppStore.getState().bindFile(undefined, clean, undefined, undefined);
});

describe('TopBar Open file and Save conversion', () => {
  it('keeps legacy project@1 and single-item JSON files unbound on Open file… so Save (Ctrl+S) converts to a project@2 folder', async () => {
    setCanWriteBackOverride(true);

    const folderWrites: { folderName: string; writes: { path: string; text: string }[] }[] = [];
    let pickedCounter = 0;

    projectFiles.pickSaveFolder = async () => {
      pickedCounter += 1;
      return { kind: 'directory', name: `saved-folder-${pickedCounter}` };
    };
    projectFiles.lastModified = async () => undefined;
    projectFiles.directoryOf = () => ({
      list: async () => [],
      read: async () => ({ text: '', lastModified: 0 }),
    });
    projectFiles.writeFolder = async (ref, writes) => {
      folderWrites.push({ folderName: ref.name, writes: [...writes] });
      return Object.fromEntries(writes.map((w, idx) => [w.path, 1000 + idx]));
    };

    const { container, doc } = await render(<TopBar />);

    const clickOpenFile = async () => {
      act(() => {
        const caret = container.queryAll((el) => el.getAttribute('aria-label') === 'Open menu')[0];
        expect(caret, 'Expected Open menu caret').toBeDefined();
        caret!.dispatch('click');
      });
      await act(async () => {
        const item = container.queryAll((el) => el.tagName === 'BUTTON' && el.textContent.includes('Open file…'))[0];
        expect(item, 'Expected Open file… menu item').toBeDefined();
        item!.dispatch('click');
      });
    };
    const fileStatusText = () => container.queryAll((el) => el.classList.contains('file-name'))[0]?.textContent;

    const existingProject = project({ name: 'Campus Lab', devices: [device({ id: 'sw-1' })] });
    projectFiles.openFile = async () => ({
      ref: { name: 'campus-lab.dclab.json', handle: { kind: 'file', name: 'campus-lab.dclab.json' } } as never,
      text: serializeProject(existingProject),
    });

    await clickOpenFile();
    expect(useAppStore.getState().file).toBeUndefined();
    expect(fileStatusText()).toBe('unsaved');

    await act(async () => {
      findButtonByText(container, 'Save')!.click();
    });
    expect(folderWrites).toHaveLength(1);
    expect(folderWrites[0]!.folderName).toBe('saved-folder-1');
    expect(
      (JSON.parse(folderWrites[0]!.writes.find((w) => w.path === 'main.dclab.json')!.text) as { schema: string }).schema,
    ).toBe('dc-lab/project@2');
    expect(fileStatusText()).toBe('saved-folder-1');

    const rawPatchPanel = DEVICE_TEMPLATES.find((t) => t.id === 'patch-panel')!.build('new-patch-panel');
    const singleItemFiles: { name: string; text: string }[] = [
      { name: 'new-patch-panel.json', text: serializeDevice(withPassThrough(rawPatchPanel)) },
      { name: 'rack.json', text: JSON.stringify({ schema: RACK_SCHEMA, ...BUILTIN_CATALOG.racks[0] }) },
      { name: 'optic.json', text: JSON.stringify({ schema: OPTIC_SCHEMA, ...BUILTIN_CATALOG.optics[0] }) },
      { name: 'cable.json', text: JSON.stringify({ schema: CABLE_SCHEMA, ...BUILTIN_CATALOG.cableMedia[0] }) },
    ];

    for (const itemFile of singleItemFiles) {
      expect(parseOpenedFile(itemFile.text).kind).toBe('item');
      folderWrites.length = 0;

      projectFiles.openFile = async () => ({
        ref: { name: itemFile.name, handle: { kind: 'file', name: itemFile.name } } as never,
        text: itemFile.text,
      });

      await clickOpenFile();
      expect(useAppStore.getState().file).toBeUndefined();
      expect(fileStatusText()).toBe('unsaved');
      expect(container.queryAll((el) => el.getAttribute('aria-label') === 'Reload')[0]!.disabled).toBe(true);

      await act(async () => {
        doc.defaultView.dispatch('keydown', { key: 's', ctrlKey: true });
      });

      expect(folderWrites).toHaveLength(1);
      expect(
        (JSON.parse(folderWrites[0]!.writes.find((w) => w.path === 'main.dclab.json')!.text) as { schema: string })
          .schema,
      ).toBe('dc-lab/project@2');
      expect(fileStatusText()).toMatch(/^saved-folder-/);
    }

    const legacyWithDroppedProfile = JSON.stringify({
      schema: 'dc-lab/project@1',
      name: 'Dropped Profile Lab',
      builtinProfiles: { 'unknown-switch': { breakoutProfiles: [] } },
    });
    projectFiles.openFile = async () => ({
      ref: { name: 'dropped-profile.dclab.json', handle: { kind: 'file', name: 'dropped-profile.dclab.json' } } as never,
      text: legacyWithDroppedProfile,
    });
    await clickOpenFile();
    expect(container.queryAll((el) => el.getAttribute('id') === 'folder-problems-title')[0]?.textContent).toBe(
      'Project load problems',
    );
    expect(container.textContent).toContain('unknown-switch');
  });
});
