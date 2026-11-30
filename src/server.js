// Clinic appointment booking server: Express + SQLite via node:sqlite.
// All money in integer cents. All times are naive local ISO strings
// 'YYYY-MM-DDTHH:MM:SS' (server local time — Africa/Cairo on the clinic
// machine). Booking is public (a clinic website takes guest bookings);
// everything else needs a login. No Socket.IO — not needed here.
const express = require('express');
const path = require('path');
const { db, transaction, transactionImmediate } = require('./db');
const auth = require('./auth');
const { seedIfEmpty } = require('./seed');
const {
  localToday, localNowIso, isValidDateStr, isValidIso,
  addMinutes, subHours, generateSlots,
} = require('./slots');
const { buildPrescriptionPdf } = require('./prescriptionPdf');

seedIfEmpty();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function conflict(message) {
  const err = new Error(message);
  err.status = 409;
  return err;
}

function fullAppointment(id) {
  return db.prepare(
    `SELECT a.*, p.name AS patient_name, p.phone AS patient_phone,
            d.name AS doctor_name, d.specialty, d.fee_cents
     FROM appointments a
     JOIN patients p ON p.id = a.patient_id
     JOIN doctors d ON d.id = a.doctor_id
     WHERE a.id = ?`
  ).get(id);
}

// Admin sees any appointment; a doctor only their own; a patient only theirs.
function canAccessAppointment(req, appt) {
  if (req.user.role === 'admin') return true;
  if (req.user.role === 'doctor') return appt.doctor_id === req.user.doctor_id;
  if (req.user.role === 'patient') return appt.patient_id === req.user.patient_id;
  return false;
}

function canViewPatient(req, patientId) {
  if (req.user.role === 'admin' || req.user.role === 'doctor') return true;
  return req.user.role === 'patient' && req.user.patient_id === Number(patientId);
}

// Booking creates three notification rows: a confirmation (sent at once,
// in-app) and two reminders scheduled for 24h and 1h before the visit.
// The provider is a stub — see POST /api/notifications/run-due.
function createNotifications(apptId, startsAt) {
  const now = localNowIso();
  const ins = db.prepare(
    `INSERT INTO notifications (appointment_id, channel, type, scheduled_for, sent_at, status, provider_note)
     VALUES (?, 'in_app', ?, ?, ?, ?, ?)`
  );
  ins.run(apptId, 'confirmation', startsAt, now, 'sent', 'stub: logged, no real SMS sent');
  ins.run(apptId, 'reminder_24h', subHours(startsAt, 24), null, 'pending', '');
  ins.run(apptId, 'reminder_1h', subHours(startsAt, 1), null, 'pending', '');
}

// Pending reminders of a cancelled/rescheduled appointment must never be
// sent later — mark them failed with a note instead of deleting them.
function cancelPendingNotifications(apptId, note) {
  db.prepare(
    `UPDATE notifications SET status = 'failed', provider_note = ?
     WHERE appointment_id = ? AND status = 'pending'`
  ).run(note, apptId);
}

// ---------- auth ----------
app.get('/api/health', (req, res) => res.json({ ok: true }));

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !user.is_active || !auth.verifyPassword(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'بيانات الدخول غير صحيحة' });
  }
  const token = auth.createSession(user.id);
  res.json({
    token,
    user: {
      id: user.id, name: user.name, username: user.username, role: user.role,
      doctor_id: user.doctor_id, patient_id: user.patient_id,
    },
  });
});

app.post('/api/auth/logout', auth.authMiddleware, (req, res) => {
  auth.deleteSession(req.headers.authorization.slice(7));
  res.json({ ok: true });
});

app.get('/api/auth/me', auth.authMiddleware, (req, res) => res.json({ user: req.user }));

// ---------- doctors (public) ----------
app.get('/api/doctors', (req, res) => {
  res.json({
    doctors: db.prepare(
      `SELECT d.id, d.clinic_id, d.name, d.specialty, d.consultation_minutes,
              d.buffer_minutes, d.fee_cents, c.name AS clinic_name
       FROM doctors d JOIN clinics c ON c.id = d.clinic_id
       WHERE d.is_active = 1 ORDER BY d.id`
    ).all(),
  });
});

