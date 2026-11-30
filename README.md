# نظام حجز مواعيد عيادة — Clinic Appointment Booking

A complete, runnable clinic appointment booking system for a small Egyptian
clinic. Arabic RTL UI. Patients pick a doctor, see real available slots,
and book; doctors confirm, complete visits, and issue prescriptions as
Arabic PDFs; the admin sees today's calendar, revenue, and runs reminders.

> UI is in Arabic (Egyptian). All prices are in EGP. Payments are a ledger
> only and reminders are a stub — no real money moves and no real SMS is
> sent (deliberately out of scope; production paths are documented below).

## Quick start

```bash
npm install
npm start          # → http://localhost:3000 (patient booking)
                   # → http://localhost:3000/manage (admin / doctor)
npm run verify     # 31 automated end-to-end checks (spawns its own test server + DB)
```

Requirements: Node.js ≥ 22 (verified on Node v24.22.1). No database server
to install, no build step, no accounts or API keys. The SQLite file is
created at `data/clinic.db` on first start and seeded automatically
(1 clinic, 3 doctors, 3 patients, 3 users, 3 appointments).

**Demo credentials (change before any real use):**

| Role | Username | Password |
|------|----------|----------|
| Admin | `admin` | `1234` |
| Doctor (د. أحمد سامي) | `doctor` | `2222` |
| Patient (محمد علي) | `patient` | `1111` |

Try it: open http://localhost:3000, pick د. أحمد سامي, pick a date, choose
a free slot, enter a name and phone, and book. Log in as patient
(`patient` / `1111`) to see the booking under "مواعيدي" and pay it.
Then open `/manage` as doctor (`doctor` / `2222`), confirm the
appointment, create a visit, issue a prescription, and open the PDF.

### Running it on Windows (beginner steps)

These steps run in **cmd** — the black command window on Windows — NOT in
the browser console (typing `node` in the browser console gives
`node is not defined`).

1. **Find the project folder in File Explorer** and open it. If you
   downloaded a ZIP, unzip it fully first. If the unzipped folder contains
   another folder with the same name inside it, open the INNER folder —
   starting from the outer folder fails with a missing file error.
2. **Open cmd in that folder:** click the address bar in File Explorer,
   type `cmd`, and press Enter. A black window opens already in the right
   folder.
3. **Install dependencies** (first time only):
   ```cmd
   npm install
   ```
4. **Start the app:**
   ```cmd
   npm start
   ```
   You should see `نظام حجز العيادة شغال على http://localhost:3000`
   and a seed line (`Seeded 1 clinic, 3 doctors, 3 patients, ...`).
5. **Open it:** in your browser go to http://localhost:3000
   (booking) or http://localhost:3000/manage (admin/doctor).
6. **If port 3000 is busy** ("address already in use"), run on another
   port instead:
   ```cmd
   set PORT=3001 && npm start
   ```
   then open http://localhost:3001. (On macOS/Linux the same is
   `PORT=3001 npm start`.)
7. **Stop the server** with `Ctrl+C` in the cmd window.

Node.js ≥ 22 is required — check with `node --version` in cmd. The
project was verified on Node v24.22.1.

## 1. Stack — choices and why

| Layer | Choice | Why this one | Alternative considered |
|---|---|---|---|
| Frontend | Vanilla HTML/CSS/JS, no build step | Zero build, opens instantly; the whole UI fits in two pages | React — better for large teams, but needs a build pipeline for a demo of this size |
| Backend | Node.js + Express | One language everywhere; huge ecosystem | Django/Python — excellent, but splits the codebase across two languages |
| Database | SQLite via Node's built-in `node:sqlite` | Zero setup, single file, perfect for a runnable demo/portfolio | PostgreSQL — the right production choice (concurrency, hosted); migration path below |
| Auth | Username + password, `crypto.scrypt` hashes, server-side sessions in SQLite | No external libs; sessions are revocable by deleting a row | JWT — stateless, but harder to revoke; sessions fit a single clinic better |
| Prescription PDF | pdfkit + `arabic-reshaper`, bundled Noto Naskh Arabic font | Pure JS, no browser/Puppeteer to install; the font is OFL-licensed and ships in the repo | Puppeteer + headless Chrome — real browser shaping, but a ~300 MB download and a server dependency |
| Testing | `test/verify.js` (plain Node, no framework) | Zero extra dependencies; spawns a real server on a throwaway DB and checks every flow | Jest — heavier setup for a project this size |
| Realtime | None (skipped deliberately) | Nothing here needs live push — the calendar is reloaded on demand | Socket.IO — used in the sibling POS project, where a sale must appear on the manager screen instantly |

