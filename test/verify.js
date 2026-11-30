// End-to-end verification: spawns the real server on a throwaway DB and
// exercises every flow — auth, availability, booking + the concurrent
// double-booking race, idempotency, reschedule, cancel, payments, visits,
// prescriptions + PDF, reminders, reports, static pages. Exits non-zero
// on failure.
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const PORT = 3458;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = path.join(ROOT, 'data', 'test-verify.db');

let passed = 0;
let failed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    failures.push(name);
    console.log(`  ✗ ${name} — ${e.message}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg}: expected ${expected}, got ${actual}`);
}

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function waitForHealth(proc) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not start');
}

function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Same rule as the seed: next working day from today (Friday is off).
function nextWorkingDay() {
  const d = new Date();
  do { d.setDate(d.getDate() + 1); } while (d.getDay() === 5);
  return fmtDate(d);
}
function nextFriday() {
  const d = new Date();
  do { d.setDate(d.getDate() + 1); } while (d.getDay() !== 5);
  return fmtDate(d);
}

async function main() {
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
  }
  const proc = spawn('node', ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), CLINIC_DB_PATH: DB },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  proc.stdout.on('data', (d) => { serverLog += d; });
  proc.stderr.on('data', (d) => { serverLog += d; });

  const day = nextWorkingDay();
  const friday = nextFriday();
  let adminToken; let doctorToken; let patientToken;
  let bookedAppt; // 10:40 booking, Dr Ahmed
  let raceWinnerId;
  let rescheduledAppt;
  let rebookedAppt;
  let visitId; let rxId;

  try {
    await waitForHealth(proc);
    console.log('Server up on test DB. Running checks...\n— auth —');

    await check('health endpoint', async () => {
      const { status, json } = await api('/api/health');
      eq(status, 200, 'status'); eq(json.ok, true, 'ok');
    });
    await check('login as admin', async () => {
      const { status, json } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'admin', password: '1234' },
      });
      eq(status, 200, 'status'); assert(json.token, 'token missing');
      eq(json.user.role, 'admin', 'role'); adminToken = json.token;
    });
    await check('login as doctor', async () => {
      const { status, json } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'doctor', password: '2222' },
      });
      eq(status, 200, 'status'); eq(json.user.role, 'doctor', 'role');
      eq(json.user.doctor_id, 1, 'doctor_id'); doctorToken = json.token;
    });
    await check('login as patient', async () => {
      const { status, json } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'patient', password: '1111' },
      });
      eq(status, 200, 'status'); eq(json.user.role, 'patient', 'role');
      eq(json.user.patient_id, 1, 'patient_id'); patientToken = json.token;
    });
    await check('wrong password rejected', async () => {
      const { status } = await api('/api/auth/login', {
        method: 'POST', body: { username: 'admin', password: 'wrong' },
      });
      eq(status, 401, 'status');
    });
    await check('no token → 401', async () => {
      const { status } = await api('/api/appointments');
      eq(status, 401, 'status');
    });

    console.log('— doctors & availability —');
    await check('doctors list is public with fees', async () => {
      const { status, json } = await api('/api/doctors');
      eq(status, 200, 'status'); eq(json.doctors.length, 3, 'count');
      eq(json.doctors[0].fee_cents, 30000, 'Ahmed fee');
      eq(json.doctors[1].fee_cents, 25000, 'Mona fee');
      eq(json.doctors[2].fee_cents, 40000, 'Karim fee');
    });
    await check('availability excludes seeded booked slots', async () => {
      const { json } = await api(`/api/doctors/1/availability?date=${day}`);
      const slot10 = json.slots.find((s) => s.starts_at === `${day}T10:00:00`);
      assert(slot10 && slot10.available === false, 'seeded 10:00 must be unavailable');
      const slot1040 = json.slots.find((s) => s.starts_at === `${day}T10:40:00`);
      assert(slot1040 && slot1040.available === true, '10:40 must be available');
      const { json: mona } = await api(`/api/doctors/2/availability?date=${day}`);
      const slot17 = mona.slots.find((s) => s.starts_at === `${day}T17:00:00`);
      assert(slot17 && slot17.available === false, 'seeded Mona 17:00 must be unavailable');
    });
    await check('Friday has no slots (day off)', async () => {
      const { json } = await api(`/api/doctors/1/availability?date=${friday}`);
      eq(json.slots.length, 0, 'slots');
    });

    console.log('— booking —');
    await check('off-grid time → 400', async () => {
      const { status } = await api('/api/appointments', {
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T10:15:00`,
          patient_name: 'اختبار', patient_phone: '01009998888',
          idempotency_key: 'verify-offgrid-1',
        },
      });
      eq(status, 400, 'status');
    });
    await check('book a free slot → 201', async () => {
      const { status, json } = await api('/api/appointments', {
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T10:40:00`,
          patient_name: 'اختبار الحجز', patient_phone: '01009998888',
          idempotency_key: 'verify-book-1',
        },
      });
      eq(status, 201, 'status');
      bookedAppt = json.appointment;
      eq(bookedAppt.status, 'booked', 'status');
      eq(bookedAppt.ends_at, `${day}T11:10:00`, 'ends_at (30 min consult)');
      eq(bookedAppt.payment_status, 'unpaid', 'payment_status');
    });
    await check('booking creates confirmation + 2 reminders', async () => {
      const { status, json } = await api(`/api/notifications?appointment_id=${bookedAppt.id}`, { token: adminToken });
      eq(status, 200, 'status'); eq(json.notifications.length, 3, 'count');
      const conf = json.notifications.find((n) => n.type === 'confirmation');
      assert(conf && conf.status === 'sent', 'confirmation sent');
      const rem24 = json.notifications.find((n) => n.type === 'reminder_24h');
      assert(rem24 && rem24.status === 'pending', 'reminder_24h pending');
      const rem1 = json.notifications.find((n) => n.type === 'reminder_1h');
      assert(rem1 && rem1.status === 'pending', 'reminder_1h pending');
    });
    await check('booking the same slot again → 409', async () => {
      const { status, json } = await api('/api/appointments', {
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T10:40:00`,
          patient_name: 'آخر', patient_phone: '01007776666',
          idempotency_key: 'verify-book-2',
        },
      });
      eq(status, 409, 'status');
      eq(json.error, 'الميعاد محجوز', 'error message');
    });
    await check('two SIMULTANEOUS bookings for one slot → exactly one 201 + one 409', async () => {
      const payload = (key) => ({
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T11:20:00`,
          patient_name: 'سباق', patient_phone: '01005554444',
          idempotency_key: key,
        },
      });
      const [r1, r2] = await Promise.all([
        api('/api/appointments', payload('verify-race-1')),
        api('/api/appointments', payload('verify-race-2')),
      ]);
      const statuses = [r1.status, r2.status].sort();
      eq(JSON.stringify(statuses), JSON.stringify([201, 409]), 'statuses');
      const winner = r1.status === 201 ? r1.json.appointment : r2.json.appointment;
      raceWinnerId = winner.id;
      // The slot is now really taken: a third attempt also fails.
      const third = await api('/api/appointments', payload('verify-race-3'));
      eq(third.status, 409, 'third attempt status');
    });
    await check('idempotent retry returns the same appointment', async () => {
      const { status, json } = await api('/api/appointments', {
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T10:40:00`,
          patient_name: 'اختبار الحجز', patient_phone: '01009998888',
          idempotency_key: 'verify-book-1',
        },
      });
      eq(status, 200, 'status'); eq(json.deduped, true, 'deduped');
      eq(json.appointment.id, bookedAppt.id, 'same id');
    });

    console.log('— reschedule & cancel —');
    await check('reschedule to a taken slot → 409, original stays booked', async () => {
      const { status } = await api(`/api/appointments/${bookedAppt.id}/reschedule`, {
        method: 'POST', token: adminToken,
        body: { new_starts_at: `${day}T11:20:00`, idempotency_key: 'verify-resched-1' },
      });
      eq(status, 409, 'status');
      const { json } = await api(`/api/appointments?date=${day}&doctor_id=1`, { token: adminToken });
      const orig = json.appointments.find((a) => a.id === bookedAppt.id);
      eq(orig.status, 'booked', 'original still booked');
    });
    await check('reschedule to a free slot → 201, old rescheduled, new links back', async () => {
      const { status, json } = await api(`/api/appointments/${bookedAppt.id}/reschedule`, {
        method: 'POST', token: adminToken,
        body: { new_starts_at: `${day}T12:00:00`, idempotency_key: 'verify-resched-2' },
      });
      eq(status, 201, 'status');
      rescheduledAppt = json.appointment;
      eq(rescheduledAppt.rescheduled_from_id, bookedAppt.id, 'rescheduled_from_id');
      eq(rescheduledAppt.starts_at, `${day}T12:00:00`, 'new starts_at');
      const { json: list } = await api(`/api/appointments?date=${day}&doctor_id=1`, { token: adminToken });
      eq(list.appointments.find((a) => a.id === bookedAppt.id).status, 'rescheduled', 'old status');
    });
    await check('cancel frees the slot for rebooking', async () => {
      const { status } = await api(`/api/appointments/${rescheduledAppt.id}/cancel`, {
        method: 'POST', token: adminToken, body: { reason: 'اختبار إلغاء' },
      });
      eq(status, 200, 'cancel status');
      const { status: s2, json } = await api('/api/appointments', {
        method: 'POST',
        body: {
          doctor_id: 1, starts_at: `${day}T12:00:00`,
          patient_name: 'إعادة حجز', patient_phone: '01003332222',
          idempotency_key: 'verify-rebook-1',
        },
      });
      eq(s2, 201, 'rebook status');
      rebookedAppt = json.appointment;
      eq(rebookedAppt.status, 'booked', 'rebooked status');
    });

    console.log('— payments —');
    await check('pay endpoint creates ledger row and flips payment_status', async () => {
      const { status, json } = await api(`/api/appointments/${rebookedAppt.id}/pay`, {
        method: 'POST', token: adminToken,
        body: { method: 'wallet', idempotency_key: 'verify-pay-1' },
      });
      eq(status, 201, 'status');
      eq(json.payment.status, 'paid', 'payment status');
      eq(json.payment.amount_cents, 30000, 'amount = doctor fee');
      const { json: list } = await api(`/api/appointments?date=${day}&doctor_id=1`, { token: adminToken });
      eq(list.appointments.find((a) => a.id === rebookedAppt.id).payment_status, 'paid', 'appointment paid');
      const again = await api(`/api/appointments/${rebookedAppt.id}/pay`, {
        method: 'POST', token: adminToken,
        body: { method: 'wallet', idempotency_key: 'verify-pay-2' },
      });
      eq(again.status, 400, 'double pay rejected');
    });
    await check('pay_at_visit: second pay call marks the pending row paid', async () => {
      const { json: list } = await api(`/api/appointments?date=${day}&doctor_id=2`, { token: adminToken });
      const mona = list.appointments.find((a) => a.starts_at === `${day}T17:00:00`);
      assert(mona, 'seeded Mona appointment found');
      eq(mona.payment_status, 'pay_at_visit', 'seeded pay_at_visit');
      const { status, json } = await api(`/api/appointments/${mona.id}/pay`, {
        method: 'POST', token: adminToken,
        body: { method: 'cash_at_visit', idempotency_key: 'verify-pay-3' },
      });
      assert([200, 201].includes(status), 'pay status');
      eq(json.payment.status, 'paid', 'pending row now paid');
      const { json: list2 } = await api(`/api/appointments?date=${day}&doctor_id=2`, { token: adminToken });
      eq(list2.appointments.find((a) => a.id === mona.id).payment_status, 'paid', 'appointment paid');
    });

    console.log('— visits & prescriptions —');
    await check('visit creation requires doctor role (patient gets 403)', async () => {
      const { status } = await api('/api/visits', {
        method: 'POST', token: patientToken,
        body: { appointment_id: rebookedAppt.id, diagnosis: 'x' },
      });
      eq(status, 403, 'status');
    });
    await check('doctor creates visit → appointment completed', async () => {
      const { status, json } = await api('/api/visits', {
        method: 'POST', token: doctorToken,
        body: {
          appointment_id: rebookedAppt.id,
          diagnosis: 'نزلة برد',
          notes: 'راحة وسوائل',
          history_entries: ['نزلة برد — تم الكشف'],
        },
      });
      eq(status, 201, 'status');
      visitId = json.visit.id;
      eq(json.visit.diagnosis, 'نزلة برد', 'diagnosis');
      const { json: list } = await api(`/api/appointments?date=${day}&doctor_id=1`, { token: adminToken });
      eq(list.appointments.find((a) => a.id === rebookedAppt.id).status, 'completed', 'completed');
    });
    await check('prescription creation', async () => {
      const { status, json } = await api(`/api/visits/${visitId}/prescription`, {
        method: 'POST', token: doctorToken,
        body: {
          items: [
            { drug_name: 'باراسيتامول', dosage: '500 مجم', frequency: '3 مرات يوميا', duration_days: 5, notes: 'بعد الأكل' },
            { drug_name: 'فيتامين سي', dosage: '1000 مجم', frequency: 'مرة يوميا', duration_days: 10, notes: '' },
          ],
        },
      });
      eq(status, 201, 'status');
      eq(json.prescription.items.length, 2, 'items');
      rxId = json.prescription.id;
    });
    await check('prescription PDF: 200, application/pdf, starts with %PDF, > 1KB', async () => {
      const res = await fetch(BASE + `/api/prescriptions/${rxId}.pdf`, {
        headers: { Authorization: 'Bearer ' + doctorToken },
      });
      eq(res.status, 200, 'status');
      assert((res.headers.get('content-type') || '').includes('application/pdf'), 'content-type');
      const buf = Buffer.from(await res.arrayBuffer());
      eq(buf.slice(0, 4).toString('ascii'), '%PDF', 'magic bytes');
      assert(buf.length > 1024, `PDF too small: ${buf.length} bytes`);
      fs.writeFileSync(path.join(ROOT, 'data', 'test-verify-rx.pdf'), buf);
    });

    console.log('— notifications & reports —');
    await check('run-due marks a due reminder sent (stub note, no real SMS)', async () => {
      const tdb = new DatabaseSync(DB);
      tdb.prepare(
        `INSERT INTO notifications (appointment_id, channel, type, scheduled_for, status)
         VALUES (?, 'in_app', 'reminder_1h', '2000-01-01T00:00:00', 'pending')`
      ).run(rebookedAppt.id);
      tdb.close();
      const { status, json } = await api('/api/notifications/run-due', { method: 'POST', token: adminToken });
      eq(status, 200, 'status');
      assert(json.sent >= 1, 'sent count');
      const tdb2 = new DatabaseSync(DB, { readOnly: true });
      const row = tdb2.prepare(
        "SELECT * FROM notifications WHERE appointment_id = ? AND scheduled_for = '2000-01-01T00:00:00'"
      ).get(rebookedAppt.id);
      tdb2.close();
      eq(row.status, 'sent', 'row sent');
      assert((row.provider_note || '').includes('stub'), 'stub note present');
      const denied = await api('/api/notifications/run-due', { method: 'POST', token: patientToken });
      eq(denied.status, 403, 'patient cannot run-due');
    });
    await check('dashboard: admin sees counts + revenue; patient gets 403', async () => {
      const { status, json } = await api('/api/reports/dashboard', { token: adminToken });
      eq(status, 200, 'status');
      eq(json.date, fmtDate(new Date()), 'date is today');
      assert(typeof json.appointments_count === 'number', 'count present');
      assert(json.revenue_paid_cents >= 30000, 'revenue includes seeded paid payment');
      const denied = await api('/api/reports/dashboard', { token: patientToken });
      eq(denied.status, 403, 'patient 403');
    });
    await check('doctor sees only their own appointments', async () => {
      const { json } = await api('/api/appointments', { token: doctorToken });
      assert(json.appointments.length >= 1, 'has appointments');
      assert(json.appointments.every((a) => a.doctor_id === 1), 'all own doctor');
    });
    await check('patient sees own visits, not another patient', async () => {
      const { status, json } = await api('/api/patients/1/visits', { token: patientToken });
      eq(status, 200, 'own status');
      assert(Array.isArray(json.visits), 'visits array');
      const denied = await api('/api/patients/2/visits', { token: patientToken });
      eq(denied.status, 403, 'other patient 403');
    });
    await check('patient history endpoint', async () => {
      const { status, json } = await api('/api/patients/1/history', { token: patientToken });
      eq(status, 200, 'status');
      assert(Array.isArray(json.history), 'history array');
    });

    console.log('— pages & logout —');
    await check('static pages serve HTML', async () => {
      const home = await fetch(BASE + '/');
      eq(home.status, 200, 'home status');
      assert((await home.text()).includes('عيادة النور'), 'home content');
      const mgmt = await fetch(BASE + '/manage');
      eq(mgmt.status, 200, 'manage status');
      assert((await mgmt.text()).includes('إدارة العيادة'), 'manage content');
    });
    await check('logout invalidates the token', async () => {
      const { status } = await api('/api/auth/logout', { method: 'POST', token: adminToken });
      eq(status, 200, 'logout status');
      const me = await api('/api/auth/me', { token: adminToken });
      eq(me.status, 401, 'me after logout');
    });
  } finally {
    proc.kill();
  }

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed) {
    console.log('Failures:', failures.join(', '));
    if (serverLog) console.log('--- server log ---\n' + serverLog.slice(-3000));
  }
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(DB + suffix); } catch { /* ignore */ }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('verify crashed:', e); process.exit(1); });
