const base = String(process.env.RTA_API_BASE_URL || "https://rta-schedule-api.onrender.com").replace(/\/+$/, "");

async function request(path, { method = "GET", body, expectedStatus, validate } = {}) {
  let response;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await fetch(base + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(90_000),
        cache: "no-store"
      });
      break;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 2_000));
    }
  }
  if (!response) throw new Error(`${method} ${path}: network failed after retries: ${lastError && lastError.message}`);
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch {}
  if (response.status !== expectedStatus) {
    throw new Error(`${method} ${path}: expected HTTP ${expectedStatus}, received ${response.status}; body=${raw.slice(0, 300)}`);
  }
  if (validate) validate(data, raw);
  console.log(`PASS ${method} ${path} -> ${response.status}`);
  return data;
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label}: expected JSON object`);
}

async function main() {
  await request("/health", {
    expectedStatus: 200,
    validate(data) {
      object(data, "/health");
      if (data.status !== "ok" || data.databaseConfigured !== true) throw new Error("/health: backend/database not ready");
    }
  });

  await request("/api/status", {
    expectedStatus: 200,
    validate(data) {
      object(data, "/api/status");
      if (data.status !== "ok" || !data.features || typeof data.features !== "object") throw new Error("/api/status: unexpected payload");
    }
  });

  await request("/api/faculties", {
    expectedStatus: 200,
    validate(data) { if (!data || !Array.isArray(data.data)) throw new Error("/api/faculties: expected data array"); }
  });

  await request("/api/groups", {
    expectedStatus: 200,
    validate(data) { if (!data || !Array.isArray(data.data)) throw new Error("/api/groups: expected data array"); }
  });

  await request("/api/schedule?group_id=16&date=2026-11-30", {
    expectedStatus: 200,
    validate(data) {
      if (!data || data.date !== "2026-11-30" || !Array.isArray(data.data)) throw new Error("/api/schedule: invalid schedule payload");
    }
  });

  await request("/api/schedule?group_id=0&date=2026-11-30", {
    expectedStatus: 400,
    validate(data) { object(data, "invalid schedule request"); }
  });

  await request("/api/owner/verify", {
    method: "POST", body: {}, expectedStatus: 403,
    validate(data) { object(data, "owner verification"); }
  });

  await request("/api/owner/analytics", {
    method: "POST", body: {}, expectedStatus: 403,
    validate(data) { object(data, "owner analytics"); }
  });

  await request("/api/owner/representative-access", {
    expectedStatus: 403,
    validate(data) { object(data, "owner representative access"); }
  });

  await request("/api/representative/schedule?group_id=16&date=2026-11-30", {
    expectedStatus: 401,
    validate(data) { object(data, "representative schedule without token"); }
  });

  await request("/telegram/webhook", {
    method: "POST", body: {}, expectedStatus: 403
  });

  // Safe configuration probe: no authorization header means this cannot dispatch reminders.
  // HTTP 403 proves the endpoint has its required secret configured without revealing it.
  await request("/api/reminders/dispatch", {
    method: "POST", body: {}, expectedStatus: 403
  });

  // Empty credentials are rejected before any database mutation. HTTP 400 proves
  // representative API/session secrets are configured without disclosing them.
  await request("/api/representative/login", {
    method: "POST", body: {}, expectedStatus: 400
  });

  console.log("Critical API smoke checks passed: 13/13.");
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
