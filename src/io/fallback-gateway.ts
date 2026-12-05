import { pickDirectory, pickTextFile } from './download';
import type { FileGateway } from './file-gateway';

export const SAVE_FOLDER_UNSUPPORTED_TOOLTIP = 'Saving a project folder needs Chrome or Edge';

/** Browsers without directory File System Access (Firefox / Safari): read-only folder & file open. */
export const fallbackGateway: FileGateway = {
  canWriteBack: false,
  async openFolder() {
    const picked = await pickDirectory();
    return picked && { ref: { kind: 'directory', name: picked.name }, dir: picked.dir };
  },
  async openFile() {
    const file = await pickTextFile();
    return file && { ref: { name: file.name }, text: file.text };
  },
  async pickSaveFolder() {
    throw new Error(SAVE_FOLDER_UNSUPPORTED_TOOLTIP);
  },
  directoryOf() {
    return undefined;
  },
  async lastModified() {
    return undefined;
  },
  async writeFolder() {
    throw new Error(SAVE_FOLDER_UNSUPPORTED_TOOLTIP);
  },
};
