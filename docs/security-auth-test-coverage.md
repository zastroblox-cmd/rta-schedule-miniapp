# Authentication test coverage and Telegram initData replay risk

## Isolated integration tests

`test/auth-integration.test.js` starts the Express app on an ephemeral localhost port and replaces the Supabase SDK client with an in-memory mock before loading the app. It does not connect to Supabase, Render, Telegram, or any production service. Test credentials are synthetic and are defined only inside the test process.

The tests cover:
- generic 503 responses when group lookup or representative-change RPCs return database errors/time out;
- no database mutation RPC when a signed representative token attempts to edit a different group;
- representative password throttling (six failures, then 429) using a reserved test IP;
- valid, invalid, expired, and repeated Telegram owner initData.

Run with `npm test`.

## Telegram initData replay limitation

The server validates Telegram's HMAC signature, checks `auth_date` is not more than 60 seconds in the future and is no older than 24 hours, and validates the expected owner ID for owner-only endpoints. The signature and timestamp establish authenticity and freshness within that window, but do not make an initData value single-use.

The integration test intentionally submits the same correctly signed initData twice and confirms both requests are accepted while it remains fresh. This demonstrates a replay limitation, not a signature-validation bypass. An attacker who obtains a valid initData value may be able to replay it until the age limit expires, subject to the same owner identity and endpoint checks.

Mitigation requires an architectural decision: maintain a server-side replay registry keyed by a digest of initData or a stable request identifier, with an expiry at least as long as the accepted validity window. A blanket one-time-use policy for the whole initData string may break legitimate Mini App behavior if the client reuses it across independent owner API requests. Do not deploy a one-time-use restriction without designing client/server session exchange and testing all owner flows.

## Scope and limitations

These tests validate the API's observable behavior with a mocked Supabase client. They do not prove live database connectivity, production environment variable presence, or distributed rate limiting. The current representative login throttle is process-local; a restart or multiple service instances can reset or split its counters. That is a known defense-in-depth limitation and should be addressed with shared rate-limit storage before relying on it against sustained distributed attempts.
