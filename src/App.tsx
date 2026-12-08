import { useEffect, useState } from 'react'
import type {
  Role, LeaveRequest, Employee, ExpenseClaim, PayrollRecord, AttendanceRecord,
  EmployeeTicket, ExitRecord, JobRequisition, Candidate, PerformanceGoal,
  PerformanceReview, Notification, TimesheetEntry, Holiday,
} from './types'
import * as api from './lib/api'
import type { Session } from './lib/api'
import Login from './screens/Login'
import Layout from './components/layout/Layout'
import { NAV_BY_ROLE } from './components/layout/Sidebar'

import HRDashboard from './screens/hr/HRDashboard'
import Directory from './screens/hr/Directory'
import PayrollHR from './screens/hr/PayrollHR'
import AttendanceHR from './screens/hr/AttendanceHR'
import Leave from './screens/hr/Leave'
import OnboardingHR from './screens/hr/OnboardingHR'
import ExitManagement from './screens/hr/ExitManagement'
import ExpenseHR from './screens/hr/ExpenseHR'
import ExpenseApprovals from './screens/management/ExpenseApprovals'
import TicketsHR from './screens/hr/TicketsHR'
import Recruitment from './screens/hr/Recruitment'
import Performance from './screens/hr/Performance'
import Notifications from './screens/Notifications'
import Settings from './screens/Settings'
import Profile from './screens/Profile'
import OrgChart from './screens/OrgChart'
import Holidays from './screens/Holidays'
import MyPortal from './screens/crm/MyPortal'
import MyTimesheet from './screens/crm/MyTimesheet'
import TeamTimesheet from './screens/hr/TeamTimesheet'
import ManagerPortal from './screens/manager/ManagerPortal'
import MgmtPortal from './screens/management/MgmtPortal'
import FinancePortal from './screens/finance/FinancePortal'

const DEFAULT_SCREEN: Record<Role, string> = {
  crm: 'my-portal',
  manager: 'manager-portal',
  hr: 'hr-dashboard',
  management: 'mgmt-portal',
  finance: 'finance-portal',
}

// Every screen a role is actually allowed to open — the same ids that
// role's sidebar can navigate to, plus the few screens every role shares
// (notifications/settings/profile aren't in the sidebar's per-role nav list
// but every role can reach them). This is a defense-in-depth guard: even if
// `screen` state ever ends up holding a screen id the current role has no
// button for (a stale value, a bug elsewhere), renderScreen() below falls
// back to that role's own default rather than rendering it — so a
// review/approval screen meant for HR/management can never be shown to a
// CRM/employee login just because `screen` happened to hold its id.
const SHARED_SCREENS = ['notifications', 'settings', 'profile']
const ALLOWED_SCREENS: Record<Role, Set<string>> = Object.fromEntries(
  (Object.keys(NAV_BY_ROLE) as Role[]).map(r => [r, new Set([...NAV_BY_ROLE[r].map(i => i.id), ...SHARED_SCREENS])])
) as Record<Role, Set<string>>

// Postgres DATE/TIMESTAMPTZ columns serialize through JSON as full ISO
// strings (e.g. "2026-01-15T00:00:00.000Z") — trimmed to the plain
// YYYY-MM-DD the frontend displays and stores everywhere else.
function toDateOnly(value: string | null | undefined): string {
  return value ? String(value).slice(0, 10) : ''
}

