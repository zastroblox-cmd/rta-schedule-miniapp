# Shared rate limiting and Telegram session exchange — proposal

Status: design only. This document does not change runtime behavior, database schema, Render configuration, or production secrets.

## Findings confirmed by isolated tests

- Representative login throttling is process-local. A restart resets the counter; multiple instances do not share counters.
- Telegram `initData` validation proves signature and freshness, but the same valid payload can be accepted repeatedly until it expires. It is not a one-time credential.
- A blanket one-use rule for `initData` would be unsafe to introduce before migrating clients: normal API calls currently validate `initData` independently.

## Proposed staged design

### Stage A — shared rate limit (requires explicit infrastructure/schema approval)

Use a shared, atomic limiter, not an in-memory Map. Preferred implementation must be chosen based on infrastructure already available:
1. Existing Redis-compatible shared store, if provisioned and secured; otherwise
2. A narrowly scoped Supabase RPC backed by a dedicated rate-limit table, with atomic increment and expiry.

Do not create a new public table or expose direct client grants. If the Supabase option is chosen, a migration should create the table with RLS enabled and no client policies, revoke client-role access, and expose only a narrowly scoped server-only RPC. The RPC should accept a hashed key (never a raw IP or password), window/limit parameters fixed by server-side code, and return a minimal decision plus retry duration. Validate the RPC's caller secret server-side, bound input sizes, and ensure the function is not executable by `anon` or `authenticated`.

The key should combine normalized client IP and normalized group identifier using a keyed HMAC, not store raw IPs/group codes. Rate limit both per-IP and per-group to reduce simple IP rotation attacks. Return generic `429` with `Retry-After`; fail closed for representative login if the shared limiter cannot be checked, with a generic `503`. Do not log passwords, initData, bearer tokens, raw IPs, or HMAC keys.

No migration or infrastructure change is authorized by this proposal.

### Stage B — Telegram initData exchange (design and tests first)

1. Add a dedicated exchange endpoint that validates Telegram's HMAC, expected owner identity where relevant, and the existing freshness limit.
2. On successful exchange, issue a short-lived server session with a cryptographically random identifier. Store only a digest of the session identifier server-side; bind the session to Telegram user ID and the intended role/permissions.
3. Keep authorization checks server-side on every protected request. Never accept role or owner identity from client-supplied session claims without verifying the server record.
4. Use a secure transport and avoid persistent browser storage for session secrets. Choose cookie versus Authorization header only after verifying Telegram Mini App origin/CORS behavior and testing mobile WebView compatibility.
5. The same initData must not silently mint unlimited sessions. A digest-based exchange registry can enforce one exchange per initData value, but expiry, retry semantics, and legitimate reload/recovery behavior must be specified. Do not turn this on until client migration is ready.
6. Revoke sessions on expiry, explicit logout/rotation, owner privilege changes, and relevant credential changes. Apply no-store caching to authentication responses.

### Compatibility / migration plan

- Keep existing initData authentication working while the new exchange endpoint is introduced behind a feature flag in a non-production test environment.
- Update the Mini App to exchange once per launch and attach the resulting session to protected requests.
- Test every owner endpoint and representative flow, including retries, duplicate submissions, page reloads, mobile WebView, clock skew, expired sessions, revoked sessions, wrong role, and cross-group access.
- Compare legacy and new authorization decisions in tests; do not dual-authorize by accepting an unverified session fallback.
- Roll out only after an explicit production change approval and a documented rollback plan. Database migrations must be separately reviewed and explicitly approved before application.

## Required test contract

### Shared rate limiter
- Atomic increments under concurrent requests; exactly the configured number of requests pass.
- Separate IP and group buckets; key derivation never exposes raw identifiers.
- Expiry and retry duration are deterministic under a fake clock.
- Backend error/timeout produces safe fail-closed `503`; no internal error, secret, or raw key appears in responses/log assertions.
- Test reset/isolation prevents state leaking between cases; all tests use an in-memory fake or disposable local service.

### Session exchange
- Valid signed initData exchanges successfully; invalid hash, stale auth_date, future auth_date, wrong user, and malformed fields fail closed.
- Replaying the same initData follows an explicitly selected policy; once-only behavior is tested only after client migration/recovery semantics are defined.
- Session ID has sufficient entropy; only a digest is stored; expiry, logout/revocation, and wrong-role/foreign-group checks are enforced.
- Database errors/timeouts return safe errors and never fall back to legacy authorization in an unsafe way.
- No tests call production APIs, Telegram, or the live Supabase project.

## Decision required before implementation

Choose the shared limiter backend and approve any required migration/infrastructure. Until then, this PR records the design and test contract only. It must not be interpreted as production protection being implemented.


## Executable contract tests added in this PR

`test/auth-contracts.test.js` exercises the adapter contract with an in-memory atomic-store fake: opaque HMAC-derived keys, fixed-window allowance and expiry, fail-closed store errors, and server-session record validation using a digest instead of a raw session ID. These tests are deliberately isolated and do not claim that a shared backend has been provisioned or that production login is now distributed-rate-limited. The runtime remains unchanged until the backend and migration decision is explicitly approved.
