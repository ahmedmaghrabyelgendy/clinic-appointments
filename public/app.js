// Patient booking page: pick a doctor -> pick a date -> see slots -> book
// with name/phone -> see my appointments. Token lives in localStorage,
// same pattern as the POS project.
const $ = (id) => document.getElementById(id);
const API = '';
let token = localStorage.getItem('clinic_token') || '';
let user = null;
let doctors = [];
let selectedDoctor = null;
let selectedSlot = null;

function money(cents) { return (cents / 100).toFixed(0) + ' جنيه'; }

async function api(path, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(API + path, {
    method, headers, body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || ('خطأ ' + res.status));
  return json;
}

function setUser(u) {
  user = u;
  $('loginCard').classList.toggle('hidden', !!u);
  $('userBadge').classList.toggle('hidden', !u);
  $('logoutBtn').classList.toggle('hidden', !u);
  if (u) {
    $('userBadge').textContent = `${u.name} (${u.role === 'patient' ? 'مريض' : u.role === 'doctor' ? 'طبيب' : 'مدير'})`;
    if (u.role === 'patient' && u.name) $('patientName').value = u.name;
    loadMine();
  } else {
    $('myAppts').innerHTML = '';
  }
}

async function initAuth() {
  if (!token) return setUser(null);
  try {
    const { user: u } = await api('/api/auth/me');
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

function nextWorkingDay() {
  const d = new Date();
  do { d.setDate(d.getDate() + 1); } while (d.getDay() === 5); // Friday off
  return d.toISOString().slice(0, 10);
}

async function loadDoctors() {
  const { doctors: list } = await api('/api/doctors');
  doctors = list;
  $('doctorList').innerHTML = list.map((d) => `
    <div class="doctor-card" data-id="${d.id}">
      <b>${d.name}</b> — ${d.specialty}<br>
      <span class="muted">الكشف ${money(d.fee_cents)} · ${d.consultation_minutes} دقيقة · ${d.clinic_name}</span>
    </div>`).join('');
  $('doctorList').querySelectorAll('.doctor-card').forEach((el) => {
    el.onclick = () => {
      $('doctorList').querySelectorAll('.doctor-card').forEach((x) => x.classList.remove('selected'));
      el.classList.add('selected');
      selectedDoctor = doctors.find((d) => d.id === Number(el.dataset.id));
      selectedSlot = null;
      loadSlots();
    };
  });
  if (list.length) {
    selectedDoctor = list[0];
    $('doctorList').querySelector('.doctor-card').classList.add('selected');
  }
}

async function loadSlots() {
  const box = $('slots');
  if (!selectedDoctor) { box.innerHTML = ''; return; }
  const date = $('dateInput').value;
  if (!date) return;
  box.innerHTML = '<p class="muted">جاري تحميل المواعيد…</p>';
  try {
    const { slots } = await api(`/api/doctors/${selectedDoctor.id}/availability?date=${date}`);
    if (!slots.length) {
      box.innerHTML = '<p class="muted">لا توجد مواعيد في هذا اليوم (إجازة).</p>';
      $('slotInfo').textContent = '';
      return;
    }
    box.innerHTML = '';
    for (const s of slots) {
      const btn = document.createElement('button');
      btn.className = 'slot';
      btn.textContent = s.starts_at.slice(11, 16);
      btn.disabled = !s.available;
      btn.onclick = () => {
        box.querySelectorAll('.slot').forEach((x) => x.classList.remove('selected'));
        btn.classList.add('selected');
        selectedSlot = s;
        $('slotInfo').textContent = `الموعد المختار: ${date} الساعة ${s.starts_at.slice(11, 16)} — ${money(selectedDoctor.fee_cents)}`;
      };
      box.appendChild(btn);
    }
    $('slotInfo').textContent = 'اختر وقتا من الأوقات المتاحة.';
  } catch (e) {
    box.innerHTML = `<p class="error">${e.message}</p>`;
  }
}

$('dateInput').value = nextWorkingDay();
$('dateInput').onchange = () => { selectedSlot = null; loadSlots(); };

$('bookBtn').onclick = async () => {
  const msg = $('bookMsg');
  msg.className = '';
  msg.textContent = '';
  if (!selectedDoctor) { msg.className = 'error'; msg.textContent = 'اختر الطبيب أولا.'; return; }
  if (!selectedSlot) { msg.className = 'error'; msg.textContent = 'اختر وقتا متاحا.'; return; }
  const name = $('patientName').value.trim();
  const phone = $('patientPhone').value.trim();
  if (!name || !phone) { msg.className = 'error'; msg.textContent = 'اكتب اسم المريض ورقم الهاتف.'; return; }
  try {
    const body = {
      doctor_id: selectedDoctor.id,
      starts_at: selectedSlot.starts_at,
      idempotency_key: crypto.randomUUID(),
    };
    if (user && user.patient_id) body.patient_id = user.patient_id;
    else { body.patient_name = name; body.patient_phone = phone; }
    const { appointment } = await api('/api/appointments', { method: 'POST', body });
    msg.className = 'ok-msg';
    msg.textContent = `تم الحجز بنجاح! موعدك مع ${appointment.doctor_name} يوم ${appointment.starts_at.slice(0, 10)} الساعة ${appointment.starts_at.slice(11, 16)}.`;
    selectedSlot = null;
    loadSlots();
    if (user) loadMine();
  } catch (e) { msg.className = 'error'; msg.textContent = e.message; }
};

const STATUS_AR = {
  booked: 'محجوز', confirmed: 'مؤكد', completed: 'مكتمل',
  cancelled: 'ملغى', no_show: 'لم يحضر', rescheduled: 'تم تغييره',
};
const PAY_AR = { unpaid: 'غير مدفوع', paid: 'مدفوع', pay_at_visit: 'الدفع عند الزيارة' };

async function loadMine() {
  const box = $('myAppts');
  try {
    const { appointments } = await api('/api/appointments/mine');
    if (!appointments.length) { box.innerHTML = '<p class="muted">لا توجد مواعيد بعد.</p>'; return; }
    box.innerHTML = '';
    for (const a of appointments) {
      const div = document.createElement('div');
      div.className = 'appt';
      div.innerHTML = `
        <b>${a.doctor_name}</b> (${a.specialty})<br>
        <span class="meta">${a.starts_at.slice(0, 10)} — ${a.starts_at.slice(11, 16)} · ${money(a.fee_cents)}</span><br>
        الحالة: <span class="status ${a.status}">${STATUS_AR[a.status] || a.status}</span> ·
        الدفع: ${PAY_AR[a.payment_status] || a.payment_status}
        <div class="actions"></div>`;
      const actions = div.querySelector('.actions');
      if (a.payment_status !== 'paid' && ['booked', 'confirmed', 'completed'].includes(a.status)) {
        const payBtn = document.createElement('button');
        payBtn.className = 'btn primary small';
        payBtn.textContent = a.payment_status === 'pay_at_visit' ? 'تأكيد الدفع (تم الدفع في العيادة)' : 'ادفع الآن (محفظة)';
        payBtn.onclick = async () => {
          try {
            await api(`/api/appointments/${a.id}/pay`, {
              method: 'POST',
              body: { method: 'wallet', idempotency_key: crypto.randomUUID() },
            });
            loadMine();
          } catch (e) { alert(e.message); }
        };
        actions.appendChild(payBtn);
      }
      if (['booked', 'confirmed'].includes(a.status)) {
        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'btn danger small';
        cancelBtn.textContent = 'إلغاء الموعد';
        cancelBtn.onclick = async () => {
          if (!confirm('هل أنت متأكد من إلغاء الموعد؟')) return;
          try {
            await api(`/api/appointments/${a.id}/cancel`, { method: 'POST', body: { reason: 'إلغاء من المريض' } });
            loadMine();
          } catch (e) { alert(e.message); }
        };
        actions.appendChild(cancelBtn);
      }
      box.appendChild(div);
    }
  } catch (e) {
    box.innerHTML = `<p class="error">${e.message}</p>`;
  }
}

initAuth();
loadDoctors().then(loadSlots);
