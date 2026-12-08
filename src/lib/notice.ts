// Notice period and full-and-final (FnF) settlement dates.
//
// The notice period is ONE CALENDAR MONTH: resigning on 8 Dec means the last
// working day is 8 Jan; resigning on 31 Dec means 31 Jan; and when the next
// month is shorter the last day of that month is used (resigning on 31 Jan means
// 28 Feb). So the notice is 28, 29, 30 or 31 days depending on the months.
// server/src/routes/resources.js uses the same rule — keep them identical.

const pad = (n: number) => String(n).padStart(2, '0')

function daysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate()
}

/** Last working day for a resignation on `date` (YYYY-MM-DD): same day next month, clamped to month end. */
export function lastWorkingDayFor(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const m0 = m - 1 + 1 // next month, 0-indexed
  const year = y + Math.floor(m0 / 12)
  const month0 = m0 % 12
  const day = Math.min(d, daysInMonth(year, month0))
  return `${year}-${pad(month0 + 1)}-${pad(day)}`
}

/** Number of days between two YYYY-MM-DD dates. */
export function daysBetween(from: string, to: string): number {
  return Math.round((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000)
}

/**
 * The salary period covered by the full-and-final settlement: from the start of
 * the normal 21st-to-20th pay cycle that the last working day falls in, up to the
 * last working day. e.g. last day 31 Jan -> 21 Jan to 31 Jan; last day 10 Jan -> 21 Dec to 10 Jan.
 */
export function fnfPeriodFor(lastWorkingDay: string): { periodStart: string; periodEnd: string } {
  const [y, m, d] = lastWorkingDay.split('-').map(Number)
  let sy = y
  let sm = m // month (1-indexed) of the cycle's 21st
  if (d < 21) { sm = m - 1; if (sm === 0) { sm = 12; sy = y - 1 } }
  return { periodStart: `${sy}-${pad(sm)}-21`, periodEnd: lastWorkingDay }
}