**Driver note:** `better-sqlite3` does not install in this environment
(node-gyp cannot download the Node headers tarball). `node:sqlite`
(`DatabaseSync`, bundled with Node ≥ 22) is the same synchronous API
shape with zero native dependencies.

## 2. Database design

All money is **integer cents** (piasters): `1 EGP = 100`. Never floats on money.
All appointment times are **naive local ISO strings**
`'YYYY-MM-DDTHH:MM:SS'` — the clinic's local time (Africa/Cairo on the
clinic machine). No timezone conversion anywhere: slots are built by plain
clock arithmetic on those strings, so what the patient sees is exactly
what is stored. `created_at` defaults use
`strftime('%Y-%m-%d %H:%M:%f', 'now')` (millisecond precision, same as the
POS project).

```
clinics                  doctors                  working_hours
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│ id PK            │     │ id PK            │     │ id PK            │
│ name             │     │ clinic_id FK ────┼──►  │ doctor_id FK ────┼──► doctors
│ address          │     │ name             │     │ weekday 0–6      │     │ start/end 'HH:MM'│
│ phone            │     │ specialty        │     └──────────────────┘
└──────────────────┘     │ consultation_min │
       ▲                 │ buffer_minutes   │     schedule_exceptions
       │                 │ fee_cents        │     ┌──────────────────┐
       │                 │ is_active        │     │ id PK            │
       │                 └──────────────────┘     │ doctor_id FK ────┼──► doctors
       │                        ▲                 │ date 'YYYY-MM-DD'│
       │                        │                 │ is_day_off       │
patients                       │                 │ note             │
┌──────────────────┐           │                 └──────────────────┘
│ id PK            │           │
│ name             │     appointments
│ phone UNIQUE     │     ┌──────────────────┐
│ birth_date       │     │ id PK            │
│ gender           │     │ patient_id FK ───┼──► patients
│ notes            │     │ doctor_id FK ────┘
└──────────────────┘     │ clinic_id FK ────┼──► clinics
       ▲                 │ starts_at/ends_at│
       │                 │ status CHECK     │
medical_history         │  booked/confirmed│
┌──────────────────┐     │  completed/      │
│ id PK            │     │  cancelled/      │
│ patient_id FK ───┼──►  │  no_show/        │
│ entry            │     │  rescheduled     │
│ recorded_at      │     │ payment_status   │
└──────────────────┘     │  unpaid/paid/    │
                         │  pay_at_visit    │
                         │ idempotency_key  │
                         │  UNIQUE          │
                         │ rescheduled_from │
                         │  _id FK ─────────┼──► appointments
                         │ cancel_reason    │
                         └──────────────────┘
                                ▲
       ┌────────────────────────┼────────────────────────┐
visit_records          payments                 notifications
┌──────────────────┐   ┌──────────────────┐   ┌──────────────────┐
│ id PK            │   │ id PK            │   │ id PK            │
│ appointment_id   │   │ appointment_id   │   │ appointment_id   │
│  FK UNIQUE ──────┼──►│ amount_cents     │   │ channel CHECK    │
│ diagnosis        │   │ method CHECK     │   │  sms/whatsapp/   │
│ notes            │   │  wallet/card/    │   │  in_app          │
└──────────────────┘   │  cash_at_visit   │   │ type CHECK       │
       ▲               │ status CHECK     │   │  confirmation/   │
       │               │  pending/paid/   │   │  reminder_24h/   │
prescriptions         │  refunded        │   │  reminder_1h/    │
┌──────────────────┐   │ idempotency_key  │   │  cancellation    │
│ id PK            │   │  UNIQUE          │   │ scheduled_for    │
│ visit_id FK ─────┼──►│ paid_at          │   │ sent_at          │
└──────────────────┘   └──────────────────┘   │ status CHECK     │
       ▲                                      │  pending/sent/   │
       │                                      │  failed          │
prescription_items                             │ provider_note    │
┌──────────────────┐                           └──────────────────┘
│ id PK            │
│ prescription_id  │
│  FK ─────────────┼──►
│ drug_name        │
│ dosage           │
│ frequency        │
│ duration_days    │
│ notes            │
└──────────────────┘

users / permissions / role_permissions / sessions — same shape as the POS
project (scrypt hashes, server-side sessions, table-driven permissions).
```

