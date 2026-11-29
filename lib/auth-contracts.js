const crypto = require("node:crypto");

function deriveRateLimitKey(secret, ip, groupCode) {
  if (!secret) throw new Error("Rate-limit key secret is required");
  const normalizedIp = String(ip || "").trim().toLowerCase();
  const normalizedGroup = String(groupCode || "").trim().normalize("NFKC").toLowerCase();
  if (!normalizedIp || !normalizedGroup) throw new Error("IP and group are required");
  return crypto.createHmac("sha256", secret)
    .update(normalizedIp + "\n" + normalizedGroup, "utf8")
    .digest("hex");
}

// Adapter contract: store.increment(key, windowMs, now) must be atomic across
// all callers/instances and return { count, resetAt }. This helper does not
// supply shared storage and must not be wired to a process-local Map in production.
async function checkRateLimit({ store, key, limit, windowMs, now = Date.now }) {
  if (!store || typeof store.increment !== "function") throw new Error("Atomic shared store required");
  if (!key || !Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1) {
    throw new Error("Invalid rate-limit configuration");
  }
  const result = await store.increment(key, windowMs, now());
  if (!result || !Number.isInteger(result.count) || !Number.isFinite(result.resetAt)) {
    throw new Error("Invalid rate-limit store response");
  }
  const allowed = result.count <= limit;
  return {
    allowed,
    count: result.count,
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((result.resetAt - now()) / 1000))
  };
}

function digestSessionId(sessionId) {
  if (typeof sessionId !== "string" || sessionId.length < 32 || sessionId.length > 512) {
    throw new Error("Invalid session identifier");
  }
  return crypto.createHash("sha256").update(sessionId, "utf8").digest("hex");
}

function validateSessionRecord({ sessionId, record, now = Date.now(), requiredRole, groupId }) {
  if (!record || typeof record !== "object") return false;
  let digest;
  try { digest = digestSessionId(sessionId); } catch { return false; }
  if (!safeEqualHex(digest, record.sessionDigest)) return false;
  if (!Number.isFinite(record.expiresAt) || record.expiresAt <= now) return false;
  if (typeof record.userId !== "string" || !record.userId) return false;
  if (requiredRole && record.role !== requiredRole) return false;
  if (groupId !== undefined && String(record.groupId) !== String(groupId)) return false;
  return true;
}

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  const aa = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

module.exports = { deriveRateLimitKey, checkRateLimit, digestSessionId, validateSessionRecord };
