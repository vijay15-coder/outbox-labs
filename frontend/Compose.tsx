import { useMemo, useRef, useState } from 'react'
import { ArrowLeft, Clock3, Upload, X } from 'lucide-react'
import { replacement, skipped } from './import.ts'
import { submission } from './submission.ts'
import isEmail from 'validator/lib/isEmail.js'
import { collect } from '../shared/leads.ts'
import type { Account, Draft, Receipt } from '../shared/types.ts'
import { formatTime, instants, localInput, post, zone } from './api.ts'

function DatePicker({ value, save, cancel }: {
  value: string; save: (value: string) => void; cancel: () => void
}) {
  const [date, setDate] = useState(value ? localInput(new Date(value)) : '')
  const [choice, choose] = useState(value)
  const options = instants(date)
  const instant = options.length === 1 ? options[0] : options.find(t => t === choice)
  function change(input: string) {
    setDate(input)
    choose('')
  }
  function tomorrow(hour?: number) {
    // Advance the calendar date independently so a DST gap is not silently
    // normalized to an hour the user did not choose.
    const today = localInput(new Date())
    const next = new Date(today+'Z')
    next.setUTCDate(next.getUTCDate()+1)
    if (hour !== undefined) next.setUTCHours(hour,0)
    change(next.toISOString().slice(0,16))
  }
  return <div className="popup calendar" role="dialog" aria-label="Send Later" onKeyDown={e => {
    if (e.key === 'Escape') cancel()
  }}>
    <strong>Send Later</strong>
    <label>Pick date &amp; time<input type="datetime-local" autoFocus value={date}
      min={localInput(new Date())} onChange={e => change(e.target.value)}/></label>
    <small>{zone}</small>
    {date && !options.length && <p role="alert">This time does not exist in your zone.</p>}
    {options.length > 1 && <label>This time occurs twice. Choose an offset
      <select value={choice} onChange={e => choose(e.target.value)}>
        <option value="">Select a time</option>
        {options.map(t => <option key={t} value={t}>{formatTime(t)} ({t.slice(11,16)} UTC)</option>)}
      </select></label>}
    <button type="button" onClick={() => tomorrow()}>Tomorrow</button>
    {[10,11,15].map(hour => <button type="button" key={hour} onClick={() => tomorrow(hour)}>
      Tomorrow, {hour % 12}:00 {hour < 12 ? 'AM' : 'PM'}
    </button>)}
    <div className="flex justify-end gap-4 mt-4">
      <button type="button" onClick={cancel}>Cancel</button>
      <button type="button" className="outlineButton" disabled={!instant || Date.parse(instant) <= Date.now()}
        onClick={() => instant && save(instant)}>Done</button>
    </div>
  </div>
}

