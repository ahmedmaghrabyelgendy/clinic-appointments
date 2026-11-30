// Time helpers + slot generation. All times are naive local ISO strings
// 'YYYY-MM-DDTHH:MM:SS' — the clinic's local time (Africa/Cairo on the
// user's machine). No timezone conversion anywhere: slots are built by
// plain clock arithmetic on those strings, so what the patient sees is
// exactly what is stored.
const { db } = require('./db');

function pad(n) { return String(n).padStart(2, '0'); }

function fmtDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtIso(d) {
  return `${fmtDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// Local "today" and "now" as naive local strings.
function localToday() { return fmtDate(new Date()); }
function localNowIso() { return fmtIso(new Date()); }

// 'YYYY-MM-DD' -> weekday 0 (Sun) .. 6 (Sat), computed in local time.
function weekdayOf(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d).getDay();
}

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function fromMinutes(mins) {
  return `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;
}

// 'YYYY-MM-DDTHH:MM:SS' + minutes -> same format (local clock arithmetic).
function addMinutes(iso, mins) {
  const [date, time] = iso.split('T');
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi, s] = time.split(':').map(Number);
  const dt = new Date(y, mo - 1, d, h, mi + mins, s);
  return fmtIso(dt);
}

function subHours(iso, hours) { return addMinutes(iso, -hours * 60); }

function isValidDateStr(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isValidIso(s) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(s || '')) return false;
  return isValidDateStr(s.slice(0, 10));
}

// Build the day's slots for one doctor. Each slot lasts
// consultation_minutes; the next slot starts consultation + buffer minutes
// later. Slots overlapping a booked/confirmed appointment are marked
// unavailable (never removed — the patient sees why the time is gone).
// A schedule_exceptions day-off row removes the whole day.
function generateSlots(doctor, dateStr) {
  const dayOff = db.prepare(
    'SELECT 1 FROM schedule_exceptions WHERE doctor_id = ? AND date = ? AND is_day_off = 1'
  ).get(doctor.id, dateStr);
  if (dayOff) return [];

  const ranges = db.prepare(
    'SELECT start_time, end_time FROM working_hours WHERE doctor_id = ? AND weekday = ? ORDER BY start_time'
  ).all(doctor.id, weekdayOf(dateStr));

  const booked = db.prepare(
    `SELECT starts_at, ends_at FROM appointments
     WHERE doctor_id = ? AND status IN ('booked', 'confirmed')
       AND substr(starts_at, 1, 10) = ?`
  ).all(doctor.id, dateStr);

  const step = doctor.consultation_minutes + doctor.buffer_minutes;
  const slots = [];
  for (const r of ranges) {
    let cursor = toMinutes(r.start_time);
    const end = toMinutes(r.end_time);
    while (cursor + doctor.consultation_minutes <= end) {
      const startsAt = `${dateStr}T${fromMinutes(cursor)}:00`;
      const endsAt = addMinutes(startsAt, doctor.consultation_minutes);
      const available = !booked.some(
        (b) => b.starts_at < endsAt && b.ends_at > startsAt
      );
      slots.push({ starts_at: startsAt, ends_at: endsAt, available });
      cursor += step;
    }
  }
  return slots;
}

module.exports = {
  localToday, localNowIso, weekdayOf, toMinutes, fromMinutes,
  addMinutes, subHours, isValidDateStr, isValidIso, generateSlots,
};