Indexes: `doctors(clinic_id)`, `working_hours(doctor_id, weekday)`,
`schedule_exceptions(doctor_id, date)`, `medical_history(patient_id)`,
`appointments(doctor_id, starts_at)` (partial UNIQUE, see §3),
`appointments(patient_id, starts_at)`, `prescriptions(visit_id)`,
`prescription_items(prescription_id)`, `payments(appointment_id)`,
`notifications(status, scheduled_for)`,
`notifications(appointment_id)`, `sessions(user_id)`.

**Roles & permissions** (`role_permissions`): the admin holds all 7
permission codes; the doctor holds `visits.create`,
`prescriptions.create`, `patients.view`, `appointments.manage`; the
patient holds `appointments.book`. Endpoints enforce roles server-side —
the UI only hides what the role cannot use.

**Status flows:**
- Appointment: `booked` → `confirmed` (admin/doctor) → `completed`
  (when the doctor saves a visit). `booked`/`confirmed` → `cancelled`
  (frees the slot) or → `rescheduled` (a new appointment is created
  linked by `rescheduled_from_id`; payments move with it).
- Payment: `unpaid` → `paid` (wallet/card) or `pay_at_visit`
  (cash at the visit; the payment row stays `pending` until the money is
  collected — a second call to the pay endpoint, or completing the visit,
  marks it `paid`).
- Notification: `pending` → `sent` (by run-due) or `failed` (a
  cancelled/rescheduled appointment's pending reminders are marked
  `failed` with a note instead of being deleted, so they are never sent
  late).

### PostgreSQL migration path

