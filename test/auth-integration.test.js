const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Module = require("node:module");

process.env.SUPABASE_URL = "https://supabase.invalid";
process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
process.env.SUPABASE_SERVER_KEY = "test-server-only-key";
process.env.REPRESENTATIVE_SESSION_SECRET = "test-representative-session-secret";
process.env.REPRESENTATIVE_API_SECRET = "test-representative-api-secret";
process.env.TELEGRAM_BOT_TOKEN = "123456:test-telegram-bot-token";
process.env.OWNER_TELEGRAM_ID = "123456789";
process.env.ANALYTICS_SECRET = "test-analytics-secret";

const state = {
  groupLookup: { data: { id: 2503, group_code: "Ю603" }, error: null },
  rejectGroupLookup: false,
  rejectAccessLookup: false,
  accessResult: { data: { enabled: true, password_hash: crypto.createHash("sha256").update("correct-test-password").digest("hex") }, error: null },
  mutationResult: { data: { ok: true }, error: null },
  rejectMutation: false,
  rejectOwnerStats: false,
  rejectRepresentativeHistory: false,
  tableResults: {},
  rejectTableQuery: false,
  rpcCalls: []
};

const fakeSupabase = {
  from(table) {
    const query = {
      select() { return this; },
      eq() { return this; },
      order() { return this; },
      limit() { return this; },
      upsert() { return this; },
      insert() { return this; },
      maybeSingle() {
        if (state.rejectGroupLookup) return Promise.reject(new Error("MOCK_DATABASE_TIMEOUT_SECRET"));
        return Promise.resolve(state.groupLookup);
      },
      single() { return Promise.resolve(state.groupLookup); },
      then(resolve, reject) {
        if (state.rejectTableQuery) return Promise.reject(new Error("MOCK_TABLE_QUERY_TIMEOUT_SECRET")).then(resolve, reject);
        return Promise.resolve(state.tableResults[table] || { data: [], error: null }).then(resolve, reject);
      }
    };
    return query;
  },
  async rpc(name, args) {
    state.rpcCalls.push({ name, args });
    if (name === "representative_access_get") {
      if (state.rejectAccessLookup) throw new Error("MOCK_ACCESS_LOOKUP_TIMEOUT_SECRET");
      return state.accessResult;
    }
    if (name === "get_app_user_stats") {
      if (state.rejectOwnerStats) throw new Error("MOCK_OWNER_STATS_TIMEOUT_SECRET");
      return { data: { total_users: 7 }, error: null };
    }
    if (name === "representative_get_history") {
      if (state.rejectRepresentativeHistory) throw new Error("MOCK_HISTORY_TIMEOUT_SECRET");
      return { data: [], error: null };
    }
    if (state.rejectMutation) throw new Error("MOCK_MUTATION_TIMEOUT_SECRET");
    return state.mutationResult;
  }
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "@supabase/supabase-js") return { createClient: () => fakeSupabase };
  return originalLoad.call(this, request, parent, isMain);
};
const { app } = require("../server.js");
Module._load = originalLoad;

let server;
let baseUrl;
test.before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = "http://127.0.0.1:" + server.address().port;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

