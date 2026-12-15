const express = require("express");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const scryptAsync = promisify(crypto.scrypt);
const { createClient } = require("@supabase/supabase-js");
const { getWeekType, validDateString } = require("./lib/schedule-utils");
const { dispatchReminders } = require("./lib/reminder-dispatch");
const { hasScheduleData } = require("./lib/reminders");
const REMINDER_CRON_SECRET = String(process.env.REMINDER_CRON_SECRET || "");
const REMINDER_SCHEDULER_ENABLED = process.env.REMINDER_SCHEDULER_ENABLED === "true";

const app = express();
app.disable("x-powered-by");
// Render sits behind one trusted reverse proxy; use its client IP for login throttling.
app.set("trust proxy", 1);
app.use(express.json({ limit: "32kb" }));

const PORT = Number(process.env.PORT || 3000);
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_PUBLISHABLE_KEY;
// Privileged SECURITY DEFINER RPCs must use a server-only Supabase key.
// Accept common variable names, but never fall back to a public/publishable key.
const SUPABASE_SERVER_KEY = process.env.SUPABASE_SERVER_KEY
  || process.env.SUPABASE_SERVICE_ROLE_KEY
  || process.env.SUPABASE_SECRET_KEY;

const supabase = SUPABASE_URL && SUPABASE_KEY
  ? createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    })
  : null;
const supabaseRpc = SUPABASE_URL && SUPABASE_SERVER_KEY
  ? createClient(SUPABASE_URL, SUPABASE_SERVER_KEY, {
      auth: { persistSession: false, autoRefreshToken: false }
    })
  : null;

// Small security defaults that do not interfere with Telegram's embedded Mini App.
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = new Set([
    "https://zastroblox-cmd.github.io",
    "https://web.telegram.org",
    "https://telegram.org",
    "https://t.me",
    "http://localhost:3000",
    "http://127.0.0.1:3000"
  ]);
  if (origin && allowed.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function verifyTelegramInitData(initData, requireOwner = true) {
  if (!TELEGRAM_BOT_TOKEN || (requireOwner && !OWNER_TELEGRAM_ID) || typeof initData !== "string" || !initData) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;
  params.delete("hash");
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(TELEGRAM_BOT_TOKEN).digest();
  const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const suppliedHash = Buffer.from(receivedHash, "hex");
  if (suppliedHash.length !== calculatedHash.length || !crypto.timingSafeEqual(suppliedHash, calculatedHash)) return null;
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 86400) return null;
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { return null; }
  if (!user || !/^[0-9]{1,24}$/.test(String(user.id)) || (requireOwner && String(user.id) !== OWNER_TELEGRAM_ID)) return null;
  return { id: String(user.id), first_name: String(user.first_name || "") };
}

app.post("/api/analytics/track", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Valid Telegram Mini App data required" });
  if (!supabase || !supabaseRpc || !ANALYTICS_SECRET) return res.status(503).json({ error: "Analytics is not configured" });
  const { error } = await supabaseRpc.rpc("track_app_user", {
    p_user_id: user.id,
    p_secret: ANALYTICS_SECRET
  });
  if (error) {
    console.error("Analytics tracking failed:", error.message);
    return res.status(503).json({ error: "Unable to record activity" });
  }
  return res.json({ ok: true });
});

app.post("/api/owner/analytics", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const owner = verifyTelegramInitData(req.body && req.body.initData);
  if (!owner) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  if (!supabase || !supabaseRpc || !ANALYTICS_SECRET) return res.status(503).json({ error: "Analytics is not configured" });
  const { data, error } = await supabaseRpc.rpc("get_app_user_stats", { p_secret: ANALYTICS_SECRET });
  if (error) {
    console.error("Analytics stats query failed:", error.message);
    return res.status(503).json({ error: "Unable to load analytics" });
  }
  return res.json({ authorized: true, ...data });
});

app.post("/api/owner/verify", (req, res) => {
  const owner = verifyTelegramInitData(req.body && req.body.initData);
  res.setHeader("Cache-Control", "no-store");
  if (!owner) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  return res.json({ authorized: true, owner });
});

app.get("/health", (_req, res) => {
  res.status(supabase ? 200 : 503).json({
    status: supabase ? "ok" : "configuration_required",
    databaseConfigured: Boolean(supabase)
  });
});

app.get("/api/status", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabaseRpc) {
    return res.status(503).json({ status: "unavailable", maintenance: false, features: {} });
  }
  try {
    const { data, error } = await supabaseRpc.from("app_feature_flags")
      .select("flag_key,enabled,message,updated_at").order("flag_key");
    if (error) throw error;
    const flags = Object.fromEntries((data || []).map(flag => [flag.flag_key, {
      enabled: Boolean(flag.enabled),
      message: flag.message ? String(flag.message).slice(0, 500) : null,
      updated_at: flag.updated_at || null
    }]));
    const maintenance = flags.maintenance_mode || { enabled: false, message: null };
    return res.json({
      status: "ok",
      maintenance: maintenance.enabled,
      message: maintenance.message || "Проводятся технические работы. Попробуй зайти немного позже.",
      features: Object.fromEntries(Object.entries(flags).map(([key, value]) => [key, value.enabled]))
    });
  } catch (error) {
    console.error("Public status check failed:", error.message);
    return res.status(503).json({ status: "unavailable", maintenance: false, features: {} });
  }
});

app.post("/api/status", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  const isOwner = Boolean(user && OWNER_TELEGRAM_ID && user.id === OWNER_TELEGRAM_ID);
  // Record activity asynchronously here so Mini App startup needs one fewer HTTP round trip.
  // Status delivery must never wait for analytics or fail because analytics is unavailable.
  if (user && supabaseRpc && ANALYTICS_SECRET) {
    void supabaseRpc.rpc("track_app_user", {
      p_user_id: user.id,
      p_secret: ANALYTICS_SECRET
    }).then(({ error }) => {
      if (error) console.error("Background activity tracking failed:", error.message);
    }).catch(error => {
      console.error("Background activity tracking failed:", error.message || error);
    });
  }
  if (!supabaseRpc) {
    return res.status(503).json({ status: "unavailable", maintenance: false, isOwner, features: {} });
  }
  try {
    const { data, error } = await supabaseRpc.from("app_feature_flags")
      .select("flag_key,enabled,message,updated_at").order("flag_key");
    if (error) throw error;
    const flags = Object.fromEntries((data || []).map(flag => [flag.flag_key, {
      enabled: Boolean(flag.enabled),
      message: flag.message ? String(flag.message).slice(0, 500) : null,
      updated_at: flag.updated_at || null
    }]));
    const maintenance = flags.maintenance_mode || { enabled: false, message: null };
    return res.json({
      status: "ok",
      maintenance: maintenance.enabled,
      isOwner,
      message: maintenance.message || "Технический перерыв. Пожалуйста, зайди немного позже.",
      features: Object.fromEntries(Object.entries(flags).map(([key, value]) => [key, value.enabled]))
    });
  } catch (error) {
    console.error("Authenticated status check failed:", error.message);
    return res.status(503).json({ status: "unavailable", maintenance: false, isOwner, features: {} });
  }
});

app.get("/api/faculties", async (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
  if (!supabase) return res.status(503).json({ error: "Database is not configured" });
  const { data, error } = await supabase.from("faculties")
    .select("id,name,slug").order("name");
  if (error) return res.status(500).json({ error: "Unable to load faculties" });
  res.json({ data });
});

app.get("/api/groups", async (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
  if (!supabase) return res.status(503).json({ error: "Database is not configured" });
  const { data, error } = await supabase.from("student_groups")
    .select("id,group_code,display_name,course_id,courses(course_number,faculty_id,direction,faculties(name,slug))")
    .order("display_name");
  if (error) return res.status(500).json({ error: "Unable to load groups" });
  res.json({ data });
});

app.get("/api/schedule", async (req, res) => {
  if (!supabase) return res.status(503).json({ error: "Database is not configured" });
  const groupId = Number(req.query.group_id);
  const dateString = String(req.query.date || "");
  if (!Number.isSafeInteger(groupId) || groupId < 1) {
    return res.status(400).json({ error: "group_id must be a positive integer" });
  }
  if (!validDateString(dateString)) {
    return res.status(400).json({ error: "date must be a valid YYYY-MM-DD date" });
  }

  const date = new Date(dateString + "T12:00:00Z");
  const weekday = date.getUTCDay() || 7;
  const weekType = getWeekType(dateString);
  const fields = "id,group_id,entry_kind,weekday,week_type,schedule_date,starts_at,ends_at,subject,teacher,room,lesson_type,notes,excluded_dates,valid_from,valid_to,source_label";

  // Both reads are independent; run them concurrently to reduce schedule-load latency.
  const [overrideResult, recurringResult] = await Promise.all([
    supabase.from("schedule_entries").select(fields)
      .eq("group_id", groupId).eq("entry_kind", "date_override")
      .eq("schedule_date", dateString).order("starts_at"),
    supabase.from("schedule_entries").select(fields)
      .eq("group_id", groupId).eq("entry_kind", "recurring")
      .eq("weekday", weekday).or(`week_type.is.null,week_type.eq.${weekType}`)
      .order("starts_at")
  ]);
  if (overrideResult.error || recurringResult.error) {
    console.error("Schedule query failed:", overrideResult.error?.message || recurringResult.error?.message);
    return res.status(500).json({ error: "Unable to load schedule" });
  }
  const overrides = overrideResult.data || [];
  const recurring = recurringResult.data || [];

  const recurringForDate = (recurring || []).filter(item =>
    (!item.valid_from || item.valid_from <= dateString) &&
    (!item.valid_to || item.valid_to >= dateString) &&
    !(item.excluded_dates || []).includes(dateString)
  );
  const datedOverrides = overrides || [];
  // A date-specific lesson replaces the recurring lesson in the same time slot,
  // even when the subject differs or the recurring lesson has no week type.
  const overrideSlots = new Set(datedOverrides.map(item =>
    item.starts_at + "|" + item.ends_at
  ));
  let data = [
    ...recurringForDate.filter(item =>
      !overrideSlots.has(item.starts_at + "|" + item.ends_at)
    ),
    ...datedOverrides
  ];

  // "Курсовой час" reserves its slot by default, but an explicit recurring
  // change from a representative must replace it just like a dated override.
  const isRepresentativeRecurringChange = item => {
    const source = String(item.source_label || "");
    return source.startsWith("rep_all_weeks_new") ||
      source.startsWith("rep_all_weeks_edit") ||
      source.startsWith("Изменено старостой · повторять");
  };
  const slotKey = item => item.starts_at + "|" + item.ends_at;
  const courseHourSlots = new Set(data
    .filter(item => item.subject === "Курсовой час" && item.entry_kind !== "date_override")
    .map(slotKey));
  const representativeOverrideSlots = new Set(data
    .filter(item => item.entry_kind !== "date_override" &&
      item.subject !== "Курсовой час" && isRepresentativeRecurringChange(item))
    .map(slotKey));
  data = data.filter(item => {
    if (item.entry_kind === "date_override") return true;
    const slot = slotKey(item);
    if (representativeOverrideSlots.has(slot)) return isRepresentativeRecurringChange(item);
    if (courseHourSlots.has(slot)) return item.subject === "Курсовой час";
    return true;
  });

  // Avoid duplicate display when source records are identical.
  const seen = new Set();
  data = data.filter(item => {
    const key = [item.starts_at, item.ends_at, item.subject, item.lesson_type, item.teacher, item.room].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => a.starts_at.localeCompare(b.starts_at));

  res.json({ date: dateString, week_type: weekType, data });
});


// Public, read-only overlay for changes made by class representatives.
// The base timetable can stay on its verified local source while dated edits
// from Supabase are reflected immediately in the regular schedule.
// Student-submitted schedule change reports. Reports are aggregated publicly;
 // raw reporter identifiers never leave the server and are stored only as keyed hashes.
const { SCHEDULE_REPORT_TYPES, isValidLessonTime, summarizeScheduleReports, isCancellationAlertThresholdReached } = require("./lib/schedule-reports");

app.get("/api/schedule-reports", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase || !supabaseRpc) return res.status(503).json({ error: "Reports are not configured" });
  const groupCode = String(req.query.group_code || "").trim();
  const dateString = String(req.query.date || "");
  if (!groupCode || groupCode.length > 80 || !validDateString(dateString)) {
    return res.status(400).json({ error: "group_code and a valid date are required" });
  }
  const { data: group, error: groupError } = await supabase
    .from("student_groups").select("id").eq("group_code", groupCode).maybeSingle();
  if (groupError) return res.status(500).json({ error: "Unable to resolve group" });
  if (!group) return res.status(404).json({ error: "Group not found" });
  const { data, error } = await supabaseRpc.from("schedule_change_reports")
    .select("starts_at,report_type,updated_at")
    .eq("group_id", group.id).eq("schedule_date", dateString)
    .order("starts_at").limit(500);
  if (error) {
    console.error("Schedule report summary failed:", error.message);
    return res.status(503).json({ error: "Unable to load reports" });
  }
  return res.json({ date: dateString, data: summarizeScheduleReports(data) });
});

