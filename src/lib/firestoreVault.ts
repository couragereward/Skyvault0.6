import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { PooledStatePayload } from '../hooks/useWorkspace';
import type { ProfileRecord, ThemePreference, WorkspacePayload } from '../types/skyvault';
import { auth, db, handleFirestoreError, isFirebaseConfigured, OperationType } from './firebase';

const SYNCED_SIGNATURES = new Map<string, string>();
const INFLIGHT_ENSURE_PROFILE = new Map<string, Promise<void>>();

function toSafeDocId(rawId: string): string {
  const clean = rawId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 128);
  return clean || 'doc_item';
}

function clampString(value: string | null | undefined, maxLength: number, fallback = ''): string {
  const str = (value ?? fallback).trim();
  return str.slice(0, maxLength);
}

function hasVerifiedSession(uid: string): boolean {
  return (
    isFirebaseConfigured &&
    Boolean(auth.currentUser) &&
    auth.currentUser?.uid === uid &&
    auth.currentUser?.emailVerified === true
  );
}

export async function ensureFirebaseUserProfile(
  uid: string,
  profile: Pick<ProfileRecord, 'email' | 'full_name' | 'plan_id' | 'theme_preference' | 'vault_used_bytes'>,
  subscriptionStatus: 'active' | 'grace_period' | 'expired' | 'cancelled' | 'free' = 'free',
): Promise<void> {
  if (!hasVerifiedSession(uid)) return;

  const inflight = INFLIGHT_ENSURE_PROFILE.get(uid);
  if (inflight) {
    return inflight;
  }

  const task = (async () => {
    const userDocPath = `users/${uid}`;
    const privateDocPath = `users/${uid}/private/profile`;
    const userRef = doc(db, 'users', uid);
    const privateRef = doc(db, 'users', uid, 'private', 'profile');

    let existingSnap;
    try {
      existingSnap = await getDoc(userRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, userDocPath);
    }

    const displayName = clampString(profile.full_name, 80, 'Sky Vault User') || 'Sky Vault User';
    const email = clampString(profile.email, 160, auth.currentUser?.email || 'user@skyvault.app');
    const planId = clampString(profile.plan_id, 64, 'free') || 'free';
    const themePreference: ThemePreference = ['light', 'dark', 'system'].includes(
      profile.theme_preference,
    )
      ? profile.theme_preference
      : 'system';
    const vaultUsedBytes = Math.max(0, Number(profile.vault_used_bytes) || 0);

    if (!existingSnap.exists()) {
      const batch = writeBatch(db);
      batch.set(userRef, {
        ownerId: uid,
        displayName,
        planId,
        themePreference,
        vaultUsedBytes,
        subscriptionStatus,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(privateRef, {
        ownerId: uid,
        email,
        fullName: displayName,
        role: 'user',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, userDocPath);
      }
      return;
    }

    let privateSnap;
    try {
      privateSnap = await getDoc(privateRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, privateDocPath);
    }

    if (!privateSnap.exists()) {
      try {
        await setDoc(privateRef, {
          ownerId: uid,
          email,
          fullName: displayName,
          role: 'user',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, privateDocPath);
      }
    }
  })().finally(() => {
    INFLIGHT_ENSURE_PROFILE.delete(uid);
  });

  INFLIGHT_ENSURE_PROFILE.set(uid, task);
  return task;
}

export async function loadFirestoreCollectionSummary(uid: string): Promise<{
  fileCount: number;
  accountCount: number;
  folderCount: number;
}> {
  if (!hasVerifiedSession(uid)) {
    return { fileCount: 0, accountCount: 0, folderCount: 0 };
  }

  const filesPath = `users/${uid}/vault_files`;
  const accountsPath = `users/${uid}/cloud_accounts`;
  const foldersPath = `users/${uid}/native_folders`;

  try {
    const [filesSnap, accountsSnap, foldersSnap] = await Promise.all([
      getDocs(query(collection(db, filesPath), where('ownerId', '==', uid), limit(50))),
      getDocs(query(collection(db, accountsPath), where('ownerId', '==', uid), limit(50))),
      getDocs(query(collection(db, foldersPath), where('ownerId', '==', uid), limit(50))),
    ]);
    return {
      fileCount: filesSnap.size,
      accountCount: accountsSnap.size,
      folderCount: foldersSnap.size,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, filesPath);
  }
}

export async function syncWorkspaceSnapshotToFirestore(
  uid: string,
  workspace: WorkspacePayload,
  pooledState: PooledStatePayload | null,
): Promise<void> {
  if (!hasVerifiedSession(uid)) return;

  await ensureFirebaseUserProfile(
    uid,
    workspace.profile,
    workspace.entitlements.subscription_status,
  );

  // Sync user profile fields only if changed
  const profileSigKey = `${uid}:profile`;
  const profilePayload = {
    displayName: clampString(workspace.profile.full_name, 80, 'Sky Vault User') || 'Sky Vault User',
    planId: clampString(workspace.profile.plan_id, 64, 'free') || 'free',
    themePreference: workspace.profile.theme_preference,
    vaultUsedBytes: Math.max(0, Number(workspace.entitlements.vault_used_bytes) || 0),
    subscriptionStatus: workspace.entitlements.subscription_status,
  };
  const profileSig = JSON.stringify(profilePayload);
  if (SYNCED_SIGNATURES.get(profileSigKey) !== profileSig) {
    const path = `users/${uid}`;
    try {
      await updateDoc(doc(db, 'users', uid), {
        ...profilePayload,
        updatedAt: serverTimestamp(),
      });
      SYNCED_SIGNATURES.set(profileSigKey, profileSig);
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, path);
    }
  }

  // Sync non-secret pooled cloud account metadata (bounded to max 20)
  const accounts = (pooledState?.accounts ?? []).slice(0, 20);
  for (const acc of accounts) {
    const docId = toSafeDocId(acc.id);
    const docPath = `users/${uid}/cloud_accounts/${docId}`;
    const sigKey = `${uid}:acc:${docId}`;
    const payload = {
      ownerId: uid,
      provider: acc.provider,
      preset: clampString(acc.preset ?? '', 40),
      label: clampString(acc.label, 80, 'Cloud Drive') || 'Cloud Drive',
      status: acc.status,
      quotaBytes: Math.max(0, Number(acc.quotaBytes) || 0),
      usedBytes: Math.max(0, Number(acc.usedBytes) || 0),
      priority: Math.min(500, Math.max(1, Math.trunc(Number(acc.priority) || 1))),
      disabled: Boolean(acc.disabled),
    };
    const sig = JSON.stringify(payload);
    if (SYNCED_SIGNATURES.get(sigKey) === sig) continue;

    try {
      const ref = doc(db, 'users', uid, 'cloud_accounts', docId);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          label: payload.label,
          status: payload.status,
          quotaBytes: payload.quotaBytes,
          usedBytes: payload.usedBytes,
          priority: payload.priority,
          disabled: payload.disabled,
          updatedAt: serverTimestamp(),
        });
      }
      SYNCED_SIGNATURES.set(sigKey, sig);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, docPath);
    }
  }

  // Sync vault & pooled file metadata (bounded to max 25 items)
  const pooledFiles = (pooledState?.files ?? []).map((f) => ({
    id: toSafeDocId(f.id),
    name: clampString(f.name, 240, 'file') || 'file',
    drawerSlug: f.drawerSlug,
    provider: clampString(f.provider, 40, 's3') || 's3',
    accountId: toSafeDocId(f.accountId),
    mimeType: clampString(f.mimeType, 160, 'application/octet-stream') || 'application/octet-stream',
    sizeBytes: Math.max(0, Number(f.size) || 0),
    sha256Checksum: clampString(f.checksumSha256 ?? '', 64),
    backupStatus: 'verified' as const,
    isTrashed: false,
    isChunked: Boolean(f.isChunked),
    chunkCount: Math.min(5000, Math.max(0, Math.trunc(Number(f.chunkCount) || 0))),
  }));

  const legacyFiles = workspace.files.map((f) => ({
    id: toSafeDocId(f.id),
    name: clampString(f.name, 240, 'file') || 'file',
    drawerSlug: f.drawer_slug,
    provider: clampString(f.provider, 40, 'sky_vault') || 'sky_vault',
    accountId: f.cloud_account_id ? toSafeDocId(f.cloud_account_id) : '',
    mimeType: clampString(f.mime_type, 160, 'application/octet-stream') || 'application/octet-stream',
    sizeBytes: Math.max(0, Number(f.size_bytes) || 0),
    sha256Checksum: clampString(f.sha256_checksum, 64),
    backupStatus: f.backup_status,
    isTrashed: Boolean(f.is_trashed),
    isChunked: false,
    chunkCount: 0,
  }));

  const combinedFiles = [...pooledFiles, ...legacyFiles].slice(0, 25);
  for (const file of combinedFiles) {
    const docPath = `users/${uid}/vault_files/${file.id}`;
    const sigKey = `${uid}:file:${file.id}`;
    const payload = {
      ownerId: uid,
      name: file.name,
      drawerSlug: file.drawerSlug,
      provider: file.provider,
      accountId: file.accountId,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      sha256Checksum: file.sha256Checksum,
      backupStatus: file.backupStatus,
      isTrashed: file.isTrashed,
      isChunked: file.isChunked,
      chunkCount: file.chunkCount,
    };
    const sig = JSON.stringify(payload);
    if (SYNCED_SIGNATURES.get(sigKey) === sig) continue;

    try {
      const ref = doc(db, 'users', uid, 'vault_files', file.id);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        await updateDoc(ref, {
          name: payload.name,
          drawerSlug: payload.drawerSlug,
          updatedAt: serverTimestamp(),
        });
      }
      SYNCED_SIGNATURES.set(sigKey, sig);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, docPath);
    }
  }

  // Sync native folders
  for (const folder of workspace.native_storage.folders.slice(0, 20)) {
    const docId = toSafeDocId(folder.id);
    const docPath = `users/${uid}/native_folders/${docId}`;
    const sigKey = `${uid}:folder:${docId}`;
    const payload = {
      ownerId: uid,
      name: clampString(folder.name, 120, 'Folder') || 'Folder',
      path: clampString(folder.path, 256, '/') || '/',
      parentPath: clampString(folder.parent_path, 256, '/') || '/',
    };
    const sig = JSON.stringify(payload);
    if (SYNCED_SIGNATURES.get(sigKey) === sig) continue;

    try {
      const ref = doc(db, 'users', uid, 'native_folders', docId);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      SYNCED_SIGNATURES.set(sigKey, sig);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, docPath);
    }
  }

  // Sync backup exclusions
  for (const excl of workspace.backup_exclusions.slice(0, 20)) {
    const docId = toSafeDocId(excl.id);
    const docPath = `users/${uid}/backup_exclusions/${docId}`;
    const sigKey = `${uid}:excl:${docId}`;
    const folderPath = excl.folder_path.startsWith('/')
      ? clampString(excl.folder_path, 256)
      : `/${clampString(excl.folder_path, 255)}`;
    const payload = {
      ownerId: uid,
      folderPath,
      reason: clampString(excl.reason, 200),
    };
    const sig = JSON.stringify(payload);
    if (SYNCED_SIGNATURES.get(sigKey) === sig) continue;

    try {
      const ref = doc(db, 'users', uid, 'backup_exclusions', docId);
      const snap = await getDoc(ref);
      if (!snap.exists()) {
        await setDoc(ref, {
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      SYNCED_SIGNATURES.set(sigKey, sig);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, docPath);
    }
  }
}

export async function deleteFirestoreDoc(
  uid: string,
  subcollection: 'cloud_accounts' | 'vault_files' | 'native_folders' | 'backup_exclusions',
  rawDocId: string,
): Promise<void> {
  if (!hasVerifiedSession(uid)) return;
  const docId = toSafeDocId(rawDocId);
  const path = `users/${uid}/${subcollection}/${docId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, subcollection, docId));
    SYNCED_SIGNATURES.delete(`${uid}:${subcollection}:${docId}`);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function appendAuditLogToFirestore(
  uid: string,
  entry: {
    id: string;
    actor: 'user' | 'svi' | 'system' | 'android_worker' | 'admin';
    action: string;
    resourceType: string;
    resourceId: string;
  },
): Promise<void> {
  if (!hasVerifiedSession(uid)) return;
  const docId = toSafeDocId(entry.id);
  const path = `users/${uid}/audit_logs/${docId}`;
  try {
    await setDoc(doc(db, 'users', uid, 'audit_logs', docId), {
      ownerId: uid,
      actor: entry.actor,
      action: clampString(entry.action, 80, 'event') || 'event',
      resourceType: clampString(entry.resourceType, 80, 'workspace') || 'workspace',
      resourceId: toSafeDocId(entry.resourceId || ''),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
