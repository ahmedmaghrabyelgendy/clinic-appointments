// Seed: clinic, doctors + working hours, demo patients/users, and a few
// appointments that show every state (booked, pay-at-visit, completed with
// visit + prescription + paid payment). Runs automatically on server start
// when the users table is empty; `npm run seed` forces the same check.
// DEMO credentials only — change them before any real use.
const { db, transaction } = require('./db');
const { hashPassword } = require('./auth');
const { addMinutes, subHours, localNowIso, localToday } = require('./slots');

const PERMISSIONS = [
  ['appointments.book', 'حجز موعد'],
  ['appointments.manage', 'إدارة المواعيد (تأكيد/إلغاء)'],
  ['visits.create', 'إنشاء زيارة طبية'],
  ['prescriptions.create', 'إصدار روشتة'],
  ['notifications.run', 'تشغيل التذكيرات المستحقة'],
  ['reports.view', 'عرض التقارير'],
  ['patients.view', 'عرض بيانات المرضى'],
];

const ROLE_PERMS = {
  admin: PERMISSIONS.map(([code]) => code),
  doctor: ['visits.create', 'prescriptions.create', 'patients.view', 'appointments.manage'],
  patient: ['appointments.book'],
};

const CLINIC = { name: 'عيادة النور', address: 'المعادي، القاهرة', phone: '01012345678' };

const DOCTORS = [
  { name: 'د. أحمد سامي', specialty: 'باطنة', consultation_minutes: 30, buffer_minutes: 10, fee_cents: 30000 },
  { name: 'د. منى حسن', specialty: 'أطفال', consultation_minutes: 20, buffer_minutes: 5, fee_cents: 25000 },
  { name: 'د. كريم عادل', specialty: 'أسنان', consultation_minutes: 45, buffer_minutes: 15, fee_cents: 40000 },
];

// Sat–Thu (weekday 5 = Friday is off), two shifts a day.
const WORK_DAYS = [6, 0, 1, 2, 3, 4];
const SHIFTS = [['10:00', '14:00'], ['17:00', '21:00']];

const PATIENTS = [
  { name: 'محمد علي', phone: '01001234567', birth_date: '1990-05-12', gender: 'ذكر' },
  { name: 'سارة محمود', phone: '01007654321', birth_date: '1985-09-03', gender: 'أنثى' },
  { name: 'أحمد إبراهيم', phone: '01001112233', birth_date: '2000-01-20', gender: 'ذكر' },
];

// Next / previous working day (skip Friday) from a 'YYYY-MM-DD' date.
function shiftWorkingDay(dateStr, step) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  do { dt.setDate(dt.getDate() + step); } while (dt.getDay() === 5);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function seedIfEmpty() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) return;
  // All-or-nothing: a kill mid-seed must not leave a half-seeded database
  // (permissions inserted, users not) that breaks the next start.
  transaction(() => {
    seedAll();
  });

  console.log(
    `Seeded 1 clinic, ${DOCTORS.length} doctors, ${PATIENTS.length} patients, ` +
    `3 users, 3 appointments (2 upcoming, 1 completed with prescription).`
  );
}