async function maybeSendScheduleCancellationAlert({ groupId, groupCode, dateString, startsAt, subject, summary }) {
  if (!isCancellationAlertThresholdReached(summary)) return;
  if (!TELEGRAM_BOT_TOKEN || !OWNER_TELEGRAM_ID || !supabaseRpc) {
    console.error("Schedule cancellation alert not sent: Telegram owner notification is not configured");
    return;
  }

  // The unique lesson key claims the alert before sending, preventing duplicate
  // notifications when several students submit reports at nearly the same time.
  const claim = await supabaseRpc.from("schedule_report_alerts").insert({
    group_id: groupId,
    schedule_date: dateString,
    starts_at: startsAt,
    cancelled_count: summary.cancelled_count
  }).select("id").maybeSingle();

  if (claim.error) {
    if (claim.error.code === "23505") return; // Already alerted for this lesson.
    console.error("Schedule cancellation alert claim failed:", claim.error.message);
    return;
  }
  if (!claim.data) return;

  const message = [
    "⚠️ Возможно, пара отменена",
    "Группа: " + groupCode,
    "Дата: " + dateString,
    "Время: " + startsAt,
    "Предмет: " + (String(subject || "").trim().slice(0, 160) || "не указан"),
    "Сообщений об отмене от разных пользователей: " + summary.cancelled_count,
    "",
    "Это неподтверждённый сигнал. Проверь информацию перед изменением расписания."
  ].join("\n");

  try {
    await telegramApi("sendMessage", {
      chat_id: OWNER_TELEGRAM_ID,
      text: message,
      disable_web_page_preview: true
    });
    const { error: markError } = await supabaseRpc.from("schedule_report_alerts")
      .update({ sent_at: new Date().toISOString(), cancelled_count: summary.cancelled_count })
      .eq("group_id", groupId).eq("schedule_date", dateString).eq("starts_at", startsAt);
    if (markError) console.error("Schedule cancellation alert sent but status update failed:", markError.message);
  } catch (error) {
    console.error("Schedule cancellation alert delivery failed:", error.message);
    const { error: cleanupError } = await supabaseRpc.from("schedule_report_alerts")
      .delete().eq("group_id", groupId).eq("schedule_date", dateString).eq("starts_at", startsAt);
    if (cleanupError) console.error("Schedule cancellation alert claim cleanup failed:", cleanupError.message);
  }
}

app.post("/api/schedule-reports", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Valid Telegram Mini App data required" });
  if (!supabase || !supabaseRpc || !TELEGRAM_BOT_TOKEN) {
    return res.status(503).json({ error: "Reports are not configured" });
  }

  const body = req.body || {};
  const groupCode = String(body.group_code || "").trim();
  const dateString = String(body.date || "");
  const startsAt = String(body.starts_at || "");
  const endsAt = String(body.ends_at || "");
  const subject = String(body.subject || "").trim().slice(0, 160);
  const reportType = String(body.report_type || "");
  const details = String(body.details || "").trim().slice(0, 300);
  if (!groupCode || groupCode.length > 80 || !validDateString(dateString)) {
    return res.status(400).json({ error: "Group and valid date are required" });
  }
  if (!isValidLessonTime(startsAt) || (endsAt && !isValidLessonTime(endsAt))) {
    return res.status(400).json({ error: "Invalid lesson time" });
  }
  if (!SCHEDULE_REPORT_TYPES.has(reportType)) {
    return res.status(400).json({ error: "Invalid report type" });
  }

  const { data: group, error: groupError } = await supabase
    .from("student_groups").select("id").eq("group_code", groupCode).maybeSingle();
  if (groupError) return res.status(500).json({ error: "Unable to resolve group" });
  if (!group) return res.status(404).json({ error: "Group not found" });

  // Keyed hash avoids storing Telegram IDs while still preventing repeat votes per lesson.
  const reporterHash = crypto.createHmac("sha256", TELEGRAM_BOT_TOKEN)
    .update("schedule-report:" + user.id).digest("hex");
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: limitError } = await supabaseRpc.from("schedule_change_reports")
    .select("id", { count: "exact", head: true })
    .eq("reporter_hash", reporterHash).gte("created_at", cutoff);
  if (limitError) {
    console.error("Schedule report rate limit failed:", limitError.message);
    return res.status(503).json({ error: "Unable to submit report" });
  }
  if ((count || 0) >= 10) return res.status(429).json({ error: "Daily report limit reached" });

  const { error } = await supabaseRpc.from("schedule_change_reports").upsert({
    group_id: group.id,
    schedule_date: dateString,
    starts_at: startsAt,
    ends_at: endsAt || null,
    subject,
    report_type: reportType,
    details,
    reporter_hash: reporterHash,
    updated_at: new Date().toISOString()
  }, { onConflict: "group_id,schedule_date,starts_at,reporter_hash" });
  if (error) {
    console.error("Schedule report submission failed:", error.message);
    return res.status(503).json({ error: "Unable to submit report" });
  }

  const { data: rows, error: summaryError } = await supabaseRpc.from("schedule_change_reports")
    .select("starts_at,report_type,updated_at")
    .eq("group_id", group.id).eq("schedule_date", dateString).eq("starts_at", startsAt)
    .limit(200);
  if (summaryError) {
    console.error("Schedule report summary after submit failed:", summaryError.message);
    return res.json({ ok: true, report_count: 1, report_types: [reportType] });
  }
  const summary = summarizeScheduleReports(rows)[0] || {
    starts_at: startsAt.slice(0, 5),
    report_count: 1,
    report_types: [reportType],
    report_type_counts: { [reportType]: 1 },
    cancelled_count: reportType === "cancelled" ? 1 : 0
  };
  await maybeSendScheduleCancellationAlert({
    groupId: group.id,
    groupCode,
    dateString,
    startsAt,
    subject,
    summary
  });
  return res.json({ ok: true, ...summary });
});

app.get("/api/schedule-changes", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase) return res.status(503).json({ error: "Database is not configured" });
  const groupCode = String(req.query.group_code || "").trim();
  const dateString = String(req.query.date || "");
  if (!groupCode || groupCode.length > 80 || !validDateString(dateString)) {
    return res.status(400).json({ error: "group_code and a valid date are required" });
  }
  const { data: group, error: groupError } = await supabase
    .from("student_groups").select("id,group_code").eq("group_code", groupCode).maybeSingle();
  if (groupError) return res.status(500).json({ error: "Unable to resolve group" });
  if (!group) return res.status(404).json({ error: "Group not found" });
  const date = new Date(dateString + "T12:00:00Z");
  const weekday = date.getUTCDay() || 7;
  const [overrideResult, recurringResult] = await Promise.all([
    supabase.from("schedule_entries")
      .select("id,starts_at,ends_at,subject,teacher,room,lesson_type,notes,entry_kind,schedule_date")
      .eq("group_id", group.id).eq("entry_kind", "date_override")
      .eq("schedule_date", dateString).order("starts_at"),
    supabase.from("schedule_entries")
      .select("id,starts_at,ends_at,subject,teacher,room,lesson_type,notes,excluded_dates,valid_from,valid_to,week_type,weekday,source_label")
      .eq("group_id", group.id).eq("entry_kind", "recurring").eq("weekday", weekday)
      .or("week_type.is.null,week_type.eq." + getWeekType(dateString)).order("starts_at")
  ]);
  if (overrideResult.error || recurringResult.error) {
    return res.status(500).json({ error: "Unable to load schedule changes" });
  }
  const validRecurringRows = (recurringResult.data || []).filter(row =>
    (!row.valid_from || row.valid_from <= dateString) &&
    (!row.valid_to || row.valid_to >= dateString)
  );
  const excluded = validRecurringRows.filter(row =>
    !String(row.source_label || "").startsWith("rep_all_weeks_delete") &&
    (row.excluded_dates || []).includes(dateString)
  ).map(row => ({ starts_at: row.starts_at, ends_at: row.ends_at }));
  const recurringChanges = validRecurringRows.filter(row => {
    const marker = String(row.source_label || "");
    const isRepresentativeRecurring = marker.startsWith("rep_all_weeks_") ||
      marker.startsWith("Изменено старостой · повторять");
    return marker.startsWith("rep_all_weeks_delete|") ||
      (isRepresentativeRecurring && !(row.excluded_dates || []).includes(dateString));
  });
  return res.json({
    group_code: group.group_code,
    date: dateString,
    excluded,
    recurring_changes: recurringChanges,
    overrides: overrideResult.data || []
  });
});


function dateToDM(value) {
  if (!value) return "";
  const parts = String(value).slice(0, 10).split("-");
  return parts.length === 3 ? parts[2] + "." + parts[1] : "";
}

