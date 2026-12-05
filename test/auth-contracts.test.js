const test = require("node:test");
const assert = require("node:assert/strict");
const {
  deriveRateLimitKey, checkRateLimit, digestSessionId, validateSessionRecord
} = require("../lib/auth-contracts");

// This fake models the atomic store API contract in memory. It is not a
// production limiter and intentionally makes no network/database calls.
function createAtomicFakeStore() {
  const buckets = new Map();
  return {
    async increment(key, windowMs, now) {
      let bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + windowMs };
      bucket.count += 1;
      buckets.set(key, bucket);
      return { ...bucket };
    }
  };
}

test("rate-limit keys are keyed digests and do not disclose raw IP/group", () => {
  const key = deriveRateLimitKey("test-only-secret", "198.51.100.9", "Ю603");
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(key, /198\.51\.100\.9|Ю603/);
  assert.notEqual(key, deriveRateLimitKey("other-secret", "198.51.100.9", "Ю603"));
  assert.notEqual(key, deriveRateLimitKey("test-only-secret", "198.51.100.9", "Ю604"));
});

test("rate-limit contract allows exactly the configured number then returns retry duration", async () => {
  const store = createAtomicFakeStore();
  let now = 1_000;
  const options = { store, key: "opaque-test-key", limit: 3, windowMs: 10_000, now: () => now };
  assert.equal((await checkRateLimit(options)).allowed, true);
  assert.equal((await checkRateLimit(options)).allowed, true);
  assert.equal((await checkRateLimit(options)).allowed, true);
  const blocked = await checkRateLimit(options);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 10);
  now = 11_001;
  assert.equal((await checkRateLimit(options)).allowed, true);
});

test("concurrent callers respect the atomic shared-store contract", async () => {
  const store = createAtomicFakeStore();
  const options = { store, key: "opaque-concurrent-key", limit: 10, windowMs: 60_000, now: () => 5_000 };
  const results = await Promise.all(Array.from({ length: 50 }, () => checkRateLimit(options)));
  assert.equal(results.filter(result => result.allowed).length, 10);
  assert.equal(results.filter(result => !result.allowed).length, 40);
});

test("rate-limit contract fails closed when the shared store errors", async () => {
  const store = { increment: async () => { throw new Error("MOCK_STORE_SECRET"); } };
  await assert.rejects(checkRateLimit({
    store, key: "opaque-test-key", limit: 3, windowMs: 1000, now: () => 1
  }), /MOCK_STORE_SECRET/);
});

test("session records store only a digest and reject expired, wrong-role, and foreign-group sessions", () => {
  const sessionId = "synthetic-session-id-that-is-long-enough-123456";
  const record = {
    sessionDigest: digestSessionId(sessionId),
    userId: "123456789",
    role: "representative",
    groupId: 2503,
    expiresAt: 20_000
  };
  assert.equal(Object.hasOwn(record, "sessionId"), false);
  assert.equal(validateSessionRecord({ sessionId, record, now: 10_000, requiredRole: "representative", groupId: 2503 }), true);
  assert.equal(validateSessionRecord({ sessionId, record, now: 20_000, requiredRole: "representative", groupId: 2503 }), false);
  assert.equal(validateSessionRecord({ sessionId, record, now: 10_000, requiredRole: "owner", groupId: 2503 }), false);
  assert.equal(validateSessionRecord({ sessionId, record, now: 10_000, requiredRole: "representative", groupId: 2504 }), false);
  assert.equal(validateSessionRecord({ sessionId: "wrong-session-id-long-enough-123456", record, now: 10_000 }), false);
});

test("session validation rejects malformed identifiers and malformed stored digests", () => {
  assert.throws(() => digestSessionId("short"));
  assert.equal(validateSessionRecord({
    sessionId: "synthetic-session-id-that-is-long-enough-123456",
    record: { sessionDigest: "not-a-digest", userId: "1", role: "owner", expiresAt: Date.now() + 1000 }
  }), false);
});
