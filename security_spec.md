# Security Specification & Invariants

## Data Invariants
1. Customers never authenticate and must only read/write their own unguessable `sessionId` (`>= 16` alphanumeric/dash chars) conversation and its messages.
2. Customers cannot list `/conversations` at the collection root; only the verified admin (`waskuroni59@gmail.com` with `email_verified == true` or document in `/admins/{uid}`) can list all customer conversations.
3. Only the verified admin can write `sender == 'remote'` replies or modify `/settings/welcome` and `/settings/welcome/items/{itemId}`.
4. Customers can only create `sender == 'customer'` messages (or `sender == 'welcome'` when `settings/welcome.enabled == true`) with strict key/type/size validation and `createdAt == request.time`.
5. All string fields enforce explicit `.size()` caps, IDs enforce `^[a-zA-Z0-9_\-]+$`, and no client-supplied timestamps or shadow fields are permitted.
6. Customers can submit a numeric code (`submittedCode`) setting `codeStatus == 'pending'` with `codeSubmittedAt == request.time`, but can never self-approve (`codeStatus == 'approved'`) or modify `customCallVideoId` / `customCallDurationMin`.
7. Only the verified admin can approve/reject code applications, configure custom minute-based call videos, or modify `/settings/codePrompt` and `/settings/postCodeReply`.

## Dirty Dozen Adversarial Payloads
1. Unauthenticated `list` on `/conversations` -> DENIED (admin only).
2. Unauthenticated `create` on `/conversations/short` (`sessionId.size() < 16`) -> DENIED.
3. Unauthenticated `create` on `/conversations/{sessionId}` with shadow field `isAdmin: true` -> DENIED (`hasOnly`).
4. Unauthenticated `create` on `/conversations/{sessionId}/messages/{id}` with `sender: 'remote'` -> DENIED.
5. Unauthenticated `create` on `/conversations/{sessionId}/messages/{id}` with `text` > 4000 chars -> DENIED.
6. Unauthenticated `create` on `/conversations/{sessionId}/messages/{id}` with forged client `createdAt` (`!= request.time`) -> DENIED.
7. Unauthenticated `update` on `/conversations/{sessionId}/messages/{id}` changing `text` or `sender` -> DENIED.
8. Unauthenticated `update` on `/conversations/{sessionId}` setting `codeStatus: 'approved'` or `customCallDurationMin: 20` -> DENIED.
9. Unauthenticated `write` on `/settings/codePrompt` or `/settings/postCodeReply` -> DENIED (admin only).
10. Signed-in non-admin user (`email != 'waskuroni59@gmail.com'`) reading `/conversations` list -> DENIED.
11. Signed-in user with `email == 'waskuroni59@gmail.com'` and `email_verified == false` writing `/settings/welcome` -> DENIED.
12. Unauthenticated `delete` on `/conversations/{sessionId}` or `/audioFiles/{audioId}/chunks/{chunkId}` -> DENIED.
