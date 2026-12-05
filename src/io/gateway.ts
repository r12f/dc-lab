import { fallbackGateway } from './fallback-gateway';
import type { FileGateway } from './file-gateway';
import { fsAccessGateway, supportsDirectoryAccess, supportsOpenFilePicker } from './fs-access-gateway';

const folderGateway = (): FileGateway => (supportsDirectoryAccess() ? fsAccessGateway : fallbackGateway);
const fileGateway = (): FileGateway => (supportsOpenFilePicker() ? fsAccessGateway : fallbackGateway);

let canWriteBackOverride: boolean | undefined;

export function setCanWriteBackOverride(value: boolean | undefined): void {
  canWriteBackOverride = value;
}

/** The project folder & file gateway for the current browser environment. */
export const projectFiles: FileGateway = {
  get canWriteBack(): boolean {
    return canWriteBackOverride ?? folderGateway().canWriteBack;
  },
  openFolder() {
    return folderGateway().openFolder();
  },
  openFile() {
    return fileGateway().openFile();
  },
  pickSaveFolder() {
    return folderGateway().pickSaveFolder();
  },
  directoryOf(ref) {
    return folderGateway().directoryOf(ref);
  },
  lastModified(ref, path) {
    return folderGateway().lastModified(ref, path);
  },
  writeFolder(ref, writes, options) {
    return folderGateway().writeFolder(ref, writes, options);
  },
};
