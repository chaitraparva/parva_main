import { Router } from 'express'
import { pool } from '../db.js'
import { requireAuth } from '../auth.js'
import { toCamel } from '../lib/case.js'
import { asyncHandler } from '../lib/async-handler.js'
import { crudRouter } from '../lib/crud.js'
import { localNow, timeZoneForLocation } from './attendance-clock.js'

// Every operational module besides auth/employees, built on the generic
// CRUD router. `writeRoles` restricts POST/PATCH to specific login roles —
// GET is always open to any signed-in employee. Tighten these further
// (e.g. "only the employee who owns this leave request, or their manager,
// can edit it") once that per-row ownership logic is needed.

export const leaveRequestsRouter = crudRouter({
  table: 'leave_requests',
  allowedColumns: [
    'employeeId', 'type', 'startDate', 'endDate', 'days', 'halfDay', 'reason',
    'status', 'submittedByRole', 'pendingWith', 'decidedBy', 'decidedAt', 'lopDecision',
  ],
  // Anyone can submit their own leave request (POST). PATCH (moving a
  // request forward/approved/rejected) is restricted to the three roles
  // that ever act on someone else's leave: a manager approves their CRM
  // team's request first (forwarding it to HR, see ManagerPortal.tsx), HR
  // gives the final word on that same CRM request (see Leave.tsx), and
  // management approves a manager's or HR's own leave (see MgmtPortal.tsx).
  // Without this restriction, any signed-in employee could approve their
  // own leave request by calling the API directly, since no screen ever
  // lets an employee PATCH their own row.
  updateRoles: ['manager', 'hr', 'management'],
})

// Payroll is private. HR creates a payslip for an employee and it is sent
// straight to them (status 'disbursed' = sent) -- there is no manager / admin /
// finance approval any more.
//   * HR creates, edits and deletes payslips; nobody else can.
//   * HR and management (Directors) can read every record.
//   * Everyone else can read ONLY their own payslips that HR has sent, so
//     nobody's salary is visible to anybody else.
const payrollCrud = crudRouter({
  table: 'payroll_records',
  allowedColumns: [
    'employeeId', 'month', 'baseSalary', 'incentives', 'deductions', 'netPay',
    'status', 'managerApproved', 'hrProcessed', 'adminApproved', 'disbursedAt',
    'periodStart', 'periodEnd', 'reimbursements', 'bonus', 'otherDeductions',
    'rejectionRemark',
  ],
  writeRoles: ['hr'],
  deleteRoles: ['hr'],
  listLimit: 3000,
})

const PAYROLL_VIEW_ALL = ['hr', 'management']

export const payrollRecordsRouter = Router()
payrollRecordsRouter.get('/', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = PAYROLL_VIEW_ALL.includes(req.auth.loginRole)
    ? await pool.query('SELECT * FROM payroll_records ORDER BY id DESC LIMIT 3000')
    : await pool.query("SELECT * FROM payroll_records WHERE employee_id = $1 AND status = 'disbursed' ORDER BY id DESC", [req.auth.employeeId])
  res.json({ payroll_records: rows.map(toCamel) })
}))
payrollRecordsRouter.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM payroll_records WHERE id = $1', [req.params.id])
  const rec = rows[0]
  const allowed = rec && (PAYROLL_VIEW_ALL.includes(req.auth.loginRole) || (rec.employee_id === req.auth.employeeId && rec.status === 'disbursed'))
  if (!allowed) return res.status(404).json({ error: 'Not found.' })
  res.json({ payroll_record: toCamel(rec) })
}))
// Everything else (POST / PATCH) -> HR only, via the generic router above.
payrollRecordsRouter.use(payrollCrud)

export const attendanceRouter = crudRouter({
  table: 'attendance_records',
  allowedColumns: ['employeeId', 'date', 'checkIn', 'checkOut', 'status', 'workMode'],
  // One row per employee per day — the default 500-row cap only covered the
  // last ~2 weeks, so older months vanished from the HR heatmap/log.
  listLimit: 20000,
  // Open to any signed-in employee — until biometric attendance is wired up,
  // everyone (CRM, manager, HR, management) marks their own attendance for
  // today from their own portal (see MyPortal.tsx/ManagerPortal.tsx), same
  // as HR/management can still mark it for anyone from AttendanceHR.tsx.
})

