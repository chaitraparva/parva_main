import { useRef, useState } from 'react'
import type { Employee, JobTitle, PayrollRecord, AttendanceRecord, LeaveRequest, ExitRecord } from '../types'
import { Camera, IdCard, Mail, Phone, MapPin, Calendar, UserCog, Briefcase, Wallet, X, Download } from 'lucide-react'
import DocumentsPanel from '../components/DocumentsPanel'
import PayslipDocument from '../components/PayslipDocument'
import { computePayslip } from '../lib/payslip'
import { downloadPayslipsPdf } from '../lib/payslipPdf'
import * as api from '../lib/api'
import { daysBetween, fnfPeriodFor, lastWorkingDayFor } from '../lib/notice'

const navy = '#1C2B4A'
const gold = '#C9A96E'

const roleLabels: Record<JobTitle, string> = { admin: 'Super Admin', manager: 'Sales Manager', agent: 'CRM Agent', hr: 'HR Manager', finance: 'Finance Manager' }

function formatEmpId(id: string) {
  const n = id.split('-')[1]
  return n ? `EMP-${n.padStart(3, '0')}` : id.toUpperCase()
}

function splitName(name: string) {
  const parts = name.trim().split(/\s+/)
  return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') }
}

interface Props {
  employeeId: string
  employees: Employee[]
  onEmployeesUpdate: (list: Employee[]) => void
  payroll: PayrollRecord[]
  attendance: AttendanceRecord[]
  leaves: LeaveRequest[]
  exits: ExitRecord[]
  onResign: (reason: string) => Promise<void>
}