function toMiniAppLesson(row) {
  const lesson = {
    group: row.group_code,
    start: String(row.starts_at || "").slice(0, 5),
    end: String(row.ends_at || "").slice(0, 5),
    title: row.subject || "",
    type: row.lesson_type || "Тип уточняется",
    teacher: row.teacher || "",
    room: row.room || "Уточняется накануне",
  };

  if (row.entry_kind === "date_override" && row.schedule_date) {
    lesson.day = (new Date(row.schedule_date + "T12:00:00Z").getUTCDay() + 6) % 7;
    lesson.dates = [dateToDM(row.schedule_date)];
  } else {
    lesson.day = Number(row.weekday) - 1;
    if (row.week_type === "A") lesson.parity = "чётная неделя";
    if (row.week_type === "B") lesson.parity = "нечётная неделя";
  }

  if (row.valid_from) lesson.dates_from = dateToDM(row.valid_from);
  if (row.valid_to) lesson.dates_until = dateToDM(row.valid_to);
  if (Array.isArray(row.excluded_dates) && row.excluded_dates.length) {
    lesson.excluded_dates = row.excluded_dates.map(dateToDM).filter(Boolean);
  }
  if (row.notes) lesson.note = row.notes;
  return lesson;
}


// Reference data (faculty/course/group structure) changes rarely. Cache it briefly and
// coalesce concurrent requests so opening several course adapters doesn't repeat the
// same metadata queries. Schedule entries themselves are deliberately never cached here.
const COURSE_STRUCTURE_CACHE_TTL_MS = 60 * 1000;
const courseStructureCache = new Map();

// Very short cache for public schedule exports. Representative edits invalidate it immediately;
// the short TTL also bounds staleness if the database is changed outside this API.
const SCHEDULE_RESPONSE_CACHE_TTL_MS = 10 * 1000;
const scheduleResponseCache = new Map();
function clearScheduleResponseCache() {
  scheduleResponseCache.clear();
}


async function getCourseStructure(facultySlug) {
  const now = Date.now();
  const existing = courseStructureCache.get(facultySlug);
  if (existing && (existing.pending || existing.expiresAt > now)) {
    return existing.promise;
  }

  const entry = { pending: true, expiresAt: 0, promise: null };
  entry.promise = (async () => {
    const { data: faculty, error: facultyError } = await supabase
      .from("faculties")
      .select("id,slug")
      .eq("slug", facultySlug)
      .maybeSingle();
    if (facultyError) return { stage: "faculty", error: facultyError };
    if (!faculty) return { faculty: null, courses: [], groups: [] };

    const { data: courses, error: coursesError } = await supabase
      .from("courses")
      .select("id,course_number,faculty_id,direction")
      .eq("faculty_id", faculty.id);
    if (coursesError) return { stage: "course", error: coursesError };

    const courseIds = (courses || []).map(course => course.id);
    if (!courseIds.length) return { faculty, courses: [], groups: [] };

    const { data: groups, error: groupsError } = await supabase
      .from("student_groups")
      .select("id,group_code,display_name,course_id")
      .in("course_id", courseIds)
      .order("group_code");
    if (groupsError) return { stage: "groups", error: groupsError };

    return { faculty, courses: courses || [], groups: groups || [] };
  })();

  courseStructureCache.set(facultySlug, entry);
  entry.promise = entry.promise.then(result => {
    if (result.error) {
      if (courseStructureCache.get(facultySlug) === entry) courseStructureCache.delete(facultySlug);
    } else {
      entry.pending = false;
      entry.expiresAt = Date.now() + COURSE_STRUCTURE_CACHE_TTL_MS;
    }
    return result;
  }).catch(error => {
    if (courseStructureCache.get(facultySlug) === entry) courseStructureCache.delete(facultySlug);
    throw error;
  });
  return entry.promise;
}

async function exportCourseSchedule(courseNumber, res, facultySlug = "law", direction = null) {
  if (!supabase) return res.status(503).json({ error: "Database is not configured" });

  const responseCacheKey = JSON.stringify([facultySlug, courseNumber, direction]);
  const cachedResponse = scheduleResponseCache.get(responseCacheKey);
  if (cachedResponse && cachedResponse.expiresAt > Date.now()) {
    res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
    return res.json(cachedResponse.payload);
  }
  if (cachedResponse) scheduleResponseCache.delete(responseCacheKey);

  let structure;
  try {
    structure = await getCourseStructure(facultySlug);
  } catch (error) {
    console.error("Schedule API reference-data lookup failed:", error.message);
    return res.status(500).json({ error: "Unable to load course structure" });
  }
  if (structure.error) {
    console.error("Schedule API " + structure.stage + " lookup failed:", structure.error.message);
    const messages = {
      faculty: "Unable to load faculty",
      course: "Unable to load course",
      groups: "Unable to load course groups"
    };
    return res.status(500).json({ error: messages[structure.stage] || "Unable to load course structure" });
  }

  const faculty = structure.faculty;
  if (!faculty) return res.status(404).json({ error: "Faculty not found: " + facultySlug });

  let courses = structure.courses;
  if (courseNumber != null) courses = courses.filter(course => course.course_number === courseNumber);
  if (Array.isArray(direction)) courses = courses.filter(course => direction.includes(course.direction));
  else if (direction) courses = courses.filter(course => course.direction === direction);
  if (!courses.length) {
    return res.status(404).json({ error: "No course found for faculty " + facultySlug + (courseNumber == null ? "" : ", course " + courseNumber) });
  }

  const courseIds = new Set(courses.map(course => course.id));
  const groups = structure.groups.filter(group => courseIds.has(group.course_id));
  if (!groups.length) {
    return res.status(404).json({ error: "No groups found for faculty " + facultySlug + ", course " + courseNumber });
  }

  const ids = groups.map(group => group.id);
  const { data: entries, error: entriesError } = await supabase
    .from("schedule_entries")
    .select("group_id,entry_kind,weekday,week_type,schedule_date,starts_at,ends_at,subject,teacher,room,lesson_type,notes,excluded_dates,valid_from,valid_to,source_label")
    .in("group_id", ids)
    .order("starts_at");
  if (entriesError) {
    console.error("Schedule API entries lookup failed:", entriesError.message);
    return res.status(500).json({ error: "Unable to load course schedule" });
  }

  const groupById = new Map(groups.map(group => [group.id, group]));
  let lessons = (entries || []).filter(row => !String(row.source_label || "").startsWith("rep_all_weeks_delete")).map(row => toMiniAppLesson({
    ...row,
    group_code: groupById.get(row.group_id)?.group_code
  }));

  // Economics adapter uses explicit A/B week labels, unlike the legacy law adapter.
  if (facultySlug === "economics") {
    lessons = lessons.map(lesson => {
      const result = { ...lesson };
      if (result.parity === "нечётная неделя") result.week = "Б";
      if (result.parity === "чётная неделя") result.week = "А";
      delete result.parity;
      return result;
    });
  }

  // Keep schedule freshness strict: short in-memory TTL plus immediate invalidation on rep edits.
  const payload = {
    _status: "CONNECTED_TO_SUPABASE",
    _source: "Supabase schedule_entries",
    _course: courseNumber == null ? "all" : courseNumber,
    _groups: groups.map(group => group.group_code),
    _rules: {
      weekA: "чётная неделя",
      weekB: "нечётная неделя",
      anchor: "12–18.10.2026 — неделя Б; 19–25.10.2026 — неделя А"
    },
    lessons
  };
  scheduleResponseCache.set(responseCacheKey, { expiresAt: Date.now() + SCHEDULE_RESPONSE_CACHE_TTL_MS, payload });
  res.setHeader("Cache-Control", "public, max-age=10, stale-while-revalidate=20");
  return res.json(payload);
}