export const timesheetEntriesRouter = crudRouter({
  table: 'timesheet_entries',
  allowedColumns: [
    'employeeId', 'date', 'shiftStart', 'shiftEnd', 'totalHours', 'leadsAssigned',
    'callsMade', 'connectedCalls', 'followUpsScheduled', 'clientAppointmentsSet',
    'salesClosed', 'companyFundedLeads', 'selfFundedLeads', 'tasks', 'loggedAt',
  ],
  // Every CRM employee logs their own day (POST) and can go back and correct
  // an earlier entry (PATCH) — there's no approval workflow here, unlike
  // leave/expenses/tickets, so this stays open to any signed-in employee.
  // DELETE follows the same logic — no approval to protect — so anyone can
  // remove their own logged day (e.g. a duplicate/mistaken entry).
  selfDelete: true,
})

export const expenseClaimsRouter = crudRouter({
  table: 'expense_claims',
  allowedColumns: [
    'employeeId', 'date', 'description', 'category', 'amount',
    'receiptS3Key', 'receiptFilename', 'status', 'approvedBy', 'reimbursedOn', 'note',
  ],
  // Anyone can submit their own expense claim, any day (POST). Only HR can
  // approve/reject it (at month end, in ExpenseHR.tsx) and only finance can
  // then mark an approved claim reimbursed (in FinancePortal.tsx) — a
  // manager no longer approves or reimburses claims (Team Expenses in
  // ManagerPortal.tsx is read-only) and neither does management/CEO.
  // Without this restriction, any signed-in employee could approve their own
  // claim by calling the API directly, regardless of what the UI shows them.
  // The Director (management login) can also change a claim — but ONLY one
  // filed by an HR person (see canUpdateRow below).
  updateRoles: ['hr', 'finance', 'management'],
  // HR staff approve everyone's claims, so an HR person's OWN claim can't be
  // approved by HR (that would be approving their own money, or a colleague's).
  // Those go to the Director instead:
  //   • claim filed by an HR person → only 'management' may approve/reject it
  //     (finance may still mark an already-Approved one Reimbursed; HR may not
  //     touch it at all)
  //   • any other claim → exactly as before (hr/finance only; management can't)
  canUpdateRow: async (req, claim) => {
    const { rows } = await pool.query(
      `SELECT (job_title = 'hr' OR 'hr' = ANY(COALESCE(login_roles, '{}'))) AS is_hr FROM employees WHERE id = $1`,
      [claim.employee_id],
    )
    const claimantIsHr = !!rows[0]?.is_hr
    const role = req.auth.loginRole
    if (claimantIsHr) {
      if (role === 'management') return null
      if (role === 'finance' && claim.status === 'Approved') return null
      return "An HR team member's expense claim has to be approved by the Director."
    }
    if (role === 'management') return 'Only HR can approve this expense claim.'
    return null
  },
  // Anyone can delete their OWN claim, but only while it's still 'Pending' —
  // once HR has approved/rejected it or finance has reimbursed it, deleting
  // it would silently break their records, so selfDeleteStatuses blocks that.
  selfDelete: true,
  selfDeleteStatuses: ['Pending'],
})

export const ticketsRouter = crudRouter({
  table: 'tickets',
  allowedColumns: [
    'employeeId', 'title', 'type', 'priority', 'status', 'description',
    'assignedTo', 'resolution', 'updatedAt',
  ],
  // Any employee can raise their own ticket (POST); only HR/management can
  // change its status, assign it, or resolve it (PATCH) — same
  // create-open/update-restricted split used for leave requests and expense
  // claims above, so an employee can't close or reassign their own (or
  // someone else's) ticket by calling the API directly.
  updateRoles: ['hr', 'management'],
})

const exitCrud = crudRouter({
  table: 'exit_records',
  allowedColumns: [
    'employeeId', 'exitType', 'resignationDate', 'lastWorkingDay', 'noticePeriodDays',
    'status', 'exitInterviewDone', 'fnfAmount', 'fnfStatus', 'reason', 'rehireEligible',
    'clearanceChecklist',
  ],
  writeRoles: ['hr', 'management'],
  // clearanceChecklist is a JS array going into a jsonb column — without
  // this, every create/update that touches it (which is every one, since
  // ExitManagement.tsx always sends the full record) fails server-side and
  // the frontend's optimistic update reverts on its next refetch. See
  // crud.js's jsonColumns doc comment for the full story.
  jsonColumns: ['clearanceChecklist'],
})

