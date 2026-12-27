# OlahMBG Firestore Security Specification

## Context
OlahMBG is a public school Citizen Science Project (SMPN 8 Makassar, Kelas IX).
- **Citizens & students** read public showcases, submit MBG waste reports, register groups, document stages/photos, submit solution proposals (`status: 'Menunggu'`), and post star reviews without signing in.
- **Teacher / researcher actions** — deleting reports, deleting groups, deleting stages, deleting community reviews, saving teacher grades (`stageAssessments` / `teacherAssessment`), approving or requesting revisions on solutions (`Disetujui` / `Perlu revisi`), and restoring JSON backups — require verified **Firebase Google Sign-In** matching `ecocitizen2023@gmail.com` (`request.auth.token.email_verified == true`).
- The public `Reset Data ke 0` footer button has been removed to prevent accidental data loss.

## 1. Data Invariants
1. Every document ID (`reportId`, `groupId`, `reviewId`) matches `^[a-zA-Z0-9_\-]+$` and is `<= 128` characters.
2. Every `stageId` document ID is strictly `'1'`, `'2'`, `'3'`, or `'4'` and matches `data.stageId` (`int`).
3. No shadow/ghost keys are permitted on any create or update (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update).
4. `id` and `createdAt` fields are immutable on update.
5. `reports.status` is strictly one of `['Belum dipilih', 'Sedang dikerjakan', 'Selesai']`.
6. `groups.solution.status` is strictly one of `['Belum diajukan', 'Menunggu', 'Perlu revisi', 'Disetujui']`.
7. Non-teachers cannot create groups with non-null scores, pre-approved solutions, or teacher notes.
8. Non-teachers cannot update `stageAssessments`, `teacherAssessment`, `solution.teacherNote`, `solution.reviewedAt`, or set `solution.status` to `Disetujui` / `Perlu revisi`.
9. Only `isTeacher()` (verified `ecocitizen2023@gmail.com`) can delete any document across `reports`, `groups`, `stages`, and `reviews`.
10. Subcollection documents under `/groups/{groupId}/stages` and `/groups/{groupId}/reviews` require parent group existence (`exists(/databases/$(database)/documents/groups/$(groupId))`).
11. Compressed photo strings are bounded to `<= 200000` characters and stage photo arrays are bounded to `<= 3` items.
12. `timeline`, `observations`, and `chosenByGroupIds` arrays are strictly bounded to `<= 30` items.
13. `/helpFiles/{fileId}` learning materials are readable by everyone, restricted to safe allowlisted MIME types (`pdf`, `image/*`, `doc/docx`, `ppt/pptx`, `text/plain`), bounded to `size <= 716800` bytes / `dataUrl <= 960000` chars with strict `data:<mimeType>;base64,` prefix matching, and can only be created or deleted by `isTeacher()` (no updates).
14. All unknown collections/paths hit the default-deny catch-all rule (`allow read, write: if false`).

## 2. Rejected Payloads (Dirty Dozen + RBAC)
1. **Unauthenticated Delete on Report/Group/Stage/Review/HelpFile:** -> DENIED (`isTeacher()`).
2. **Wrong Google Account Delete/Grade/HelpFile Upload:** `email: 'student@gmail.com'` -> DENIED (`email == 'ecocitizen2023@gmail.com'`).
3. **Unverified Teacher Email Spoof:** `email: 'ecocitizen2023@gmail.com', email_verified: false` -> DENIED (`email_verified == true`).
4. **Student Self-Grading on Create:** `stageAssessments['1'].score: 100` -> DENIED (`hasNoScores`).
5. **Student Self-Grading on Update:** `affectedKeys: ['stageAssessments']` -> DENIED (`isTeacher()`).
6. **Student Self-Approval:** `solution.status: 'Disetujui'` -> DENIED (`solution.status == 'Menunggu'` for non-teachers).
7. **Shadow Field Injection on Report Create:** `{ ..., "isAdmin": true }` -> DENIED (`hasOnly`).
8. **Invalid Document ID Poisoning:** `/reports/bad id!@#` -> DENIED (`isValidId`).
9. **Oversized Photo Blob:** `foto` length `500000` -> DENIED (`size() <= 200000`).
10. **Orphan Stage Creation:** `/groups/nonexistent_grp/stages/1` -> DENIED (`exists` parent check).
11. **Excessive Stage Photos Array:** `photos` with 4 items -> DENIED (`photos.size() <= 3`).
12. **Out-of-Range Star Rating / Unlisted Path / Unsafe HelpFile MIME:** `rating: 6`, `/secrets/abc`, or `mimeType: 'text/html'` -> DENIED.
