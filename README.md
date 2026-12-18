# Hostel Management System for Bayero University, Kano

*Using student preference-based matching for room allocation.*

A web-based platform with two actors, the **User** (the student) and the **Admin**. The Admin dashboard has one section for each admin role: the Hostel Administrator, the Dean of Student Affairs, and the System Administrator/Coordinator. The system:

- **allocates rooms and roommates automatically within 24 hours** of an application, grouped by level and matched on preferences using a compatibility score;
- accepts applications **only while beds are free for the student's level**, and places every accepted applicant;
- takes the **hostel fee online through Paystack** once a room is allocated, showing each attempt as Successful, Failed or Pending;
- runs a **complaint dashboard** with feedback, a **reminder 24 hours before** the deadline, and **automatic escalation to the Dean** when a complaint is not attended to within 48 hours;
- gives the Hostel Administrator a **real-time occupancy dashboard** and room-details management.

Allocation follows clear rules; it does not use artificial intelligence or machine learning.

---

## Quick start

Requirements: **Node.js 22.13 or newer** and a **PostgreSQL** database (version 13 or newer). Data is stored in PostgreSQL, so it is kept across restarts and deploys.

```bash
npm install
cp .env.example .env   # then set DATABASE_URL to your PostgreSQL database
npm run seed           # optional: loads demonstration data
npm start              # http://localhost:3000
npm test               # 61 automated tests (need TEST_DATABASE_URL or DATABASE_URL)
```

The tables are created automatically on first start; existing data is never touched. For a local database you can use Docker: `docker run -d -p 5432:5432 -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=hostel postgres:17`, then `DATABASE_URL=postgres://postgres:postgres@localhost:5432/hostel`.

The tests create a temporary schema named `test_<process id>` in the database you point them at and drop it when they finish, so they never touch the app's own tables.

Demo accounts created by `npm run seed`:

| Role | Email | Password |
| --- | --- | --- |
| System Administrator/Coordinator | `admin@hostel.local` | `Admin@1234` |
| Hostel Administrator | `hostel.admin@hostel.local` | `Admin@1234` |
| Dean of Student Affairs | `dean@hostel.local` | `Admin@1234` |
| Student (any of 32) | e.g. `abdullahi.musa@student.local` | `Student@1234` |

The seed data includes:
- two hostels with rooms for 100–400 Level;
- 27 allocated students, 3 who applied an hour ago and are still waiting, and 2 who have not applied;
- Paystack records in all three statuses;
- complaints at every stage. When the server starts, one complaint escalates to the Dean and another triggers the 24-hour reminder.

Run `npm run seed -- --reset` to start again; this **drops every table and deletes all data**. A database created by an older version of this app's schema is refused with a message asking you to do this.

Without seed data, the first start creates a System Administrator from `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD`. If no password is set, a random one is generated and printed once to the console.