export default function Profile({ employeeId, employees, onEmployeesUpdate, payroll, attendance, leaves, exits, onResign }: Props) {
  const me = employees.find(e => e.id === employeeId)
  const { firstName: initFirst, lastName: initLast } = splitName(me?.name || '')
  const photoInputRef = useRef<HTMLInputElement>(null)

  const [firstName, setFirstName] = useState(initFirst)
  const [lastName, setLastName] = useState(initLast)
  const [phone, setPhone] = useState(me?.phone || '')
  const [location, setLocation] = useState(me?.location || '')
  const [photoUrl, setPhotoUrl] = useState<string | undefined>(me?.photoUrl)
  const [photoFile, setPhotoFile] = useState<File | null>(null)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [openPayslip, setOpenPayslip] = useState<PayrollRecord | null>(null)

  // Only payslips HR has sent (status 'disbursed' = sent), newest cycle first.
  const myPayslips = payroll
    .filter(p => p.employeeId === employeeId && p.status === 'disbursed')
    .sort((a, b) => (b.periodEnd || '').localeCompare(a.periodEnd || ''))
  const [downloadError, setDownloadError] = useState('')

  // ───────── Resign ─────────
  // A reason is required and a one-calendar-month notice period has to be served
  // (resign on the 8th -> last day the 8th of next month). The server sets the
  // real dates; the dates shown here are only a preview.
  const myExit = exits.find(x => x.employeeId === employeeId && x.status !== 'Completed')
  const [showResign, setShowResign] = useState(false)
  const [resignReason, setResignReason] = useState('')
  const [resignAgree, setResignAgree] = useState(false)
  const [resignBusy, setResignBusy] = useState(false)
  const [resignError, setResignError] = useState('')
  const niceDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
  const todayIso = new Date().toLocaleDateString('en-CA')
  const previewLastIso = lastWorkingDayFor(todayIso)
  const previewNoticeDays = daysBetween(todayIso, previewLastIso)
  const previewFnf = fnfPeriodFor(previewLastIso)
  async function submitResign() {
    if (resignReason.trim().length < 5) { setResignError('Please give a reason for resigning.'); return }
    if (!resignAgree) { setResignError('Please tick the box to confirm you will serve the notice period.'); return }
    setResignBusy(true)
    setResignError('')
    try {
      await onResign(resignReason.trim())
      setShowResign(false)
      setResignReason('')
      setResignAgree(false)
    } catch (err) {
      setResignError(err instanceof Error ? err.message : 'Could not submit your resignation. Please try again.')
    } finally {
      setResignBusy(false)
    }
  }
  function downloadPayslip(p: PayrollRecord) {
    if (!me) return
    setDownloadError('')
    try {
      downloadPayslipsPdf(`Payslip_${p.month.replace(/\s+/g, '_')}_${me.name.replace(/\s+/g, '_')}.pdf`, [computePayslip(me, p, attendance, leaves)])
    } catch {
      setDownloadError('Could not prepare that payslip. Please try again.')
    }
  }

  if (!me) {
    return (
      <div className="bg-card rounded-xl border border-border shadow-sm p-8 text-center">
        <p className="text-sm text-muted-foreground">Could not find your employee record.</p>
      </div>
    )
  }

  const manager = me.managerId ? employees.find(e => e.id === me.managerId) : undefined

  function handlePhotoPick(file: File | null | undefined) {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      setError('Please choose an image file for your photo.')
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      setPhotoUrl(reader.result as string)
      setPhotoFile(file)
      setError('')
    }
    reader.readAsDataURL(file)
  }

  const [saving, setSaving] = useState(false)
  const [removingPhoto, setRemovingPhoto] = useState(false)

  async function handleSave() {
    if (!firstName.trim() || !lastName.trim()) {
      setError('First name and last name are required.')
      return
    }
    if (!me) return
    const name = `${firstName.trim()} ${lastName.trim()}`.trim()
    setSaving(true)
    setError('')
    try {
      // If a new photo was picked, upload it to real Storage first and get
      // back a permanent public URL — only then is it included in the
      // profile update below. email is deliberately never sent — it's the
      // registered login identifier, set by HR and never editable by the
      // employee (the server rejects it too, this just keeps the request
      // honest).
      const uploadedPhotoUrl = photoFile ? await api.uploadProfilePhoto(photoFile) : undefined
      const updated = await api.updateMyProfile({
        name, phone: phone.trim(), location: location.trim(),
        ...(uploadedPhotoUrl ? { photoUrl: uploadedPhotoUrl } : {}),
      })
      // `updated` already carries the real stored photoUrl either way (new
      // or unchanged) — this is what every other screen that reads
      // employees.photoUrl (Org Chart, Directory, ...) will now see too,
      // once they fetch employees again, not just this browser tab.
      onEmployeesUpdate(employees.map(e => e.id === me.id ? updated : e))
      setPhotoUrl(updated.photoUrl)
      setPhotoFile(null)
      setSaved(true)
      setTimeout(() => setSaved(false), 2000)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save your changes. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  async function handleRemovePhoto() {
    if (!me) return
    setError('')
    if (photoFile) {
      // A new photo was picked but never saved yet — just discard that local
      // preview and fall back to whatever photo (if any) is actually saved.
      setPhotoFile(null)
      setPhotoUrl(me.photoUrl)
      return
    }
    if (!me.photoUrl) return
    setRemovingPhoto(true)
    try {
      const updated = await api.updateMyProfile({ photoUrl: '' })
      onEmployeesUpdate(employees.map(e => e.id === me.id ? updated : e))
      setPhotoUrl(updated.photoUrl)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove your photo. Please try again.')
    } finally {
      setRemovingPhoto(false)
    }
  }

  return (
    <div className="max-w-3xl space-y-5">
      <div>
        <h2 className="font-serif text-2xl font-semibold text-foreground">My Profile</h2>
        <p className="text-sm text-muted-foreground mt-0.5">Update your photo and personal details</p>
      </div>

      {/* Photo + name */}
      <div className="bg-card rounded-xl border border-border shadow-sm p-6">
        <div className="flex flex-col sm:flex-row items-center sm:items-start gap-6">
          <div className="relative shrink-0">
            {photoUrl ? (
              <img src={photoUrl} alt={`${firstName} ${lastName}`} className="w-24 h-24 rounded-2xl object-cover" />
            ) : (
              <div className="w-24 h-24 rounded-2xl flex items-center justify-center text-2xl font-semibold font-serif" style={{ backgroundColor: 'rgba(28,43,74,0.1)', color: navy }}>
                {(firstName[0] || '') + (lastName[0] || '')}
              </div>
            )}
            <input
              ref={photoInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => handlePhotoPick(e.target.files?.[0])}
            />
            <button
              onClick={() => photoInputRef.current?.click()}
              className="absolute -bottom-2 -right-2 w-9 h-9 rounded-full flex items-center justify-center shadow-md border-2 border-white transition-transform hover:scale-105"
              style={{ backgroundColor: gold, color: navy }}
              aria-label="Upload photo"
              title="Upload photo"
            >
              <Camera size={16} />
            </button>
            {photoUrl && (
              <button
                onClick={handleRemovePhoto}
                disabled={removingPhoto}
                className="absolute -top-2 -right-2 w-6 h-6 rounded-full flex items-center justify-center shadow-md border-2 border-white bg-white text-red-600 transition-transform hover:scale-105 hover:bg-red-50 disabled:opacity-60"
                aria-label={photoFile ? 'Cancel photo' : 'Remove photo'}
                title={photoFile ? 'Cancel photo' : 'Remove photo'}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="flex-1 w-full space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs text-muted-foreground mb-1">First Name</label>
                <input value={firstName} onChange={e => setFirstName(e.target.value)}
                  className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/30" />
              </div>
              <div>
                <label className="block text-xs text-muted-foreground mb-1">Last Name</label>
                <input value={lastName} onChange={e => setLastName(e.target.value)}
                  className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/30" />
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="inline-flex items-center gap-1.5 text-xs font-mono px-2.5 py-1 rounded-full bg-muted text-muted-foreground">
                <IdCard size={12} /> {formatEmpId(me.id)}
              </span>
              <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full" style={{ backgroundColor: 'rgba(201,169,110,0.15)', color: navy }}>
                <Briefcase size={12} /> {me.title || roleLabels[me.role]} · {me.team}
              </span>
              <span className="text-xs px-2.5 py-1 rounded-full font-medium bg-muted text-muted-foreground">
                {me.company}
              </span>
              <span className={`text-xs px-2.5 py-1 rounded-full font-medium ${me.status === 'active' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                {me.status === 'active' ? 'Active' : 'On Leave'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Contact details */}
      <div className="bg-card rounded-xl border border-border shadow-sm p-6 space-y-4">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Contact Details</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1"><Mail size={12} /> Email</label>
            <input type="email" value={me.email} readOnly disabled title="Your registered email can't be changed — contact HR if it needs to be updated."
              className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-muted text-muted-foreground cursor-not-allowed" />
            <p className="text-[11px] text-muted-foreground mt-1">This is what you sign in with — only HR can change it.</p>
          </div>
          <div>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1"><Phone size={12} /> Phone</label>
            <input type="tel" value={phone} onChange={e => setPhone(e.target.value)}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/30" />
          </div>
          <div className="sm:col-span-2">
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground mb-1"><MapPin size={12} /> Location</label>
            <input value={location} onChange={e => setLocation(e.target.value)}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-accent/30" />
          </div>
        </div>
      </div>

      {/* Employment details — HR-managed, read-only here */}
      <div className="bg-card rounded-xl border border-border shadow-sm p-6 space-y-4">
        <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest">Employment Details</h3>
        <p className="text-xs text-muted-foreground -mt-2">Managed by HR — contact HR to change these.</p>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {[
            { label: 'Department', value: me.department, icon: <Briefcase size={12} /> },
            { label: 'Join Date', value: me.joinDate, icon: <Calendar size={12} /> },
            ...(manager ? [{ label: 'Reporting Manager', value: manager.name, icon: <UserCog size={12} /> }] : []),
            { label: 'Employee ID', value: formatEmpId(me.id), icon: <IdCard size={12} /> },
          ].map(info => (
            <div key={info.label} className="p-3 rounded-lg bg-muted">
              <p className="flex items-center gap-1 text-xs text-muted-foreground">{info.icon} {info.label}</p>
              <p className="text-sm font-semibold text-foreground mt-1 truncate">{info.value}</p>
            </div>
          ))}
        </div>
      </div>

      {error && (
        <p className="text-sm font-medium" style={{ color: '#DC2626' }}>{error}</p>
      )}

      <button
        onClick={handleSave}
        disabled={saving}
        className="px-6 py-2.5 rounded-lg text-sm font-semibold transition-all disabled:opacity-70"
        style={{ backgroundColor: saved ? '#10B981' : navy, color: '#FAF8F5' }}
      >
        {saved ? '✓ Profile updated' : saving ? 'Saving…' : 'Save Changes'}
      </button>

      {/* My Documents — every employee, regardless of role, can upload their
          own ID proofs, certificates etc. here and download them any time. */}
      <DocumentsPanel
        employeeId={me.id}
        employeeName={me.name}
        viewerId={me.id}
        viewerName={me.name}
        employees={employees}
        title="My Documents"
        description="Upload your ID proofs, certificates and other documents here — only HR and you can see these."
      />

      {/* My Payslips — visible only to me, since this is my own profile */}
      <div className="bg-card rounded-xl border border-border shadow-sm p-6 space-y-4">
        <div>
          <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-widest flex items-center gap-1.5"><Wallet size={13} /> My Payslips</h3>
          <p className="text-xs text-muted-foreground mt-1">HR sends your payslip here every month. Only you and HR can see it.</p>
        </div>
        {downloadError && <p className="text-xs font-medium text-red-600">{downloadError}</p>}
        {myPayslips.length === 0 ? (
          <p className="text-sm text-muted-foreground">No payslips on file yet.</p>
        ) : (
          <div className="space-y-2">
            {myPayslips.map(p => (
              <div key={p.id} className="flex items-center gap-2">
                <button onClick={() => setOpenPayslip(p)}
                  className="flex-1 flex items-center justify-between p-3.5 rounded-lg border border-border hover:bg-muted/40 transition-colors text-left">
                  <div>
                    <p className="text-sm font-semibold text-foreground">{p.month}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">Tap to view</p>
                  </div>
                  <p className="text-sm font-bold" style={{ color: navy }}>₹{p.netPay.toLocaleString('en-IN')}</p>
                </button>
                <button onClick={() => downloadPayslip(p)}
                  className="flex items-center gap-1.5 px-3 py-3 rounded-lg border border-border text-xs font-semibold hover:bg-muted/40 transition-colors whitespace-nowrap"
                  style={{ color: navy }} title="Download PDF">
                  <Download size={14} /> PDF
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Resignation */}
      <div className="bg-card rounded-xl border border-border shadow-sm p-5">
        <h3 className="font-semibold text-base" style={{ color: navy }}>Resignation</h3>
        {myExit ? (
          <div className="mt-3 space-y-2 text-sm">
            <p className="font-semibold" style={{ color: '#B45309' }}>You have submitted your resignation. You are serving your notice period.</p>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs text-muted-foreground">
              <div><span className="font-medium text-foreground">{myExit.resignationDate}</span><br />Resigned on</div>
              <div><span className="font-medium text-foreground">{myExit.lastWorkingDay}</span><br />Last working day</div>
              <div><span className="font-medium text-foreground">{myExit.noticePeriodDays} days</span><br />Notice period</div>
              <div><span className="font-medium text-foreground">{myExit.status}</span><br />Status</div>
            </div>
            <p className="text-xs text-muted-foreground">Final settlement covers your salary from {niceDate(fnfPeriodFor(myExit.lastWorkingDay).periodStart)} to {niceDate(myExit.lastWorkingDay)}.</p>
            {myExit.reason && <p className="text-sm text-muted-foreground italic">"{myExit.reason}"</p>}
          </div>
        ) : (
          <div className="mt-2">
            <p className="text-sm text-muted-foreground">If you want to leave the company, you can resign here. You need to give a reason and serve a notice period of one calendar month.</p>
            <button onClick={() => { setResignError(''); setShowResign(true) }}
              className="mt-3 px-4 py-2 rounded-lg text-sm font-semibold border border-red-200 text-red-600 bg-red-50 hover:bg-red-100 transition-colors">
              Resign
            </button>
          </div>
        )}
      </div>

      {showResign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={() => !resignBusy && setShowResign(false)}>
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-5" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-2">
              <h4 className="font-serif text-base font-semibold text-foreground">Resign</h4>
              <button onClick={() => !resignBusy && setShowResign(false)}><X size={16} className="text-muted-foreground hover:text-foreground transition-colors" /></button>
            </div>
            <p className="text-xs text-muted-foreground mb-3">You must serve a notice period of one calendar month. If you resign today, your last working day will be <strong>{niceDate(previewLastIso)}</strong> ({previewNoticeDays} days). Your final settlement will cover your salary from {niceDate(previewFnf.periodStart)} to {niceDate(previewFnf.periodEnd)}.</p>
            <label className="block text-xs text-muted-foreground mb-1">Reason for resigning (required)</label>
            <textarea value={resignReason} onChange={e => setResignReason(e.target.value)} rows={4} maxLength={1000}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm bg-white focus:outline-none" placeholder="Please tell us why you are resigning" />
            <label className="flex items-start gap-2 mt-3 text-xs text-foreground">
              <input type="checkbox" checked={resignAgree} onChange={e => setResignAgree(e.target.checked)} className="mt-0.5" />
              <span>I understand that I must serve the notice period.</span>
            </label>
            {resignError && <p className="text-xs font-medium mt-2" style={{ color: '#DC2626' }}>{resignError}</p>}
            <div className="flex gap-2 mt-4">
              <button onClick={submitResign} disabled={resignBusy}
                className="flex-1 py-2.5 rounded-xl text-sm font-bold text-white disabled:opacity-60" style={{ backgroundColor: '#DC2626' }}>
                {resignBusy ? 'Submitting…' : 'Submit resignation'}
              </button>
              <button onClick={() => setShowResign(false)} disabled={resignBusy}
                className="px-4 py-2.5 rounded-xl text-sm font-semibold border border-border bg-white">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Real payslip document — matches the company's own Diago Finance
          Limited salary-slip format, computed live from attendance/leave
          data plus the salary structure HR set up on the Directory screen. */}
      {openPayslip && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 overflow-y-auto" onClick={() => setOpenPayslip(null)}>
          <div className="max-w-lg w-full my-8" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-2 px-1">
              <h4 className="font-serif text-base font-semibold text-white">Payslip — {openPayslip.month}</h4>
              <button onClick={() => setOpenPayslip(null)}><X size={18} className="text-white/80 hover:text-white transition-colors" /></button>
            </div>
            <PayslipDocument data={computePayslip(me, openPayslip, attendance, leaves)} />
          </div>
        </div>
      )}
    </div>
  )
}