// ── Resignation ────────────────────────────────────────────────────────────
// Any employee can resign themselves (POST /resign): a reason is required and
// they serve a one-calendar-month notice period (see lastWorkingDayFor). The
// server sets the employee, dates, notice period and status itself, so nobody
// can file a resignation for someone else or shorten their own notice.
// Exit records hold private reasons, so only HR and management can read all of
// them; everyone else can read only their own.
const EXIT_VIEW_ALL = ['hr', 'management']
// Notice period = ONE CALENDAR MONTH (same day next month; clamped to the end of a
// shorter month), so it is 28-31 days depending on the months. Keep identical to
// src/lib/notice.ts.
export function lastWorkingDayFor(date) {
  const [y, m, d] = date.split('-').map(Number)
  const m0 = m // next month, 0-indexed
  const year = y + Math.floor(m0 / 12)
  const month0 = m0 % 12
  const dim = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate()
  return `${year}-${String(month0 + 1).padStart(2, '0')}-${String(Math.min(d, dim)).padStart(2, '0')}`
}
const DEFAULT_CLEARANCE = [
  { label: 'Laptop & Equipment Return', done: false, owner: 'IT' },
  { label: 'Access Card & Keys', done: false, owner: 'Admin' },
  { label: 'Knowledge Transfer', done: false, owner: 'Manager' },
  { label: 'CRM Data Handover', done: false, owner: 'Team Lead' },
  { label: 'Finance Dues Cleared', done: false, owner: 'Finance' },
  { label: 'Exit Interview', done: false, owner: 'HR' },
]