**Online payment needs a Paystack key.** Set `PAYSTACK_SECRET_KEY` (a free `sk_test_…` key from the Paystack dashboard works with Paystack's test cards). Until it is set, the payment page says online payment is not available.

---

## How the requirements are met

| Requirement (Table 3.1) | Where |
| --- | --- |
| FR1 Register and log in | `/register`, `/login` — [src/routes/auth.js](src/routes/auth.js) |
| FR2 Apply with preferences while rooms are available | `/student/apply` — `applyForAccommodation` in [src/services/hostelService.js](src/services/hostelService.js) |
| FR3 Automatic allocation within 24 hours, by level then preferences | `runDueAllocations` in [src/services/allocationService.js](src/services/allocationService.js), run by [src/services/scheduler.js](src/services/scheduler.js) |
| FR4 Applications close when a level is full; every accepted applicant is placed | `openPlaces` / `applicationState` in [src/services/hostelService.js](src/services/hostelService.js) |
| FR5 View roommate, room and compatibility score | `/student/allocation` |
| FR6, FR7 Pay through Paystack; see Successful / Failed / Pending and retry | `/student/payment` — [src/services/paymentService.js](src/services/paymentService.js), webhook in [src/routes/paystackWebhook.js](src/routes/paystackWebhook.js) |
| FR8, FR9 Complaint dashboard and Feedback button | `/student/complaints`, `/student/complaints/:id` |
| FR10 Review, mark seen, send feedback, update status | `/admin/complaints/:id` |
| FR11 Reminder 24 hours before escalation | `runComplaintCheck` in [src/services/escalationService.js](src/services/escalationService.js) |
| FR12 Escalate to the Dean's section after 48 hours without feedback, even if opened | same |
| FR13 Dean views, confirms and updates escalated complaints | `/dean` — [src/routes/dean.js](src/routes/dean.js) |
| FR14 Occupancy dashboard | `/admin` (refreshes every 15 seconds from `/admin/occupancy.json`) |
| FR15 Notify the Hostel Administrator of new allocations | `notifyAboutRun` in [src/services/allocationService.js](src/services/allocationService.js) |
| FR16 Create, edit and remove accounts, including the three admin roles | `/system/users` — [src/services/accountService.js](src/services/accountService.js) |
| FR17 System settings, including the complaint time limit | `/system/settings` |
| FR18 Student pages; an admin dashboard section per role | `requireRole` in [src/middleware/auth.js](src/middleware/auth.js) |
| FR19 Add and update hostels, rooms, capacity and level, without allocating | `/admin/rooms` |

### Compatibility score (Table 3.3)

Two applicants are compared on five criteria:
1. course of study;
2. sleep schedule;
3. social habits;
4. noise tolerance;
5. study habits.

The score is the percentage of criteria with the same answer. For example, 3 of 5 gives 60%. "Other preferences" is saved for the hostel office but is not scored. A student's own score is the average of their scores with each roommate.

### Choosing the arrangement (Tables 3.4 and 3.5)

For one level at a time, the engine chooses the arrangement with the **highest total compatibility**: the sum of the scores of every pair of roommates. The tests reproduce the worked example: arrangement 1 (A+B, C+D, total 110) is chosen.

- Applicants are grouped by **gender and level**, and only rooms for that level in a hostel of that gender are used.
- Partly filled rooms are filled before empty rooms are opened.
- Small groups are solved exactly by exhaustive search. Larger groups use a greedy start improved by moves and swaps, which matches the exact optimum on every small test case and handles 400 students in well under a second.

### Automatic allocation within 24 hours

A background job runs every `JOB_INTERVAL_MINUTES` (15 by default). A level is matched once its earliest waiting application is **`allocationDelayHours`** old (6 by default, at most 23). This lets students who apply around the same time be compared together while still meeting the 24-hour limit. The System Administrator can also run the checks immediately from the overview page.

### Complaint timeline

1. **Submitted.** Status *Pending*; the complaint appears in the Hostel Administrator section.
2. **Opened by the Hostel Administrator.** Status *Seen*, with SeenDate recorded. Opening alone does **not** count as attending to the complaint.
3. **Attended to.** The administrator sends feedback, optionally marking the complaint *Resolved*. It will no longer escalate.
4. **Reminder.** 24 hours before the deadline, an unattended complaint triggers one reminder to the Hostel Administrators (ReminderSent).
5. **Escalation.** At the time limit (48 hours by default), it becomes *Escalated*, moves to the Dean's section, and the Dean and the student are notified. The Hostel Administrator can no longer change it.
6. **Dean's confirmation.** The Dean confirms it (ConfirmedBy) and sets its status, without following up with the Hostel Administrator.

The student follows every step through the **Feedback** button.

### Paystack payments

1. **Pay.** The Pay button appears only after allocation. Clicking it saves a *Pending* attempt and asks Paystack for a checkout page; the secret key never leaves the server.
2. **Return.** Paystack sends the student back to `/student/payment/callback`. The result is then **confirmed with Paystack's verify API**, never taken from the browser. A "success" is accepted only if the amount and currency match the hostel fee.
3. **Webhook.** Paystack can also notify `/paystack/webhook`. The `x-paystack-signature` HMAC is checked, and the payment is then re-verified the same way.
4. **Retry.** Failed and pending attempts stay visible. The student can check a pending one again or start a new attempt. Once a payment succeeds, no further attempts are allowed.
5. **No admin step.** The Hostel Administrator never confirms payments, and card details are never seen or stored.

---

## Architecture

The system has three tiers (section 3.5.2):

```
src/
  views/            Presentation layer: EJS templates (HTML), public/css, public/js
  routes/           One router per actor/section: student, hostelAdmin, dean, systemAdmin,
                    plus auth, account and the Paystack webhook
  services/         Application/logic layer
    matching/         compatibility score and arrangement optimiser (pure, no database)
    allocationService, escalationService, paymentService, hostelService,
    accountService, dashboardService, notificationService, scheduler
  repositories/     Data layer: all SQL lives here
  db/               schema.sql, connection and transactions, seed script
  middleware/       authentication, CSRF, flash messages, sessions, errors
test/               node:test suites (matching, allocation, escalation, payment, end-to-end HTTP)
```

### Database (Table 3.6)

| Table | Key fields |
| --- | --- |
| `users` | name, email, password hash, role (student / hostel_admin / dean / system_admin) |
| `student_profiles` | matric number, gender, course, level |
| `preferences` | sleep_schedule, social_habits, noise_tolerance, study_habits, other_preferences, **date_applied** |
| `rooms` | hostel_name, room_number, gender, **level**, capacity, current_occupancy |
| `allocations` | student, room, compatibility_score, allocated_at |
| `complaints` | status, **seen_at**, **reminder_sent**, **feedback**, escalation_level, **confirmed_by**, confirmation |
| `payments` | amount, **paystack_reference**, status, gateway_response, **payment_date** (one row per attempt) |

Supporting tables: `settings`, `notifications` (in-app) and `sessions`.

**Difference from the report to note in Chapter Four:** gender is stored on students and rooms, and matching groups applicants by gender as well as level, because hostels are single-gender. The documents group by level only.

### Security

- Passwords are hashed with scrypt.
- Sessions are stored in the database and use HTTP-only, SameSite cookies (also Secure in production).
- Every form has a CSRF token, and Helmet sets the security headers and Content Security Policy.
- Repeated failed sign-ins are throttled, and every SQL query uses parameters.
- The Paystack webhook is signature-checked, and every payment result is verified server-side.

---

## Configuration

Copy `.env.example` to `.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `NODE_ENV` | `development` | `production` enables secure cookies and caching |
| `SESSION_SECRET` | random (dev only) | **Required in production** |
| `DATABASE_URL` | none (required) | PostgreSQL connection string |
| `DATABASE_SSL` | `false` | `true` to connect over TLS (hosted databases reached over the internet) |
| `APP_TIMEZONE` | `Africa/Lagos` | Time zone for displayed dates |
| `JOB_INTERVAL_MINUTES` | `15` | How often allocation and complaint checks run |
| `APP_URL` | from the request | Public address used for the Paystack return link |
| `PAYSTACK_SECRET_KEY` | empty | Enables online payment |
| `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` | `admin@hostel.local` / random | First System Administrator |

The complaint time limit, allocation delay, hostel fee, academic session and course list are edited in the app under **System settings**.

---

## Deploying to Render

The repository includes a Render Blueprint ([render.yaml](render.yaml)).

1. In the Render dashboard, choose **New → Blueprint** and select this repository. When asked for `DATABASE_URL`, paste your Supabase **session** connection string (`POSTGRES_URL_NON_POOLING`, port 5432). `DATABASE_SSL` is already `true`.
2. Enter a strong `BOOTSTRAP_ADMIN_PASSWORD` and your `PAYSTACK_SECRET_KEY`. `SESSION_SECRET` is generated for you.
3. In the Paystack dashboard, set the webhook URL to `https://<your-service>.onrender.com/paystack/webhook`.
4. Sign in as `admin@hostel.local`. Create the Hostel Administrator and Dean accounts. The Hostel Administrator then adds hostels and rooms.

**Data persistence:** all data is stored in PostgreSQL (Supabase), so deploys, restarts and the free plan's idle sleeps no longer reset it. Use the session connection (port 5432), not the transaction pooler (port 6543): the app relies on session-level locks that the transaction pooler does not support.

Do not run `npm run seed` on a public deployment, because its demo passwords are published here.

---

## Scope and limitations (section 1.4)

- Matching depends on the answers students give, so it cannot guarantee that roommates will get along. There is no separate step for reviewing or changing matches.
- The system shows only the payment status returned by Paystack and never stores card details.
- There is no visitor tracking, biometric access or separate mobile app. The site is responsive and works on phones.
