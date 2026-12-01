/* First-year schedule adapter. Source exceptions are kept guarded; no guessed dates are activated. */
(function (root) {
  "use strict";
  let draft = null;
  const GROUPS = ["Ю600/О-2601", "Ю600/О-2602", "Ю600/О-2603", "Ю600/О-2604"];
  function pad(n) { return String(n).padStart(2, "0"); }
  function dm(date) { return pad(date.getDate()) + "." + pad(date.getMonth() + 1); }
  function iso(date) { return date.getFullYear() + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()); }
  function weekParity(date) {
    const anchor = new Date(2026, 9, 12);
    const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const weeks = Math.round((monday - anchor) / 604800000);
    return ((weeks % 2) + 2) % 2 === 0 ? "нечётная неделя" : "чётная неделя";
  }
  function appliesToGroup(item, group) {
    if (item.group === group) return true;
    return item.group === "ALL" && Array.isArray(item.groups) && item.groups.includes(group);
  }
  function getLessonsForDate(group, dateString) {
    if (!draft || !GROUPS.includes(group)) return [];
    const date = new Date(dateString + "T12:00:00");
    if (Number.isNaN(date.getTime())) return [];
    // This PDF describes the autumn 2026 term; do not repeat weekly classes into future terms.
    if (date.getFullYear() !== 2026 || date < new Date(2026, 8, 1) || date > new Date(2026, 11, 31)) return [];
    const day = (date.getDay() + 6) % 7;
    const dayMonth = dm(date);
    const parity = weekParity(date);
    let matches = draft.lessons.filter(item => {
      if (!appliesToGroup(item, group) || Number(item.day) !== day) return false;
      if (Array.isArray(item.dates) && item.dates.length) return item.dates.includes(dayMonth);
      if (item.dates_from) {
        const [d, m] = item.dates_from.split(".").map(Number);
        const from = new Date(date.getFullYear(), m - 1, d);
        if (date < from) return false;
      }
      if (item.dates_until) {
        const [d, m] = item.dates_until.split(".").map(Number);
        const until = new Date(date.getFullYear(), m - 1, d);
        if (date > until) return false;
      }
      if (item.parity && item.parity !== parity) return false;
      if (Array.isArray(item.excluded_dates) && item.excluded_dates.includes(dayMonth)) return false;
      return true;
    }).map(item => ({
      start: item.start, end: item.end, title: item.title, type: item.type || "Занятие",
      room: item.room || "Уточняется накануне", teacher: item.teacher || item.teacher_name || item.teacherName || item.lecturer || item.instructor || item.professor || "",
      dates: Array.isArray(item.dates) ? item.dates.join(", ") : "",
      color: (item.type || "").includes("Физкультура") ? "green" : "blue",
      note: item.note || ""
    }));
    // Some PDF cells encode a one-off date that duplicates an otherwise recurring lesson.
    // Collapse only fully identical records; different subjects in the same slot remain visible for audit.
    const seen = new Set();
    matches = matches.filter(item => {
      const key = [item.start, item.end, item.title, item.type, item.teacher, item.room].join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // Разовая запись из API должна заменять регулярную пару в том же слоте.
    const datedOverrides = new Set(matches
      .filter(x => Array.isArray(x.dates) && x.dates.includes(dayMonth))
      .map(x => x.start + "|" + x.end));
    matches = matches.filter(x =>
      (Array.isArray(x.dates) && x.dates.includes(dayMonth)) ||
      !datedOverrides.has(x.start + "|" + x.end)
    );
    const courseHourSlots = new Set(matches.filter(x => x.title === "Курсовой час").map(x => x.start + "|" + x.end));
    matches = matches.filter(x => x.title === "Курсовой час" || !courseHourSlots.has(x.start + "|" + x.end));
    return matches.sort((a, b) => a.start.localeCompare(b.start));
  }
  root.Course1Schedule = {
    groups: GROUPS.slice(),
    setDraft(data) { draft = data; },
    getLessonsForDate,
    getWeekParity(dateString) { return weekParity(new Date(dateString + "T12:00:00")); },
    get loaded() { return Boolean(draft && Array.isArray(draft.lessons)); }
  };
  if (typeof module !== "undefined" && module.exports) module.exports = root.Course1Schedule;
})(typeof window !== "undefined" ? window : globalThis);
