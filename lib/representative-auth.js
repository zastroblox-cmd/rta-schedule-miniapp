const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scryptAsync = promisify(crypto.scrypt);

function signRepresentativeToken(payload, secret = process.env.REPRESENTATIVE_SESSION_SECRET || "") {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return body + "." + sig;
}

function verifyRepresentativeToken(req, secret = process.env.REPRESENTATIVE_SESSION_SECRET || "") {
  if (!secret) return null;
  const raw = String(req.headers.authorization || "").replace(/^Bearer\\s+/i, "");
  const parts = raw.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", secret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], "base64url"); } catch { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { return null; }
  if (!payload || !Number.isFinite(payload.exp) || payload.exp < Date.now()) return null;
  return payload;
}

function safeStringEqual(a, b) {
  const aa = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}

// New representative passwords use salted, deliberately expensive scrypt hashes.
// Existing SHA-256 hashes remain verifiable so this can roll out without locking out
// current representatives; a password is upgraded the next time the owner changes it.
async function hashRepresentativePassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return "scrypt$" + salt.toString("hex") + "$" + derived.toString("hex");
}

async function verifyRepresentativePassword(password, storedHash) {
  if (typeof storedHash !== "string" || !storedHash) return false;
  if (storedHash.startsWith("scrypt$")) {
    const parts = storedHash.split("$");
    if (parts.length !== 3 || !/^[a-f0-9]{32}$/i.test(parts[1]) || !/^[a-f0-9]{128}$/i.test(parts[2])) return false;
    const salt = Buffer.from(parts[1], "hex");
    const expected = Buffer.from(parts[2], "hex");
    const actual = await scryptAsync(password, salt, expected.length, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  // Legacy format retained only for backwards compatibility until passwords are rotated.
  if (/^[a-f0-9]{64}$/i.test(storedHash)) {
    return safeStringEqual(crypto.createHash("sha256").update(password, "utf8").digest("hex"), storedHash);
  }
  return false;
}

function representativeTokenMatchesGroup(token, groupId) {
  return Boolean(token && token.role === "representative" && Number(token.groupId) === Number(groupId));
}

module.exports = {
  signRepresentativeToken,
  verifyRepresentativeToken,
  safeStringEqual,
  hashRepresentativePassword,
  verifyRepresentativePassword,
  representativeTokenMatchesGroup
};
