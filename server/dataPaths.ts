import path from 'node:path';

export function resolveStorageRoot(): string {
  const configured =
    process.env.SKYVAULT_DATA_DIR?.trim() || process.env.RENDER_DISK_PATH?.trim();
  if (configured) {
    return path.resolve(configured);
  }
  return process.cwd();
}

export function getDataDir(): string {
  return path.join(resolveStorageRoot(), '.skyvault-data');
}

export function getNativeStorageDir(): string {
  return path.join(resolveStorageRoot(), '.skyvault-native-storage');
}