function seedAll() {
  const insPerm = db.prepare('INSERT INTO permissions (code, description) VALUES (?, ?)');
  const insRolePerm = db.prepare('INSERT INTO role_permissions (role, permission_code) VALUES (?, ?)');
  for (const [code, desc] of PERMISSIONS) insPerm.run(code, desc);
  for (const [role, codes] of Object.entries(ROLE_PERMS)) {
    for (const code of codes) insRolePerm.run(role, code);
  }

  const clinicId = db.prepare('INSERT INTO clinics (name, address, phone) VALUES (?, ?, ?)')
    .run(CLINIC.name, CLINIC.address, CLINIC.phone).lastInsertRowid;

  const insDoctor = db.prepare(
    `INSERT INTO doctors (clinic_id, name, specialty, consultation_minutes, buffer_minutes, fee_cents)
     VALUES (?, ?, ?, ?, ?, ?)`);
  const doctorIds = DOCTORS.map((d) =>
    insDoctor.run(clinicId, d.name, d.specialty, d.consultation_minutes, d.buffer_minutes, d.fee_cents).lastInsertRowid);

  const insHours = db.prepare(
    'INSERT INTO working_hours (doctor_id, weekday, start_time, end_time) VALUES (?, ?, ?, ?)');
  for (const docId of doctorIds) {
    for (const wd of WORK_DAYS) {
      for (const [s, e] of SHIFTS) insHours.run(docId, wd, s, e);
    }
  }

  const insPatient = db.prepare(
    'INSERT INTO patients (name, phone, birth_date, gender) VALUES (?, ?, ?, ?)');
  const patientIds = PATIENTS.map((p) =>
    insPatient.run(p.name, p.phone, p.birth_date, p.gender).lastInsertRowid);

  const insUser = db.prepare(
    'INSERT INTO users (name, username, password_hash, role, doctor_id, patient_id) VALUES (?, ?, ?, ?, ?, ?)');
  insUser.run('مدير العيادة', 'admin', hashPassword('1234'), 'admin', null, null);
  insUser.run('د. أحمد سامي', 'doctor', hashPassword('2222'), 'doctor', doctorIds[0], null);
  insUser.run('محمد علي', 'patient', hashPassword('1111'), 'patient', null, patientIds[0]);

  // Appointments: dates are relative to today so the demo is always live.
  const nextDay = shiftWorkingDay(localToday(), 1);
  const prevDay = shiftWorkingDay(localToday(), -1);
  const insAppt = db.prepare(
    `INSERT INTO appointments (patient_id, doctor_id, clinic_id, starts_at, ends_at,
       status, payment_status, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const insNotif = db.prepare(
    `INSERT INTO notifications (appointment_id, channel, type, scheduled_for, sent_at, status, provider_note)
     VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const now = localNowIso();

  function bookNotifications(apptId, startsAt) {
    insNotif.run(apptId, 'in_app', 'confirmation', startsAt, now, 'sent', 'stub: logged, no real SMS sent');
    insNotif.run(apptId, 'in_app', 'reminder_24h', subHours(startsAt, 24), null, 'pending', '');
    insNotif.run(apptId, 'in_app', 'reminder_1h', subHours(startsAt, 1), null, 'pending', '');
  }

  // 1) Upcoming, booked, unpaid — د. أحمد سامي, next working day 10:00.
  const up1Start = `${nextDay}T10:00:00`;
  const up1 = insAppt.run(patientIds[0], doctorIds[0], clinicId, up1Start,
    addMinutes(up1Start, 30), 'booked', 'unpaid', 'seed-upcoming-1').lastInsertRowid;
  bookNotifications(up1, up1Start);

  // 2) Upcoming, booked, pay at visit — د. منى حسن, next working day 17:00.
  const up2Start = `${nextDay}T17:00:00`;
  const up2 = insAppt.run(patientIds[1], doctorIds[1], clinicId, up2Start,
    addMinutes(up2Start, 20), 'booked', 'pay_at_visit', 'seed-upcoming-2').lastInsertRowid;
  db.prepare(
    `INSERT INTO payments (appointment_id, amount_cents, method, status, idempotency_key)
     VALUES (?, ?, 'cash_at_visit', 'pending', 'seed-pay-2')`
  ).run(up2, 25000);
  bookNotifications(up2, up2Start);

  // 3) Completed visit with prescription + paid payment — previous working day.
  const doneStart = `${prevDay}T10:00:00`;
  const done = insAppt.run(patientIds[2], doctorIds[0], clinicId, doneStart,
    addMinutes(doneStart, 30), 'completed', 'paid', 'seed-completed-1').lastInsertRowid;
  const visitId = db.prepare(
    'INSERT INTO visit_records (appointment_id, diagnosis, notes) VALUES (?, ?, ?)'
  ).run(done, 'التهاب في الحلق', 'المريض يعاني من ألم في الحلق منذ يومين مع حرارة خفيفة.').lastInsertRowid;
  const rxId = db.prepare('INSERT INTO prescriptions (visit_id) VALUES (?)').run(visitId).lastInsertRowid;
  const insItem = db.prepare(
    `INSERT INTO prescription_items (prescription_id, drug_name, dosage, frequency, duration_days, notes)
     VALUES (?, ?, ?, ?, ?, ?)`);
  insItem.run(rxId, 'باراسيتامول', '500 مجم', '3 مرات يوميا', 5, 'بعد الأكل');
  insItem.run(rxId, 'أموكسيسيلين', '500 مجم', 'مرتين يوميا', 7, 'يكمل الكورس كاملا');
  insItem.run(rxId, 'فيتامين سي', '1000 مجم', 'مرة يوميا', 10, '');
  db.prepare(
    `INSERT INTO payments (appointment_id, amount_cents, method, status, idempotency_key, paid_at)
     VALUES (?, ?, 'wallet', 'paid', 'seed-pay-3', ?)`
  ).run(done, 30000, now);
  db.prepare(
    `INSERT INTO medical_history (patient_id, entry) VALUES (?, ?)`
  ).run(patientIds[2], 'التهاب في الحلق — تم الكشف وصرف روشتة');
}

if (require.main === module) seedIfEmpty();

module.exports = { seedIfEmpty, shiftWorkingDay, DOCTORS, PATIENTS };
