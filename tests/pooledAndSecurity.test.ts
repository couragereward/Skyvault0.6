import crypto from 'node:crypto';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setTestAdapterResolver } from '../server/pooled/adapters/factory.ts';
import { InMemoryTestStorageAdapter } from '../server/pooled/adapters/inMemoryAdapter.ts';
import {
  decryptPooledCredentials,
  encryptPooledCredentials,
  validateRemoteEndpointUrl,
  validateSftpHost,
} from '../server/pooled/credentialVault.ts';
import {
  completeResumableUpload,
  deletePooledFile,
  downloadPooledFile,
  ensureSkyVaultPaidAccountIfEligible,
  initResumableUpload,
  migrateAccountFiles,
  PoolFullError,
  saveResumableUploadPart,
  SkyVaultPaidAccessError,
  uploadPooledFileBuffer,
} from '../server/pooled/overflowEngine.ts';
import { pooledStore } from '../server/pooled/pooledStore.ts';
import type { S3Credentials } from '../server/pooled/types.ts';
import { workspaceStore } from '../server/workspaceStore.ts';

function makeS3Creds(bucket: string): S3Credentials {
  return {
    kind: 's3',
    preset: 'cloudflare_r2',
    endpoint: 'https://example-account.r2.cloudflarestorage.com',
    region: 'auto',
    bucket,
    accessKeyId: `AKIA_TEST_${bucket}`,
    secretAccessKey: `SECRET_TEST_${bucket}`,
    forcePathStyle: true,
  };
}

