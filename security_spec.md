# BUG HUNTER X — Security Specification (Phase 0)

## 1. Data Invariants
1. **Strict Ownership**: Every document in `projects`, `scanRuns`, `testCases`, `testResults`, `bugFindings`, `evidence`, `reports`, `reportVersions`, and `reportChatMessages` MUST carry `ownerId == request.auth.uid`.
2. **PII Isolation**: `users/{userId}` and `userSettings/{userId}` contain user PII/preferences and are readable/writable ONLY when `request.auth.uid == userId` and `request.auth.token.email_verified == true`.
3. **Referential Integrity**:
   - A `scanRuns` document cannot be created unless `projectId` exists in `projects` and belongs to `request.auth.uid`.
   - `testCases`, `testResults`, `bugFindings`, and `evidence` cannot be created unless `scanRunId` exists in `scanRuns` and belongs to `request.auth.uid`.
   - `reports` cannot be created unless `scanRunId` exists in `scanRuns` and belongs to `request.auth.uid`.
   - `reportVersions` and `reportChatMessages` cannot be created unless `reportId` exists in `reports` and belongs to `request.auth.uid`.
4. **Evidence & Outcome Immutability**: `testResults`, `bugFindings`, `evidence`, and `reportVersions` are append-only/immutable once created (no client updates to alter recorded outcomes or evidence).
5. **Terminal Scan Locking**: Once `scanRuns/{scanId}` reaches a terminal status (`completed`, `failed`, `cancelled`), its status and outcome counts cannot be modified.
6. **Temporal Integrity**: `createdAt` on create and `updatedAt` on create/update must equal `request.time`.

## 2. The Dirty Dozen Adversarial Payloads
1. **Shadow Field Injection on User**: `{ uid: "u1", email: "a@b.com", displayName: "A", isAdmin: true, createdAt: serverTimestamp, updatedAt: serverTimestamp }` -> Rejected by `hasOnly(...)`.
2. **Identity Spoofing on ScanRun**: `{ ownerId: "victim_uid", projectId: "p1", ... }` created by `"attacker_uid"` -> Rejected by `data.ownerId == request.auth.uid`.
3. **Unverified Email Write**: Authenticated user with `email_verified: false` creating a `projects` doc -> Rejected by `request.auth.token.email_verified == true`.
4. **Orphaned TestResult**: Creating `testResults` referencing a non-existent `scanRunId: "fake_scan"` -> Rejected by `exists(...)`.
5. **Cross-Tenant Relational Hijack**: Creating `reports` referencing victim's existing `scanRunId` -> Rejected by `get(scanRuns/...).data.ownerId == request.auth.uid`.
6. **ID Poisoning**: Creating `projects/{1500_char_id}` or ID containing `/` or `$` -> Rejected by `isValidId()`.
7. **Timestamp Forgery**: Creating `scanRuns` with client-backdated `createdAt: "2020-01-01"` -> Rejected by `incoming().createdAt == request.time`.
8. **Terminal State Tampering**: Updating a `completed` `scanRuns` doc back to `running` or raising `qualityScore` -> Rejected by terminal state lock.
9. **Immutable Owner Mutation**: Updating `projects/{id}` changing `ownerId` -> Rejected by `incoming().ownerId == existing().ownerId`.
10. **List Query Scraping**: Running `collection('scanRuns')` without `where('ownerId', '==', uid)` -> Rejected by `allow list: if isSignedIn() && resource.data.ownerId == request.auth.uid`.
11. **Evidence Tampering**: Attempting `update` on `evidence/{id}` or `testResults/{id}` to change `status: "failed"` to `"passed"` -> Rejected by `allow update: if false`.
12. **Array/String Resource Exhaustion**: Sending `steps` array with 500 elements or `instructions` string > 2000 chars -> Rejected by `.size()` bounds.