app.get('/api/doctors/:id/availability', (req, res) => {
  const { date } = req.query;
  if (!isValidDateStr(date)) {
    return res.status(400).json({ error: 'date مطلوب بصيغة YYYY-MM-DD' });
  }
  const doctor = db.prepare('SELECT * FROM doctors WHERE id = ? AND is_active = 1')
    .get(req.params.id);
  if (!doctor) return res.status(404).json({ error: 'طبيب غير موجود' });
  res.json({ date, doctor_id: doctor.id, slots: generateSlots(doctor, date) });
});

// ---------- appointments ----------
function bookAppointment(body) {
  const { doctor_id, patient_id, patient_name, patient_phone, starts_at, idempotency_key } = body;
  if (!idempotency_key) throw badRequest('idempotency_key مطلوب');
  if (!doctor_id) throw badRequest('doctor_id مطلوب');
  if (!isValidIso(starts_at)) throw badRequest('starts_at غير صحيح (YYYY-MM-DDTHH:MM:SS)');
  if (starts_at <= localNowIso()) throw badRequest('لا يمكن حجز موعد في الماضي');
  const doctor = db.prepare('SELECT * FROM doctors WHERE id = ? AND is_active = 1').get(doctor_id);
  if (!doctor) throw badRequest('طبيب غير موجود');

  // Resolve the patient: by id, or find-or-create by phone (guest booking).
  let pid = patient_id || null;
  if (!pid) {
    if (!patient_name || !patient_phone) throw badRequest('اسم المريض ورقم الهاتف مطلوبان');
    const existing = db.prepare('SELECT id FROM patients WHERE phone = ?').get(patient_phone);
    pid = existing
      ? existing.id
      : db.prepare('INSERT INTO patients (name, phone) VALUES (?, ?)')
        .run(patient_name, patient_phone).lastInsertRowid;
  } else if (!db.prepare('SELECT id FROM patients WHERE id = ?').get(pid)) {
    throw badRequest('مريض غير موجود');
  }

  // BEGIN IMMEDIATE: overlap check + insert are one atomic step, so two
  // simultaneous bookings for the same slot cannot both pass the check.
  return transactionImmediate(() => {
    const dup = db.prepare('SELECT id FROM appointments WHERE idempotency_key = ?')
      .get(idempotency_key);
    if (dup) return { appointment: fullAppointment(dup.id), deduped: true };

    const dateStr = starts_at.slice(0, 10);
    const slot = generateSlots(doctor, dateStr).find((s) => s.starts_at === starts_at);
    if (!slot) throw badRequest('الميعاد غير متاح في هذا الوقت');
    const clash = db.prepare(
      `SELECT id FROM appointments WHERE doctor_id = ? AND status IN ('booked', 'confirmed')
         AND starts_at < ? AND ends_at > ?`
    ).get(doctor.id, slot.ends_at, starts_at);
    if (clash) throw conflict('الميعاد محجوز');

    const r = db.prepare(
      `INSERT INTO appointments (patient_id, doctor_id, clinic_id, starts_at, ends_at,
         status, payment_status, idempotency_key)
       VALUES (?, ?, ?, ?, ?, 'booked', 'unpaid', ?)`
    ).run(pid, doctor.id, doctor.clinic_id, starts_at, slot.ends_at, idempotency_key);
    createNotifications(r.lastInsertRowid, starts_at);
    return { appointment: fullAppointment(r.lastInsertRowid), deduped: false };
  });
}

app.post('/api/appointments', (req, res, next) => {
  try {
    const { appointment, deduped } = bookAppointment(req.body || {});
    res.status(deduped ? 200 : 201).json({ appointment, deduped });
  } catch (e) { next(e); }
});

app.get('/api/appointments', auth.authMiddleware, auth.requireRole('admin', 'doctor'), (req, res) => {
  const { date = '', doctor_id = '' } = req.query;
  let sql = `SELECT a.*, p.name AS patient_name, p.phone AS patient_phone, d.name AS doctor_name
             FROM appointments a
             JOIN patients p ON p.id = a.patient_id
             JOIN doctors d ON d.id = a.doctor_id WHERE 1 = 1`;
  const params = [];
  if (req.user.role === 'doctor') {
    sql += ' AND a.doctor_id = ?';
    params.push(req.user.doctor_id);
  } else if (doctor_id) {
    sql += ' AND a.doctor_id = ?';
    params.push(doctor_id);
  }
  if (date) { sql += ' AND substr(a.starts_at, 1, 10) = ?'; params.push(date); }
  sql += ' ORDER BY a.starts_at';
  res.json({ appointments: db.prepare(sql).all(...params) });
});