The SQL is standard enough to move with minimal changes: replace
`node:sqlite` with `pg` (or Prisma), change `AUTOINCREMENT` → `SERIAL`,
`datetime` defaults → `now()`, and `substr(starts_at,1,10)` → `DATE(...)`.
The Express routes and frontend stay untouched. Note the booking
transaction uses `BEGIN IMMEDIATE`, which maps to a row-level lock
(`SELECT ... FOR UPDATE` on the doctor's day) in PostgreSQL.

## 3. Concurrency — no double-booking, even concurrent

This is the core correctness feature, and the one to talk about in
interviews:

1. **Slot grid:** availability is computed from `working_hours` for the
   weekday (minus `schedule_exceptions` day-offs). Each slot lasts
   `consultation_minutes`; the next starts `consultation + buffer`
   minutes later. A booking whose `starts_at` is not exactly on the grid
   is rejected with `400` — off-grid times can never create an overlap
   the grid cannot see.
2. **BEGIN IMMEDIATE transaction:** booking runs inside
   `BEGIN IMMEDIATE`, so the overlap check and the insert are one atomic
   step — two simultaneous requests for the same slot cannot both pass
   the check. (With `node:sqlite` the handler is also synchronous, so
   requests serialize naturally; the explicit write lock is the guarantee
   that survives a move to another driver.)
3. **Overlap check:** any existing appointment for the same doctor with
   `starts_at < new_ends_at AND ends_at > new_starts_at AND status IN
   ('booked','confirmed')` → rollback, `409 {error:'الميعاد محجوز'}`.
4. **Idempotency:** every booking carries an `idempotency_key`. A retry
   with the same key returns the original appointment (`200`,
   `deduped:true`) instead of a second booking — a dropped connection can
   never double-book.
5. **UNIQUE index backstop:** `UNIQUE (doctor_id, starts_at)` on
   appointments. It is a **partial** index — only `booked`/`confirmed`
   rows — because a plain unique index would keep blocking a slot after
   its appointment was cancelled or rescheduled, and "cancel frees the
   slot for rebooking" would fail on a UNIQUE violation. The overlap
   check is the primary guard; the index is the backstop.
6. **Verified by test:** `test/verify.js` fires two booking requests for
   the same slot without awaiting between them and asserts exactly one
   `201` and one `409`.

## 4. Notifications — stub provider, real pipeline

Real SMS/WhatsApp needs a paid provider account the clinic does not have,
so the full pipeline exists with a **stub provider**:

- On booking, three rows are created: a `confirmation` (`in_app`, sent
  immediately) and `reminder_24h` / `reminder_1h` (scheduled for
  `starts_at − 24h` / `− 1h`, `pending`).
- `POST /api/notifications/run-due` (admin) sends every `pending`
  notification whose `scheduled_for <= now`: it writes
  `provider_note = 'stub: logged, no real SMS sent'` and marks the row
  `sent` with `sent_at`. **No real SMS or WhatsApp message is ever sent
  and the UI never claims one was.**
- Cancelling/rescheduling marks the old appointment's pending reminders
  `failed` (with a note) and creates fresh ones for the new time.

**Production path:** replace the stub in the run-due endpoint with
Twilio (SMS) and/or the WhatsApp Business API — one function, one place:
send the message, store the provider's message id in `provider_note`,
mark `sent`; on provider error mark `failed` with the error. The
`channel` column (`sms`/`whatsapp`/`in_app`) already distinguishes them.

## 5. Payments — ledger only, no real gateway

`POST /api/appointments/:id/pay {method, idempotency_key}` writes a row
to the `payments` ledger and flips the appointment's `payment_status`:
`wallet`/`card` → `paid` at once; `cash_at_visit` → `pay_at_visit`
with the row `pending` until the visit is completed (or the endpoint is
called again), then `paid`. The amount always comes from the doctor's
`fee_cents` in the database — the client never decides what a visit
costs. Retrying with the same `idempotency_key` returns the original
payment row.

**Production path:** Paymob or Fawry (Egyptian gateways) — create the
gateway checkout from the appointment, store the gateway reference in
the payment row, and flip the row to `paid` on the gateway webhook
(verified by signature), never on a client callback alone.

## 6. Prescription PDF — Arabic shaping, verified by rendering

pdfkit draws glyphs exactly as given — it does not shape Arabic or
reorder RTL runs. The pipeline in `src/arabicPdf.js` +
`src/prescriptionPdf.js` is:

1. **Shape** each word with `arabic-reshaper` (`convertArabic`) into
   joined presentation forms.
2. **Order + place words by hand:** the visual order is the reverse of
   the logical token order (that is exactly the Unicode bidi result for
   the content printed here — every token is all-Arabic, all-digits, or a
   neutral such as `ـ` or `د.`, including the number cases: `3 مرات
   يوميا` renders with `3` rightmost, `1 ديسمبر 2026` with `2026`
   leftmost). Each token is drawn at an explicit x with a real space
   between tokens, measured with `widthOfString`.
3. **Font:** Noto Naskh Arabic Regular/Bold, bundled in
   `assets/fonts/` (OFL license — free to redistribute; see
   `assets/fonts/OFL.txt`). The font files ship as base64 text
   (`.ttf.b64`) because the repo is pushed through GitHub's API, which
   accepts text files only; the server decodes them to `.ttf` on first
   use when the binary is missing (see `ensureFont` in
   `src/prescriptionPdf.js`). The font lacks some Latin punctuation
   (hyphen-minus, em/en dash, slash, ASCII parentheses, plus), so those
   are substituted with Arabic glyphs it does contain (`-` → U+2010
   hyphen, `—`/`–` → U+0640 tatweel, `( )` → U+FD3E/FD3F ornate
   parentheses, `/` → U+066B). The date is written out in words
   (`1 ديسمبر 2026`) instead of digits-and-dashes.

Two things were found by actually rendering the PDF (not by trusting
file size) and fixed before delivery:
- The `bidi` npm package computes bidi level 0 for every Arabic
  character (shaped and unshaped alike), so its reorder is a no-op. It
  is installed but deliberately unused; token reversal replaces it.
- pdfkit itself reverses the letters inside each space-delimited run
  but does not reverse the word order and moves every space to the front
  of its run — feeding it a whole multi-word line rendered the words
  backwards with the spaces lost (`عيادة النور` came out reading
  `النور عيادة`, words touching). That is why the PDF is drawn word by
  word. This was verified pixel by pixel: the space between the header
  words now measures a real 7.2pt of white, and `pdftotext` extracts the
  words separated and shaped.

The PDF contains: clinic name, doctor name + specialty, patient name,
date (in words), diagnosis, and the items table (drug, dosage,
frequency, duration in days, notes).

## 7. API

Base: same origin as the frontend. Auth: `Authorization: Bearer <token>`
except the public booking flow. All errors are `{ "error": "..." }`.
All money in cents. All times naive local ISO `YYYY-MM-DDTHH:MM:SS`.

| Method & path | Auth | Description |
|---|---|---|
| `POST /api/auth/login` `{username,password}` → `{token, user}` | — | Login (scrypt + server-side session) |
| `POST /api/auth/logout` | any | Revokes the session |
| `GET /api/auth/me` → `{user}` | any | Current user |
| `GET /api/doctors` | public | `id, name, specialty, fee_cents, ...` |
| `GET /api/doctors/:id/availability?date=YYYY-MM-DD` | public | `{date, slots:[{starts_at, ends_at, available}]}` |
| `POST /api/appointments` `{doctor_id, starts_at, idempotency_key, patient_id? \| patient_name+patient_phone?}` | public (guest booking) | `201` appointment (+ confirmation & reminders); retry → `200` `deduped:true`; taken slot → `409`; off-grid → `400` |
| `GET /api/appointments?date=&doctor_id=` | admin / doctor (own only) | List with patient + doctor names |
| `GET /api/appointments/mine` | patient | Own appointments |
| `POST /api/appointments/:id/confirm` | admin / doctor | `booked` → `confirmed` |
| `POST /api/appointments/:id/cancel` `{reason}` | owner / doctor / admin | Frees the slot, creates a cancellation notification |
| `POST /api/appointments/:id/reschedule` `{new_starts_at, idempotency_key}` | owner / doctor / admin | Same overlap check; old → `rescheduled`, new links `rescheduled_from_id`, payments move with it |
| `POST /api/appointments/:id/pay` `{method, idempotency_key}` | owner / doctor / admin | Ledger row + flips `payment_status` (see §5) |
| `GET /api/patients/:id/visits` | own / doctor / admin | Visit records with doctor name + prescription ids |
| `GET /api/patients/:id/history` | own / doctor / admin | Medical history entries, newest first |
| `POST /api/visits` `{appointment_id, diagnosis, notes, history_entries?}` | doctor only | Appointment must belong to that doctor and be booked/confirmed; sets it `completed`; a pending pay-at-visit row is marked paid |
| `POST /api/visits/:id/prescription` `{items:[{drug_name, dosage, frequency, duration_days, notes}]}` | doctor only | Creates prescription + items |
| `GET /api/prescriptions/:id.pdf` | owner / doctor / admin | Streams the Arabic prescription PDF |
| `GET /api/notifications?appointment_id=` | owner / doctor / admin | Notification rows for the appointment |
| `POST /api/notifications/run-due` | admin | Sends due reminders via the stub provider (see §4) |
| `GET /api/reports/dashboard` | admin | Today's appointments count, by status, revenue paid today, today's list |

## 8. Seed data

Seeded on first start (`src/seed.js`; dates are relative to today, so the
demo is always live):

- 1 clinic: **عيادة النور** — المعادي، القاهرة — 01012345678.
- 3 doctors, working Sat–Thu 10:00–14:00 and 17:00–21:00 (Friday off):
  د. أحمد سامي (باطنة، 30 min + 10 buffer، 300 EGP)، د. منى حسن (أطفال،
  20 min + 5 buffer، 250 EGP)، د. كريم عادل (أسنان، 45 min + 15 buffer،
  400 EGP).
- 3 patients (محمد علي، سارة محمود، أحمد إبراهيم) and 3 users
  (admin / doctor / patient — see the credentials table above).
- 3 appointments: 2 upcoming (Dr Ahmed, next working day 10:00, unpaid;
  Dr Mona, next working day 17:00, pay-at-visit with a pending payment)
  and 1 completed (previous working day, Dr Ahmed, with a visit record
  for التهاب في الحلق, a 3-item prescription, and a paid 300 EGP wallet
  payment).

## 9. Project structure

```
clinic-appointments/
├── README.md            # this file (design doc + portfolio guide)
├── LICENSE              # MIT
├── package.json         # start / dev / seed / verify scripts
├── schema.sql           # all tables + indexes
├── src/
│   ├── server.js        # Express, all endpoints
│   ├── db.js            # node:sqlite setup + transaction() / transactionImmediate()
│   ├── auth.js          # scrypt hashing, sessions, requireRole / requirePerm
│   ├── slots.js         # local-time helpers + slot generation
│   ├── seed.js          # clinic, doctors + hours, patients, demo users, appointments
│   ├── arabicPdf.js     # Arabic shaping + visual token order for pdfkit
│   └── prescriptionPdf.js # prescription layout (word-by-word drawing)
├── assets/
│   └── fonts/           # Noto Naskh Arabic Regular/Bold (OFL) + OFL.txt
├── public/
│   ├── index.html       # login + patient booking + my appointments
│   ├── app.js           # doctor/date/slot picking, booking, pay/cancel
│   ├── manage.html      # admin/doctor: today, visit + prescription, reminders
│   ├── manage.js        # calendar, confirm/visit/prescription, run-due
│   └── styles.css       # RTL theme, no framework (same style as the POS project)
└── test/
    └── verify.js        # 31 automated end-to-end checks
```

`npm run verify` covers: auth (6 checks), doctors & availability (3),
booking incl. the simultaneous double-booking race and idempotency (6),
reschedule & cancel (3), payments (2), visits & prescriptions + PDF (4),
notifications & reports (5), pages & logout (2). **31/31 pass.**

## 10. Deploy (Render — free tier)

1. Create a Web Service from the repo. Build command: `npm install`.
   Start command: `npm start`. Set the port from the `PORT` env var (the
   server already reads it).
2. Attach a **Persistent Disk** mounted at `/data` and set an env var so
   the SQLite file lives there — otherwise deploys wipe the database.
   (On Railway the same applies to volumes.)
3. The service serves the API **and** the frontend on one URL — nothing
   else to deploy. When traffic grows, move the DB to PostgreSQL (see §2).

## 11. Portfolio — how to present it

**Screenshots to take (in order):**
1. Booking page: a doctor selected, the date picked, free slots shown
   with the booked one greyed out.
2. "My appointments" with a paid appointment and its payment status.
3. Manage page: today's calendar with statuses and today's revenue.
4. Visit form filled in, then the issued prescription PDF open.
5. The prescription PDF itself (Arabic, shaped, table of medicines).

**Demo video (60–90s) outline:**
- 0:00–0:10 — the problem: a clinic books on paper and double-books
  patients; reminders are phone calls nobody makes.
- 0:10–0:30 — patient flow: pick doctor → pick date → see free slots →
  book in seconds; the booked slot disappears immediately.
- 0:30–0:50 — the race, shown in two tabs: two people book the same
  slot at the same moment — one gets it, the other gets "الميعاد محجوز".
- 0:50–1:10 — doctor flow: confirm the visit, save the diagnosis,
  issue the prescription, open the Arabic PDF.
- 1:10–1:30 — admin runs the due reminders; dashboard shows today's
  appointments and revenue. End card: stack + repo link.

**Interview talking points (the decisions that show engineering judgment):**
- **Double-booking race:** `BEGIN IMMEDIATE` + overlap check + idempotency
  key + partial UNIQUE index — four layers, each doing a different job,
  and a test that fires two simultaneous bookings and asserts exactly one
  wins. The partial index is the subtle part: a plain unique index would
  keep blocking a slot after cancellation, so the index covers only
  active appointments.
- **Arabic PDF shaping:** pdfkit cannot shape Arabic; the fix is reshape
  + word-by-word drawing with measured spacing — and the verification
  was done by rendering the PDF and measuring pixels, which caught two
  real bugs (a broken `bidi` library and pdfkit eating the spaces and
  reversing the word order) that file size alone would never have shown.
- **Reminder pipeline:** full pipeline (confirmation + 24h/1h reminders,
  due runner, cancellation handling) with an honest stub provider and a
  one-function production path to Twilio / WhatsApp Business API — no
  fake "SMS sent" claims.
- **Ledger-only payments:** the pay endpoint records money and flips
  status, with the amount always taken from the doctor's fee in the DB;
  the pay-at-visit flow (pending → paid on visit completion) mirrors how
  the clinic actually collects cash, and Paymob/Fawry is the documented
  production path.
- **Time handling:** naive local ISO strings, documented as server local
  time — a deliberate simplification for a single clinic, with the
  PostgreSQL migration path noted.

## 12. Out of scope (deliberately)

Health insurance, a full electronic medical record, and telemedicine /
video calls. Each is a real product with real cost; this system proves
the full booking loop end to end — availability, no-double-booking,
visit, prescription, payment, reminders — without them.
