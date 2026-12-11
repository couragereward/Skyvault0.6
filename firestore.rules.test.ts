import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const rulesText = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
const blueprint = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase-blueprint.json'), 'utf8')) as {
  entities: Record<string, { required?: string[]; properties: Record<string, unknown> }>;
  firestore: Record<string, { schema: { $ref: string } | string }>;
};

describe('Sky Vault Firestore Rules & Security Spec ("Dirty Dozen" Verification)', () => {
  it('includes rules_version = 2 and global default-deny catch-all first', () => {
    expect(rulesText).toContain("rules_version = '2';");
    const docIdx = rulesText.indexOf('match /databases/{database}/documents {');
    const denyIdx = rulesText.indexOf('match /{document=**}');
    expect(docIdx).toBeGreaterThan(-1);
    expect(denyIdx).toBeGreaterThan(docIdx);
    expect(rulesText).toMatch(/match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
  });

  it('covers every collection in firebase-blueprint.json with an explicit match block', () => {
    const requiredMatches = [
      'match /admins/{adminId}',
      'match /users/{userId}',
      'match /private/{docId}',
      'match /cloud_accounts/{accountId}',
      'match /vault_files/{fileId}',
      'match /native_folders/{folderId}',
      'match /backup_runs/{runId}',
      'match /backup_exclusions/{exclusionId}',
      'match /recovery_jobs/{jobId}',
      'match /audit_logs/{logId}',
    ];
    expect(Object.keys(blueprint.firestore).length).toBe(requiredMatches.length);
    for (const block of requiredMatches) {
      expect(rulesText).toContain(block);
    }
  });

  it('enforces email_verified == true and has zero open reads/writes', () => {
    expect(rulesText).toContain('request.auth.token.email_verified == true');
    expect(rulesText).not.toMatch(/allow\s+(read|write|get|list|create|update|delete)\s*:\s*if\s+true\b/);
    expect(rulesText).not.toMatch(/allow\s+list\s*:\s*if\s+isSignedIn\(\)\s*;/);
  });

  it('rejects Dirty Dozen payloads (#1-#12) via blueprint & rule invariants', () => {
    // #1 Shadow field injection blocked by hasOnly
    expect(rulesText).toContain('isValidUserProfile');
    expect(rulesText).toContain("data.keys().hasOnly([");

    // #2 Self-assigned admin role blocked on private profile
    expect(rulesText).toContain("data.role == 'user'");

    // #3 Spoofed unverified admin email blocked by email_verified == true inside isAdmin()
    expect(rulesText).toMatch(/function isAdmin\(\) \{\s*return isVerifiedUser\(\)/);

    // #4 Cross-tenant ownership spoof blocked
    expect(rulesText).toContain('isOwner(userId)');
    expect(rulesText).toContain('data.ownerId == userId');

    // #5 Orphaned subcollection writes blocked by Master Gate hasParentUser
    expect(rulesText).toContain('hasParentUser(userId)');

    // #6 ID Poisoning blocked by isValidId
    expect(rulesText).toContain("id.matches('^[a-zA-Z0-9_\\\\-]+$')");
    expect(rulesText).toContain('id.size() <= 128');

    // #7 Resource exhaustion blocked by string size caps
    expect(rulesText).toContain('data.name.size() <= 240');

    // #8 Client-forged timestamps blocked by request.time equality checks
    expect(rulesText).toContain('incoming().createdAt == request.time');
    expect(rulesText).toContain('incoming().updatedAt == request.time');

    // #9 Immutable owner tampering blocked
    expect(rulesText).toContain('incoming().ownerId == existing().ownerId');

    // #10 Terminal state bypass locked for backup_runs & recovery_jobs
    expect(rulesText).toContain("existing().status != 'verified'");
    expect(rulesText).toContain("existing().status != 'completed'");

    // #11 Unbounded array & element-type poisoning blocked in recovery_jobs
    expect(rulesText).toContain('data.fileIds.size() <= 50');
    expect(rulesText).toContain('data.fileIds[0] is string');

    // #12 Audit log tampering restricted to admin only
    expect(rulesText).toMatch(/match \/audit_logs\/\{logId\}[\s\S]*?allow update: if isAdmin\(\)/);
    expect(rulesText).toMatch(/match \/audit_logs\/\{logId\}[\s\S]*?allow delete: if isAdmin\(\)/);
  });
});