app.get('/api/appointments/mine', auth.authMiddleware, auth.requireRole('patient'), (req, res) => {
  if (!req.user.patient_id) return res.json({ appointments: [] });
  res.json({
    appointments: db.prepare(
      `SELECT a.*, d.name AS doctor_name, d.specialty, d.fee_cents
       FROM appointments a JOIN doctors d ON d.id = a.doctor_id
       WHERE a.patient_id = ? ORDER BY a.starts_at DESC`
    ).all(req.user.patient_id),
  });
});

app.post('/api/appointments/:id/confirm', auth.authMiddleware, auth.requireRole('admin', 'doctor'), (req, res) => {
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
  if (!appt) return res.status(404).json({ error: 'موعد غير موجود' });
  if (!canAccessAppointment(req, appt)) return res.status(403).json({ error: 'forbidden' });
  if (appt.status !== 'booked') return res.status(400).json({ error: 'الموعد ليس في حالة حجز' });
  db.prepare("UPDATE appointments SET status = 'confirmed' WHERE id = ?").run(appt.id);
  res.json({ appointment: fullAppointment(appt.id) });
});

app.post('/api/appointments/:id/cancel', auth.authMiddleware, (req, res, next) => {
  try {
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
    if (!appt) return res.status(404).json({ error: 'موعد غير موجود' });
    if (!canAccessAppointment(req, appt)) return res.status(403).json({ error: 'forbidden' });
    if (!['booked', 'confirmed'].includes(appt.status)) {
      return res.status(400).json({ error: 'لا يمكن إلغاء هذا الموعد' });
    }
    transaction(() => {
      db.prepare("UPDATE appointments SET status = 'cancelled', cancel_reason = ? WHERE id = ?")
        .run(req.body?.reason || '', appt.id);
      cancelPendingNotifications(appt.id, 'أُلغيت: تم إلغاء الموعد');
      const now = localNowIso();
      db.prepare(
        `INSERT INTO notifications (appointment_id, channel, type, scheduled_for, sent_at, status, provider_note)
         VALUES (?, 'in_app', 'cancellation', ?, ?, 'sent', 'stub: logged, no real SMS sent')`
      ).run(appt.id, now, now);
    });
    res.json({ appointment: fullAppointment(appt.id) });
  } catch (e) { next(e); }
});

app.post('/api/appointments/:id/reschedule', auth.authMiddleware, (req, res, next) => {
  try {
    const { new_starts_at, idempotency_key } = req.body || {};
    if (!idempotency_key) throw badRequest('idempotency_key مطلوب');
    if (!isValidIso(new_starts_at)) throw badRequest('new_starts_at غير صحيح (YYYY-MM-DDTHH:MM:SS)');
    if (new_starts_at <= localNowIso()) throw badRequest('لا يمكن نقل الموعد إلى الماضي');
    const old = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
    if (!old) return res.status(404).json({ error: 'موعد غير موجود' });
    if (!canAccessAppointment(req, old)) return res.status(403).json({ error: 'forbidden' });
    if (!['booked', 'confirmed'].includes(old.status)) {
      return res.status(400).json({ error: 'لا يمكن تغيير هذا الموعد' });
    }
    const doctor = db.prepare('SELECT * FROM doctors WHERE id = ?').get(old.doctor_id);

    const result = transactionImmediate(() => {
      const dup = db.prepare('SELECT id FROM appointments WHERE idempotency_key = ?')
        .get(idempotency_key);
      if (dup) return { appointment: fullAppointment(dup.id), deduped: true };

      const slot = generateSlots(doctor, new_starts_at.slice(0, 10))
        .find((s) => s.starts_at === new_starts_at);
      if (!slot) throw badRequest('الميعاد الجديد غير متاح في هذا الوقت');
      const clash = db.prepare(
        `SELECT id FROM appointments WHERE doctor_id = ? AND id != ?
           AND status IN ('booked', 'confirmed') AND starts_at < ? AND ends_at > ?`
      ).get(doctor.id, old.id, slot.ends_at, new_starts_at);
      if (clash) throw conflict('الميعاد محجوز');

      const r = db.prepare(
        `INSERT INTO appointments (patient_id, doctor_id, clinic_id, starts_at, ends_at,
           status, payment_status, idempotency_key, rescheduled_from_id)
         VALUES (?, ?, ?, ?, ?, 'booked', ?, ?, ?)`
      ).run(old.patient_id, old.doctor_id, old.clinic_id, new_starts_at, slot.ends_at,
        old.payment_status, idempotency_key, old.id);
      // Payments move with the visit: the new appointment keeps the old
      // payment state (paid stays paid, pay-at-visit stays pay-at-visit).
      db.prepare('UPDATE payments SET appointment_id = ? WHERE appointment_id = ?')
        .run(r.lastInsertRowid, old.id);
      db.prepare("UPDATE appointments SET status = 'rescheduled' WHERE id = ?").run(old.id);
      cancelPendingNotifications(old.id, 'أُلغيت: تم تغيير الموعد');
      createNotifications(r.lastInsertRowid, new_starts_at);
      return { appointment: fullAppointment(r.lastInsertRowid), deduped: false };
    });
    res.status(result.deduped ? 200 : 201).json({ appointment: result.appointment, deduped: result.deduped });
  } catch (e) { next(e); }
});

