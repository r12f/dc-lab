export interface AppBuildInfo {
  readonly version: string;
  readonly commit: string;
}

export const APP_BUILD_INFO: AppBuildInfo = {
  version: typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev',
  commit: typeof __APP_COMMIT__ === 'string' ? __APP_COMMIT__ : '',
};

export function formatBuildTooltip(version: string, commit: string): string {
  const cleanVersion = version.trim() || 'dev';
  const cleanCommit = commit.trim();
  const displayVersion = /^\d+\.\d+\.\d+/.test(cleanVersion) ? `v${cleanVersion}` : cleanVersion;
  if (!cleanCommit || cleanCommit === cleanVersion) {
    return `DC Lab ${displayVersion}`;
  }
  return `DC Lab ${displayVersion} · ${cleanCommit}`;
}
