# Sky Vault Firestore Security Specification

## 1. Data Invariants
1. **Default-Deny Catch-All**: Unmatched paths (`/{document=**}`) deny all reads and writes.
2. **Verified Identity**: Every authenticated read/write requires `request.auth != null` and `request.auth.token.email_verified == true`.
3. **Owner & Master-Gate Integrity**: Subcollections under `/users/{userId}/*` require `userId == request.auth.uid` (or `isAdmin()`), matching `ownerId == userId`, and verification that `/users/{userId}` exists (`exists` or `existsAfter` in atomic batch).
4. **PII Isolation**: User email addresses and full names are stored exclusively under `/users/{userId}/private/profile`, never in `/users/{userId}` or cross-user readable collections.
5. **Privilege Escalation Prevention**: `UserPrivateProfile.role` is locked to `'user'`. Clients cannot create or mutate `/admins/{userId}` unless already an `isAdmin()` with verified email.
6. **Temporal Integrity**: `createdAt == request.time` on create; `createdAt == existing().createdAt` and `updatedAt == request.time` on update.
7. **Strict Schema & Size Guards**: Every document enforces `keys().hasAll(...) && keys().hasOnly(...)` on create, `affectedKeys().hasOnly(...)` per action on update, bounded string/array `.size()`, and `isValidId()` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).
8. **Zero Secrets in Firestore**: Cloud credentials (S3 secrets, MEGA passwords, WebDAV/SFTP secrets) remain AES-256-GCM encrypted in the backend vault and are never persisted in Firestore.
9. **Terminal State Locking & Append-Only Audit**: `backup_runs` locked once `status == 'verified'`, `recovery_jobs` locked once `status == 'completed'`, and `audit_logs` are append-only (`update`/`delete` restricted to admins).

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Shadow Field Injection on User Profile Create**: `{ ownerId: uid, displayName: "A", planId: "free", themePreference: "light", vaultUsedBytes: 0, subscriptionStatus: "free", isAdmin: true, createdAt: serverTime, updatedAt: serverTime }` -> Rejected (`hasOnly` blocks `isAdmin`).
2. **Self-Assigned Admin Role on Private Profile**: `{ ownerId: uid, email: "a@b.com", fullName: "Attacker", role: "admin", createdAt: serverTime, updatedAt: serverTime }` -> Rejected (`role == 'user'`).
3. **Spoofed Unverified Admin Email**: `auth.token = { email: "couragereward@gmail.com", email_verified: false }` accessing another user's private profile -> Rejected (`email_verified == true` required).
4. **Cross-Tenant Ownership Spoof**: User A writing `/users/{userB}/vault_files/f1` with `ownerId: userB` -> Rejected (`isOwner(userB)` fails).
5. **Orphaned Subcollection Write**: Writing `/users/{uid}/vault_files/f1` when parent `/users/{uid}` does not exist -> Rejected (Master Gate `exists`/`existsAfter` fails).
6. **ID Poisoning**: Document ID `"../admin/../../" + "a".repeat(200)` -> Rejected (`isValidId` rejects length > 128 and invalid characters).
7. **Resource Exhaustion ("Denial of Wallet")**: `vault_files` document with 50KB `name` string -> Rejected (`name.size() <= 240`).
8. **Client-Forged Timestamp**: `createdAt: Timestamp(2020-01-01)` -> Rejected (`createdAt == request.time` enforced).
9. **Immutable Owner Tampering on Update**: Updating `vault_files` with `ownerId: "other-uid"` -> Rejected (`incoming().ownerId == existing().ownerId` and `affectedKeys` blocks `ownerId`).
10. **Terminal State Bypass on Recovery Job**: Non-admin changing `recovery_jobs.status` after `existing().status == 'completed'` -> Rejected (terminal state gate).
11. **Unbounded Array / Type Poisoning in Recovery Job**: `fileIds: ["id1", ...51_items]` or `fileIds: [12345]` -> Rejected (`fileIds.size() <= 50 && fileIds[0] is string`).
12. **Audit Log Tampering**: Non-admin attempting `update` or `delete` on `/users/{uid}/audit_logs/{logId}` -> Rejected (admin-only mutation/deletion).

## 3. Red Team Conflict Matrix
- **Identity Spoofing**: Blocked on all paths via `isOwner(userId)` + `incoming().ownerId == userId` + `incoming().ownerId == existing().ownerId`.
- **State Shortcutting / Terminal Locking**: Blocked on `backup_runs` (`verified`) and `recovery_jobs` (`completed`) via existing-status gate + `|| isAdmin()`.
- **Resource Poisoning**: Blocked on every ID (`isValidId`), string (`size() <= max`), and list (`size() <= 50`).
- **Shadow Update / Value Poisoning**: Blocked because every `allow update` begins with `isValid[Entity](incoming(), ...)` and restricts changed fields with `affectedKeys().hasOnly(...)`.