// ---------- payments (ledger only — no real gateway) ----------
app.post('/api/appointments/:id/pay', auth.authMiddleware, (req, res, next) => {
  try {
    const { method, idempotency_key } = req.body || {};
    if (!idempotency_key) throw badRequest('idempotency_key مطلوب');
    if (!['wallet', 'card', 'cash_at_visit'].includes(method)) {
      throw badRequest('طريقة دفع غير صحيحة');
    }
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(req.params.id);
    if (!appt) return res.status(404).json({ error: 'موعد غير موجود' });
    if (!canAccessAppointment(req, appt)) return res.status(403).json({ error: 'forbidden' });
    if (['cancelled', 'rescheduled', 'no_show'].includes(appt.status)) {
      return res.status(400).json({ error: 'لا يمكن الدفع لموعد ملغى' });
    }

    const result = transaction(() => {
      const dup = db.prepare('SELECT * FROM payments WHERE idempotency_key = ?').get(idempotency_key);
      if (dup) return { payment: dup, deduped: true };

      // A pending cash-at-visit payment becomes paid when the money is
      // actually collected (second call to this endpoint, or visit close).
      const pending = db.prepare(
        "SELECT * FROM payments WHERE appointment_id = ? AND status = 'pending'"
      ).get(appt.id);
      const now = localNowIso();
      if (pending) {
        db.prepare("UPDATE payments SET status = 'paid', method = ?, paid_at = ? WHERE id = ?")
          .run(method, now, pending.id);
        db.prepare("UPDATE appointments SET payment_status = 'paid' WHERE id = ?").run(appt.id);
        return { payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(pending.id), deduped: false };
      }
      if (appt.payment_status === 'paid') throw badRequest('الموعد مدفوع بالفعل');

      const doctor = db.prepare('SELECT fee_cents FROM doctors WHERE id = ?').get(appt.doctor_id);
      if (method === 'cash_at_visit') {
        const r = db.prepare(
          `INSERT INTO payments (appointment_id, amount_cents, method, status, idempotency_key)
           VALUES (?, ?, 'cash_at_visit', 'pending', ?)`
        ).run(appt.id, doctor.fee_cents, idempotency_key);
        db.prepare("UPDATE appointments SET payment_status = 'pay_at_visit' WHERE id = ?").run(appt.id);
        return { payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(r.lastInsertRowid), deduped: false };
      }
      const r = db.prepare(
        `INSERT INTO payments (appointment_id, amount_cents, method, status, idempotency_key, paid_at)
         VALUES (?, ?, ?, 'paid', ?, ?)`
      ).run(appt.id, doctor.fee_cents, method, idempotency_key, now);
      db.prepare("UPDATE appointments SET payment_status = 'paid' WHERE id = ?").run(appt.id);
      return { payment: db.prepare('SELECT * FROM payments WHERE id = ?').get(r.lastInsertRowid), deduped: false };
    });
    res.status(result.deduped ? 200 : 201).json({ payment: result.payment, deduped: result.deduped });
  } catch (e) { next(e); }
});

