# OlahMBG Firestore Security Specification

## Context
OlahMBG is a public school Citizen Science Project (SMPN 8 Makassar, Kelas IX). Per product design, citizens submit waste reports and star reviews **without signing in**, students join and update group workspaces **without signing in**, and teachers unlock the grading view via the client-side teacher code modal.

Because there is no mandatory Google Sign-In gate in this version, `firestore.rules` enforces strict schema, path, size, type, immutability, enum, array-bound, and parent-existence invariants to protect database integrity and quota.

> **Recommendation for broad public deployment:** Before sharing the website widely beyond the school community, add Firebase Authentication (Google Sign-In) for teacher grading, approvals, and deletions so authorization is cryptographically enforced server-side.

## 1. Data Invariants
1. Every document ID (`reportId`, `groupId`, `reviewId`) matches `^[a-zA-Z0-9_\-]+$` and is `<= 128` characters.
2. Every `stageId` document ID is strictly `'1'`, `'2'`, `'3'`, or `'4'` and matches `data.stageId` (`int`).
3. No shadow/ghost keys are permitted on any create or update (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update).
4. `id` and `createdAt` fields are immutable on update.
5. `reports.status` is strictly one of `['Belum dipilih', 'Sedang dikerjakan', 'Selesai']`.
6. `groups.solution.status` is strictly one of `['Belum diajukan', 'Menunggu', 'Perlu revisi', 'Disetujui']`.
7. Teacher scores are strictly `null` or numbers between `0` and `100`.
8. Community review ratings are strictly numbers between `1` and `5`.
9. Subcollection documents under `/groups/{groupId}/stages` and `/groups/{groupId}/reviews` require parent group existence (`exists(/databases/$(database)/documents/groups/$(groupId))`).
10. Compressed photo strings are bounded to `<= 200000` characters and stage photo arrays are bounded to `<= 3` items.
11. `timeline`, `observations`, and `chosenByGroupIds` arrays are strictly bounded to `<= 30` items.
12. All unknown collections/paths hit the default-deny catch-all rule (`allow read, write: if false`).

## 2. The "Dirty Dozen" Rejected Payloads
1. **Shadow Field Injection on Report Create:** `{ ..., "isAdmin": true }` -> DENIED (`hasOnly`).
2. **Invalid Document ID Poisoning:** `/reports/bad id!@#` or 200-char ID -> DENIED (`isValidId`).
3. **Oversized Photo Blob:** `/reports/rep_1` with `foto` length `500000` -> DENIED (`size() <= 200000`).
4. **Invalid Report Status Enum:** `/reports/rep_1` with `status: "Approved"` -> DENIED (enum check).
5. **Immutable Field Tampering on Report Update:** changing `createdAt` or `id` -> DENIED (immutability + `affectedKeys`).
6. **Score Out of Bounds:** `/groups/grp_1` with `stageAssessments['1'].score: 150` -> DENIED (`0..100`).
7. **Invalid Solution Status:** `/groups/grp_1` with `solution.status: "Hacked"` -> DENIED (enum check).
8. **Orphan Stage Creation:** `/groups/nonexistent_grp/stages/1` -> DENIED (`exists` parent check).
9. **Invalid Stage ID:** `/groups/grp_1/stages/99` -> DENIED (`stageId in ['1','2','3','4']`).
10. **Excessive Stage Photos Array:** `photos` with 4 items -> DENIED (`photos.size() <= 3`).
11. **Out-of-Range Star Rating:** `/groups/grp_1/reviews/rev_1` with `rating: 6` or `rating: 0` -> DENIED (`1..5`).
12. **Unlisted Collection Write:** `/secrets/abc` or `/admins/me` -> DENIED (default-deny catch-all).
