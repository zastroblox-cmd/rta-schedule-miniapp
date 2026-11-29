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


## Backend comparison — cost, reliability, and migration

This is a decision aid, not a provisioning decision. No provider has been connected and no exact price is asserted: free-tier limits, regional availability, and paid prices can change and must be checked in the chosen account before approval.

| Option | Cost profile | Reliability / failure behavior | Schema migration | Operational trade-off |
|---|---|---|---|---|
| **Existing Supabase project + dedicated RPC/table** | Lowest likely incremental cash cost if current project quota has headroom; additional DB reads/writes and RPC execution consume quota. If usage pushes the project over its current plan limits, cost may rise. | Uses the existing database dependency; no new network provider. A database incident also disables the limiter, so representative login must fail closed with generic 503. Atomic SQL/RPC can coordinate requests across API instances. | **Yes** — new table and narrowly scoped RPC; RLS enabled, no client policies/grants, server-only execution. Requires reviewed migration and rollback plan. | Least new infrastructure, but increases schema/security surface and couples auth throttling to Supabase availability. |
| **Already-provisioned Redis-compatible store** | Low incremental cost only if an appropriate shared store already exists and has spare capacity; otherwise the service/plan may add a recurring charge. | Good fit for atomic increments and TTL. Availability depends on store/network; choose fail-closed behavior and sensible connection/timeouts. Cross-instance coordination is straightforward. | **No Supabase schema migration** for the limiter itself. Requires secret/config wiring and deployment changes, both separately approved. | Strong technical fit, but only economical if a suitable store already exists. There is currently no verified provisioned store in this audit. |
| **New managed Redis/Valkey service** | New recurring infrastructure cost; exact amount depends on provider, region, memory/plan and retention. Avoid selecting based on a claimed free tier without checking account eligibility and current pricing. | Dedicated shared backend with atomic operations/TTL; introduces another dependency and its own outage/credential/monitoring needs. | **No database migration** for the limiter; service provisioning, credentials and Render configuration are required. | Clean separation from business DB, but additional operational cost and infrastructure. |
| **Keep current process-local Map temporarily** | No additional infrastructure cost. | Not shared across instances; counters reset on restart/redeploy and can be bypassed by instance distribution/IP rotation. Current Render service has one instance, but this is not a durable security guarantee. | No. | Acceptable only as a temporary baseline, not a complete release-grade solution. |

### Practical recommendation

1. First check whether an approved Redis-compatible service already exists; this audit did not verify one. Do not create one automatically.
2. If no shared store exists and minimizing recurring cost is the priority, compare the Supabase RPC option against current database quota and operational ownership. It requires a migration and explicit approval.
3. If an appropriate shared Redis/Valkey service is already available, prefer it for the atomic limiter to avoid adding auth-specific tables/RPCs to Supabase.
4. Until a backend is selected, keep the current limiter behavior unchanged and describe its process-local limitation accurately. Do not claim distributed brute-force protection.
5. Before approval, verify current provider pricing/quotas in the account, define timeout/availability targets, and test concurrent increments, expiry, and fail-closed responses with an isolated fake or disposable test instance.

### Current confirmed project constraints

- Render API service currently runs on the Free plan with one instance; its active configuration is unchanged.
- No Redis/Valkey service was provisioned by this audit.
- No Supabase table, RPC, or migration was created or applied.
- No production configuration or secret was changed.
