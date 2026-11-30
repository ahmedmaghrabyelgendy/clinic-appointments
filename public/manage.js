// Admin/doctor management page: today's calendar, confirm/complete,
// create visit + prescription, run reminders. Token in localStorage,
// same pattern as the POS project.
const $ = (id) => document.getElementById(id);
let token = localStorage.getItem('clinic_token') || '';
let user = null;

function money(cents) { return (cents / 100).toFixed(0) + ' جنيه'; }

async function api(path, { method = 'GET', body, raw = false } = {}) {
  const headers = {};
  if (!raw) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return res;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || ('خطأ ' + res.status));
  return json;
}

const STATUS_AR = {
  booked: 'محجوز', confirmed: 'مؤكد', completed: 'مكتمل',
  cancelled: 'ملغى', no_show: 'لم يحضر', rescheduled: 'تم تغييره',
};
const PAY_AR = { unpaid: 'غير مدفوع', paid: 'مدفوع', pay_at_visit: 'الدفع عند الزيارة' };

function setUser(u) {
  user = u;
  $('loginCard').classList.toggle('hidden', !!u);
  $('main').classList.toggle('hidden', !u);
  $('userBadge').classList.toggle('hidden', !u);
  $('logoutBtn').classList.toggle('hidden', !u);
  if (u) {
    $('userBadge').textContent = `${u.name} (${u.role === 'doctor' ? 'طبيب' : 'مدير'})`;
    loadDoctors();
    refresh();
  }
}

async function initAuth() {
  if (!token) return setUser(null);
  try {
    const { user: u } = await api('/api/auth/me');
    if (u.role === 'patient') throw new Error('هذه الصفحة للإدارة والأطباء فقط');
    setUser(u);
  } catch { token = ''; localStorage.removeItem('clinic_token'); setUser(null); }
}

$('loginBtn').onclick = async () => {
  $('loginError').textContent = '';
  try {
    const { token: t, user: u } = await api('/api/auth/login', {
      method: 'POST',
      body: { username: $('username').value.trim(), password: $('password').value },
    });
    if (u.role === 'patient') throw new Error('هذه الصفحة للإدارة والأطباء فقط');
    token = t;
    localStorage.setItem('clinic_token', token);
    setUser(u);
  } catch (e) { $('loginError').textContent = e.message; }
};

$('logoutBtn').onclick = async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
  token = '';
  localStorage.removeItem('clinic_token');
  setUser(null);
};

$('dateInput').value = new Date().toISOString().slice(0, 10);
$('todayLabel').textContent = $('dateInput').value;
$('dateInput').onchange = () => { $('todayLabel').textContent = $('dateInput').value; refresh(); };
$('refreshBtn').onclick = refresh;
$('doctorFilter').onchange = refresh;

async function loadDoctors() {
  const { doctors } = await api('/api/doctors');
  const sel = $('doctorFilter');
  sel.innerHTML = '<option value="">كل الأطباء</option>' +
    doctors.map((d) => `<option value="${d.id}">${d.name} — ${d.specialty}</option>`).join('');
  if (user && user.role === 'doctor' && user.doctor_id) sel.value = String(user.doctor_id);
}

async function refresh() {
  const date = $('dateInput').value;
  const doctorId = $('doctorFilter').value;
  try {
    if (user.role === 'admin') {
      const dash = await api('/api/reports/dashboard');
      $('stats').innerHTML = `
        <div class="stat"><span>مواعيد اليوم</span><b>${dash.appointments_count}</b></div>
        <div class="stat"><span>إيراد اليوم (مدفوع)</span><b>${money(dash.revenue_paid_cents)}</b></div>
        ${Object.entries(dash.by_status).map(([s, c]) =>
          `<div class="stat"><span>${STATUS_AR[s] || s}</span><b>${c}</b></div>`).join('')}`;
    } else {
      $('stats').innerHTML = '';
    }
    const q = `?date=${date}${doctorId ? '&doctor_id=' + doctorId : ''}`;
    const { appointments } = await api('/api/appointments' + q);
    const box = $('appts');
    if (!appointments.length) { box.innerHTML = '<p class="muted">لا توجد مواعيد في هذا اليوم.</p>'; return; }
    box.innerHTML = '';
    for (const a of appointments) {
      const div = document.createElement('div');
      div.className = 'appt';
      div.innerHTML = `
        <b>#${a.id} — ${a.patient_name}</b> (${a.patient_phone || ''})<br>
        <span class="meta">${a.doctor_name} · ${a.starts_at.slice(11, 16)} – ${a.ends_at.slice(11, 16)} · ${money(a.fee_cents)}</span><br>
        الحالة: <span class="status ${a.status}">${STATUS_AR[a.status] || a.status}</span> ·
        الدفع: ${PAY_AR[a.payment_status] || a.payment_status}
        <div class="actions"></div>`;
      const actions = div.querySelector('.actions');
      if (a.status === 'booked') {
        const c = document.createElement('button');
        c.className = 'btn small'; c.textContent = 'تأكيد';
        c.onclick = async () => { try { await api(`/api/appointments/${a.id}/confirm`, { method: 'POST' }); refresh(); } catch (e) { alert(e.message); } };
        actions.appendChild(c);
      }
      if (['booked', 'confirmed'].includes(a.status)) {
        const v = document.createElement('button');
        v.className = 'btn primary small'; v.textContent = 'زيارة جديدة';
        v.onclick = () => { $('visitApptId').value = a.id; $('visitMsg').textContent = ''; window.scrollTo(0, document.body.scrollHeight); };
        actions.appendChild(v);
        const x = document.createElement('button');
        x.className = 'btn danger small'; x.textContent = 'إلغاء';
        x.onclick = async () => {
          const reason = prompt('سبب الإلغاء:', '');
          if (reason === null) return;
          try { await api(`/api/appointments/${a.id}/cancel`, { method: 'POST', body: { reason } }); refresh(); } catch (e) { alert(e.message); }
        };
        actions.appendChild(x);
      }
      box.appendChild(div);
    }
  } catch (e) {
    $('appts').innerHTML = `<p class="error">${e.message}</p>`;
  }
}