export function Compose({ account, back, done }: { account: Account; back: () => void; done: (count: number) => void }) {
  const [senderId, setSender] = useState(account.senders[0]?.id || '')
  const [manual, setManual] = useState('')
  const [uploaded, setUploaded] = useState<string[]>([])
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [delay, setDelay] = useState(String(account.minDelay))
  const [limit, setLimit] = useState(String(account.maxHourly))
  const [start, setStart] = useState('')
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [uploadError, setUploadError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const submitting = useRef(false)
  function closePicker() {
    setPicking(false)
    trigger.current?.focus()
  }
  const omissions = useMemo(() => skipped(uploaded), [uploaded])
  const leads = useMemo(() => collect([...uploaded, ...manual.split(/[,;\s]+/)], isEmail), [uploaded,manual])
  const count = leads.recipients.length
  async function upload(file: File) {
    setBusy(true)
    setError('')
    setUploaded([])
    setExpanded(false)
    const result = await replacement(file)
    setUploaded(result.rows)
    setUploadError(result.error)
    setBusy(false)
  }
  async function submit() {
    if (busy || submitting.current || uploadError) return
    setError('')
    if (!count || count > 10000) return setError('Add 1 to 10,000 valid recipients.')
    if (manual.split(/[,;\s]+/).some(v => v && !isEmail(v))) return setError('Correct the typed addresses first.')
    if (!start) return setPicking(true)
    const draft: Draft = { senderId, subject, body, recipients: leads.recipients,
      startAt: start, delaySeconds: Number(delay), hourlyLimit: Number(limit) }
    submitting.current = true
    setBusy(true)
    try {
      const pending = await submission(sessionStorage,account.email,draft)
      const receipt = await post<Receipt>('emails/schedule', draft, pending.key)
      pending.confirm()
      done(receipt.accepted)
    } catch (e) { setError((e as Error).message) }
    finally { submitting.current = false; setBusy(false) }
  }
  return <main className="editor">
    <header className="top">
      <button disabled={busy} onClick={back} aria-label="Back"><ArrowLeft/></button>
      <h1>Compose New Email</h1>
      <div className="ml-auto flex items-center gap-3">
        <button ref={trigger} disabled={busy} aria-label="Send Later" aria-expanded={picking} onClick={() => setPicking(!picking)}><Clock3/></button>
        <button disabled={busy || picking || !senderId || !!uploadError} className="outlineButton" onClick={() => {
          if (!start) setPicking(true)
          else (document.getElementById('compose') as HTMLFormElement).requestSubmit()
        }}>{busy ? 'Working…' : start ? 'Schedule' : 'Send Later'}</button>
      </div>
      {picking && <DatePicker value={start} save={value => { setStart(value); closePicker() }} cancel={closePicker}/>}
    </header>
    <form id="compose" onSubmit={e => { e.preventDefault(); void submit() }}>
      {!account.senders.length && <p role="alert">No Ethereal senders configured.</p>}
      <label className="line">From<select required value={senderId} onChange={e => setSender(e.target.value)}>
        {account.senders.map(s => <option key={s.id} value={s.id}>{s.address}</option>)}
      </select></label>
      <div className="line"><label htmlFor="to">To</label>
        <div className="leads">
          {leads.recipients.slice(0, expanded ? 10000 : 3).map(r => <span key={r}>{r}</span>)}
          {count > 3 && <button type="button" onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : '+'+(count-3)}</button>}
          <input id="to" value={manual} onChange={e => setManual(e.target.value)} placeholder={count ? 'Add email' : 'recipient@example.com'} />
        </div>
        <label className="upload"><Upload/>Upload List<input type="file" className="sr-only" accept=".csv,.txt"
          disabled={busy} onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ''
            if (file) void upload(file)
          }}/></label>
      </div>
      {uploadError && <p role="alert">{uploadError} Previous list cleared. <button type="button"
        onClick={() => setUploadError('')}>Continue without file</button></p>}
      {(uploaded.length > 0 || manual) && <div className="report" role="status">
        {count} valid · {leads.invalid} invalid · {leads.duplicates} duplicates
        {uploaded.length > 0 && <button type="button" onClick={() => setUploaded([])} disabled={busy}><X/>Remove list</button>}
      </div>}
      {uploaded.length > 0 && (omissions.length > 0) &&
        <details><summary>Review skipped entries</summary><div className="max-h-32 overflow-auto">
          {omissions.map(note => <p key={note}>{note}</p>)}
        </div></details>}
      <label className="line">Subject<input required maxLength={255} placeholder="Subject" value={subject}
        onChange={e => setSubject(e.target.value)}/></label>
      <div className="settings">
        <label>Delay between emails (sec)<input type="number" min={account.minDelay} max={86400} step="0.001"
          required value={delay} onChange={e => setDelay(e.target.value)}/></label>
        <label>Hourly Limit<input type="number" min={1} max={account.maxHourly} required
          value={limit} onChange={e => setLimit(e.target.value)}/></label>
        <button type="button" onClick={() => setPicking(true)}><Clock3/>{start ? formatTime(start)+' · '+zone : 'Choose start time'}</button>
      </div>
      {error && <p role="alert">{error}</p>}
      <textarea disabled={busy} required maxLength={50000} aria-label="Message body" placeholder="Type Your Reply…"
        value={body} onChange={e => setBody(e.target.value)}/>
    </form>
  </main>
}