// ---------- patients: visits & history ----------
app.get('/api/patients/:id/visits', auth.authMiddleware, (req, res) => {
  if (!canViewPatient(req, req.params.id)) return res.status(403).json({ error: 'forbidden' });
  const visits = db.prepare(
    `SELECT v.*, a.starts_at, a.doctor_id, d.name AS doctor_name
     FROM visit_records v
     JOIN appointments a ON a.id = v.appointment_id
     JOIN doctors d ON d.id = a.doctor_id
     WHERE a.patient_id = ? ORDER BY v.created_at DESC`
  ).all(req.params.id);
  for (const v of visits) {
    v.prescriptions = db.prepare(
      'SELECT id, issued_at FROM prescriptions WHERE visit_id = ?'
    ).all(v.id);
  }
  res.json({ visits });
});

app.get('/api/patients/:id/history', auth.authMiddleware, (req, res) => {
  if (!canViewPatient(req, req.params.id)) return res.status(403).json({ error: 'forbidden' });
  res.json({
    history: db.prepare(
      'SELECT * FROM medical_history WHERE patient_id = ? ORDER BY recorded_at DESC'
    ).all(req.params.id),
  });
});

// ---------- visits & prescriptions (doctor only) ----------
app.post('/api/visits', auth.authMiddleware, auth.requireRole('doctor'), (req, res, next) => {
  try {
    const { appointment_id, diagnosis = '', notes = '', history_entries = [] } = req.body || {};
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(appointment_id);
    if (!appt) return res.status(404).json({ error: 'موعد غير موجود' });
    if (appt.doctor_id !== req.user.doctor_id) {
      return res.status(403).json({ error: 'هذا الموعد ليس لطبيبك' });
    }
    if (!['booked', 'confirmed'].includes(appt.status)) {
      return res.status(400).json({ error: 'الموعد ليس في حالة تسمح بإنشاء زيارة' });
    }
    const visit = transaction(() => {
      const r = db.prepare(
        'INSERT INTO visit_records (appointment_id, diagnosis, notes) VALUES (?, ?, ?)'
      ).run(appt.id, diagnosis, notes);
      if (Array.isArray(history_entries)) {
        const ins = db.prepare(
          'INSERT INTO medical_history (patient_id, entry, recorded_at) VALUES (?, ?, ?)');
        const now = localNowIso();
        for (const entry of history_entries) {
          if (entry && String(entry).trim()) ins.run(appt.patient_id, String(entry).trim(), now);
        }
      }
      db.prepare("UPDATE appointments SET status = 'completed' WHERE id = ?").run(appt.id);
      // Visit completed = cash collected: a pending pay-at-visit row is paid now.
      if (appt.payment_status === 'pay_at_visit') {
        db.prepare("UPDATE payments SET status = 'paid', paid_at = ? WHERE appointment_id = ? AND status = 'pending'")
          .run(localNowIso(), appt.id);
        db.prepare("UPDATE appointments SET payment_status = 'paid' WHERE id = ?").run(appt.id);
      }
      return db.prepare('SELECT * FROM visit_records WHERE id = ?').get(r.lastInsertRowid);
    });
    res.status(201).json({ visit });
  } catch (e) { next(e); }
});

app.post('/api/visits/:id/prescription', auth.authMiddleware, auth.requireRole('doctor'), (req, res, next) => {
  try {
    const { items } = req.body || {};
    if (!Array.isArray(items) || items.length === 0) throw badRequest('أدوية الروشتة مطلوبة');
    for (const it of items) {
      if (!it.drug_name) throw badRequest('اسم الدواء مطلوب في كل سطر');
    }
    const visit = db.prepare('SELECT * FROM visit_records WHERE id = ?').get(req.params.id);
    if (!visit) return res.status(404).json({ error: 'زيارة غير موجودة' });
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(visit.appointment_id);
    if (appt.doctor_id !== req.user.doctor_id) {
      return res.status(403).json({ error: 'هذه الزيارة ليست لطبيبك' });
    }
    const rx = transaction(() => {
      const r = db.prepare('INSERT INTO prescriptions (visit_id) VALUES (?)').run(visit.id);
      const ins = db.prepare(
        `INSERT INTO prescription_items (prescription_id, drug_name, dosage, frequency, duration_days, notes)
         VALUES (?, ?, ?, ?, ?, ?)`);
      for (const it of items) {
        ins.run(r.lastInsertRowid, it.drug_name, it.dosage || '', it.frequency || '',
          Number(it.duration_days) || 0, it.notes || '');
      }
      return db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(r.lastInsertRowid);
    });
    rx.items = db.prepare('SELECT * FROM prescription_items WHERE prescription_id = ?').all(rx.id);
    res.status(201).json({ prescription: rx });
  } catch (e) { next(e); }
});