$('runDueBtn').onclick = async () => {
  $('runDueMsg').textContent = 'جاري التشغيل…';
  try {
    const { sent } = await api('/api/notifications/run-due', { method: 'POST' });
    $('runDueMsg').textContent = `تم إرسال ${sent} تذكير (نظام تجريبي — لا يوجد SMS حقيقي).`;
  } catch (e) { $('runDueMsg').textContent = e.message; }
};

// ---- visit + prescription ----
function rxRow() {
  const div = document.createElement('div');
  div.className = 'row-flex';
  div.innerHTML = `
    <input placeholder="اسم الدواء" class="rx-drug">
    <input placeholder="الجرعة (مثال: 500 مجم)" class="rx-dosage">
    <input placeholder="التكرار (مثال: 3 مرات يوميا)" class="rx-freq">
    <input placeholder="المدة (أيام)" type="number" class="rx-days" style="max-width:90px">
    <input placeholder="ملاحظات" class="rx-notes">`;
  return div;
}
$('rxItems').appendChild(rxRow());
$('addItemBtn').onclick = () => $('rxItems').appendChild(rxRow());

$('visitBtn').onclick = async () => {
  const msg = $('visitMsg');
  msg.className = ''; msg.textContent = '';
  const apptId = Number($('visitApptId').value);
  if (!apptId) { msg.className = 'error'; msg.textContent = 'اكتب رقم الموعد.'; return; }
  try {
    const { visit } = await api('/api/visits', {
      method: 'POST',
      body: {
        appointment_id: apptId,
        diagnosis: $('diagnosis').value.trim(),
        notes: $('visitNotes').value.trim(),
        history_entries: $('historyEntries').value.split('\n').map((s) => s.trim()).filter(Boolean),
      },
    });
    msg.className = 'ok-msg';
    msg.textContent = `تم حفظ الزيارة رقم ${visit.id} وإتمام الموعد.`;
    $('rxVisitId').textContent = visit.id;
    $('rxBox').classList.remove('hidden');
    $('rxBtn').dataset.visitId = visit.id;
    $('rxPdfLink').classList.add('hidden');
    refresh();
  } catch (e) { msg.className = 'error'; msg.textContent = e.message; }
};

$('rxBtn').onclick = async () => {
  const msg = $('rxMsg');
  msg.className = ''; msg.textContent = '';
  const visitId = $('rxBtn').dataset.visitId;
  const items = [...$('rxItems').children].map((row) => ({
    drug_name: row.querySelector('.rx-drug').value.trim(),
    dosage: row.querySelector('.rx-dosage').value.trim(),
    frequency: row.querySelector('.rx-freq').value.trim(),
    duration_days: Number(row.querySelector('.rx-days').value) || 0,
    notes: row.querySelector('.rx-notes').value.trim(),
  })).filter((it) => it.drug_name);
  if (!items.length) { msg.className = 'error'; msg.textContent = 'أضف دواء واحدا على الأقل.'; return; }
  try {
    const { prescription } = await api(`/api/visits/${visitId}/prescription`, {
      method: 'POST', body: { items },
    });
    msg.className = 'ok-msg';
    msg.textContent = `تم إصدار الروشتة رقم ${prescription.id}.`;
    // The PDF endpoint needs the login token, so fetch it with the token
    // and open it from a blob URL (a plain <a href> would send no token).
    const pdfRes = await api(`/api/prescriptions/${prescription.id}.pdf`, { raw: true });
    if (!pdfRes.ok) throw new Error('تعذر تحميل الروشتة PDF');
    const blob = await pdfRes.blob();
    const link = $('rxPdfLink');
    link.href = URL.createObjectURL(blob);
    link.classList.remove('hidden');
  } catch (e) { msg.className = 'error'; msg.textContent = e.message; }
};

initAuth();