// A ticket comment's timestamp (a real TIMESTAMPTZ from the database) shown
// the same friendly way both HR's and the employee's own "raise a ticket"
// screens used to format it locally before comments were a real table.
function formatCommentAt(value: string | null | undefined): string {
  if (!value) return ''
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

// The subset of a PayrollRecord that's actually a database column (not
// derived like employeeName/role, and not the id) — used to both send the
// right shape to the API and to detect whether a record actually changed.
const PAYROLL_FIELDS = [
  'employeeId', 'month', 'baseSalary', 'incentives', 'deductions', 'netPay',
  'status', 'managerApproved', 'hrProcessed', 'adminApproved',
  'periodStart', 'periodEnd', 'reimbursements', 'bonus', 'otherDeductions', 'rejectionRemark',
] as const

function payrollFieldsOf(r: PayrollRecord): Omit<api.RawPayrollRecord, 'id'> {
  const out: Record<string, unknown> = {}
  for (const f of PAYROLL_FIELDS) {
    const v = (r as unknown as Record<string, unknown>)[f]
    // rejectionRemark (sql/19) is sent only when the record actually has one
    // (including '' to clear it). A brand-new payslip has none, and a null
    // would break the NOT NULL column — or fail outright if the migration
    // hasn't been run yet — so it is simply left out.
    if (f === 'rejectionRemark' && (v === undefined || v === null)) continue
    out[f] = v ?? null
  }
  return out as Omit<api.RawPayrollRecord, 'id'>
}

const ATTENDANCE_FIELDS = ['employeeId', 'date', 'checkIn', 'checkOut', 'status'] as const

function attendanceFieldsOf(a: AttendanceRecord): Omit<api.RawAttendanceRecord, 'id'> {
  const out: Record<string, unknown> = {}
  for (const f of ATTENDANCE_FIELDS) out[f] = (a as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawAttendanceRecord, 'id'>
}

// claimedOn is deliberately excluded — it's server-set (DB default now())
// and not writable. Field names don't all match 1:1 (receiptFileName here
// vs. the database's receiptFilename — see api.ts), so this is spelled out
// explicitly rather than looped generically like the other modules.
function expenseFieldsOf(e: ExpenseClaim): Omit<api.RawExpenseClaim, 'id' | 'claimedOn'> {
  return {
    employeeId: e.employeeId,
    date: e.date,
    description: e.description,
    category: e.category,
    amount: e.amount,
    receiptFilename: e.receiptFileName ?? null,
    status: e.status,
    approvedBy: e.approvedBy,
    reimbursedOn: e.reimbursedOn,
    note: e.note,
  }
}

// updatedAt is deliberately excluded from this list — see onTicketsUpdate
// below, which always sets it fresh on every actual change rather than
// trusting whatever the child screen happened to leave on the object (the
// same reason leave requests' decidedAt is set centrally, not per-screen).
const TICKET_FIELDS = ['employeeId', 'title', 'type', 'priority', 'status', 'description', 'assignedTo', 'resolution'] as const

function ticketFieldsOf(t: EmployeeTicket): Omit<api.RawEmployeeTicket, 'id' | 'raisedOn' | 'updatedAt'> {
  const out: Record<string, unknown> = {}
  for (const f of TICKET_FIELDS) out[f] = (t as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawEmployeeTicket, 'id' | 'raisedOn' | 'updatedAt'>
}

const EXIT_FIELDS = [
  'employeeId', 'exitType', 'resignationDate', 'lastWorkingDay', 'noticePeriodDays',
  'status', 'exitInterviewDone', 'fnfAmount', 'fnfStatus', 'reason', 'rehireEligible',
  'clearanceChecklist',
] as const

function exitFieldsOf(r: ExitRecord): Omit<api.RawExitRecord, 'id'> {
  const out: Record<string, unknown> = {}
  for (const f of EXIT_FIELDS) out[f] = (r as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawExitRecord, 'id'>
}

// `applicants` is deliberately excluded — it's not a database column at all,
// just a live count of candidates derived below, so it's never sent to the
// server (see api.ts's RawJobRequisition).
const REQUISITION_FIELDS = [
  'title', 'department', 'team', 'openings', 'location', 'employmentType',
  'status', 'requestedBy', 'approvedBy', 'postedOn', 'channels', 'startDate',
  'targetCloseDate', 'ctcRange',
] as const

function requisitionFieldsOf(r: JobRequisition): Omit<api.RawJobRequisition, 'id'> {
  const out: Record<string, unknown> = {}
  for (const f of REQUISITION_FIELDS) out[f] = (r as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawJobRequisition, 'id'>
}

// created_at/timestamp is deliberately excluded — it's server-set on create
// and this screen never creates a notification, only patches `read`.
const NOTIFICATION_FIELDS = ['employeeId', 'type', 'title', 'message', 'read', 'priority'] as const

function notificationFieldsOf(n: Notification): Omit<api.RawNotification, 'id' | 'createdAt'> {
  const out: Record<string, unknown> = {}
  for (const f of NOTIFICATION_FIELDS) out[f] = (n as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawNotification, 'id' | 'createdAt'>
}

// Onboarding candidate as used across the (loosely-typed) Onboarding screens.
// checklistDone/docItems are the granular per-item checklist/document
// checkboxes OnboardingHR.tsx used to keep only in its own local state —
// they're real fields now (JSONB columns), so they flow through the same
// generic diff-and-sync update as every other field below.
interface OnboardingCandidate {
  id: string
  name: string
  role: string
  team: string
  joiningDate: string
  email?: string
  phone?: string
  docStatus: string
  onboardingProgress: number
  checklistDone: string[]
  docItems: Record<string, boolean>
}

const ONBOARDING_FIELDS = [
  'name', 'role', 'team', 'joiningDate', 'email', 'phone',
  'docStatus', 'onboardingProgress', 'checklistDone', 'docItems',
] as const

function onboardingFieldsOf(o: OnboardingCandidate): Omit<api.RawOnboardingCandidate, 'id'> {
  const out: Record<string, unknown> = {}
  for (const f of ONBOARDING_FIELDS) out[f] = (o as unknown as Record<string, unknown>)[f] ?? null
  return out as Omit<api.RawOnboardingCandidate, 'id'>
}

export default function App() {
  const [role, setRole] = useState<Role | null>(null)
  const [currentEmployeeId, setCurrentEmployeeId] = useState<string | null>(null)
  const [screen, setScreen] = useState('hr-dashboard')
  const [params, setParams] = useState<Record<string, string>>({})
  // While we're checking for a stored session on first load, show nothing
  // rather than flashing the sign-in screen for a moment before a valid
  // session is restored.
  const [checkingSession, setCheckingSession] = useState(true)

  // The employee directory is real now — fetched from the live backend
  // (Supabase via server/), not the demo dataset. Every other module below
  // (leave, payroll, attendance, etc.) still runs on in-memory demo data for
  // now; those each have a real generic CRUD API already built server-side
  // (see server/src/routes/resources.js) but aren't wired up to the
  // frontend yet — that's the next piece of work, not this one.
  const [employees, setEmployees] = useState<Employee[]>([])
  const [employeesLoaded, setEmployeesLoaded] = useState(false)
  // Leave requests are real now too — see rawLeaves/leaves below. Every
  // other module still runs on in-memory demo data (currently empty
  // arrays; nothing invented to fill it back in) for now.
  const [rawLeaves, setRawLeaves] = useState<api.RawLeaveRequest[]>([])
  const [leavesLoaded, setLeavesLoaded] = useState(false)
  // Expense claims are real now too — see rawExpenses/expenses below.
  const [rawExpenses, setRawExpenses] = useState<api.RawExpenseClaim[]>([])
  const [expensesLoaded, setExpensesLoaded] = useState(false)
  // Payroll records are real now too — see rawPayroll/payroll below.
  const [rawPayroll, setRawPayroll] = useState<api.RawPayrollRecord[]>([])
  const [payrollLoaded, setPayrollLoaded] = useState(false)
  // Attendance records are real now too — see rawAttendance/attendance below.
  const [rawAttendance, setRawAttendance] = useState<api.RawAttendanceRecord[]>([])
  // The Annual Holiday List (all branches) — see screens/Holidays.tsx.
  const [rawHolidays, setRawHolidays] = useState<api.RawHoliday[]>([])
  const [holidaysLoaded, setHolidaysLoaded] = useState(false)
  const [attendanceLoaded, setAttendanceLoaded] = useState(false)
  // Timesheet entries are real now too — see rawTimesheet/timesheet below.
  // Previously these lived only in localStorage with a hardcoded seed (see
  // src/lib/timesheetStore.ts) — both are gone now.
  const [rawTimesheet, setRawTimesheet] = useState<api.RawTimesheetEntry[]>([])
  const [timesheetLoaded, setTimesheetLoaded] = useState(false)
  // Employee tickets are real now too — see rawTickets/tickets below.
  // Comments are fetched separately (they live in their own table, not a
  // column on tickets — see api.ts) and grouped in by ticketId when tickets
  // is derived.
  const [rawTickets, setRawTickets] = useState<api.RawEmployeeTicket[]>([])
  const [ticketsLoaded, setTicketsLoaded] = useState(false)
  const [rawTicketComments, setRawTicketComments] = useState<api.RawTicketComment[]>([])
  const [ticketCommentsLoaded, setTicketCommentsLoaded] = useState(false)
  // Exit records are real now too — see rawExits/exits below.
  const [rawExits, setRawExits] = useState<api.RawExitRecord[]>([])
  const [exitsLoaded, setExitsLoaded] = useState(false)
  // Job requisitions and candidates are real now too — see
  // rawRequisitions/requisitions and rawCandidates/candidates below.
  // Candidates have no create/update UI anywhere in the app, so they're
  // only ever fetched, never diffed/synced like the other modules.
  const [rawRequisitions, setRawRequisitions] = useState<api.RawJobRequisition[]>([])
  const [requisitionsLoaded, setRequisitionsLoaded] = useState(false)
  const [rawCandidates, setRawCandidates] = useState<Candidate[]>([])
  const [candidatesLoaded, setCandidatesLoaded] = useState(false)
  // Performance goals and reviews are real now too — see
  // rawGoals/goals and rawReviews/reviews below. Performance.tsx has no
  // create/edit UI for either, so like candidates these are fetch-only.
  const [rawGoals, setRawGoals] = useState<api.RawPerformanceGoal[]>([])
  const [goalsLoaded, setGoalsLoaded] = useState(false)
  const [rawReviews, setRawReviews] = useState<api.RawPerformanceReview[]>([])
  const [reviewsLoaded, setReviewsLoaded] = useState(false)
  // Onboarding is real now too — see rawOnboarding/onboarding below. id is a
  // client-supplied TEXT primary key (OnboardingHR.tsx generates it as
  // `ob-${Date.now()}`, same as job requisitions).
  const [rawOnboarding, setRawOnboarding] = useState<api.RawOnboardingCandidate[]>([])
  const [onboardingLoaded, setOnboardingLoaded] = useState(false)
  // Notifications are real now too — see rawNotifications/notifications
  // below. Nothing in the app creates one yet (no screen has a "new
  // notification" flow) — only mark-as-read exists — so this only ever
  // fetches and PATCHes, never POSTs.
  const [rawNotifications, setRawNotifications] = useState<api.RawNotification[]>([])
  const [notificationsLoaded, setNotificationsLoaded] = useState(false)

  const onEmployeesUpdate = (next: Employee[]) => { setEmployees(next) }

  // `leaves` (below, derived from rawLeaves) is what every screen actually
  // reads and writes via this same onLeaveUpdate prop they already had — no
  // screen needed to change. It diffs the new array against the current
  // one: rows with an id that didn't exist before are new applications
  // (POST), rows whose status/pendingWith changed are approve/reject
  // decisions (PATCH); everything else is left alone. The optimistic
  // setRawLeaves below makes the change visible immediately, then a re-fetch
  // once the server calls settle replaces temp ids/timestamps with the real
  // stored values (or reverts if a call failed).
  const onLeaveUpdate = async (next: LeaveRequest[]) => {
    const prevById = new Map(leaves.map(l => [l.id, l]))
    const created = next.filter(l => !prevById.has(l.id))
    const updated = next.filter(l => {
      const prev = prevById.get(l.id)
      return prev && (prev.status !== l.status || prev.pendingWith !== l.pendingWith || (prev.lopDecision ?? null) !== (l.lopDecision ?? null))
    })

    setRawLeaves(next.map(l => ({
      id: l.id,
      employeeId: l.employeeId,
      type: l.type,
      startDate: l.startDate,
      endDate: l.endDate,
      days: l.days,
      halfDay: l.halfDay,
      reason: l.reason,
      status: l.status,
      submittedByRole: l.submittedByRole,
      pendingWith: l.pendingWith,
      appliedOn: l.appliedOn,
      lopDecision: l.lopDecision,
    })))

    try {
      for (const l of created) {
        await api.createLeaveRequest({
          employeeId: l.employeeId,
          type: l.type,
          startDate: l.startDate,
          endDate: l.endDate,
          days: l.days,
          halfDay: !!l.halfDay,
          reason: l.reason,
          submittedByRole: l.submittedByRole,
          pendingWith: l.pendingWith,
        })
      }
      for (const l of updated) {
        const prev = prevById.get(l.id)
        const decisionChanged = !prev || prev.status !== l.status || prev.pendingWith !== l.pendingWith
        const patch: Parameters<typeof api.updateLeaveRequest>[1] = {}
        // Only stamp who/when when the approve/reject itself changed — setting an LOP
        // choice on an earlier rejection must not overwrite who rejected it.
        if (decisionChanged) {
          patch.status = l.status
          patch.pendingWith = l.pendingWith
          patch.decidedBy = currentEmployeeId || undefined
          patch.decidedAt = new Date().toISOString()
        }
        // Only sent when set, so this keeps working before sql/26 has been run.
        if (l.lopDecision) patch.lopDecision = l.lopDecision
        await api.updateLeaveRequest(l.id, patch)
      }
    } catch (err) {
      console.error('Failed to save a leave request change to the server', err)
      throw err
    } finally {
      try {
        setRawLeaves(await api.fetchLeaveRequests())
      } catch {
        // Offline/unreachable — stay on the optimistic state rather than
        // blanking the screen.
      }
    }
  }
  // Same generic diff-and-sync approach as onPayrollUpdate/onAttendanceUpdate.
  const onExpensesUpdate = async (next: ExpenseClaim[]) => {
    const prevById = new Map(expenses.map(e => [e.id, e]))
    const created = next.filter(e => !prevById.has(e.id))
    const updated = next.filter(e => {
      const prev = prevById.get(e.id)
      return prev && JSON.stringify(expenseFieldsOf(prev)) !== JSON.stringify(expenseFieldsOf(e))
    })

    setRawExpenses(next.map(e => ({ id: e.id, claimedOn: e.claimedOn, ...expenseFieldsOf(e) } as api.RawExpenseClaim)))

    try {
      for (const e of created) {
        await api.createExpenseClaim(expenseFieldsOf(e))
      }
      for (const e of updated) {
        await api.updateExpenseClaim(e.id, expenseFieldsOf(e))
      }
    } catch (err) {
      console.error('Failed to save an expense claim change to the server', err)
      throw err
    } finally {
      try {
        setRawExpenses(await api.fetchExpenseClaims())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // Used only by MyPortal's expense-sheet submission, which creates claims
  // (and uploads their receipt photos) directly against the API rather than
  // going through the onExpensesUpdate diff above — that diff can't upload a
  // receipt itself, since a receipt needs the real database id the server
  // assigns on create, not the temporary client-side id a new claim starts
  // with. MyPortal calls this afterward to pull the freshly created rows
  // (with their receiptFilename now set) into state.
  const refetchExpenses = async () => {
    try {
      setRawExpenses(await api.fetchExpenseClaims())
    } catch (err) {
      console.error('Failed to refresh expense claims from the server', err)
    }
  }
  // Same idea as onLeaveUpdate above, but generic over every persistable
  // field instead of hardcoding which ones count as "changed" — payroll
  // records get touched by more distinct actions (generate, manager
  // approve, HR process, finance sign-off) than leave requests do, so this
  // diffs the actual stored columns rather than special-casing each one.
  const onPayrollUpdate = async (next: PayrollRecord[]) => {
    const prevById = new Map(payroll.map(p => [p.id, p]))
    const created = next.filter(p => !prevById.has(p.id))
    const updated = next.filter(p => {
      const prev = prevById.get(p.id)
      return prev && JSON.stringify(payrollFieldsOf(prev)) !== JSON.stringify(payrollFieldsOf(p))
    })

    setRawPayroll(next.map(p => ({ id: p.id, ...payrollFieldsOf(p) } as api.RawPayrollRecord)))

    try {
      for (const p of created) {
        await api.createPayrollRecord(payrollFieldsOf(p))
      }
      for (const p of updated) {
        await api.updatePayrollRecord(p.id, payrollFieldsOf(p))
      }
    } catch (err) {
      console.error('Failed to save a payroll record change to the server', err)
      throw err
    } finally {
      try {
        setRawPayroll(await api.fetchPayrollRecords())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // HR deletes a payslip. Rejects on failure so the screen can say why.
  const onPayrollDelete = async (id: string) => {
    await api.deletePayrollRecord(id)
    setRawPayroll(await api.fetchPayrollRecords())
  }
  // Same generic diff-and-sync approach as onPayrollUpdate, EXCEPT this one
  // is async and re-throws its error instead of only console.error-ing it.
  // It used to swallow the error silently like onPayrollUpdate still does —
  // that meant a failed save (e.g. the self-service "Mark Attendance"
  // button) showed a false "Today's attendance saved." success message that
  // then silently reverted on the next refetch, with no way for the person
  // to know anything had gone wrong. Callers now await this and can show the
  // real error (see MyPortal.tsx/ManagerPortal.tsx's markMyAttendance).
  const onAttendanceUpdate = async (next: AttendanceRecord[]) => {
    const prevById = new Map(attendance.map(a => [a.id, a]))
    const created = next.filter(a => !prevById.has(a.id))
    const updated = next.filter(a => {
      const prev = prevById.get(a.id)
      return prev && JSON.stringify(attendanceFieldsOf(prev)) !== JSON.stringify(attendanceFieldsOf(a))
    })

    setRawAttendance(next.map(a => ({ id: a.id, ...attendanceFieldsOf(a) } as api.RawAttendanceRecord)))

    try {
      for (const a of created) {
        await api.createAttendanceRecord(attendanceFieldsOf(a))
      }
      for (const a of updated) {
        await api.updateAttendanceRecord(a.id, attendanceFieldsOf(a))
      }
    } catch (err) {
      console.error('Failed to save an attendance record change to the server', err)
      throw err
    } finally {
      try {
        setRawAttendance(await api.fetchAttendanceRecords())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // After the server-stamped Login / Logout / Work From Home buttons (see
  // components/ClockCard.tsx) — re-read attendance so every screen is current.
  const refreshAttendance = async () => {
    setRawAttendance(await api.fetchAttendanceRecords())
  }
  const refreshHolidays = async () => {
    setRawHolidays(await api.fetchHolidays())
  }
  // Timesheets don't follow the same "diff a whole array" shape as the
  // modules above — MyTimesheet.tsx saves exactly one day's entry at a time.
  // A real UNIQUE(employee_id, date) constraint backs this now (see the
  // migration), so this looks for an existing row for that employee+date in
  // what's already loaded and PATCHes it; otherwise it POSTs a new one.
  // Unlike every other module's update handler, this one deliberately does
  // NOT swallow its own error — it lets it propagate to MyTimesheet.tsx so a
  // failed save can show the person a real error instead of silently
  // flashing "Saved" while nothing was actually written (exactly what
  // happened before this fix: the table didn't exist in Supabase yet, the
  // insert failed, and the UI had no way to know).
  const onSaveTimesheetEntry = async (entry: Omit<TimesheetEntry, 'id' | 'loggedAt'>) => {
    const existing = timesheet.find(t => t.employeeId === entry.employeeId && t.date === entry.date)
    const loggedAt = new Date().toISOString()
    try {
      if (existing) {
        await api.updateTimesheetEntry(existing.id, { ...entry, loggedAt })
      } else {
        await api.createTimesheetEntry({ ...entry, loggedAt })
      }
    } finally {
      try {
        setRawTimesheet(await api.fetchTimesheetEntries())
      } catch {
        // Offline/unreachable — stay on whatever's already shown.
      }
    }
  }
  // Deletes one of the signed-in employee's own entries (the server checks
  // ownership itself — see server/src/routes/resources.js/selfDelete — so
  // this never trusts the frontend alone). Same propagate-the-error,
  // refetch-in-finally shape as onSaveTimesheetEntry above, for the same
  // reason: MyTimesheet.tsx needs to know if it actually failed.
  const onDeleteTimesheetEntry = async (id: string) => {
    try {
      await api.deleteTimesheetEntry(id)
    } finally {
      try {
        setRawTimesheet(await api.fetchTimesheetEntries())
      } catch {
        // Offline/unreachable — stay on whatever's already shown.
      }
    }
  }
  // Same generic diff-and-sync approach as onPayrollUpdate/onAttendanceUpdate
  // — comments are excluded from TICKET_FIELDS entirely (they're not a
  // column here, see api.ts/ticketFieldsOf), so adding a reply never runs
  // through this path; see addTicketComment below instead. updatedAt isn't
  // part of the equality check (it always differs) but IS sent on every
  // real update, mirroring how onLeaveUpdate always sets decidedAt itself.
  const onTicketsUpdate = async (next: EmployeeTicket[]) => {
    const prevById = new Map(tickets.map(t => [t.id, t]))
    const created = next.filter(t => !prevById.has(t.id))
    const updated = next.filter(t => {
      const prev = prevById.get(t.id)
      return prev && JSON.stringify(ticketFieldsOf(prev)) !== JSON.stringify(ticketFieldsOf(t))
    })

    setRawTickets(next.map(t => ({ id: t.id, raisedOn: t.raisedOn, updatedAt: t.updatedAt, ...ticketFieldsOf(t) } as api.RawEmployeeTicket)))

    try {
      for (const t of created) {
        await api.createTicket(ticketFieldsOf(t))
      }
      for (const t of updated) {
        await api.updateTicket(t.id, { ...ticketFieldsOf(t), updatedAt: new Date().toISOString() })
      }
    } catch (err) {
      console.error('Failed to save a ticket change to the server', err)
      throw err
    } finally {
      try {
        setRawTickets(await api.fetchTickets())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // Adding a reply never goes through onTicketsUpdate above — comments live
  // in their own table, not a column on the ticket — so this posts directly
  // and refetches just the comments.
  const addTicketComment = async (ticketId: string, text: string) => {
    try {
      await api.createTicketComment(ticketId, text)
    } catch (err) {
      console.error('Failed to save a ticket comment to the server', err)
      throw err
    } finally {
      try {
        setRawTicketComments(await api.fetchTicketComments())
      } catch {
        // Offline/unreachable — stay on whatever comments are already shown.
      }
    }
  }
  // Same generic diff-and-sync approach as onPayrollUpdate/onAttendanceUpdate
  // — clearanceChecklist is a real JSONB column (see exitFieldsOf/EXIT_FIELDS
  // above), so toggling one of its items is just another field change here,
  // not a separate table like ticket comments needed.
  const onExitsUpdate = async (next: ExitRecord[]) => {
    const prevById = new Map(exits.map(r => [r.id, r]))
    const created = next.filter(r => !prevById.has(r.id))
    const updated = next.filter(r => {
      const prev = prevById.get(r.id)
      return prev && JSON.stringify(exitFieldsOf(prev)) !== JSON.stringify(exitFieldsOf(r))
    })

    setRawExits(next.map(r => ({ id: r.id, ...exitFieldsOf(r) } as api.RawExitRecord)))

    const justCompleted = new Set(
      [...created, ...updated].filter(r => r.status === 'Completed').map(r => r.employeeId),
    )
    if (justCompleted.size > 0) {
      setEmployees(prev => prev.map(e => justCompleted.has(e.id) ? { ...e, status: 'inactive' as const } : e))
    }

    try {
      for (const r of created) {
        await api.createExitRecord(exitFieldsOf(r))
      }
      for (const r of updated) {
        await api.updateExitRecord(r.id, exitFieldsOf(r))
      }
    } catch (err) {
      console.error('Failed to save an exit record change to the server', err)
      throw err
    } finally {
      try {
        setRawExits(await api.fetchExitRecords())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // The signed-in employee resigns (Profile -> Resign). The server records the
  // dates and the 30-day notice period; HR then sees it in Exit Management.
  const onResign = async (reason: string) => {
    await api.submitResignation(reason)
    setRawExits(await api.fetchExitRecords())
  }
  // Same generic diff-and-sync approach as onExitsUpdate above.
  // job_requisitions.id is a client-supplied TEXT primary key (Recruitment.tsx
  // generates it as `req-${Date.now()}`), so unlike every other create()
  // call, this one has to send the id explicitly.
  const onRequisitionsUpdate = async (next: JobRequisition[]) => {
    const prevById = new Map(requisitions.map(r => [r.id, r]))
    const created = next.filter(r => !prevById.has(r.id))
    const updated = next.filter(r => {
      const prev = prevById.get(r.id)
      return prev && JSON.stringify(requisitionFieldsOf(prev)) !== JSON.stringify(requisitionFieldsOf(r))
    })

    setRawRequisitions(next.map(r => ({ id: r.id, ...requisitionFieldsOf(r) } as api.RawJobRequisition)))

    try {
      for (const r of created) {
        await api.createJobRequisition({ id: r.id, ...requisitionFieldsOf(r) })
      }
      for (const r of updated) {
        await api.updateJobRequisition(r.id, requisitionFieldsOf(r))
      }
    } catch (err) {
      console.error('Failed to save a job requisition change to the server', err)
      throw err
    } finally {
      try {
        setRawRequisitions(await api.fetchJobRequisitions())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // Deletes a job requisition outright — HR/management only, enforced
  // server-side via deleteRoles (see server/src/routes/resources.js), not
  // just hidden in the UI. Same propagate-the-error, refetch-in-finally
  // shape as onDeleteTimesheetEntry above, so Recruitment.tsx can surface a
  // real error (e.g. a 403) instead of silently doing nothing.
  const onDeleteRequisition = async (id: string) => {
    try {
      await api.deleteJobRequisition(id)
    } finally {
      try {
        setRawRequisitions(await api.fetchJobRequisitions())
      } catch {
        // Offline/unreachable — stay on whatever's already shown.
      }
    }
  }
  // Same generic diff-and-sync approach as onRequisitionsUpdate above —
  // onboarding_candidates.id is a client-supplied TEXT primary key,
  // so create() sends it explicitly. Every field OnboardingHR.tsx touches
  // (the coarse candidate fields AND the granular checklistDone/docItems
  // checkboxes) is a real column, so a single diff covers all of it.
  const onOnboardingUpdate = async (next: OnboardingCandidate[]) => {
    const prevById = new Map(onboarding.map(o => [o.id, o]))
    const created = next.filter(o => !prevById.has(o.id))
    const updated = next.filter(o => {
      const prev = prevById.get(o.id)
      return prev && JSON.stringify(onboardingFieldsOf(prev)) !== JSON.stringify(onboardingFieldsOf(o))
    })

    setRawOnboarding(next.map(o => ({ id: o.id, ...onboardingFieldsOf(o) } as api.RawOnboardingCandidate)))

    try {
      for (const o of created) {
        await api.createOnboardingCandidate({ id: o.id, ...onboardingFieldsOf(o) } as api.RawOnboardingCandidate)
      }
      for (const o of updated) {
        await api.updateOnboardingCandidate(o.id, onboardingFieldsOf(o))
      }
    } catch (err) {
      console.error('Failed to save an onboarding change to the server', err)
      throw err
    } finally {
      try {
        setRawOnboarding(await api.fetchOnboardingCandidates())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }
  // Same generic diff-and-sync approach as the other modules — in practice
  // only `read` ever changes (see Notifications.tsx's markRead/markAllRead),
  // and nothing ever adds a new id from this screen, but this stays
  // general-shaped like every other handler here rather than a one-off.
  const onNotificationsUpdate = async (next: Notification[]) => {
    const prevById = new Map(notifications.map(n => [n.id, n]))
    const created = next.filter(n => !prevById.has(n.id))
    const updated = next.filter(n => {
      const prev = prevById.get(n.id)
      return prev && JSON.stringify(notificationFieldsOf(prev)) !== JSON.stringify(notificationFieldsOf(n))
    })

    setRawNotifications(next.map(n => ({ id: n.id, createdAt: n.timestamp, ...notificationFieldsOf(n) } as api.RawNotification)))

    try {
      for (const n of updated) {
        await api.updateNotification(n.id, { read: n.read })
      }
      if (created.length > 0) {
        console.error('Notifications has no create endpoint wired up — new notification ids were ignored', created)
      }
    } catch (err) {
      console.error('Failed to save a notification change to the server', err)
      throw err
    } finally {
      try {
        setRawNotifications(await api.fetchNotifications())
      } catch {
        // Offline/unreachable — stay on the optimistic state.
      }
    }
  }

  const navigate = (s: string, p?: Record<string, string>) => { setScreen(s); setParams(p || {}) }

  // Applies a freshly-signed-in (or session-restored) employee into local
  // state — merging into `employees` rather than replacing it wholesale,
  // since the full directory fetch below might not have completed yet.
  const applySession = (session: Session) => {
    setRole(session.role)
    setCurrentEmployeeId(session.employee.id)
    setEmployees(prev => {
      const exists = prev.some(e => e.id === session.employee.id)
      return exists ? prev.map(e => e.id === session.employee.id ? session.employee : e) : [...prev, session.employee]
    })
  }

  const handleLogin = (session: Session) => {
    applySession(session)
    setScreen(DEFAULT_SCREEN[session.role])
  }

  const handleLogout = () => {
    api.clearToken()
    setRole(null)
    setCurrentEmployeeId(null)
    setEmployees([])
    setEmployeesLoaded(false)
    setRawLeaves([])
    setLeavesLoaded(false)
    setRawPayroll([])
    setPayrollLoaded(false)
    setRawAttendance([])
    setAttendanceLoaded(false)
    setRawHolidays([])
    setHolidaysLoaded(false)
    setRawTimesheet([])
    setTimesheetLoaded(false)
    setRawExpenses([])
    setExpensesLoaded(false)
    setRawTickets([])
    setTicketsLoaded(false)
    setRawTicketComments([])
    setTicketCommentsLoaded(false)
    setRawExits([])
    setExitsLoaded(false)
    setRawRequisitions([])
    setRequisitionsLoaded(false)
    setRawCandidates([])
    setCandidatesLoaded(false)
    setRawGoals([])
    setGoalsLoaded(false)
    setRawReviews([])
    setReviewsLoaded(false)
    setRawNotifications([])
    setNotificationsLoaded(false)
    setRawOnboarding([])
    setOnboardingLoaded(false)
    setScreen('hr-dashboard')
  }

  // On first load, try to restore a session from a previously-stored token
  // (see src/lib/api.ts) so a page reload doesn't drop the user back to the
  // sign-in screen.
  useEffect(() => {
    let cancelled = false
      ; (async () => {
        const session = await api.restoreSession()
        if (cancelled) return
        if (session) applySession(session)
        setCheckingSession(false)
      })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Once signed in, load the real employee directory from the backend —
  // runs once per session (not on every render), and re-runs if the user
  // logs out and a different person logs back in.
  useEffect(() => {
    if (!role || employeesLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const list = await api.fetchEmployees()
          if (!cancelled) setEmployees(list)
        } catch {
          // Leave whatever's already in state (at minimum, the signed-in
          // person from applySession) rather than blanking the screen.
        } finally {
          if (!cancelled) setEmployeesLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, employeesLoaded])

  // Same pattern, for leave requests (server/src/routes/resources.js's
  // generic CRUD router over leave_requests).
  useEffect(() => {
    if (!role || leavesLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchLeaveRequests()
          if (!cancelled) setRawLeaves(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setLeavesLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, leavesLoaded])

  // Same pattern, for payroll records.
  useEffect(() => {
    if (!role || payrollLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchPayrollRecords()
          if (!cancelled) setRawPayroll(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setPayrollLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, payrollLoaded])

  // Same pattern, for attendance records.
  useEffect(() => {
    if (!role || attendanceLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchAttendanceRecords()
          if (!cancelled) setRawAttendance(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setAttendanceLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, attendanceLoaded])

  // Same pattern, for the Annual Holiday List.
  useEffect(() => {
    if (!role || holidaysLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchHolidays()
          if (!cancelled) setRawHolidays(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setHolidaysLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, holidaysLoaded])

  // Same pattern, for timesheet entries.
  useEffect(() => {
    if (!role || timesheetLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchTimesheetEntries()
          if (!cancelled) setRawTimesheet(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setTimesheetLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, timesheetLoaded])

  // Same pattern, for expense claims.
  useEffect(() => {
    if (!role || expensesLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchExpenseClaims()
          if (!cancelled) setRawExpenses(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setExpensesLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, expensesLoaded])

  // Same pattern, for tickets.
  useEffect(() => {
    if (!role || ticketsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchTickets()
          if (!cancelled) setRawTickets(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setTicketsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, ticketsLoaded])

  // Same pattern, for ticket comments (a separate table — see api.ts).
  useEffect(() => {
    if (!role || ticketCommentsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchTicketComments()
          if (!cancelled) setRawTicketComments(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setTicketCommentsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, ticketCommentsLoaded])

  // Same pattern, for exit records.
  useEffect(() => {
    if (!role || exitsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchExitRecords()
          if (!cancelled) setRawExits(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setExitsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, exitsLoaded])

  // Same pattern, for job requisitions.
  useEffect(() => {
    if (!role || requisitionsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchJobRequisitions()
          if (!cancelled) setRawRequisitions(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setRequisitionsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, requisitionsLoaded])

  // Same pattern, for candidates (read-only — see rawCandidates above).
  useEffect(() => {
    if (!role || candidatesLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchCandidates()
          if (!cancelled) setRawCandidates(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setCandidatesLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, candidatesLoaded])

  // Same pattern, for performance goals.
  useEffect(() => {
    if (!role || goalsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchPerformanceGoals()
          if (!cancelled) setRawGoals(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setGoalsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, goalsLoaded])

  // Same pattern, for performance reviews.
  useEffect(() => {
    if (!role || reviewsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchPerformanceReviews()
          if (!cancelled) setRawReviews(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setReviewsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, reviewsLoaded])

  // Same pattern, for notifications.
  useEffect(() => {
    if (!role || notificationsLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchNotifications()
          if (!cancelled) setRawNotifications(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setNotificationsLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, notificationsLoaded])

  // Same pattern, for onboarding candidates.
  useEffect(() => {
    if (!role || onboardingLoaded) return
    let cancelled = false
      ; (async () => {
        try {
          const rows = await api.fetchOnboardingCandidates()
          if (!cancelled) setRawOnboarding(rows)
        } catch {
          // Leave whatever's already in state rather than blanking the screen.
        } finally {
          if (!cancelled) setOnboardingLoaded(true)
        }
      })()
    return () => { cancelled = true }
  }, [role, onboardingLoaded])

  if (checkingSession) return null

  if (!role) return <Login onLogin={handleLogin} />

  // The employee directory has each row's name/department, which the raw
  // leave_requests rows from the backend don't store (see api.ts) — filled
  // in here since this is the one place both are already loaded.
  const leaves: LeaveRequest[] = rawLeaves.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      department: emp?.department || '',
      startDate: toDateOnly(r.startDate),
      endDate: toDateOnly(r.endDate),
      appliedOn: toDateOnly(r.appliedOn),
      days: Number(r.days),
      halfDay: !!r.halfDay,
    }
  })

  // Same idea — payroll_records doesn't store the employee's name or
  // current job title either.
  const payroll: PayrollRecord[] = rawPayroll.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      role: emp?.role || 'agent',
      baseSalary: Number(r.baseSalary),
      incentives: Number(r.incentives),
      deductions: Number(r.deductions),
      netPay: Number(r.netPay),
      periodStart: r.periodStart ? toDateOnly(r.periodStart) : undefined,
      periodEnd: r.periodEnd ? toDateOnly(r.periodEnd) : undefined,
      reimbursements: r.reimbursements != null ? Number(r.reimbursements) : undefined,
      bonus: r.bonus != null ? Number(r.bonus) : undefined,
      otherDeductions: r.otherDeductions != null ? Number(r.otherDeductions) : undefined,
      // undefined (not '') when the server has no such column yet, so it is never sent back
      rejectionRemark: r.rejectionRemark ?? undefined,
    }
  })

  const holidays: Holiday[] = rawHolidays.map(h => ({ id: String(h.id), branch: h.branch, date: toDateOnly(h.date), name: h.name }))

  // Same idea — attendance_records doesn't store the employee's name either.
  const attendance: AttendanceRecord[] = rawAttendance.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      date: toDateOnly(r.date),
    }
  })
    // Newest date first everywhere. The server returns rows in the order they
    // were saved, and biometric catch-up syncs save older days late, which
    // made attendance history lists appear jumbled.
    .sort((a, b) => b.date.localeCompare(a.date))

  // Same idea — timesheet_entries doesn't need an employeeName join at all;
  // both MyTimesheet and TeamTimesheet already resolve the display name
  // themselves from the `employees` list they're given. Just the usual
  // id-to-string and date-column trimming.
  const timesheet: TimesheetEntry[] = rawTimesheet.map(r => ({
    ...r,
    id: String(r.id),
    date: toDateOnly(r.date),
    totalHours: Number(r.totalHours),
  }))

  // Same idea — expense_claims doesn't store the employee's name/department,
  // and has no column yet for the actual receipt image (see api.ts).
  const expenses: ExpenseClaim[] = rawExpenses.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      department: emp?.department || '',
      date: toDateOnly(r.date),
      claimedOn: toDateOnly(r.claimedOn),
      reimbursedOn: r.reimbursedOn ? toDateOnly(r.reimbursedOn) : undefined,
      amount: Number(r.amount),
      receipt: !!r.receiptFilename,
      receiptFileName: r.receiptFilename || undefined,
    }
  })

  // Same idea — tickets doesn't store employee_id's name/department, and its
  // comments come from a completely separate fetch (see rawTicketComments
  // above), grouped in here by ticketId rather than living in this array.
  const tickets: EmployeeTicket[] = rawTickets.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      department: emp?.department || '',
      raisedOn: toDateOnly(r.raisedOn),
      updatedAt: toDateOnly(r.updatedAt),
      comments: rawTicketComments
        .filter(c => String(c.ticketId) === String(r.id))
        .map(c => ({ by: c.byName, role: c.byRole, text: c.body, at: formatCommentAt(c.createdAt) })),
    }
  })

  // Employees whose exit is Completed are marked 'inactive' (by the
  // database trigger in server/sql/13_exit_completed_deactivate.sql) and
  // are hidden from directory/team/attendance lists. The full `employees`
  // list is still used where past records need the person's name.
  const activeEmployees = employees.filter(e => e.status !== 'inactive')

  // Same idea — exit_records doesn't store the employee's name/department/
  // role, so those are joined in from the employee directory here.
  const exits: ExitRecord[] = rawExits.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      role: emp?.role || 'agent',
      department: emp?.department || '',
      resignationDate: toDateOnly(r.resignationDate),
      lastWorkingDay: toDateOnly(r.lastWorkingDay),
      fnfAmount: r.fnfAmount != null ? Number(r.fnfAmount) : undefined,
      clearanceChecklist: r.clearanceChecklist || [],
    }
  })

  // candidates.id/resume_score come back as BIGINT/INTEGER — id needs the
  // usual String() coercion; resume_score is already a number. Dates are
  // trimmed the same way as every other TIMESTAMPTZ column above.
  const candidates: Candidate[] = rawCandidates.map(c => ({
    ...c,
    id: String(c.id),
    appliedOn: toDateOnly(c.appliedOn),
    interviewDate: c.interviewDate ? toDateOnly(c.interviewDate) : undefined,
  }))

  // job_requisitions doesn't store `applicants` at all — it's computed live
  // here from how many candidates point at each requisition, rather than
  // being a stored (and therefore staleness-prone) column. start_date/
  // target_close_date are DATE columns and posted_on is TIMESTAMPTZ — like
  // every other date column in this app, Postgres serializes those as full
  // ISO timestamps, so they're trimmed to YYYY-MM-DD the same way (the
  // screen displays these raw, so without this they'd show a full
  // timestamp instead of a clean date).
  const requisitions: JobRequisition[] = rawRequisitions.map(r => ({
    ...r,
    startDate: toDateOnly(r.startDate),
    targetCloseDate: toDateOnly(r.targetCloseDate),
    postedOn: r.postedOn ? toDateOnly(r.postedOn) : undefined,
    applicants: candidates.filter(c => c.requisitionId === r.id).length,
  }))

  // Same idea — performance_goals doesn't store the employee's name.
  const goals: PerformanceGoal[] = rawGoals.map(g => {
    const emp = employees.find(e => e.id === g.employeeId)
    return { ...g, id: String(g.id), employeeName: emp?.name || 'Unknown' }
  })

  // Same idea — performance_reviews doesn't store the employee's name/role/
  // department. self_rating/manager_rating/final_rating are NUMERIC columns
  // (already parsed to numbers by the global pg type parser — see db.js —
  // but coerced again here defensively, the same as fnfAmount above).
  const reviews: PerformanceReview[] = rawReviews.map(r => {
    const emp = employees.find(e => e.id === r.employeeId)
    return {
      ...r,
      id: String(r.id),
      employeeName: emp?.name || 'Unknown',
      role: emp?.role || 'agent',
      department: emp?.department || '',
      selfRating: r.selfRating != null ? Number(r.selfRating) : undefined,
      managerRating: r.managerRating != null ? Number(r.managerRating) : undefined,
      finalRating: r.finalRating != null ? Number(r.finalRating) : undefined,
    }
  })

  // Same idea — notifications.employee_id is a real per-employee scope now
  // (see api.ts), so this only ever surfaces the signed-in person's own
  // notifications, never anyone else's. created_at is spelled `timestamp`
  // on the frontend type and formatted the same friendly way as a ticket
  // comment's timestamp.
  const notifications: Notification[] = rawNotifications
    .filter(n => n.employeeId === currentEmployeeId)
    .map(n => ({ ...n, id: String(n.id), timestamp: formatCommentAt(n.createdAt) }))

  // Onboarding candidates need no join — every field OnboardingHR.tsx shows
  // (including checklistDone/docItems) is a real column now. joining_date is
  // a plain TEXT column (not DATE), specifically to avoid needing the
  // toDateOnly ISO-timestamp trimming every DATE/
  // TIMESTAMPTZ column in this app needs.
  const onboarding: OnboardingCandidate[] = rawOnboarding.map(o => ({
    ...o,
    checklistDone: o.checklistDone || [],
    docItems: o.docItems || {},
  }))

  const unreadCount = notifications.filter(n => !n.read).length
  const sharedLeaveProps = { leaves, onLeaveUpdate }
  const sharedExpenseProps = { expenses, onExpensesUpdate }
  const sharedTicketProps = { tickets, onTicketsUpdate, onAddTicketComment: addTicketComment }
  // role is set — handleLogin always sets an employeeId alongside it.
  const employeeId = currentEmployeeId || ''
  const currentEmployee = employees.find(e => e.id === employeeId)

  // See ALLOWED_SCREENS above — never render (or highlight/title) a screen
  // this role has no sidebar entry for, no matter how `screen` state got
  // set to it. Used both for the switch below and for what's handed to
  // Layout, so the sidebar highlight and page title never disagree with
  // what's actually on screen.
  const effectiveScreen = ALLOWED_SCREENS[role].has(screen) ? screen : DEFAULT_SCREEN[role]

  const renderScreen = () => {
    switch (effectiveScreen) {
      case 'my-portal':
        return (
          <MyPortal
            {...sharedLeaveProps} {...sharedExpenseProps} {...sharedTicketProps}
            onExpensesRefetch={refetchExpenses}
            employeeId={employeeId}
            employees={employees}
            attendance={attendance}
            onAttendanceRefresh={refreshAttendance}
          />
        )
      case 'manager-portal':
        return (
          <ManagerPortal
            {...sharedLeaveProps} {...sharedExpenseProps}
            employeeId={employeeId}
            employees={activeEmployees}
            attendance={attendance}
            onAttendanceRefresh={refreshAttendance}
          />
        )
      case 'mgmt-portal':
        return (
          <MgmtPortal
            {...sharedLeaveProps}
            employees={activeEmployees}
            payroll={payroll}
            tickets={tickets}
            exits={exits}
            attendance={attendance}
            onAttendanceRefresh={refreshAttendance}
            currentEmployee={currentEmployee}
            holidays={holidays}
          />
        )
      case 'finance-portal':
        return (
          <FinancePortal
            {...sharedExpenseProps}
            {...sharedLeaveProps}
            employees={employees}
            currentEmployee={currentEmployee}
            employeeId={employeeId}
            attendance={attendance}
            onAttendanceRefresh={refreshAttendance}
          />
        )
      case 'hr-dashboard':
        return (
          <HRDashboard
            navigate={navigate}
            employees={activeEmployees} leaves={leaves} payroll={payroll} attendance={attendance}
            tickets={tickets} expenses={expenses} exits={exits} onboarding={onboarding}
            currentEmployee={currentEmployee} onAttendanceRefresh={refreshAttendance}
          />
        )
      case 'recruitment':
        return <Recruitment requisitions={requisitions} onRequisitionsUpdate={onRequisitionsUpdate} onDeleteRequisition={onDeleteRequisition} candidates={candidates} currentEmployee={currentEmployee} employees={employees} />
      case 'performance':
        return <Performance goals={goals} reviews={reviews} />
      case 'directory':
        return <Directory employees={activeEmployees} currentEmployeeId={employeeId} onEmployeesUpdate={onEmployeesUpdate} canSeeSalary={role === 'hr' || role === 'management'} />
      case 'org-chart':
        return <OrgChart employees={activeEmployees} />
      case 'holidays':
        return <Holidays employees={activeEmployees} currentEmployee={currentEmployee} holidays={holidays} canEdit={role === 'hr' || role === 'management'} onHolidaysRefresh={refreshHolidays} />
      case 'attendance-hr':
        return <AttendanceHR employees={activeEmployees} attendance={attendance} leaves={leaves} holidays={holidays} currentEmployeeId={employeeId} onAttendanceUpdate={onAttendanceUpdate} onAttendanceRefresh={refreshAttendance} />
      case 'my-timesheet':
        return <MyTimesheet employeeId={employeeId} employees={employees} timesheet={timesheet} onSaveEntry={onSaveTimesheetEntry} onDeleteEntry={onDeleteTimesheetEntry} />
      case 'team-timesheet':
        return <TeamTimesheet employees={activeEmployees} timesheet={timesheet} />
      case 'leave':
        return <Leave role={role} employees={employees} {...sharedLeaveProps} />
      case 'payroll-hr':
        return <PayrollHR role={role} payroll={payroll} onPayrollUpdate={onPayrollUpdate} onPayrollDelete={onPayrollDelete} employees={employees} attendance={attendance} leaves={leaves} onLeaveUpdate={onLeaveUpdate} exits={exits} onExitsUpdate={onExitsUpdate} />
      case 'expense-approvals':
        return <ExpenseApprovals {...sharedExpenseProps} employees={employees} currentEmployee={currentEmployee} />
      case 'expense-hr':
        return <ExpenseHR {...sharedExpenseProps} onExpensesRefetch={refetchExpenses} employees={employees} currentEmployee={currentEmployee} />
      case 'onboarding-hr':
        return <OnboardingHR onboarding={onboarding} onOnboardingUpdate={onOnboardingUpdate} />
      case 'exit-management':
        return <ExitManagement exits={exits} onExitsUpdate={onExitsUpdate} employees={employees} />
      case 'tickets-hr':
        return <TicketsHR {...sharedTicketProps} currentEmployee={currentEmployee} />
      case 'notifications':
        return <Notifications notifications={notifications} onNotificationsUpdate={onNotificationsUpdate} />
      case 'settings':
        return <Settings />
      case 'profile':
        return <Profile employeeId={employeeId} employees={employees} onEmployeesUpdate={onEmployeesUpdate} payroll={payroll} attendance={attendance} leaves={leaves} exits={exits.filter(x => x.employeeId === employeeId)} onResign={onResign} />
      default:
        return <HRDashboard navigate={navigate} employees={activeEmployees} leaves={leaves} payroll={payroll} attendance={attendance} tickets={tickets} expenses={expenses} exits={exits} onboarding={onboarding} currentEmployee={currentEmployee} onAttendanceRefresh={refreshAttendance} holidays={holidays} />
    }
  }

  return (
    <Layout role={role} screen={effectiveScreen} onNavigate={navigate} onLogout={handleLogout} unreadCount={unreadCount} currentEmployee={currentEmployee}>
      {renderScreen()}
    </Layout>
  )
}
