import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getNativeStorageDir } from './dataPaths.ts';

const STORAGE_ROOT = getNativeStorageDir();
const TEMP_CHUNKS_ROOT = path.resolve(STORAGE_ROOT, '.tmp-device-backup');

function assertConfinedUserDir(userId: string): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safeUser) {
    throw new Error('Invalid user storage identifier');
  }
  const dir = path.resolve(STORAGE_ROOT, safeUser);
  if (!dir.startsWith(STORAGE_ROOT + path.sep)) {
    throw new Error('Storage confinement check failed');
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function assertConfinedTempDir(userId: string, uploadId: string): string {
  const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeUpload = uploadId.replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!safeUser || !safeUpload) {
    throw new Error('Invalid device backup upload session identifier');
  }
  const dir = path.resolve(TEMP_CHUNKS_ROOT, safeUser, safeUpload);
  if (!dir.startsWith(TEMP_CHUNKS_ROOT + path.sep)) {
    throw new Error('Device backup temp path confinement check failed');
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function checkNativeStorageWritable(): { ok: boolean; error?: string } {
  try {
    fs.mkdirSync(STORAGE_ROOT, { recursive: true });
    const probePath = path.join(STORAGE_ROOT, `.write-probe-${crypto.randomBytes(6).toString('hex')}`);
    fs.writeFileSync(probePath, Buffer.from('ok'));
    fs.unlinkSync(probePath);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? `Sky Vault storage volume is unavailable: ${err.message}`
          : 'Sky Vault storage volume is unavailable.',
    };
  }
}

export function writeNativeFileBytes(
  userId: string,
  storageKey: string,
  bytes: Buffer,
): { sha256_checksum: string; size_bytes: number } {
  const userDir = assertConfinedUserDir(userId);
  const safeKey = path.basename(storageKey).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fullPath = path.resolve(userDir, safeKey);
  if (!fullPath.startsWith(userDir + path.sep)) {
    throw new Error('Invalid file path');
  }
  fs.writeFileSync(fullPath, bytes);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    sha256_checksum: sha256,
    size_bytes: bytes.byteLength,
  };
}

export function writeDeviceBackupChunk(
  userId: string,
  uploadId: string,
  partIndex: number,
  bytes: Buffer,
): number {
  if (!Number.isInteger(partIndex) || partIndex < 0 || partIndex > 100_000) {
    throw new Error('Invalid upload chunk index');
  }
  const tempDir = assertConfinedTempDir(userId, uploadId);
  const chunkPath = path.resolve(tempDir, `part-${partIndex}.bin`);
  if (!chunkPath.startsWith(tempDir + path.sep)) {
    throw new Error('Invalid chunk path');
  }
  fs.writeFileSync(chunkPath, bytes);
  return bytes.byteLength;
}

export async function assembleDeviceBackupToNativeStorage(
  userId: string,
  uploadId: string,
  partCount: number,
  storageKey: string,
): Promise<{ sha256_checksum: string; size_bytes: number }> {
  const tempDir = assertConfinedTempDir(userId, uploadId);
  const userDir = assertConfinedUserDir(userId);
  const safeKey = path.basename(storageKey).replace(/[^a-zA-Z0-9._-]/g, '_');
  const targetPath = path.resolve(userDir, safeKey);
  if (!targetPath.startsWith(userDir + path.sep)) {
    throw new Error('Invalid destination file path');
  }

  const hash = crypto.createHash('sha256');
  let totalBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(targetPath);
    out.on('error', reject);
    out.on('finish', resolve);

    (async () => {
      try {
        for (let i = 0; i < partCount; i++) {
          const partPath = path.resolve(tempDir, `part-${i}.bin`);
          if (!partPath.startsWith(tempDir + path.sep) || !fs.existsSync(partPath)) {
            throw new Error(`Missing upload chunk part ${i}`);
          }
          const chunkBuf = await fs.promises.readFile(partPath);
          hash.update(chunkBuf);
          totalBytes += chunkBuf.byteLength;
          if (!out.write(chunkBuf)) {
            await new Promise<void>((resDrain) => out.once('drain', resDrain));
          }
        }
        out.end();
      } catch (err) {
        out.destroy();
        reject(err);
      }
    })();
  });

  cleanupDeviceBackupTempDir(userId, uploadId);

  return {
    sha256_checksum: hash.digest('hex'),
    size_bytes: totalBytes,
  };
}

export function cleanupDeviceBackupTempDir(userId: string, uploadId: string): void {
  try {
    const safeUser = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeUpload = uploadId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!safeUser || !safeUpload) return;
    const dir = path.resolve(TEMP_CHUNKS_ROOT, safeUser, safeUpload);
    if (dir.startsWith(TEMP_CHUNKS_ROOT + path.sep) && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors
  }
}

export function readNativeFileBytes(userId: string, storageKey: string): Buffer | null {
  const userDir = assertConfinedUserDir(userId);
  const safeKey = path.basename(storageKey).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fullPath = path.resolve(userDir, safeKey);
  if (!fullPath.startsWith(userDir + path.sep) || !fs.existsSync(fullPath)) {
    return null;
  }
  return fs.readFileSync(fullPath);
}

export function deleteNativeFileBytes(userId: string, storageKey: string): void {
  const userDir = assertConfinedUserDir(userId);
  const safeKey = path.basename(storageKey).replace(/[^a-zA-Z0-9._-]/g, '_');
  const fullPath = path.resolve(userDir, safeKey);
  if (fullPath.startsWith(userDir + path.sep) && fs.existsSync(fullPath)) {
    fs.unlinkSync(fullPath);
  }
}
