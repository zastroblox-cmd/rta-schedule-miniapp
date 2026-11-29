const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");

function routeBlock(method, route) {
  const marker = `app.${method}("${route}"`;
  const start = server.indexOf(marker);
  assert.notEqual(start, -1, `route exists: ${method.toUpperCase()} ${route}`);
  const next = server.slice(start + marker.length).search(/\napp\.(?:get|post|put|patch|delete)\(/);
  return server.slice(start, next === -1 ? undefined : start + marker.length + next);
}

test("server keeps privileged Supabase credentials separate from the public key", () => {
  assert.match(server, /SUPABASE_SERVER_KEY\s*=\s*process\.env\.SUPABASE_SERVER_KEY/);
  assert.match(server, /createClient\(SUPABASE_URL, SUPABASE_SERVER_KEY/);
  assert.doesNotMatch(server, /SUPABASE_SERVER_KEY\s*=\s*process\.env\.SUPABASE_PUBLISHABLE_KEY/);
});

test("Telegram Mini App authentication checks signature, age, and owner identity", () => {
  const start = server.indexOf("function verifyTelegramInitData(");
  const end = server.indexOf("\napp.post(", start);
  assert.notEqual(start, -1);
  const auth = server.slice(start, end);
  assert.match(auth, /createHmac\("sha256", "WebAppData"\)/);
  assert.match(auth, /timingSafeEqual/);
  assert.match(auth, /authDate > now \+ 60/);
  assert.match(auth, /now - authDate > 86400/);
  assert.match(auth, /String\(user\.id\) !== OWNER_TELEGRAM_ID/);
});

test("all owner control endpoints enforce server-side owner authentication", () => {
  const cases = [
    ["post", "/api/owner/analytics", /verifyTelegramInitData/],
    ["post", "/api/owner/verify", /verifyTelegramInitData/],
    ["get", "/api/owner/representative-access", /ownerTokenFromRequest/],
    ["post", "/api/owner/representative-access", /ownerTokenFromRequest/],
    ["get", "/api/owner/history", /ownerTokenFromRequest/],
    ["post", "/api/owner/users", /ownerControlActor/],
    ["post", "/api/owner/subscriptions", /ownerControlActor/],
    ["post", "/api/owner/features", /ownerControlActor/],
    ["post", "/api/owner/broadcast", /ownerControlActor/],
    ["post", "/api/owner/finance", /ownerControlActor/]
  ];
  for (const [method, route, authPattern] of cases) {
    assert.match(routeBlock(method, route), authPattern, `${method.toUpperCase()} ${route} must authenticate owner`);
  }
});

test("Telegram webhook rejects requests without its secret header", () => {
  const block = routeBlock("post", "/telegram/webhook");
  assert.match(block, /X-Telegram-Bot-Api-Secret-Token/);
  assert.match(block, /return res\.sendStatus\(403\)/);
});

test("representative mutations require a signed session and are scoped to a group", () => {
  const access = server.slice(server.indexOf("async function getRepresentativeAccess"), server.indexOf("function ownerTokenFromRequest"));
  assert.match(access, /verifyRepresentativeToken\(req\)/);
  assert.match(access, /Number\(token\.groupId\) !== Number\(groupId\)/);
  assert.match(access, /representative_access_get/);
  assert.match(access, /accessRow\.enabled === false/);
  assert.match(server, /app\.use\(express\.json\(\{ limit: "32kb" \}\)\)/);
  assert.match(server, /app\.disable\("x-powered-by"\)/);
});

test("owner representative access endpoint never reads or returns plaintext passwords", () => {
  const block = routeBlock("get", "/api/owner/representative-access");
  assert.doesNotMatch(block, /representative_password_vault_list|passwordsByGroup|password:\\s*password/);
  const update = routeBlock("post", "/api/owner/representative-access");
  assert.match(update, /p_password_plaintext:\s*null/);
});

test("representative password verification uses salted scrypt for new hashes", () => {
  const start = server.indexOf("async function hashRepresentativePassword");
  const end = server.indexOf("async function getRepresentativeAccess", start);
  const block = server.slice(start, end);
  assert.match(block, /crypto\.randomBytes\(16\)/);
  assert.match(block, /scryptAsync\(password, salt, 64/);
  assert.match(block, /crypto\.timingSafeEqual/);
});

test("owner password retrieval decrypts only an encrypted server-side vault", () => {
  const block = routeBlock("get", "/api/owner/representative-passwords");
  assert.match(block, /ownerTokenFromRequest\(req\)/);
  assert.match(block, /Cache-Control.*no-store/);
  assert.match(block, /representative_password_vault_list/);
  assert.match(block, /decryptRepresentativePassword/);
  assert.doesNotMatch(block, /console\.log\([^)]*password/i);
});

test("representative password encryption uses AES-256-GCM and a Render-only key", () => {
  assert.match(server, /REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY_B64\s*=\s*String\(process\.env\.REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY/);
  assert.match(server, /createCipheriv\("aes-256-gcm"/);
  assert.match(server, /createDecipheriv\("aes-256-gcm"/);
  assert.match(server, /cipher\.getAuthTag\(\)/);
  assert.match(server, /representativePasswordEncryptionKey\(\)/);
});

test("bulk password rotation is owner-only, random, scrypt-hashed and atomic", () => {
  const block = routeBlock("post", "/api/owner/representative-passwords/rotate-all");
  assert.match(block, /ownerTokenFromRequest\(req\)/);
  assert.match(block, /verifyTelegramInitData\(req\.body && req\.body\.initData\)/);
  assert.match(block, /confirm !== "ROTATE_ALL"/);
  assert.match(block, /crypto\.randomBytes\(18\)/);
  assert.match(block, /hashRepresentativePassword\(password\)/);
  assert.match(block, /representative_access_rotate_all_encrypted/);
  assert.match(block, /Cache-Control.*no-store/);
  assert.doesNotMatch(block, /p_password_plaintext/);
});

test("Telegram password command is private-chat owner-only and protected from forwarding", () => {
  const block = routeBlock("post", "/telegram/webhook");
  assert.match(block, /command === "\/password" \|\| command === "\/пароль"/);
  assert.match(block, /message\.chat\.type !== "private"/);
  assert.match(block, /userId !== OWNER_TELEGRAM_ID/);
  assert.match(block, /representative_password_vault_list/);
  assert.match(block, /protect_content:\s*true/);
});
