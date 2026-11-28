const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.REPRESENTATIVE_SESSION_SECRET = "unit-test-only-session-secret";

const {
  signRepresentativeToken,
  verifyRepresentativeToken,
  safeStringEqual,
  hashRepresentativePassword,
  verifyRepresentativePassword,
  representativeTokenMatchesGroup
} = require("../lib/representative-auth");

function requestWithToken(token) {
  return { headers: { authorization: token ? "Bearer " + token : "" } };
}

test("representative token accepts a valid signature and unexpired payload", () => {
  const token = signRepresentativeToken({
    role: "representative",
    groupId: 2503,
    groupCode: "Ю603",
    iat: Date.now(),
    exp: Date.now() + 60_000
  });
  const payload = verifyRepresentativeToken(requestWithToken(token));
  assert.equal(payload.role, "representative");
  assert.equal(payload.groupId, 2503);
});

test("representative token rejects missing, malformed, and tampered signatures", () => {
  assert.equal(verifyRepresentativeToken(requestWithToken("")), null);
  assert.equal(verifyRepresentativeToken(requestWithToken("not-a-token")), null);
  const token = signRepresentativeToken({ role: "representative", groupId: 2503, exp: Date.now() + 60_000 });
  const [body, signature] = token.split(".");
  const replacement = (signature[0] === "a" ? "b" : "a") + signature.slice(1);
  assert.equal(verifyRepresentativeToken(requestWithToken(body + "." + replacement)), null);
});

test("representative token rejects expired and invalid-expiration payloads", () => {
  const expired = signRepresentativeToken({ role: "representative", groupId: 2503, exp: Date.now() - 1 });
  const missingExpiry = signRepresentativeToken({ role: "representative", groupId: 2503 });
  assert.equal(verifyRepresentativeToken(requestWithToken(expired)), null);
  assert.equal(verifyRepresentativeToken(requestWithToken(missingExpiry)), null);
});

test("valid signed token reuse remains valid only until its expiry", () => {
  const token = signRepresentativeToken({ role: "representative", groupId: 2503, exp: Date.now() + 60_000 });
  assert.ok(verifyRepresentativeToken(requestWithToken(token)));
  assert.ok(verifyRepresentativeToken(requestWithToken(token)));
  const expired = signRepresentativeToken({ role: "representative", groupId: 2503, exp: Date.now() - 1 });
  assert.equal(verifyRepresentativeToken(requestWithToken(expired)), null);
});

test("representative token is bound to the intended group", () => {
  const token = { role: "representative", groupId: 2503 };
  assert.equal(representativeTokenMatchesGroup(token, 2503), true);
  assert.equal(representativeTokenMatchesGroup(token, 2504), false);
  assert.equal(representativeTokenMatchesGroup({ role: "owner", groupId: 2503 }, 2504), false);
  assert.equal(representativeTokenMatchesGroup(null, 2503), false);
});

test("safeStringEqual rejects empty values and mismatches", () => {
  assert.equal(safeStringEqual("", ""), false);
  assert.equal(safeStringEqual("secret", "secret"), true);
  assert.equal(safeStringEqual("secret", "Secret"), false);
  assert.equal(safeStringEqual("secret", "other"), false);
});

test("scrypt password hash verifies the correct password and rejects a wrong one", async () => {
  const hash = await hashRepresentativePassword("unit-test-password");
  assert.match(hash, /^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
  assert.equal(await verifyRepresentativePassword("unit-test-password", hash), true);
  assert.equal(await verifyRepresentativePassword("wrong-password", hash), false);
});

test("legacy SHA-256 password hashes remain compatible and malformed hashes fail closed", async () => {
  const legacy = crypto.createHash("sha256").update("legacy-test-password", "utf8").digest("hex");
  assert.equal(await verifyRepresentativePassword("legacy-test-password", legacy), true);
  assert.equal(await verifyRepresentativePassword("wrong-password", legacy), false);
  assert.equal(await verifyRepresentativePassword("anything", "scrypt$bad$hash"), false);
  assert.equal(await verifyRepresentativePassword("anything", ""), false);
});