app.get("/api/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "law"));
app.get("/api/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "law"));
app.get("/api/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "law"));
app.get("/api/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "law"));

app.get("/api/economics/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "economics", "economics"));
app.get("/api/economics/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "economics", "economics"));
app.get("/api/economics/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "economics", "economics"));
app.get("/api/economics/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "economics", "economics"));

// Applied Informatics belongs to the Customs Affairs faculty. Keep the old economics URLs as
// compatibility aliases while the Mini App migrates to the correct faculty route.
app.get("/api/customs/applied-informatics/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "customs", "applied-informatics"));
app.get("/api/customs/applied-informatics/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "customs", "applied-informatics"));
app.get("/api/customs/applied-informatics/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "customs", "applied-informatics"));
app.get("/api/customs/applied-informatics/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "customs", "applied-informatics"));
app.get("/api/customs/applied-informatics/all-schedules", (_req, res) => exportCourseSchedule(null, res, "customs", "applied-informatics"));
app.get("/api/economics/applied-informatics/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "customs", "applied-informatics"));
app.get("/api/economics/applied-informatics/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "customs", "applied-informatics"));
app.get("/api/economics/applied-informatics/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "customs", "applied-informatics"));
app.get("/api/economics/applied-informatics/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "customs", "applied-informatics"));

app.get("/api/economics/management/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "economics", "management"));
app.get("/api/economics/management/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "economics", "management"));
app.get("/api/economics/management/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "economics", "management"));
app.get("/api/economics/management/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "economics", "management"));
app.get("/api/economics/all-schedules", (_req, res) => exportCourseSchedule(null, res, "economics", ["economics", "applied-informatics", "management"]));

// Customs Affairs faculty: five separate courses.
app.get("/api/customs/course1-schedule", (_req, res) => exportCourseSchedule(1, res, "customs", "customs"));
app.get("/api/customs/course2-schedule", (_req, res) => exportCourseSchedule(2, res, "customs", "customs"));
app.get("/api/customs/course3-schedule", (_req, res) => exportCourseSchedule(3, res, "customs", "customs"));
app.get("/api/customs/course4-schedule", (_req, res) => exportCourseSchedule(4, res, "customs", "customs"));
app.get("/api/customs/course5-schedule", (_req, res) => exportCourseSchedule(5, res, "customs", "customs"));
app.get("/api/customs/all-schedules", (_req, res) => exportCourseSchedule(null, res, "customs", ["customs", "applied-informatics"]));

// Course 4 uses the same faculty-scoped database export as courses 1–3.

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN;
const OWNER_TELEGRAM_ID = String(process.env.OWNER_TELEGRAM_ID || "").trim();
const ANALYTICS_SECRET = String(process.env.ANALYTICS_SECRET || "");
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const MINI_APP_URL = "https://zastroblox-cmd.github.io/rta-schedule-miniapp/";

async function telegramApi(method, payload) {
  if (!TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Telegram ${method} failed: ${result.description || response.status}`);
  }
  return result;
}


// Sends change notifications only to students who explicitly enabled them.
// Telegram can message a user only after they have opened the bot at least once.
async function notifyGroupScheduleChange({ groupId, event, scope, dateString, subject, excludeTelegramUserId }) {
  if (!supabaseRpc || !TELEGRAM_BOT_TOKEN) return { sent: 0, failed: 0 };
  const [groupResult, subscriptionsResult] = await Promise.all([
    supabaseRpc.from("student_groups").select("group_code").eq("id", groupId).maybeSingle(),
    supabaseRpc.from("schedule_change_subscriptions").select("telegram_user_id")
      .eq("group_id", groupId).eq("enabled", true).limit(500)
  ]);
  if (groupResult.error || subscriptionsResult.error || !groupResult.data) {
    console.error("Schedule change notification lookup failed:", groupResult.error?.message || subscriptionsResult.error?.message || "Group not found");
    return { sent: 0, failed: 0 };
  }
  const recipients = (subscriptionsResult.data || [])
    .map(row => String(row.telegram_user_id))
    .filter(id => id !== String(excludeTelegramUserId || ""));
  if (!recipients.length) return { sent: 0, failed: 0 };
  const eventText = event === "delete" ? "Староста убрал пару из расписания."
    : event === "restore" ? "Староста отменил предыдущее изменение расписания."
    : event === "add" ? "Староста добавил пару в расписание."
    : "Староста изменил расписание.";
  const scopeText = scope === "all_weeks" ? "Действует на все недели."
    : dateString ? "Дата: " + dateString : "";
  const message = [
    "🔔 Обновление расписания",
    "Группа: " + groupResult.data.group_code,
    eventText,
    subject ? "Пара: " + String(subject).slice(0, 160) : "",
    scopeText,
    "",
    "Открой «РТА – Расписание», чтобы посмотреть изменения."
  ].filter(Boolean).join("\n");
  let sent = 0;
  let failed = 0;
  await Promise.allSettled(recipients.map(async telegramUserId => {
    try {
      await telegramApi("sendMessage", { chat_id: telegramUserId, text: message, disable_web_page_preview: true });
      sent++;
    } catch (error) {
      failed++;
      const detail = String(error.message || "");
      if (/bot was blocked|chat not found|user is deactivated|can't initiate conversation/i.test(detail)) {
        const { error: disableError } = await supabaseRpc.from("schedule_change_subscriptions")
          .update({ enabled: false, updated_at: new Date().toISOString() }).eq("telegram_user_id", telegramUserId);
        if (disableError) console.error("Could not disable unreachable schedule notification recipient:", disableError.message);
      }
      console.error("Schedule change notification delivery failed for a subscriber:", detail);
    }
  }));
  return { sent, failed };
}

app.post("/api/support", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Открой поддержку внутри Mini App Telegram и попробуй снова." });
  if (!supabaseRpc || !TELEGRAM_BOT_TOKEN || !OWNER_TELEGRAM_ID) {
    return res.status(503).json({ error: "Поддержка временно недоступна. Попробуй написать через чат бота." });
  }

  const body = req.body || {};
  const allowedCategories = new Set(["question", "app_bug", "schedule_bug", "suggestion", "other"]);
  const category = String(body.category || "other");
  const messageText = String(body.message || "").trim();
  const groupCode = String(body.group_code || "").trim().slice(0, 80);
  if (!allowedCategories.has(category)) return res.status(400).json({ error: "Выбери тип обращения." });
  if (messageText.length < 5 || messageText.length > 2000) {
    return res.status(400).json({ error: "Сообщение должно содержать от 5 до 2000 символов." });
  }

  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await supabaseRpc.from("support_messages")
    .select("id", { count: "exact", head: true })
    .eq("telegram_user_id", user.id)
    .gte("created_at", cutoff);
  if (countError) {
    console.error("Unable to check support rate limit:", countError.message);
    return res.status(503).json({ error: "Не удалось проверить обращение. Попробуй позже." });
  }
  if ((count || 0) >= 10) return res.status(429).json({ error: "Слишком много обращений за сутки. Попробуй позже." });

  const profile = (() => {
    try { return JSON.parse(new URLSearchParams(body.initData).get("user") || "{}"); }
    catch (_) { return {}; }
  })();
  const categoryLabels = {
    question: "Вопрос",
    app_bug: "Ошибка в приложении",
    schedule_bug: "Ошибка в расписании",
    suggestion: "Предложение",
    other: "Другое"
  };
  const fullMessage = (groupCode ? "Группа: " + groupCode + "\\n\\n" : "") + messageText;
  const { data: saved, error: insertError } = await supabaseRpc.from("support_messages").insert({
    telegram_chat_id: user.id,
    telegram_user_id: user.id,
    first_name: String(profile.first_name || user.first_name || "Пользователь").slice(0, 120),
    username: profile.username ? String(profile.username).slice(0, 120) : null,
    category,
    message: fullMessage.slice(0, 4000)
  }).select("id").single();
  if (insertError) {
    console.error("Unable to save support message:", insertError.message);
    return res.status(503).json({ error: "Не удалось сохранить обращение. Попробуй ещё раз." });
  }

  try {
    await telegramApi("sendMessage", {
      chat_id: OWNER_TELEGRAM_ID,
      text: "📩 Новое обращение в поддержку\\nТип: " + categoryLabels[category] +
        "\\nОт: " + String(profile.first_name || user.first_name || "Пользователь") +
        (profile.username ? " (@" + String(profile.username).slice(0, 80) + ")" : "") +
        "\\nTelegram ID: " + user.id +
        "\\nНомер: #" + saved.id +
        "\\n\\n" + fullMessage.slice(0, 3500),
      disable_web_page_preview: true
    });
  } catch (error) {
    console.error("Support message saved but owner notification failed:", error.message);
    return res.status(202).json({ ok: true, saved: true, notified: false, message: "Обращение сохранено, но уведомление владельцу не удалось отправить. Повтори попытку позже или напиши боту." });
  }
  return res.json({ ok: true, saved: true, notified: true, message: "Обращение отправлено. Спасибо! Владелец получит сообщение в Telegram." });
});

app.post("/telegram/webhook", async (req, res) => {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_WEBHOOK_SECRET) {
    return res.status(503).json({ error: "Telegram webhook is not configured" });
  }
  if (req.get("X-Telegram-Bot-Api-Secret-Token") !== TELEGRAM_WEBHOOK_SECRET) {
    return res.sendStatus(403);
  }

  // Acknowledge the update immediately; process only the commands supported by this bot.
  res.sendStatus(200);
  const message = req.body && req.body.message;
  if (!message || !message.chat || typeof message.text !== "string") return;
  const chatId = String(message.chat.id);
  const userId = String((message.from && message.from.id) || message.chat.id);
  const firstName = String((message.from && message.from.first_name) || "").slice(0, 120);
  const username = message.from && message.from.username ? String(message.from.username).slice(0, 120) : null;
  const text = message.text.trim();
  const command = text.split(/\s+/, 1)[0].split("@", 1)[0];
  const startParam = command === "/start" ? text.split(/\s+/, 2)[1] || "" : "";
  if (command === "/password" || command === "/пароль") {
    if (message.chat.type !== "private" || !OWNER_TELEGRAM_ID || userId !== OWNER_TELEGRAM_ID) {
      await telegramApi("sendMessage", { chat_id: chatId, text: "Эта команда доступна только владельцу в личном чате с ботом." }).catch(() => {});
      return;
    }
    const target = text.split(/\s+/).slice(1).join(" ").trim();
    if (!target || target.length > 120) {
      await telegramApi("sendMessage", { chat_id: chatId, text: "Укажи код или название группы: /пароль 2503\nЕсли код повторяется, используй ID группы из панели владельца." }).catch(() => {});
      return;
    }
    if (!supabaseRpc || !REPRESENTATIVE_API_SECRET || !representativePasswordEncryptionKey()) {
      await telegramApi("sendMessage", { chat_id: chatId, text: "Защищённое хранилище паролей пока не настроено." }).catch(() => {});
      return;
    }
    try {
      const { data: groups, error: groupsError } = await supabaseRpc.rpc("representative_access_list", { p_secret: REPRESENTATIVE_API_SECRET });
      if (groupsError || !Array.isArray(groups)) throw new Error("group_lookup_failed");
      const normalizedTarget = target.toLocaleLowerCase("ru-RU");
      const matches = groups.filter(group =>
        String(group.id) === target ||
        String(group.group_code || "").toLocaleLowerCase("ru-RU") === normalizedTarget ||
        String(group.display_name || "").toLocaleLowerCase("ru-RU") === normalizedTarget
      );
      if (matches.length === 0) {
        await telegramApi("sendMessage", { chat_id: chatId, text: "Группа не найдена. Укажи точный код или название из панели владельца." });
        return;
      }
      if (matches.length > 1) {
        const choices = matches.slice(0, 20).map(group => String(group.id) + " — " + String(group.display_name || group.group_code)).join("\n");
        await telegramApi("sendMessage", { chat_id: chatId, text: "Нашлось несколько групп. Повтори команду с ID нужной группы:\n" + choices });
        return;
      }
      const group = matches[0];
      const { data: vault, error: vaultError } = await supabaseRpc.rpc("representative_password_vault_list", { p_secret: REPRESENTATIVE_API_SECRET });
      if (vaultError || !Array.isArray(vault)) throw new Error("password_vault_lookup_failed");
      const stored = vault.find(row => Number(row.id) === Number(group.id));
      if (!stored) {
        await telegramApi("sendMessage", { chat_id: chatId, text: "Для этой группы ещё нет сохранённого пароля. Открой панель владельца и выполни перевыпуск всех паролей." });
        return;
      }
      const password = decryptRepresentativePassword(stored);
      await telegramApi("sendMessage", {
        chat_id: chatId,
        text: "🔐 Пароль старосты\nГруппа: " + String(group.display_name || group.group_code) +
          "\nКод: " + String(group.group_code) +
          "\nДоступ: " + (group.enabled ? "включён" : "выключен") +
          "\n\nПароль: " + password +
          "\n\nНе пересылай это сообщение. Для получения другого пароля используй /пароль КОД.",
        protect_content: true
      });
    } catch (error) {
      console.error("Owner representative password command failed:", error.message);
      await telegramApi("sendMessage", { chat_id: chatId, text: "Не удалось получить пароль. Проверь конфигурацию сервера и базы." }).catch(() => {});
    }
    return;
  }


  if (command === "/start" && startParam === "support") {
    try {
      if (!supabaseRpc) throw new Error("Support inbox is not configured");
      const { error } = await supabaseRpc.from("support_sessions").upsert({
        telegram_chat_id: chatId, telegram_user_id: userId, first_name: firstName,
        username, category: "other", created_at: new Date().toISOString()
      });
      if (error) throw error;
      await telegramApi("sendMessage", {
        chat_id: chatId,
        text: "💬 Поддержка РТА — Расписание\n\nВыбери тип обращения:",
        reply_markup: {
          keyboard: [[{ text: "⚠️ Жалоба на расписание" }], [{ text: "❓ Вопрос" }, { text: "💡 Предложение" }]],
          resize_keyboard: true, one_time_keyboard: true
        }
      });
    } catch (error) {
      console.error("Unable to start support session:", error.message);
      await telegramApi("sendMessage", { chat_id: chatId, text: "Не удалось открыть поддержку. Попробуй ещё раз чуть позже." }).catch(() => {});
    }
    return;
  }

  if (command === "/start" || command === "/help") {
    const greeting = command === "/start"
      ? "🎓 Добро пожаловать в РТА – Расписание! Нажми кнопку ниже, чтобы открыть расписание."
      : "📅 Открой расписание кнопкой ниже. Для обращения в поддержку используй раздел «Профиль» в мини-приложении.";
    try {
      await telegramApi("sendMessage", {
        chat_id: message.chat.id,
        text: greeting,
        reply_markup: {
          inline_keyboard: [[{
            text: "📅 Открыть расписание",
            web_app: { url: MINI_APP_URL }
          }]]
        }
      });
    } catch (error) {
      console.error("Unable to answer Telegram update:", error.message);
    }
    return;
  }

  if (!supabaseRpc || text.startsWith("/")) return;
  try {
    const { data: session, error: sessionError } = await supabaseRpc.from("support_sessions")
      .select("telegram_chat_id,telegram_user_id,first_name,username,category")
      .eq("telegram_chat_id", chatId).maybeSingle();
    if (sessionError) throw sessionError;
    if (!session) return;

    const categoryMap = {
      "⚠️ Жалоба на расписание": "complaint",
      "❓ Вопрос": "question",
      "💡 Предложение": "suggestion"
    };
    if (categoryMap[text]) {
      const { error } = await supabaseRpc.from("support_sessions")
        .update({ category: categoryMap[text], created_at: new Date().toISOString() })
        .eq("telegram_chat_id", chatId);
      if (error) throw error;
      await telegramApi("sendMessage", {
        chat_id: chatId,
        text: "Напиши обращение одним сообщением. Можно указать группу, дату и пару, если это важно.",
        reply_markup: { remove_keyboard: true }
      });
      return;
    }

    const category = String(session.category || "other");
    const { error: insertError } = await supabaseRpc.from("support_messages").insert({
      telegram_chat_id: chatId, telegram_user_id: String(session.telegram_user_id),
      first_name: String(session.first_name || firstName).slice(0,120),
      username: session.username || username, category,
      message: text.slice(0,4000)
    });
    if (insertError) throw insertError;

    const categoryLabel = { complaint: "Жалоба на расписание", question: "Вопрос", suggestion: "Предложение", other: "Обращение" }[category] || "Обращение";
    if (OWNER_TELEGRAM_ID) {
      await telegramApi("sendMessage", {
        chat_id: OWNER_TELEGRAM_ID,
        text: "📩 Новое обращение в поддержку\nТип: " + categoryLabel +
          "\nОт: " + (session.first_name || "Пользователь") +
          (session.username ? " (@" + session.username + ")" : "") +
          "\nTelegram ID: " + session.telegram_user_id +
          "\n\n" + text.slice(0,4000) +
          "\n\nОтветить можно в Telegram, открыв диалог с пользователем по ID: " + session.telegram_user_id
      });
    } else {
      console.error("Support message saved but OWNER_TELEGRAM_ID is not configured");
    }
    await supabaseRpc.from("support_sessions").delete().eq("telegram_chat_id", chatId);
    await telegramApi("sendMessage", {
      chat_id: chatId,
      text: "✅ Обращение отправлено. Спасибо! Если понадобится ещё помощь, снова нажми «Поддержка» в приложении.",
      reply_markup: { remove_keyboard: true }
    });
  } catch (error) {
    console.error("Unable to process support message:", error.message);
    await telegramApi("sendMessage", { chat_id: chatId, text: "Не удалось отправить обращение. Попробуй ещё раз позже." }).catch(() => {});
  }
});

async function configureTelegramProfile() {
  // Telegram rate-limits setMyName. The desired name has already been set;
  // do not repeat this one-time profile change on every server restart/deploy.
  if (TELEGRAM_BOT_TOKEN) console.log("Telegram bot display name left unchanged");
}

async function configureTelegramWebhook() {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_WEBHOOK_SECRET) {
    console.log("Telegram webhook is not configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET");
    return;
  }
  try {
    await telegramApi("setWebhook", {
      url: "https://rta-schedule-api.onrender.com/telegram/webhook",
      secret_token: TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message"],
      drop_pending_updates: false
    });
    await telegramApi("setChatMenuButton", {
      menu_button: {
        type: "web_app",
        text: "📅 Расписание",
        web_app: { url: MINI_APP_URL }
      }
    });
    console.log("Telegram webhook and persistent Mini App menu button configured");
  } catch (error) {
    console.error("Telegram webhook setup failed:", error.message);
  }
}


const REPRESENTATIVE_API_SECRET = String(process.env.REPRESENTATIVE_API_SECRET || "");
const REPRESENTATIVE_SESSION_SECRET = String(process.env.REPRESENTATIVE_SESSION_SECRET || "");
const REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY_B64 = String(process.env.REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY || "");
let REPRESENTATIVE_PASSWORDS = {};
try { REPRESENTATIVE_PASSWORDS = JSON.parse(process.env.REPRESENTATIVE_PASSWORDS_JSON || "{}"); } catch { REPRESENTATIVE_PASSWORDS = {}; }
const representativeAttempts = new Map();

function signRepresentativeToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", REPRESENTATIVE_SESSION_SECRET).update(body).digest("base64url");
  return body + "." + sig;
}
function verifyRepresentativeToken(req) {
  if (!REPRESENTATIVE_SESSION_SECRET) return null;
  const raw = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const parts = raw.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", REPRESENTATIVE_SESSION_SECRET).update(parts[0]).digest();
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

function representativePasswordEncryptionKey() {
  if (!REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY_B64) return null;
  let key;
  try { key = Buffer.from(REPRESENTATIVE_PASSWORD_ENCRYPTION_KEY_B64, "base64"); } catch { return null; }
  return key.length === 32 ? key : null;
}
function encryptRepresentativePassword(password) {
  const key = representativePasswordEncryptionKey();
  if (!key) throw new Error("representative_password_encryption_not_configured");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    auth_tag: cipher.getAuthTag().toString("base64")
  };
}
function decryptRepresentativePassword(record) {
  const key = representativePasswordEncryptionKey();
  if (!key) throw new Error("representative_password_encryption_not_configured");
  if (!record || typeof record.ciphertext !== "string" || typeof record.iv !== "string" || typeof record.auth_tag !== "string") {
    throw new Error("invalid_encrypted_representative_password");
  }
  const iv = Buffer.from(record.iv, "base64");
  const authTag = Buffer.from(record.auth_tag, "base64");
  const ciphertext = Buffer.from(record.ciphertext, "base64");
  if (iv.length !== 12 || authTag.length !== 16 || ciphertext.length < 10 || ciphertext.length > 256) {
    throw new Error("invalid_encrypted_representative_password");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

async function getRepresentativeAccess(req, groupId) {
  const token = verifyRepresentativeToken(req);
  if (!token) return { ok: false, status: 401, error: "Сессия старосты истекла. Войди снова." };
  if (token.role === "owner") return { ok: true, actor: "Владелец", role: "owner" };
  if (token.role !== "representative" || Number(token.groupId) !== Number(groupId)) {
    return { ok: false, status: 403, error: "Этот пароль не даёт доступ к выбранной группе." };
  }
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return { ok: false, status: 503, error: "Не удалось проверить актуальность доступа." };
  const { data: accessRow, error } = await supabaseRpc.rpc("representative_access_get", { p_secret: REPRESENTATIVE_API_SECRET, p_group_id: groupId });
  if (error) return { ok: false, status: 503, error: "Не удалось проверить актуальность доступа." };
  if (accessRow && accessRow.enabled === false) return { ok: false, status: 403, error: "Доступ старосты отключён владельцем." };
  if (accessRow && accessRow.updated_at && (!Number.isFinite(Number(token.iat)) || Number(token.iat) < new Date(accessRow.updated_at).getTime())) {
    return { ok: false, status: 401, error: "Настройки доступа изменились. Войди заново с новым паролем." };
  }
  return { ok: true, actor: "Староста " + String(token.groupCode || ""), role: "representative" };
}

function ownerTokenFromRequest(req) {
  const token = verifyRepresentativeToken(req);
  return token && token.role === "owner" ? token : null;
}

app.get("/api/owner/representative-access", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerTokenFromRequest(req)) return res.status(403).json({ error: "Доступ только владельцу." });
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "База данных не настроена." });
  const { data, error } = await supabaseRpc.rpc("representative_access_list", { p_secret: REPRESENTATIVE_API_SECRET });
  if (error || !Array.isArray(data)) {
    console.error("Owner representative access list failed:", error && error.message);
    return res.status(503).json({ error: "Не удалось загрузить настройки доступа старост. Проверь миграцию базы." });
  }
  // Passwords are write-only: never read or return a plaintext password vault.
  return res.json({ data });
});

app.post("/api/owner/representative-access", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerTokenFromRequest(req)) return res.status(403).json({ error: "Доступ только владельцу." });
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "База данных не настроена." });
  const groupId = Number(req.body && req.body.group_id);
  const enabled = req.body && req.body.enabled;
  const password = req.body && req.body.password != null ? String(req.body.password) : "";
  if (!Number.isSafeInteger(groupId) || groupId < 1 || typeof enabled !== "boolean") return res.status(400).json({ error: "Укажи группу и состояние доступа." });
  if (password && (password.length < 10 || password.length > 128)) return res.status(400).json({ error: "Пароль должен содержать от 10 до 128 символов." });
  let data;
  let error;
  if (password) {
    if (!representativePasswordEncryptionKey()) return res.status(503).json({ error: "Защищённое хранилище паролей не настроено." });
    const passwordHash = await hashRepresentativePassword(password);
    const encrypted = encryptRepresentativePassword(password);
    ({ data, error } = await supabaseRpc.rpc("representative_access_set_encrypted", {
      p_secret: REPRESENTATIVE_API_SECRET,
      p_group_id: groupId,
      p_password_hash: passwordHash,
      p_enabled: enabled,
      p_ciphertext: encrypted.ciphertext,
      p_iv: encrypted.iv,
      p_auth_tag: encrypted.auth_tag
    }));
  } else {
    ({ data, error } = await supabaseRpc.rpc("representative_access_set_with_password", {
      p_secret: REPRESENTATIVE_API_SECRET,
      p_group_id: groupId,
      p_password_hash: null,
      p_enabled: enabled,
      p_password_plaintext: null
    }));
  }
  if (error || !data) {
    console.error("Owner representative access update failed:", error && error.message);
    return res.status(503).json({ error: "Не удалось сохранить настройки доступа." });
  }
  return res.json({ ok: true, group_code: data.group_code, enabled: data.enabled, password_changed: Boolean(password) });
});


app.get("/api/owner/representative-passwords", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");
  res.setHeader("Pragma", "no-cache");
  if (!ownerTokenFromRequest(req)) return res.status(403).json({ error: "Доступ только владельцу." });
  if (!supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "База данных не настроена." });
  if (!representativePasswordEncryptionKey()) return res.status(503).json({ error: "Ключ защищённого хранилища не настроен." });
  try {
    const { data, error } = await supabaseRpc.rpc("representative_password_vault_list", { p_secret: REPRESENTATIVE_API_SECRET });
    if (error || !Array.isArray(data)) {
      console.error("Owner representative password retrieval failed:", error && error.message);
      return res.status(503).json({ error: "Не удалось получить пароли старост." });
    }
    const groupId = Number(req.query.group_id);
    if (!Number.isSafeInteger(groupId) || groupId < 1) return res.status(400).json({ error: "Укажи группу, для которой нужен пароль." });
    const row = data.find(item => Number(item.id) === groupId);
    if (!row) return res.status(404).json({ error: "Для этой группы пока нет сохранённого пароля. Перевыпусти пароль или проверь список групп." });
    const password = {
      id: Number(row.id),
      group_code: String(row.group_code || ""),
      display_name: String(row.display_name || row.group_code || ""),
      enabled: Boolean(row.enabled),
      updated_at: row.updated_at || null,
      password: decryptRepresentativePassword(row)
    };
    return res.json({ data: password, count: 1 });
  } catch (error) {
    console.error("Owner representative password retrieval failed:", error.message);
    return res.status(503).json({ error: "Не удалось расшифровать хранилище паролей. Проверьте ключ сервера." });
  }
});

app.post("/api/owner/representative-passwords/rotate-all", async (req, res) => {
  res.setHeader("Cache-Control", "no-store, private, max-age=0");
  res.setHeader("Pragma", "no-cache");
  if (!ownerTokenFromRequest(req) || !verifyTelegramInitData(req.body && req.body.initData)) return res.status(403).json({ error: "Повторно подтверди права владельца в Telegram." });
  if (!req.body || req.body.confirm !== "ROTATE_ALL") return res.status(400).json({ error: "Для массового перевыпуска требуется явное подтверждение." });
  if (!supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "База данных не настроена." });
  if (!representativePasswordEncryptionKey()) return res.status(503).json({ error: "Ключ защищённого хранилища не настроен." });
  try {
    const { data: groups, error: groupsError } = await supabaseRpc.rpc("representative_access_list", { p_secret: REPRESENTATIVE_API_SECRET });
    if (groupsError || !Array.isArray(groups) || groups.length < 1) {
      console.error("Bulk representative password rotation group lookup failed:", groupsError && groupsError.message);
      return res.status(503).json({ error: "Не удалось загрузить полный список групп. Пароли не изменены." });
    }
    const items = [];
    const display = [];
    // Deliberately sequential: scrypt is memory-intensive, so avoid 79 parallel derivations.
    for (const group of groups) {
      const password = "RTA-" + crypto.randomBytes(18).toString("base64url");
      const passwordHash = await hashRepresentativePassword(password);
      const encrypted = encryptRepresentativePassword(password);
      items.push({
        group_id: Number(group.id),
        password_hash: passwordHash,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        auth_tag: encrypted.auth_tag
      });
      display.push({
        id: Number(group.id),
        group_code: String(group.group_code || ""),
        display_name: String(group.display_name || group.group_code || ""),
        enabled: Boolean(group.enabled),
        password
      });
    }
    const { data: result, error } = await supabaseRpc.rpc("representative_access_rotate_all_encrypted", {
      p_secret: REPRESENTATIVE_API_SECRET,
      p_items: items
    });
    if (error || !result || result.ok !== true || Number(result.count) !== groups.length) {
      console.error("Bulk representative password rotation failed:", error && error.message);
      return res.status(503).json({ error: "Не удалось атомарно обновить все пароли. Изменения не подтверждены." });
    }
    return res.json({ ok: true, count: display.length, data: display });
  } catch (error) {
    console.error("Bulk representative password rotation failed:", error.message);
    return res.status(503).json({ error: "Не удалось подготовить пароли. Проверьте конфигурацию сервера." });
  }
});

app.post("/api/representative/login", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase || !REPRESENTATIVE_SESSION_SECRET || !REPRESENTATIVE_API_SECRET) {
    return res.status(503).json({ error: "Режим старосты ещё не настроен на сервере." });
  }
  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  const now = Date.now();
  // Bound memory use if many distinct addresses hit the login endpoint.
  if (representativeAttempts.size > 10000) {
    for (const [key, value] of representativeAttempts) {
      if (value.until <= now && value.count === 0) representativeAttempts.delete(key);
    }
    while (representativeAttempts.size > 10000) representativeAttempts.delete(representativeAttempts.keys().next().value);
  }
  const attempt = representativeAttempts.get(ip) || { count: 0, until: 0 };
  if (attempt.until > now) return res.status(429).json({ error: "Слишком много попыток. Попробуй через несколько минут." });
  if (req.body && req.body.initData) {
    const owner = verifyTelegramInitData(req.body.initData);
    if (owner) return res.json({ token: signRepresentativeToken({ role: "owner", exp: now + 8 * 60 * 60 * 1000 }), role: "owner", expiresIn: 28800 });
  }
  const groupCode = String(req.body && req.body.group_code || "").trim();
  const password = String(req.body && req.body.password || "");
  if (!groupCode || !password) return res.status(400).json({ error: "Укажи группу и пароль." });
  const { data: group, error: groupError } = await supabase.from("student_groups").select("id,group_code").eq("group_code", groupCode).maybeSingle();
  if (groupError || !group) return res.status(403).json({ error: "Неверный пароль для этой группы." });
  const { data: accessRow, error: accessError } = await supabaseRpc.rpc("representative_access_get", { p_secret: REPRESENTATIVE_API_SECRET, p_group_id: group.id });
  if (accessError) return res.status(503).json({ error: "Не удалось проверить доступ старосты." });
  if (accessRow && accessRow.enabled === false) return res.status(403).json({ error: "Доступ старосты для этой группы отключён владельцем." });
  const storedHash = accessRow && accessRow.password_hash;
  const validPassword = storedHash
    ? await verifyRepresentativePassword(password, storedHash)
    : safeStringEqual(password, REPRESENTATIVE_PASSWORDS[groupCode]);
  if (!validPassword) {
    attempt.count += 1;
    if (attempt.count >= 6) { attempt.count = 0; attempt.until = now + 10 * 60 * 1000; }
    representativeAttempts.set(ip, attempt);
    return res.status(403).json({ error: "Неверный пароль для этой группы." });
  }
  representativeAttempts.delete(ip);
  return res.json({
    token: signRepresentativeToken({ role: "representative", groupId: group.id, groupCode: group.group_code, iat: now, exp: now + 8 * 60 * 60 * 1000 }),
    role: "representative", groupId: group.id, groupCode: group.group_code, expiresIn: 28800
  });
});

app.get("/api/representative/schedule", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase) return res.status(503).json({ error: "База данных не настроена." });
  const groupId = Number(req.query.group_id);
  const dateString = String(req.query.date || "");
  const access = await getRepresentativeAccess(req, groupId);
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  if (!Number.isSafeInteger(groupId) || groupId < 1 || !validDateString(dateString)) return res.status(400).json({ error: "Неверная группа или дата." });
  const date = new Date(dateString + "T12:00:00Z");
  const weekday = date.getUTCDay() || 7;
  const weekType = getWeekType(dateString);
  const fields = "id,group_id,entry_kind,weekday,week_type,schedule_date,starts_at,ends_at,subject,teacher,room,lesson_type,notes,excluded_dates,valid_from,valid_to";
  const [overridesResult, recurringResult] = await Promise.all([
    supabase.from("schedule_entries").select(fields).eq("group_id", groupId).eq("entry_kind", "date_override").eq("schedule_date", dateString).order("starts_at"),
    supabase.from("schedule_entries").select(fields).eq("group_id", groupId).eq("entry_kind", "recurring").eq("weekday", weekday).or("week_type.is.null,week_type.eq." + weekType).order("starts_at")
  ]);
  if (overridesResult.error || recurringResult.error) return res.status(503).json({ error: "Не удалось загрузить пары." });
  const overrides = overridesResult.data || [];
  const overrideSlots = new Set(overrides.map(x => x.starts_at + "|" + x.ends_at));
  const recurring = (recurringResult.data || []).filter(x => !String(x.source_label || "").startsWith("rep_all_weeks_delete|") && (!x.valid_from || x.valid_from <= dateString) && (!x.valid_to || x.valid_to >= dateString) && !(x.excluded_dates || []).includes(dateString) && !overrideSlots.has(x.starts_at + "|" + x.ends_at));
  return res.json({ data: [...recurring, ...overrides].sort((a,b) => String(a.starts_at).localeCompare(String(b.starts_at))), date: dateString, group_id: groupId, group_code: access.role === "representative" ? verifyRepresentativeToken(req).groupCode : undefined });
});

app.post("/api/representative/change", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "Редактирование не настроено." });
  const body = req.body || {};
  const groupId = Number(body.group_id);
  const access = await getRepresentativeAccess(req, groupId);
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  if (!validDateString(String(body.entry && body.entry.schedule_date || ""))) return res.status(400).json({ error: "Укажи корректную дату." });
  const scope = String(body.scope || "date");
  const recurringScope = scope === "all_weeks";
  const rpcName = recurringScope ? "representative_apply_recurring_change" : "representative_apply_change";
  const requestedAction = String(body.action || "save_override");
  const rpcAction = recurringScope
    ? (requestedAction === "delete_for_date" ? "delete_recurring" : "save_recurring")
    : requestedAction;
  const { data, error } = await supabaseRpc.rpc(rpcName, {
    p_secret: REPRESENTATIVE_API_SECRET,
    p_action: rpcAction,
    p_group_id: groupId,
    p_entry_id: body.entry_id == null ? null : Number(body.entry_id),
    p_entry: body.entry || {},
    p_actor: access.actor
  });
  if (error) {
    console.error("Representative change failed:", error.message);
    const message = String(error.message || "");
    if (message.includes("one_off_cannot_delete_all_weeks")) {
      return res.status(400).json({ error: "Это разовая пара. Чтобы убрать её только на выбранную дату, переключи область действия на «Только на дату»." });
    }
    return res.status(400).json({ error: "Не удалось сохранить изменение. Проверь поля и попробуй ещё раз." });
  }
  clearScheduleResponseCache();
  const actorUser = verifyTelegramInitData(body.initData, false);
  const event = requestedAction === "delete_for_date" ? "delete"
    : requestedAction === "save_override" && !body.entry_id ? "add" : "update";
  void notifyGroupScheduleChange({
    groupId, event, scope: recurringScope ? "all_weeks" : "date",
    dateString: String(body.entry.schedule_date || ""),
    subject: String(body.entry.subject || ""),
    excludeTelegramUserId: actorUser && actorUser.id
  }).catch(error => console.error("Schedule change notification failed:", error.message));
  return res.json({ ok: true, result: data });
});

app.get("/api/representative/history", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "История недоступна." });
  const groupId = Number(req.query.group_id);
  const access = await getRepresentativeAccess(req, groupId);
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  if (!Number.isSafeInteger(groupId) || groupId < 1) return res.status(400).json({ error: "Неверная группа." });
  const { data, error } = await supabaseRpc.rpc("representative_get_history", { p_secret: REPRESENTATIVE_API_SECRET, p_group_id: groupId, p_limit: 30 });
  if (error) {
    console.error("Representative history failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить историю." });
  }
  return res.json({ data });
});



app.get("/api/owner/history", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerTokenFromRequest(req)) return res.status(403).json({ error: "Доступ только владельцу." });
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "История недоступна." });
  try {
    const { data: groups, error: groupsError } = await supabase.from("student_groups")
      .select("id,group_code,display_name").order("display_name");
    if (groupsError) throw groupsError;
    const histories = await Promise.all((groups || []).map(async group => {
      try {
        const { data, error } = await supabaseRpc.rpc("representative_get_history", {
          p_secret: REPRESENTATIVE_API_SECRET, p_group_id: group.id, p_limit: 30
        });
        if (error) throw error;
        return (data || []).map(item => ({ ...item, adminGroup: group.display_name || group.group_code, adminGroupCode: group.group_code }));
      } catch (_) {
        return [{ adminGroup: group.display_name || group.group_code, adminGroupCode: group.group_code, adminError: "История недоступна" }];
      }
    }));
    const items = histories.flat().sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    return res.json({ groups_count: (groups || []).length, items: items.slice(0, 60), changes_count: items.filter(x => !x.adminError).length });
  } catch (error) {
    console.error("Owner history load failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить журнал изменений." });
  }
});

app.post("/api/representative/restore", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!supabase || !supabaseRpc || !REPRESENTATIVE_API_SECRET) return res.status(503).json({ error: "Восстановление недоступно." });
  const body = req.body || {};
  const groupId = Number(body.group_id);
  const historyId = Number(body.history_id);
  const access = await getRepresentativeAccess(req, groupId);
  if (!access.ok) return res.status(access.status).json({ error: access.error });
  if (!Number.isSafeInteger(groupId) || groupId < 1 || !Number.isSafeInteger(historyId) || historyId < 1) return res.status(400).json({ error: "Неверная запись истории." });
  const { data, error } = await supabaseRpc.rpc("representative_restore_history", {
    p_secret: REPRESENTATIVE_API_SECRET,
    p_group_id: groupId,
    p_history_id: historyId,
    p_actor: access.actor
  });
  if (error) {
    console.error("Representative restore failed:", error.message);
    return res.status(400).json({ error: "Не удалось отменить изменение. Возможно, запись уже изменена." });
  }
  const actorUser = verifyTelegramInitData(body.initData, false);
  void notifyGroupScheduleChange({ groupId, event: "restore", scope: "date", excludeTelegramUserId: actorUser && actorUser.id })
    .catch(error => console.error("Schedule restore notification failed:", error.message));
  return res.json({ ok: true, result: data });
});


app.post("/api/schedule-change-notifications/status", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Открой приложение через Telegram, чтобы настроить уведомления." });
  if (!supabaseRpc) return res.status(503).json({ error: "Уведомления временно недоступны." });
  const { data, error } = await supabaseRpc.from("schedule_change_subscriptions")
    .select("enabled,student_groups(group_code)")
    .eq("telegram_user_id", user.id).maybeSingle();
  if (error) {
    console.error("Schedule change notification status failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить настройки уведомлений." });
  }
  return res.json({ enabled: Boolean(data && data.enabled), group_code: data && data.student_groups ? data.student_groups.group_code : null });
});

app.post("/api/schedule-change-notifications", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Открой приложение через Telegram, чтобы настроить уведомления." });
  if (!supabaseRpc || !TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: "Уведомления временно недоступны." });
  const body = req.body || {};
  if (typeof body.enabled !== "boolean") return res.status(400).json({ error: "Не указано состояние уведомлений." });
  if (!body.enabled) {
    const { error } = await supabaseRpc.from("schedule_change_subscriptions")
      .update({ enabled: false, updated_at: new Date().toISOString() }).eq("telegram_user_id", user.id);
    if (error) {
      console.error("Schedule change notification opt-out failed:", error.message);
      return res.status(503).json({ error: "Не удалось отключить уведомления." });
    }
    return res.json({ ok: true, enabled: false, group_code: null });
  }
  const groupCode = String(body.group_code || "").trim();
  if (!groupCode || groupCode.length > 80) return res.status(400).json({ error: "Выбери учебную группу." });
  const { data: group, error: groupError } = await supabaseRpc.from("student_groups")
    .select("id,group_code").eq("group_code", groupCode).maybeSingle();
  if (groupError) return res.status(503).json({ error: "Не удалось проверить группу." });
  if (!group) return res.status(404).json({ error: "Группа не найдена в базе расписания." });
  const { error } = await supabaseRpc.from("schedule_change_subscriptions").upsert({
    telegram_user_id: user.id, group_id: group.id, enabled: true, updated_at: new Date().toISOString()
  }, { onConflict: "telegram_user_id" });
  if (error) {
    console.error("Schedule change notification opt-in failed:", error.message);
    return res.status(503).json({ error: "Не удалось сохранить настройки уведомлений." });
  }
  return res.json({ ok: true, enabled: true, group_code: group.group_code });
});


async function areRemindersGloballyEnabled() {
  if (!supabaseRpc) return false;
  const { data, error } = await supabaseRpc.from("app_feature_flags")
    .select("enabled").eq("flag_key", "reminders_enabled").maybeSingle();
  if (error) {
    console.error("Reminder feature flag lookup failed:", error.message);
    return false; // Fail closed: do not send reminders if the global flag cannot be checked.
  }
  return Boolean(data && data.enabled);
}

app.post("/api/reminders/status", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Открой приложение через Telegram, чтобы настроить напоминания." });
  if (!supabaseRpc) return res.status(503).json({ error: "Напоминания временно недоступны." });
  const { data, error } = await supabaseRpc.from("reminder_subscriptions")
    .select("enabled,student_groups(group_code)")
    .eq("telegram_user_id", user.id).maybeSingle();
  if (error) {
    console.error("Reminder status lookup failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить настройки напоминаний." });
  }
  return res.json({
    enabled: Boolean(data && data.enabled),
    group_code: data && data.student_groups ? data.student_groups.group_code : null
  });
});

app.post("/api/reminders", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const user = verifyTelegramInitData(req.body && req.body.initData, false);
  if (!user) return res.status(403).json({ error: "Открой приложение через Telegram, чтобы настроить напоминания." });
  if (!supabaseRpc || !TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: "Напоминания временно недоступны." });
  const body = req.body || {};
  if (typeof body.enabled !== "boolean") return res.status(400).json({ error: "Не указано состояние напоминаний." });

  if (!body.enabled) {
    const { error } = await supabaseRpc.from("reminder_subscriptions")
      .update({ enabled: false, updated_at: new Date().toISOString() })
      .eq("telegram_user_id", user.id);
    if (error) {
      console.error("Reminder opt-out failed:", error.message);
      return res.status(503).json({ error: "Не удалось отключить напоминания." });
    }
    return res.json({ ok: true, enabled: false, group_code: null });
  }

  if (!(await areRemindersGloballyEnabled())) {
    return res.status(409).json({ error: "Напоминания временно отключены владельцем приложения." });
  }
  const groupCode = String(body.group_code || "").trim();
  if (!groupCode || groupCode.length > 80) return res.status(400).json({ error: "Выбери учебную группу." });
  const { data: group, error: groupError } = await supabaseRpc.from("student_groups")
    .select("id,group_code").eq("group_code", groupCode).maybeSingle();
  if (groupError) return res.status(503).json({ error: "Не удалось проверить группу." });
  if (!group) return res.status(404).json({ error: "Группа не найдена в базе расписания." });

  const { count, error: countError } = await supabaseRpc.from("schedule_entries")
    .select("id", { count: "exact", head: true }).eq("group_id", group.id);
  if (countError) return res.status(503).json({ error: "Не удалось проверить полноту расписания." });
  if (!hasScheduleData(count || 0)) {
    return res.status(409).json({ error: "Напоминания для этой группы пока не включены: в базе нет записей расписания." });
  }

  const { error } = await supabaseRpc.from("reminder_subscriptions").upsert({
    telegram_user_id: user.id,
    group_id: group.id,
    enabled: true,
    updated_at: new Date().toISOString()
  }, { onConflict: "telegram_user_id" });
  if (error) {
    console.error("Reminder opt-in failed:", error.message);
    return res.status(503).json({ error: "Не удалось сохранить настройку напоминаний." });
  }
  return res.json({ ok: true, enabled: true, group_code: group.group_code });
});

app.post("/api/reminders/dispatch", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!REMINDER_CRON_SECRET || !supabaseRpc || !TELEGRAM_BOT_TOKEN) {
    return res.status(503).json({ error: "Reminder dispatch is not configured" });
  }
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const expectedBuffer = Buffer.from(REMINDER_CRON_SECRET);
  const suppliedBuffer = Buffer.from(supplied);
  if (expectedBuffer.length !== suppliedBuffer.length || !crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  try {
    if (!(await areRemindersGloballyEnabled())) {
      return res.json({ ok: true, skipped: true, reason: "reminders_disabled", sent: 0, failed: 0 });
    }
    const result = await dispatchReminders({ supabaseRpc, botToken: TELEGRAM_BOT_TOKEN });
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error("Reminder dispatch failed:", error.message);
    return res.status(503).json({ error: "Unable to dispatch reminders" });
  }
});

let reminderDispatchRunning = false;
async function runReminderDispatch() {
  if (!REMINDER_SCHEDULER_ENABLED || reminderDispatchRunning || !supabaseRpc || !TELEGRAM_BOT_TOKEN) return;
  reminderDispatchRunning = true;
  try {
    if (!(await areRemindersGloballyEnabled())) return;
    const result = await dispatchReminders({ supabaseRpc, botToken: TELEGRAM_BOT_TOKEN });
    if (result.sent || result.failed) {
      console.log("Class reminder dispatch:", JSON.stringify(result));
    }
  } catch (error) {
    console.error("Class reminder scheduler failed:", error.message);
  } finally {
    reminderDispatchRunning = false;
  }
}


// Owner control center: every endpoint validates Telegram initData on the server.
function ownerControlActor(req) {
  const owner = verifyTelegramInitData(req.body && req.body.initData);
  return owner ? String(owner.id) : null;
}
async function loadTrackedUsers(limit = 500) {
  if (!supabaseRpc || !ANALYTICS_SECRET) throw new Error("Analytics is not configured");
  const { data, error } = await supabaseRpc.rpc("get_app_user_list", {
    p_secret: ANALYTICS_SECRET, p_limit: Math.min(500, Math.max(1, Number(limit) || 200)), p_offset: 0
  });
  if (error) throw error;
  return Array.isArray(data) ? data : [];
}
app.post("/api/owner/users", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerControlActor(req)) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  try {
    const [users, subsResult] = await Promise.all([
      loadTrackedUsers(500),
      supabaseRpc.from("app_subscriptions").select("telegram_user_id,plan_code,status,starts_at,expires_at,note,updated_at").limit(500)
    ]);
    if (subsResult.error) throw subsResult.error;
    const subscriptions = new Map((subsResult.data || []).map(s => [s.telegram_user_id, s]));
    const q = String(req.body.query || "").trim().replace(/[^0-9]/g, "");
    const filtered = users.filter(u => !q || String(u.telegram_user_id).includes(q)).map(u => ({
      ...u, subscription: subscriptions.get(String(u.telegram_user_id)) || null
    }));
    return res.json({ authorized: true, total: users.length, truncated: users.length >= 500, users: filtered.slice(0, 200) });
  } catch (error) {
    console.error("Owner users load failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить пользователей" });
  }
});
app.post("/api/owner/subscriptions", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const actor = ownerControlActor(req);
  if (!actor) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  const userId = String(req.body.telegram_user_id || "");
  const plan = String(req.body.plan_code || "");
  const status = String(req.body.status || "active");
  const allowedPlans = ["month_50", "half_year_300", "year_600", "manual"];
  if (!/^[0-9]{1,24}$/.test(userId) || !allowedPlans.includes(plan) || !["active", "expired", "cancelled"].includes(status)) {
    return res.status(400).json({ error: "Проверь Telegram ID, тариф и статус" });
  }
  const startsAt = req.body.starts_at ? new Date(req.body.starts_at) : new Date();
  const expiresAt = req.body.expires_at ? new Date(req.body.expires_at) : null;
  if (!Number.isFinite(startsAt.getTime()) || (expiresAt && !Number.isFinite(expiresAt.getTime()))) {
    return res.status(400).json({ error: "Некорректная дата подписки" });
  }
  const { data, error } = await supabaseRpc.from("app_subscriptions").upsert({
    telegram_user_id: userId, plan_code: plan, status, starts_at: startsAt.toISOString(),
    expires_at: expiresAt ? expiresAt.toISOString() : null, note: String(req.body.note || "").slice(0, 500) || null,
    updated_at: new Date().toISOString(), updated_by: actor
  }, { onConflict: "telegram_user_id" }).select().single();
  if (error) {
    console.error("Owner subscription update failed:", error.message);
    return res.status(503).json({ error: "Не удалось сохранить подписку" });
  }
  return res.json({ ok: true, subscription: data });
});
app.post("/api/owner/features", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const actor = ownerControlActor(req);
  if (!actor) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  if (!supabaseRpc) return res.status(503).json({ error: "Database is not configured" });
  if (req.body.action === "list") {
    const { data, error } = await supabaseRpc.from("app_feature_flags").select("flag_key,enabled,message,updated_at").order("flag_key");
    if (error) return res.status(503).json({ error: "Не удалось загрузить настройки функций" });
    return res.json({ ok: true, flags: data || [] });
  }
  const key = String(req.body.flag_key || "");
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(key) || typeof req.body.enabled !== "boolean") {
    return res.status(400).json({ error: "Некорректный ключ или состояние функции" });
  }
  const { data, error } = await supabaseRpc.from("app_feature_flags").upsert({
    flag_key: key, enabled: req.body.enabled, message: String(req.body.message || "").slice(0, 500) || null,
    updated_at: new Date().toISOString(), updated_by: actor
  }, { onConflict: "flag_key" }).select().single();
  if (error) return res.status(503).json({ error: "Не удалось сохранить настройку" });
  return res.json({ ok: true, flag: data });
});
app.post("/api/owner/support", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerControlActor(req)) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  if (!supabaseRpc) return res.status(503).json({ error: "Support inbox is not configured" });
  const action = String(req.body.action || "list");
  try {
    if (action === "list") {
      const { data: messages, error } = await supabaseRpc.from("support_messages")
        .select("id,telegram_chat_id,telegram_user_id,first_name,username,category,message,created_at")
        .order("created_at", { ascending: false }).limit(100);
      if (error) throw error;
      const ids = (messages || []).map(item => item.id);
      let replies = [];
      if (ids.length) {
        const { data, error: replyError } = await supabaseRpc.from("support_replies")
          .select("id,support_message_id,admin_message,delivery_status,created_at")
          .in("support_message_id", ids).order("created_at", { ascending: true });
        if (replyError) throw replyError;
        replies = data || [];
      }
      const byMessage = new Map();
      for (const reply of replies) {
        const key = String(reply.support_message_id);
        if (!byMessage.has(key)) byMessage.set(key, []);
        byMessage.get(key).push(reply);
      }
      return res.json({ authorized: true, messages: (messages || []).map(item => ({ ...item, replies: byMessage.get(String(item.id)) || [] })) });
    }
    if (action !== "reply") return res.status(400).json({ error: "Неизвестное действие." });
    const messageId = Number(req.body.support_message_id);
    const replyText = String(req.body.message || "").trim();
    if (!Number.isSafeInteger(messageId) || messageId < 1 || !replyText || replyText.length > 3500) {
      return res.status(400).json({ error: "Укажи обращение и ответ длиной от 1 до 3500 символов." });
    }
    const { data: ticket, error: ticketError } = await supabaseRpc.from("support_messages")
      .select("id,telegram_chat_id,telegram_user_id,first_name,username").eq("id", messageId).maybeSingle();
    if (ticketError) throw ticketError;
    if (!ticket || !/^[0-9]{1,24}$/.test(String(ticket.telegram_chat_id)) ||
        String(ticket.telegram_chat_id) !== String(ticket.telegram_user_id)) {
      return res.status(404).json({ error: "Обращение не найдено или у него некорректный адрес доставки." });
    }
    if (!TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: "Telegram-бот не настроен на сервере." });
    let deliveryStatus = "sent";
    let deliveryError = null;
    try {
      await telegramApi("sendMessage", {
        chat_id: ticket.telegram_chat_id,
        text: "💬 Ответ поддержки · РТА – Расписание\n\n" + replyText,
        disable_web_page_preview: true
      });
    } catch (error) {
      deliveryStatus = "failed";
      deliveryError = String(error.message || "Telegram send failed").slice(0, 500);
    }
    const { error: saveError } = await supabaseRpc.from("support_replies").insert({
      support_message_id: ticket.id,
      telegram_chat_id: String(ticket.telegram_chat_id),
      telegram_user_id: String(ticket.telegram_user_id),
      admin_message: replyText,
      delivery_status: deliveryStatus,
      delivery_error: deliveryError
    });
    if (saveError) throw saveError;
    if (deliveryStatus === "failed") {
      return res.status(502).json({ sent: false, error: "Telegram не доставил ответ: " + deliveryError });
    }
    return res.json({ sent: true, support_message_id: ticket.id, recipient_id: String(ticket.telegram_user_id) });
  } catch (error) {
    console.error("Owner support action failed:", error.message);
    return res.status(503).json({ error: "Не удалось обработать обращение. " + String(error.message || "").slice(0, 180) });
  }
});

app.post("/api/owner/broadcast", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const actor = ownerControlActor(req);
  if (!actor) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  const message = String(req.body.message || "").trim();
  const audience = String(req.body.audience || "all");
  if (!message || message.length > 3500 || !["all", "active_30d"].includes(audience)) {
    return res.status(400).json({ error: "Сообщение должно содержать 1–3500 символов; выбери допустимую аудиторию" });
  }
  if (!TELEGRAM_BOT_TOKEN) return res.status(503).json({ error: "Telegram-бот не настроен" });
  try {
    const users = await loadTrackedUsers(500);
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const recipients = users.filter(u => /^[0-9]{1,24}$/.test(String(u.telegram_user_id)) &&
      (audience === "all" || new Date(u.last_seen_at).getTime() >= cutoff));
    let sent = 0, failed = 0;
    for (const user of recipients) {
      try {
        const response = await fetch("https://api.telegram.org/bot" + TELEGRAM_BOT_TOKEN + "/sendMessage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: user.telegram_user_id, text: message, disable_web_page_preview: true })
        });
        const result = await response.json();
        if (response.ok && result.ok) sent++; else failed++;
      } catch (_) { failed++; }
      if (sent + failed < recipients.length) await new Promise(resolve => setTimeout(resolve, 45));
    }
    const status = failed === 0 ? "sent" : sent === 0 ? "failed" : "partial";
    const { error: logError } = await supabaseRpc.from("app_broadcast_log").insert({
      message, audience, recipient_count: recipients.length, sent_count: sent, failed_count: failed, status, created_by: actor
    });
    if (logError) console.error("Owner broadcast log failed:", logError.message);
    return res.json({ ok: true, audience, recipient_count: recipients.length, sent_count: sent, failed_count: failed, status, truncated: users.length >= 500 });
  } catch (error) {
    console.error("Owner broadcast failed:", error.message);
    return res.status(503).json({ error: "Не удалось выполнить рассылку" });
  }
});
app.post("/api/owner/finance", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!ownerControlActor(req)) return res.status(403).json({ authorized: false, error: "Owner access denied" });
  try {
    const [ledger, subs, broadcasts] = await Promise.all([
      supabaseRpc.from("app_payment_ledger").select("id,telegram_user_id,amount_rub,plan_code,status,provider,paid_at,created_at,note").order("created_at", { ascending: false }).limit(100),
      supabaseRpc.from("app_subscriptions").select("telegram_user_id,status,expires_at").limit(1000),
      supabaseRpc.from("app_broadcast_log").select("id,recipient_count,sent_count,failed_count,status,created_at").order("created_at", { ascending: false }).limit(10)
    ]);
    if (ledger.error || subs.error || broadcasts.error) throw ledger.error || subs.error || broadcasts.error;
    const rows = ledger.data || [];
    const confirmed = rows.filter(x => x.status === "confirmed");
    return res.json({
      ok: true, real_confirmed_revenue_rub: confirmed.reduce((sum, x) => sum + Number(x.amount_rub || 0), 0),
      confirmed_payments: confirmed.length, active_subscriptions: (subs.data || []).filter(x => x.status === "active" && (!x.expires_at || new Date(x.expires_at).getTime() > Date.now())).length,
      ledger: rows, broadcasts: broadcasts.data || [], payments_integrated: false
    });
  } catch (error) {
    console.error("Owner finance load failed:", error.message);
    return res.status(503).json({ error: "Не удалось загрузить финансовые показатели" });
  }
});


app.listen(PORT, "0.0.0.0", () => {
  console.log(`RTA schedule API listening on port ${PORT}`);
  console.log("Schedule cancellation alerts:", TELEGRAM_BOT_TOKEN && OWNER_TELEGRAM_ID && supabaseRpc ? "configured" : "disabled: missing required configuration");
  void configureTelegramProfile();
  void configureTelegramWebhook();
  if (REMINDER_SCHEDULER_ENABLED) {
    void runReminderDispatch();
    const reminderTimer = setInterval(() => { void runReminderDispatch(); }, 60_000);
    if (typeof reminderTimer.unref === "function") reminderTimer.unref();
    console.log("Class reminder scheduler enabled (60-second interval).");
  } else {
    console.log("Class reminder scheduler disabled: set REMINDER_SCHEDULER_ENABLED=true to enable.");
  }
});