async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('SkyVault Pooled Storage, Overflow, Chunking & Security', () => {
  const createdUserIds: string[] = [];
  const adapterMap = new Map<string, InMemoryTestStorageAdapter>();
  const envBackup = { ...process.env };

  const registeredWorkspaceUserIds: string[] = [];

  function newTestUser(): string {
    const uid = `vitest-user-${crypto.randomUUID()}`;
    createdUserIds.push(uid);
    return uid;
  }

  beforeEach(() => {
    adapterMap.clear();
    setTestAdapterResolver((accountId) => adapterMap.get(accountId) ?? null);
    process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.ENCRYPTION_KEY_VERSION = 'v1';
  });

  afterEach(() => {
    setTestAdapterResolver(null);
    for (const uid of registeredWorkspaceUserIds.splice(0)) {
      workspaceStore.deleteUserAccount(uid);
    }
    for (const uid of createdUserIds.splice(0)) {
      pooledStore.deleteAllUserData(uid);
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in envBackup)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, envBackup);
  });

  it('overflows single-file upload from a full/smaller account #1 to account #2 and throws PoolFullError when exhausted', async () => {
    const userId = newTestUser();
    const acc1 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'cloudflare_r2',
      label: 'R2 Primary (Nearly Full)',
      quotaBytes: 50 * 1024,
      usedBytes: 30 * 1024, // 20 KB free
      credentials: makeS3Creds('bucket-1'),
      priority: 1,
    });
    const acc2 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'backblaze_b2',
      label: 'B2 Overflow',
      quotaBytes: 200 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('bucket-2'),
      priority: 2,
    });

    adapterMap.set(acc1.account.id, new InMemoryTestStorageAdapter({ maxBytes: 50 * 1024 }));
    adapterMap.set(acc2.account.id, new InMemoryTestStorageAdapter({ maxBytes: 200 * 1024 }));

    const payload = crypto.randomBytes(60 * 1024); // 60 KB fits single-file only in acc2
    const fileRec = await uploadPooledFileBuffer({
      userId,
      fileName: 'overflow-sample.bin',
      mimeType: 'application/octet-stream',
      buffer: payload,
    });

    expect(fileRec.isChunked).toBe(false);
    expect(fileRec.accountId).toBe(acc2.account.id);

    const accounts = pooledStore.listPublicAccountsForUser(userId);
    const updatedAcc2 = accounts.find((a) => a.id === acc2.account.id)!;
    expect(updatedAcc2.usedBytes).toBe(60 * 1024);

    // Next upload exceeding total combined free space (20 KB + 140 KB = 160 KB) must fail cleanly
    const tooLarge = crypto.randomBytes(180 * 1024);
    await expect(
      uploadPooledFileBuffer({
        userId,
        fileName: 'too-large.bin',
        mimeType: 'application/octet-stream',
        buffer: tooLarge,
      }),
    ).rejects.toBeInstanceOf(PoolFullError);
  });

  it('prevents concurrent uploads from overcommitting an account quota via atomic space reservation', async () => {
    const userId = newTestUser();
    const acc1 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'cloudflare_r2',
      label: 'Slot 1 (100 KB)',
      quotaBytes: 100 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('race-1'),
      priority: 1,
    });
    const acc2 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'storj',
      label: 'Slot 2 (100 KB)',
      quotaBytes: 100 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('race-2'),
      priority: 2,
    });

    adapterMap.set(acc1.account.id, new InMemoryTestStorageAdapter({ maxBytes: 100 * 1024 }));
    adapterMap.set(acc2.account.id, new InMemoryTestStorageAdapter({ maxBytes: 100 * 1024 }));

    const fileA = crypto.randomBytes(70 * 1024);
    const fileB = crypto.randomBytes(70 * 1024);

    const [resA, resB] = await Promise.all([
      uploadPooledFileBuffer({
        userId,
        fileName: 'race-a.bin',
        mimeType: 'application/octet-stream',
        buffer: fileA,
      }),
      uploadPooledFileBuffer({
        userId,
        fileName: 'race-b.bin',
        mimeType: 'application/octet-stream',
        buffer: fileB,
      }),
    ]);

    expect(new Set([resA.accountId, resB.accountId])).toEqual(
      new Set([acc1.account.id, acc2.account.id]),
    );

    const accounts = pooledStore.listPublicAccountsForUser(userId);
    for (const acc of accounts) {
      expect(acc.usedBytes).toBeLessThanOrEqual(acc.quotaBytes);
      expect(acc.reservedBytes).toBe(0);
    }
  });

  it('splits oversized files across multiple accounts, reassembles SHA-256 identically, and updates usedBytes on delete', async () => {
    const userId = newTestUser();
    const acc1 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'cloudflare_r2',
      label: 'Chunk 1 (40 KB)',
      quotaBytes: 40 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('chunk-1'),
      priority: 1,
    });
    const acc2 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'backblaze_b2',
      label: 'Chunk 2 (40 KB)',
      quotaBytes: 40 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('chunk-2'),
      priority: 2,
    });
    const acc3 = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'tigris',
      label: 'Chunk 3 (40 KB)',
      quotaBytes: 40 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('chunk-3'),
      priority: 3,
    });

    const ad1 = new InMemoryTestStorageAdapter({ maxBytes: 40 * 1024 });
    const ad2 = new InMemoryTestStorageAdapter({ maxBytes: 40 * 1024 });
    const ad3 = new InMemoryTestStorageAdapter({ maxBytes: 40 * 1024 });
    adapterMap.set(acc1.account.id, ad1);
    adapterMap.set(acc2.account.id, ad2);
    adapterMap.set(acc3.account.id, ad3);

    const original = crypto.randomBytes(100 * 1024); // 100 KB requires 40 + 40 + 20 split
    const originalSha = crypto.createHash('sha256').update(original).digest('hex');

    const fileRec = await uploadPooledFileBuffer({
      userId,
      fileName: 'split-video.mp4',
      mimeType: 'video/mp4',
      buffer: original,
    });

    expect(fileRec.isChunked).toBe(true);
    expect(fileRec.chunks?.length).toBe(3);

    const dl = await downloadPooledFile(userId, fileRec.id);
    const reassembled = await streamToBuffer(dl.stream);
    const reassembledSha = crypto.createHash('sha256').update(reassembled).digest('hex');
    expect(reassembled.byteLength).toBe(original.byteLength);
    expect(reassembledSha).toBe(originalSha);

    // Deleting a chunk remote object must trigger failure during chunked download
    await ad2.delete(fileRec.chunks![1].remoteKey);
    const brokenDl = await downloadPooledFile(userId, fileRec.id);
    await expect(streamToBuffer(brokenDl.stream)).rejects.toThrow();

    // Deleting the pooled file cleans remaining chunks and releases quota
    await deletePooledFile(userId, fileRec.id);
    expect(pooledStore.getFileForUser(fileRec.id, userId)).toBeNull();
    const afterDelete = pooledStore.listPublicAccountsForUser(userId);
    expect(afterDelete.find((a) => a.id === acc1.account.id)!.usedBytes).toBe(0);
    expect(afterDelete.find((a) => a.id === acc3.account.id)!.usedBytes).toBe(0);
  });

  it('supports idempotent chunked resumable upload sessions and cleans temp files on completion', async () => {
    const userId = newTestUser();
    const acc = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'storj',
      label: 'Resumable Target',
      quotaBytes: 20 * 1024 * 1024,
      usedBytes: 0,
      credentials: makeS3Creds('resumable-1'),
      priority: 1,
    });
    adapterMap.set(acc.account.id, new InMemoryTestStorageAdapter({ maxBytes: 20 * 1024 * 1024 }));

    const chunkSize = 1024 * 1024; // 1 MB test chunk size
    const totalPayload = crypto.randomBytes(1536 * 1024); // 1.5 MB = 2 parts
    const part0 = totalPayload.subarray(0, chunkSize);
    const part1 = totalPayload.subarray(chunkSize);

    const session = initResumableUpload({
      userId,
      fileName: 'archive-part.zip',
      mimeType: 'application/zip',
      totalSize: totalPayload.byteLength,
      chunkSize,
    });

    saveResumableUploadPart(userId, session.uploadId, 0, part0);
    // Retry duplicate part 0 idempotently
    const updatedSession = saveResumableUploadPart(userId, session.uploadId, 0, part0);
    expect(updatedSession.partsReceived).toEqual([0]);
    saveResumableUploadPart(userId, session.uploadId, 1, part1);

    const tempDir = session.tempDir;
    const completed = await completeResumableUpload(userId, session.uploadId);
    expect(completed.size).toBe(totalPayload.byteLength);
    expect(fs.existsSync(tempDir)).toBe(false);

    const downloaded = await streamToBuffer((await downloadPooledFile(userId, completed.id)).stream);
    expect(downloaded.equals(totalPayload)).toBe(true);
  });

  it('encrypts/decrypts credentials with AES-256-GCM AAD binding and supports ENCRYPTION_KEY_VERSION rotation', () => {
    process.env.ENCRYPTION_KEY_V1 = '1111111111111111111111111111111111111111111111111111111111111111';
    process.env.ENCRYPTION_KEY_V2 = '2222222222222222222222222222222222222222222222222222222222222222';
    process.env.ENCRYPTION_KEY_VERSION = 'v1';

    const secretCreds = makeS3Creds('vault-bucket');
    const envV1 = encryptPooledCredentials(secretCreds, 'user-alpha');
    expect(envV1.keyVersion).toBe('v1');
    expect(envV1.data).not.toContain('SECRET_TEST_vault-bucket');

    // Wrong AAD userId must fail GCM tag verification
    expect(() => decryptPooledCredentials(envV1, 'user-attacker')).toThrow();

    // Rotate active key version to v2; old v1 envelopes still decrypt, new ones write v2
    process.env.ENCRYPTION_KEY_VERSION = 'v2';
    const decryptedOld = decryptPooledCredentials(envV1, 'user-alpha');
    expect(decryptedOld).toEqual(secretCreds);

    const envV2 = encryptPooledCredentials(secretCreds, 'user-alpha');
    expect(envV2.keyVersion).toBe('v2');
    expect(decryptPooledCredentials(envV2, 'user-alpha')).toEqual(secretCreds);
  });

  it('enforces paid subscription gating, provider-limit flagging, replication fallback, and account migration', async () => {
    const userId = newTestUser();
    process.env.SKYVAULT_S3_ENDPOINT = 'https://s3.skyvault.example.com';
    process.env.SKYVAULT_S3_BUCKET = 'skyvault-paid-bucket';
    process.env.SKYVAULT_S3_ACCESS_KEY = 'paid-ak';
    process.env.SKYVAULT_S3_SECRET_KEY = 'paid-sk';
    process.env.MAX_FREE_ACCOUNTS_PER_PROVIDER = '1';

    expect(() =>
      ensureSkyVaultPaidAccountIfEligible(
        userId,
        { subscription_status: 'free', has_native_vault_access: false },
        100 * 1024 * 1024 * 1024,
      ),
    ).toThrow(SkyVaultPaidAccessError);

    expect(() =>
      ensureSkyVaultPaidAccountIfEligible(
        userId,
        { subscription_status: 'expired', has_native_vault_access: false },
        100 * 1024 * 1024 * 1024,
      ),
    ).toThrow(SkyVaultPaidAccessError);

    const paidAcc = ensureSkyVaultPaidAccountIfEligible(
      userId,
      { subscription_status: 'active', has_native_vault_access: true },
      100 * 1024 * 1024 * 1024,
    );
    expect(paidAcc?.provider).toBe('skyvault_paid');

    // Duplicate free provider account flags warning
    const r2First = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'cloudflare_r2',
      label: 'R2 #1',
      quotaBytes: 200 * 1024,
      credentials: makeS3Creds('dup-1'),
      priority: 1,
    });
    expect(r2First.exceedsFreeProviderLimit).toBe(false);

    const r2Second = pooledStore.addLinkedAccount({
      userId,
      provider: 's3',
      preset: 'cloudflare_r2',
      label: 'R2 #2',
      quotaBytes: 200 * 1024,
      credentials: makeS3Creds('dup-2'),
      priority: 2,
    });
    expect(r2Second.exceedsFreeProviderLimit).toBe(true);

    const ad1 = new InMemoryTestStorageAdapter({ maxBytes: 200 * 1024 });
    const ad2 = new InMemoryTestStorageAdapter({ maxBytes: 200 * 1024 });
    adapterMap.set(r2First.account.id, ad1);
    adapterMap.set(r2Second.account.id, ad2);

    pooledStore.updateUserSettings(userId, { replicationEnabled: true });
    const repData = crypto.randomBytes(24 * 1024);
    const repFile = await uploadPooledFileBuffer({
      userId,
      fileName: 'replicated.txt',
      mimeType: 'text/plain',
      buffer: repData,
    });
    expect(repFile.accountId).toBe(r2First.account.id);
    expect(repFile.replicaAccountId).toBe(r2Second.account.id);

    // Removing primary promotes replica cleanly
    await ad1.delete(repFile.remoteKey);
    const fallbackBytes = await streamToBuffer((await downloadPooledFile(userId, repFile.id)).stream);
    expect(fallbackBytes.equals(repData)).toBe(true);

    // Migrate files off r2First to r2Second
    pooledStore.updateUserSettings(userId, { replicationEnabled: false });
    const singleFile = await uploadPooledFileBuffer({
      userId,
      fileName: 'migrate-me.bin',
      mimeType: 'application/octet-stream',
      buffer: crypto.randomBytes(8 * 1024),
    });
    expect(singleFile.accountId).toBe(r2First.account.id);

    const migration = await migrateAccountFiles(userId, r2First.account.id);
    expect(migration.failedCount).toBe(0);
    expect(migration.migratedCount).toBeGreaterThanOrEqual(2);
    expect(pooledStore.listFilesOnAccount(r2First.account.id, userId)).toHaveLength(0);
  });

  it('blocks SSRF loopback, private-network, file://, and cloud metadata targets', () => {
    const blockedUrls = [
      'http://127.0.0.1:9000',
      'http://localhost:8080/dav',
      'http://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/s3',
      'https://192.168.1.50/webdav',
      'http://[::1]/dav',
      'https://metadata.google.internal/computeMetadata/v1/',
      'file:///etc/passwd',
    ];
    for (const bad of blockedUrls) {
      expect(() => validateRemoteEndpointUrl(bad)).toThrow();
    }
    expect(() => validateSftpHost('127.0.0.1')).toThrow();
    expect(() => validateSftpHost('localhost')).toThrow();
    expect(() => validateSftpHost('169.254.169.254')).toThrow();
    expect(() => validateSftpHost('metadata.google.internal')).toThrow();

    expect(validateRemoteEndpointUrl('https://gateway.storjshare.io').hostname).toBe(
      'gateway.storjshare.io',
    );
    expect(validateSftpHost('sftp.example.com')).toBe('sftp.example.com');
  });

  it('does not seed simulated Demo accounts or sample files for new users', () => {
    const userId = newTestUser();
    const accounts = pooledStore.provisionDefaultSlotsForUser(userId);
    expect(accounts).toHaveLength(0);
    expect(pooledStore.listPublicAccountsForUser(userId)).toHaveLength(0);
    expect(pooledStore.listFilesForUser(userId)).toHaveLength(0);
  });

  it('isolates visitor accounts, backup exclusions, sessions, and pending SVI actions across users', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const regA = workspaceStore.registerAccount({
      full_name: 'Alice Presentation',
      email: `alice-${suffix}@example.com`,
      password: 'Password123',
    });
    registeredWorkspaceUserIds.push(regA.profile.user_id);

    const regB = workspaceStore.registerAccount({
      full_name: 'Bob Presentation',
      email: `bob-${suffix}@example.com`,
      password: 'Password123',
    });
    registeredWorkspaceUserIds.push(regB.profile.user_id);

    expect(workspaceStore.verifySession(regA.session_token)?.user_id).toBe(regA.profile.user_id);
    expect(workspaceStore.verifySession(regB.session_token)?.user_id).toBe(regB.profile.user_id);

    const wsA = workspaceStore.getWorkspace(regA.profile.user_id);
    const wsB = workspaceStore.getWorkspace(regB.profile.user_id);
    expect(wsA.demo_notice).toBe('');
    expect(wsA.profile.email).toBe(`alice-${suffix}@example.com`);
    expect(wsB.profile.email).toBe(`bob-${suffix}@example.com`);

    // Visitor B adds a backup exclusion; Visitor A must never see or delete it
    const exclB = workspaceStore.addBackupExclusion('/Bob/Private', 'Private folder', regB.profile.user_id);
    const wsAAfter = workspaceStore.getWorkspace(regA.profile.user_id);
    const wsBAfter = workspaceStore.getWorkspace(regB.profile.user_id);
    expect(wsAAfter.backup_exclusions.some((e) => e.id === exclB.id)).toBe(false);
    expect(wsBAfter.backup_exclusions.some((e) => e.id === exclB.id)).toBe(true);
    expect(() => workspaceStore.removeBackupExclusion(exclB.id, regA.profile.user_id)).toThrow();

    // Pending SVI action created for Visitor B cannot be confirmed by Visitor A
    const pendingB = workspaceStore.registerPendingSviAction(
      {
        action_type: 'upgrade_plan',
        file_id: 'plan',
        file_name: 'Pro 100 GB',
        summary: 'Upgrade plan',
        params: { target_plan_id: 'pro_100gb' },
      },
      regB.profile.user_id,
    );
    await expect(
      workspaceStore.confirmSviAction(pendingB.action_id, regA.profile.user_id),
    ).rejects.toThrow();

    // Visitor B can still confirm their own pending action
    const confirmedB = await workspaceStore.confirmSviAction(pendingB.action_id, regB.profile.user_id);
    expect(confirmedB.navigate_to).toBe('plans');

    // Logging out revokes only the specific session token
    workspaceStore.logoutSession(regA.session_token);
    expect(workspaceStore.verifySession(regA.session_token)).toBeNull();
    expect(workspaceStore.verifySession(regB.session_token)?.user_id).toBe(regB.profile.user_id);
  });

  it('authenticates admin credentials via unified login, updates profile/password, and enforces Premium Complete Device Backup', async () => {
    const suffix = crypto.randomBytes(4).toString('hex');
    const adminEmail = 'couragereward@gmail.com';
    process.env.ADMIN_EMAILS = adminEmail;
    process.env.ADMIN_ACCESS_PASSWORD = 'AdminSecretPass!99';

    // 1. Register ordinary users
    const regUser = workspaceStore.registerAccount({
      full_name: 'Standard User',
      email: `std-${suffix}@example.com`,
      password: 'UserPass123!',
    });
    registeredWorkspaceUserIds.push(regUser.profile.user_id);

    const regOther = workspaceStore.registerAccount({
      full_name: 'Other User',
      email: `other-${suffix}@example.com`,
      password: 'UserPass123!',
    });
    registeredWorkspaceUserIds.push(regOther.profile.user_id);

    // 2. Unified login differentiates ordinary user vs configured admin
    const normalLogin = workspaceStore.loginAccount({
      email: `std-${suffix}@example.com`,
      password: 'UserPass123!',
    });
    expect(normalLogin.is_admin).toBe(false);
    expect(normalLogin.role).toBe('user');
    if (normalLogin.is_admin) throw new Error('Expected normal user login');
    expect(normalLogin.session_token).toBeTruthy();

    const adminLogin = workspaceStore.loginAccount({
      email: adminEmail,
      password: 'AdminSecretPass!99',
    });
    expect(adminLogin.is_admin).toBe(true);
    expect(adminLogin.role).toBe('admin');
    if (!adminLogin.is_admin) throw new Error('Expected admin login');
    expect(adminLogin.admin_session_token).toBeTruthy();
    expect(workspaceStore.verifyAdminSession(adminLogin.admin_session_token)).toBe(true);
    expect(workspaceStore.verifyAdminSession(normalLogin.session_token)).toBe(false);

    // Wrong admin password fails cleanly
    expect(() =>
      workspaceStore.loginAccount({ email: adminEmail, password: 'WrongPassword' }),
    ).toThrow();

    // 3. Profile update & password change persist
    const updatedProfile = workspaceStore.updateUserProfile(regUser.profile.user_id, {
      full_name: 'Updated Standard User',
    });
    expect(updatedProfile.full_name).toBe('Updated Standard User');

    expect(() =>
      workspaceStore.changeUserPassword(regUser.profile.user_id, {
        current_password: 'WrongCurrent',
        new_password: 'NewStrongPass9!',
      }),
    ).toThrow();
    workspaceStore.changeUserPassword(regUser.profile.user_id, {
      current_password: 'UserPass123!',
      new_password: 'NewStrongPass9!',
    });
    expect(() =>
      workspaceStore.loginAccount({
        email: `std-${suffix}@example.com`,
        password: 'UserPass123!',
      }),
    ).toThrow();
    const relogin = workspaceStore.loginAccount({
      email: `std-${suffix}@example.com`,
      password: 'NewStrongPass9!',
    });
    expect(relogin.profile.full_name).toBe('Updated Standard User');

    // 4. Free user cannot initialize Complete Device Backup
    expect(() =>
      workspaceStore.initDeviceBackupUpload(regUser.profile.user_id, {
        fileName: 'notes.txt',
        totalSize: 128,
      }),
    ).toThrow(/Premium/i);

    // 5. Admin grants Premium subscription -> chunked upload succeeds with SHA-256 & multi-user isolation
    const assigned = workspaceStore.assignUserSubscriptionByAdmin(
      adminLogin.admin_session_token,
      regUser.profile.user_id,
      {
        plan_id: 'premium',
        status: 'active',
      },
    );
    expect(assigned.entitlements.plan_id).toBe('premium');
    expect(assigned.entitlements.has_native_vault_access).toBe(true);

    const payload = crypto.randomBytes(320 * 1024);
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

    const init = workspaceStore.initDeviceBackupUpload(regUser.profile.user_id, {
      fileName: 'vacation-clip.bin',
      relativePath: 'Documents/Trips/vacation-clip.bin',
      mimeType: 'application/octet-stream',
      totalSize: payload.byteLength,
      chunkSize: 256 * 1024,
    });

    await workspaceStore.saveDeviceBackupPart(
      regUser.profile.user_id,
      init.uploadId,
      0,
      payload.subarray(0, 256 * 1024),
    );
    await workspaceStore.saveDeviceBackupPart(
      regUser.profile.user_id,
      init.uploadId,
      1,
      payload.subarray(256 * 1024),
    );

    const completed = await workspaceStore.completeDeviceBackupUpload(
      regUser.profile.user_id,
      init.uploadId,
    );
    expect(completed.file.sha256_checksum).toBe(expectedSha);
    expect(completed.file.folder_path).toBe('/Device Backup/Documents/Trips');
    expect(completed.vaultFile.provider).toBe('sky_vault');

    // Downloading returns byte-identical buffer
    const downloaded = workspaceStore.readNativeFile(completed.file.id, regUser.profile.user_id);
    expect(downloaded.buffer.equals(payload)).toBe(true);

    // Another user cannot read or delete this user's native file
    expect(() =>
      workspaceStore.readNativeFile(completed.file.id, regOther.profile.user_id),
    ).toThrow();
    expect(() =>
      workspaceStore.deleteNativeFile(completed.file.id, regOther.profile.user_id),
    ).toThrow();

    // Abort cleans up in-flight upload cleanly
    const abortInit = workspaceStore.initDeviceBackupUpload(regUser.profile.user_id, {
      fileName: 'abort-me.bin',
      totalSize: 1024,
    });
    workspaceStore.abortDeviceBackupUpload(regUser.profile.user_id, abortInit.uploadId);
    expect(() =>
      workspaceStore.saveDeviceBackupPart(
        regUser.profile.user_id,
        abortInit.uploadId,
        0,
        Buffer.from('abc'),
      ),
    ).toThrow();
  });
});