app.get('/api/prescriptions/:id.pdf', auth.authMiddleware, async (req, res, next) => {
  try {
    const rx = db.prepare(
      `SELECT p.*, v.appointment_id, v.diagnosis FROM prescriptions p
       JOIN visit_records v ON v.id = p.visit_id WHERE p.id = ?`
    ).get(req.params.id);
    if (!rx) return res.status(404).json({ error: 'روشتة غير موجودة' });
    const appt = fullAppointment(rx.appointment_id);
    if (!canAccessAppointment(req, appt)) return res.status(403).json({ error: 'forbidden' });
    const clinic = db.prepare('SELECT * FROM clinics WHERE id = ?').get(appt.clinic_id);
    const doctor = db.prepare('SELECT * FROM doctors WHERE id = ?').get(appt.doctor_id);
    const patient = db.prepare('SELECT * FROM patients WHERE id = ?').get(appt.patient_id);
    const items = db.prepare(
      'SELECT * FROM prescription_items WHERE prescription_id = ? ORDER BY id'
    ).all(rx.id);
    const pdf = await buildPrescriptionPdf({
      clinic, doctor, patient,
      date: appt.starts_at.slice(0, 10),
      diagnosis: rx.diagnosis,
      items,
    });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="prescription-${rx.id}.pdf"`);
    res.send(pdf);
  } catch (e) { next(e); }
});

// ---------- notifications ----------
// The provider is a STUB: run-due only marks rows sent and writes a note.
// No real SMS/WhatsApp is ever sent. Production path: Twilio / WhatsApp
// Business API (see README).
app.get('/api/notifications', auth.authMiddleware, (req, res) => {
  const { appointment_id } = req.query;
  if (!appointment_id) return res.status(400).json({ error: 'appointment_id مطلوب' });
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(appointment_id);
  if (!appt) return res.status(404).json({ error: 'موعد غير موجود' });
  if (!canAccessAppointment(req, appt)) return res.status(403).json({ error: 'forbidden' });
  res.json({
    notifications: db.prepare(
      'SELECT * FROM notifications WHERE appointment_id = ? ORDER BY scheduled_for'
    ).all(appointment_id),
  });
});

app.post('/api/notifications/run-due', auth.authMiddleware, auth.requirePerm('notifications.run'), (req, res) => {
  const now = localNowIso();
  const due = db.prepare(
    "SELECT id FROM notifications WHERE status = 'pending' AND scheduled_for <= ?"
  ).all(now);
  const upd = db.prepare(
    `UPDATE notifications SET status = 'sent', sent_at = ?,
       provider_note = 'stub: logged, no real SMS sent' WHERE id = ?`
  );
  for (const n of due) upd.run(now, n.id);
  res.json({ sent: due.length });
});

// ---------- reports (admin) ----------
app.get('/api/reports/dashboard', auth.authMiddleware, auth.requirePerm('reports.view'), (req, res) => {
  const today = localToday();
  const count = db.prepare(
    'SELECT COUNT(*) c FROM appointments WHERE substr(starts_at, 1, 10) = ?'
  ).get(today).c;
  const byStatus = db.prepare(
    `SELECT status, COUNT(*) c FROM appointments
     WHERE substr(starts_at, 1, 10) = ? GROUP BY status`
  ).all(today);
  const revenue = db.prepare(
    `SELECT COALESCE(SUM(amount_cents), 0) s FROM payments
     WHERE status = 'paid' AND substr(paid_at, 1, 10) = ?`
  ).get(today).s;
  res.json({
    date: today,
    appointments_count: count,
    by_status: Object.fromEntries(byStatus.map((r) => [r.status, r.c])),
    revenue_paid_cents: revenue,
    appointments: db.prepare(
      `SELECT a.*, p.name AS patient_name, p.phone AS patient_phone, d.name AS doctor_name
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN doctors d ON d.id = a.doctor_id
       WHERE substr(a.starts_at, 1, 10) = ? ORDER BY a.starts_at`
    ).all(today),
  });
});

// ---------- static pages ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
app.get('/manage', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'manage.html')));

// ---------- errors ----------
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'خطأ داخلي' });
});

app.listen(PORT, () => {
  console.log(`نظام حجز العيادة شغال على http://localhost:${PORT} — الإدارة: /manage`);
});
