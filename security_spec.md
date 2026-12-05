# Security Specification: EPP NATUR Stock Control Platform (Mission 2 Authentication Hardening)

## 1. Authentication & Authorization Architecture
1. **Server-Verified 4-Digit PIN Login**: Plaintext PINs are never stored in browser bundles, `sessionStorage`, or client-readable Firestore collections. All PIN verification occurs on the server (`POST /api/auth/pin-login`).
2. **Cryptographic PIN Storage (`auth_credentials`)**: PINs are hashed with Node.js `crypto.scryptSync` (`N=16384, r=8, p=1, keylen=64`), a unique 16-byte random salt per user, and a server-only `AUTH_PIN_PEPPER` secret. Comparisons use `crypto.timingSafeEqual` with a constant-time dummy hash check for unknown accounts.
3. **Firebase Custom Tokens & Trusted Custom Claims**: Upon valid PIN verification, the server sets trusted Firebase Auth Custom Claims (`role`, `username`, `fullName`, `appUserId`) and mints a signed Firebase Custom Token. Clients sign in via `signInWithCustomToken(auth, customToken)`.
4. **Server-Side Session & Role Verification**: Protected server routes (`/api/auth/session`, `/api/auth/logout`, `/api/auth/users*`, `/api/mesh-excel/*`) verify the `Authorization: Bearer <idToken>` header using `adminAuth.verifyIdToken(token, true)` (revocation-checked). Admin user management strictly requires `role === "admin"`.
5. **Brute-Force Rate Limiting & Safe Error Handling**: Per-IP and per-account sliding-window rate limiting blocks repeated failed PIN attempts with HTTP `429` and `Retry-After`. Invalid user/PIN failures return generic `401 Invalid credentials.` responses to prevent account enumeration.
6. **Session Revocation**: Logout (`POST /api/auth/logout`), PIN rotation, role changes, and account disablement revoke Firebase refresh tokens via `adminAuth.revokeRefreshTokens(uid)`.

## 2. Firestore Security Rules Invariants
1. **Default Deny**: All unmatched paths deny read and write (`allow read, write: if false`). Unauthenticated clients have zero Firestore read or write access.
2. **Credential Isolation**: `/auth_credentials/{userId}` denies ALL client reads and writes (`allow read, write: if false`), including for admins.
3. **Zero Client User Mutations**: `/users/{userId}` denies all client `create`, `update`, and `delete` operations. Operators may only `get` their own profile; only `admin` may `list` `/users`.
4. **Role-Enforced Catalog, Stock & Invoice Guardrails**:
   - `references` and `bezel_references` require `isSupervisorOrAdmin()` for `create`/`delete` and enforce non-negative numeric stock fields on every write.
   - `invoices` allows Operators to scan/save/approve/cancel pending receiving invoices, but restricts edits to already-approved invoices, `modifiedAfterScanning`/`modificationHistory`/`appliedEditRequestIds` mutations, and deletions strictly to `isSupervisorOrAdmin()`.
   - `mesh_excel_invoices` locks already-posted invoices (`stockPosted == true`) and Manager post-scan edit/recount/reject mutations strictly to `isSupervisorOrAdmin()`, while preserving atomic `stock_post__<invoiceId>` latch enforcement.
   - `mesh_excel_invoices_private` restricts `list` strictly to `isSupervisorOrAdmin()` (enabling Manager batched queries while blocking Operator enumeration).
   - `mesh_excel_post_locks` enforces create-only immutability for import/stock locks and restricts `post_scan_edit` idempotency locks strictly to `isSupervisorOrAdmin()`.
   - `transactions`, `protection_logs`, `bezel_operations`, `mesh_excel_invoices`, `mesh_excel_invoices_private`, and `mesh_excel_post_locks` prohibit client `delete`.
   - `protection_logs` is append-only (`allow update, delete: if false`).
5. **ID Poisoning Protection**: Document IDs across operational collections must match `^[a-zA-Z0-9_.:-]+$` with length 1..128.

## 3. Adversarial Attack Vectors Verified
1. **Client-Side `sessionStorage` Forgery**: Forging `epp_current_user` in `sessionStorage` has zero effect; `App.tsx` ignores and scrubs it and relies strictly on verified Firebase ID tokens & Custom Claims.
2. **Unauthenticated API & Firestore Access**: All protected API endpoints return `401` without a valid Bearer token, and Firestore rules deny unauthenticated reads/writes.
3. **Privilege Escalation**: Operators cannot call `POST/PATCH/DELETE /api/auth/users` (`403 ADMIN_REQUIRED`), cannot escalate roles in Firestore `/users`, cannot edit approved/posted invoices or set post-scan modification history, and cannot read `/auth_credentials`.
4. **PIN Brute-Force Attack**: Exceeding failed PIN threshold triggers HTTP `429` with `Retry-After` lockout.
5. **Revoked Token Replay**: After `POST /api/auth/logout`, replaying the revoked ID token is rejected with `401 TOKEN_REVOKED`.
6. **Host Header Injection on Email Recap Links**: `host` and `x-forwarded-host` headers are ignored when constructing `openInvoiceUrl`.
7. **Primary Admin Deletion Protection**: Attempting to delete primary admin `gonzalo` or active session is rejected server-side (`400 PROTECTED_ADMIN`).