export const exitRecordsRouter = Router()
exitRecordsRouter.get('/', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = EXIT_VIEW_ALL.includes(req.auth.loginRole)
    ? await pool.query('SELECT * FROM exit_records ORDER BY id DESC LIMIT 1000')
    : await pool.query('SELECT * FROM exit_records WHERE employee_id = $1 ORDER BY id DESC', [req.auth.employeeId])
  res.json({ exit_records: rows.map(toCamel) })
}))
exitRecordsRouter.post('/resign', requireAuth, asyncHandler(async (req, res) => {
  const employeeId = req.auth.employeeId
  const reason = String(req.body?.reason ?? '').trim()
  if (reason.length < 5) return res.status(400).json({ error: 'Please give a reason for resigning.' })
  if (reason.length > 1000) return res.status(400).json({ error: 'The reason is too long. Please keep it under 1000 characters.' })

  const emp = (await pool.query('SELECT location, status FROM employees WHERE id = $1', [employeeId])).rows[0]
  if (!emp) return res.status(404).json({ error: 'Account not found.' })
  if (emp.status === 'inactive') return res.status(400).json({ error: 'This account is no longer active.' })

  const active = (await pool.query("SELECT 1 FROM exit_records WHERE employee_id = $1 AND status <> 'Completed' LIMIT 1", [employeeId])).rows[0]
  if (active) return res.status(409).json({ error: 'You have already submitted your resignation.' })

  const today = localNow(timeZoneForLocation(emp.location)).date
  const lastWorkingDay = lastWorkingDayFor(today)
  const noticeDays = Math.round((new Date(`${lastWorkingDay}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000)

  const { rows } = await pool.query(
    `INSERT INTO exit_records
       (employee_id, exit_type, resignation_date, last_working_day, notice_period_days, status,
        exit_interview_done, fnf_status, reason, clearance_checklist)
     VALUES ($1, 'Resignation', $2, $3, $4, 'Notice Period', false, 'Pending', $5, $6::jsonb)
     RETURNING *`,
    [employeeId, today, lastWorkingDay, noticeDays, reason, JSON.stringify(DEFAULT_CLEARANCE)],
  )
  res.status(201).json({ exit_record: toCamel(rows[0]) })
}))
exitRecordsRouter.get('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM exit_records WHERE id = $1', [req.params.id])
  const rec = rows[0]
  if (!rec || !(EXIT_VIEW_ALL.includes(req.auth.loginRole) || rec.employee_id === req.auth.employeeId)) {
    return res.status(404).json({ error: 'Not found.' })
  }
  res.json({ exit_record: toCamel(rec) })
}))
// Everything else (HR adding/updating an exit record) -> the generic router above.
exitRecordsRouter.use(exitCrud)

export const jobRequisitionsRouter = crudRouter({
  table: 'job_requisitions',
  // job_requisitions.id is a client-supplied TEXT primary key (not a
  // BIGSERIAL like every other table here), so 'id' must be an allowed
  // column or every create would fail a NOT NULL constraint on it.
  allowedColumns: [
    'id', 'title', 'department', 'team', 'openings', 'location', 'employmentType',
    'status', 'requestedBy', 'approvedBy', 'postedOn', 'channels', 'startDate',
    'targetCloseDate', 'ctcRange',
  ],
  writeRoles: ['hr', 'management'],
  // HR/management can remove a requisition outright (e.g. opened by
  // mistake, duplicate) — unlike expense claims/timesheet this isn't a
  // self-delete (an employee never owns a requisition), so this is a
  // straight role check with no ownership/status restriction.
  deleteRoles: ['hr', 'management'],
})

export const candidatesRouter = crudRouter({
  table: 'candidates',
  allowedColumns: [
    'name', 'requisitionId', 'roleApplied', 'source', 'stage', 'email', 'phone',
    'experience', 'resumeScore', 'interviewDate', 'interviewer', 'bgvStatus',
    'offerStatus', 'ctcOffered',
  ],
  writeRoles: ['hr'],
})

export const performanceGoalsRouter = crudRouter({
  table: 'performance_goals',
  allowedColumns: ['employeeId', 'title', 'description', 'quarter', 'progress', 'status', 'weight'],
})

export const performanceReviewsRouter = crudRouter({
  table: 'performance_reviews',
  allowedColumns: [
    'employeeId', 'cycle', 'stage', 'selfRating', 'managerRating', 'finalRating',
    'recommendation', 'feedbackCount', 'reviewer',
  ],
  writeRoles: ['manager', 'hr'],
})

export const flagsRouter = crudRouter({
  table: 'flags',
  allowedColumns: ['employeeId', 'type', 'description', 'severity', 'issuedBy', 'date', 'status'],
  writeRoles: ['manager', 'hr', 'management'],
})

export const notificationsRouter = crudRouter({
  table: 'notifications',
  allowedColumns: ['employeeId', 'type', 'title', 'message', 'read', 'priority'],
})

// onboarding_candidates.id is a client-supplied TEXT primary key
// (OnboardingHR.tsx generates it as `ob-${Date.now()}`, same as job
// requisitions above). checklistDone/docItems are small JSONB columns
// holding the fixed-shape onboarding checklist and required-document
// checkboxes (see CHECKLIST/REQUIRED_DOCS in OnboardingHR.tsx) — same
// pattern as exit_records.clearanceChecklist, not a separate table, since
// neither list is something users add arbitrary new rows to.
export const onboardingCandidatesRouter = crudRouter({
  table: 'onboarding_candidates',
  allowedColumns: [
    'id', 'name', 'role', 'team', 'joiningDate', 'email', 'phone',
    'docStatus', 'onboardingProgress', 'checklistDone', 'docItems',
  ],
  writeRoles: ['hr', 'management'],
  // checklistDone (string[]) is the same "JS array into a jsonb column"
  // case as exit_records.clearanceChecklist above — same fix, same reason.
  // docItems is a plain object, not an array, so it isn't strictly broken
  // by this (node-postgres already JSON.stringify()s plain objects
  // correctly) — it's listed anyway for explicitness/consistency.
  jsonColumns: ['checklistDone', 'docItems'],
})

// The Annual Holiday List: one row per branch per holiday date. Everyone can
// read it (GET is open to any signed-in employee); only HR and management can
// add or remove holidays.
export const holidaysRouter = crudRouter({
  table: 'holidays',
  allowedColumns: ['branch', 'date', 'name'],
  writeRoles: ['hr', 'management'],
  deleteRoles: ['hr', 'management'],
  listLimit: 3000,
})