function resetState() {
  state.groupLookup = { data: { id: 2503, group_code: "Ю603" }, error: null };
  state.rejectGroupLookup = false;
  state.rejectAccessLookup = false;
  state.accessResult = { data: { enabled: true, password_hash: crypto.createHash("sha256").update("correct-test-password").digest("hex") }, error: null };
  state.mutationResult = { data: { ok: true }, error: null };
  state.rejectMutation = false;
  state.rejectOwnerStats = false;
  state.rejectRepresentativeHistory = false;
  state.tableResults = {};
  state.rejectTableQuery = false;
  state.rpcCalls = [];
}
async function request(path, { method = "GET", body, ip = "198.51.100.10", authorization } = {}) {
  const headers = { "x-forwarded-for": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (authorization) headers.authorization = authorization;
  return fetch(baseUrl + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
function representativeToken(groupId = 2503, exp = Date.now() + 60_000) {
  const body = Buffer.from(JSON.stringify({ role: "representative", groupId, groupCode: "Ю603", iat: Date.now(), exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", process.env.REPRESENTATIVE_SESSION_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}
function ownerRepresentativeToken(exp = Date.now() + 60_000) {
  const body = Buffer.from(JSON.stringify({ role: "owner", iat: Date.now(), exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", process.env.REPRESENTATIVE_SESSION_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}
function telegramInitData({ authDate = Math.floor(Date.now() / 1000), userId = process.env.OWNER_TELEGRAM_ID } = {}) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("user", JSON.stringify({ id: Number(userId), first_name: "Test Owner" }));
  const dataCheckString = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v).join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(process.env.TELEGRAM_BOT_TOKEN).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

test("owner endpoint accepts valid Telegram initData twice while still within its validity window", async () => {
  resetState();
  const initData = telegramInitData();
  const first = await request("/api/owner/verify", { method: "POST", body: { initData } });
  const second = await request("/api/owner/verify", { method: "POST", body: { initData } });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal((await second.json()).authorized, true);
});

test("owner endpoint rejects invalid and expired Telegram initData", async () => {
  resetState();
  const invalid = telegramInitData() + "x";
  const expired = telegramInitData({ authDate: Math.floor(Date.now() / 1000) - 86401 });
  assert.equal((await request("/api/owner/verify", { method: "POST", body: { initData: invalid } })).status, 403);
  assert.equal((await request("/api/owner/verify", { method: "POST", body: { initData: expired } })).status, 403);
});

test("representative login returns a generic 503 when Supabase returns a lookup error", async () => {
  resetState();
  state.groupLookup = { data: null, error: { message: "MOCK_DATABASE_SECRET_DETAIL" } };
  const response = await request("/api/representative/login", {
    method: "POST", ip: "198.51.100.21", body: { group_code: "Ю603", password: "wrong" }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось проверить доступ старосты/);
  assert.doesNotMatch(body, /MOCK_DATABASE_SECRET_DETAIL/);
});

test("representative login converts a rejected Supabase lookup (timeout) to a generic 503", async () => {
  resetState();
  state.rejectGroupLookup = true;
  const response = await request("/api/representative/login", {
    method: "POST", ip: "198.51.100.22", body: { group_code: "Ю603", password: "wrong" }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.doesNotMatch(body, /MOCK_DATABASE_TIMEOUT_SECRET/);
});

test("representative login returns a safe 503 when access RPC rejects on timeout", async () => {
  resetState();
  state.rejectAccessLookup = true;
  const response = await request("/api/representative/login", {
    method: "POST", ip: "198.51.100.23", body: { group_code: "Ю603", password: "wrong-test-password" }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось проверить доступ старосты/);
  assert.doesNotMatch(body, /MOCK_ACCESS_LOOKUP_TIMEOUT_SECRET/);
});

test("six wrong representative passwords trigger a 429 lockout for that test IP", async () => {
  resetState();
  const ip = "198.51.100.31";
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await request("/api/representative/login", {
      method: "POST", ip, body: { group_code: "Ю603", password: "wrong-test-password" }
    });
    assert.equal(response.status, 403, "attempt " + (attempt + 1));
  }
  const locked = await request("/api/representative/login", {
    method: "POST", ip, body: { group_code: "Ю603", password: "correct-test-password" }
  });
  assert.equal(locked.status, 429);
  assert.match(await locked.text(), /Слишком много попыток/);
});

test("a valid representative session cannot mutate a different group", async () => {
  resetState();
  const before = state.rpcCalls.length;
  const response = await request("/api/representative/change", {
    method: "POST",
    ip: "198.51.100.41",
    authorization: "Bearer " + representativeToken(2503),
    body: { group_id: 2504, scope: "date", action: "save_override", entry: { schedule_date: "2026-11-30", subject: "test" } }
  });
  assert.equal(response.status, 403);
  assert.match(await response.text(), /не даёт доступ к выбранной группе/);
  assert.equal(state.rpcCalls.length, before, "no Supabase RPC should run for a different group");
});

test("representative change returns a generic 503 when mutation RPC rejects on timeout", async () => {
  resetState();
  state.rejectMutation = true;
  const response = await request("/api/representative/change", {
    method: "POST",
    ip: "198.51.100.42",
    authorization: "Bearer " + representativeToken(2503),
    body: { group_id: 2503, scope: "date", action: "save_override", entry: { schedule_date: "2026-11-30", subject: "test" } }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /временной ошибки сервера/);
  assert.doesNotMatch(body, /MOCK_MUTATION_TIMEOUT_SECRET/);
});

test("public status returns a generic 503 if the mocked Supabase query fails", async () => {
  resetState();
  state.tableResults.app_feature_flags = { data: null, error: { message: "MOCK_STATUS_SECRET_DETAIL" } };
  const response = await request("/api/status");
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.doesNotMatch(body, /MOCK_STATUS_SECRET_DETAIL/);
});


test("owner analytics returns a generic 503 when Supabase RPC rejects on timeout", async () => {
  resetState();
  state.rejectOwnerStats = true;
  const response = await request("/api/owner/analytics", {
    method: "POST", ip: "198.51.100.51", body: { initData: telegramInitData() }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Unable to load analytics/);
  assert.doesNotMatch(body, /MOCK_OWNER_STATS_TIMEOUT_SECRET/);
});

test("representative schedule returns a generic 503 when access-validation RPC rejects", async () => {
  resetState();
  state.rejectAccessLookup = true;
  const response = await request("/api/representative/schedule?group_id=2503&date=2026-11-30", {
    ip: "198.51.100.52", authorization: "Bearer " + representativeToken(2503)
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось проверить актуальность доступа/);
  assert.doesNotMatch(body, /MOCK_ACCESS_LOOKUP_TIMEOUT_SECRET/);
});


test("owner feature route converts rejected Supabase queries to a generic 503", async () => {
  resetState();
  state.rejectTableQuery = true;
  const response = await request("/api/owner/features", {
    method: "POST", ip: "198.51.100.61", body: { initData: telegramInitData(), action: "list" }
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось загрузить настройки функций/);
  assert.doesNotMatch(body, /MOCK_TABLE_QUERY_TIMEOUT_SECRET|stack|node_modules/);
});


test("representative schedule returns a generic 503 when schedule queries reject", async () => {
  resetState();
  state.rejectTableQuery = true;
  const response = await request("/api/representative/schedule?group_id=2503&date=2026-11-30", {
    ip: "198.51.100.62", authorization: "Bearer " + representativeToken(2503)
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось загрузить пары/);
  assert.doesNotMatch(body, /MOCK_TABLE_QUERY_TIMEOUT_SECRET|stack|node_modules/);
});

test("representative history returns a generic 503 when history RPC rejects", async () => {
  resetState();
  state.rejectRepresentativeHistory = true;
  const response = await request("/api/representative/history?group_id=2503", {
    ip: "198.51.100.63", authorization: "Bearer " + representativeToken(2503)
  });
  const body = await response.text();
  assert.equal(response.status, 503);
  assert.match(body, /Не удалось загрузить историю/);
  assert.doesNotMatch(body, /MOCK_HISTORY_TIMEOUT_SECRET|stack|node_modules/);
});
