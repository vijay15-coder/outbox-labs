import { useEffect, useState } from 'react'
import { ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, Clock3, LogOut, RefreshCw, Search, Send, SlidersHorizontal, Star } from 'lucide-react'
import type { Account, Folder, Mail, MailPage, Status } from '../shared/types.ts'
import { api, formatTime, post } from './api.ts'
import { recoverReceipts } from './submission.ts'
import { Compose } from './Compose.tsx'

const labels: Record<Status,string> = {
  scheduled: 'Scheduled', deferred: 'Deferred', retrying: 'Retrying', sending: 'Sending',
  sent: 'Sent', failed: 'Failed', uncertain: 'Needs review'
}
function Badge({ mail }: { mail: Mail }) {
  return <span className={'badge ' + mail.status}>
    {!mail.finishedAt && <Clock3 size={13} />}{labels[mail.status]}
  </span>
}
function Detail({ mail, close }: { mail: Mail; close: () => void }) {
  return <main>
    <header className="top"><button onClick={close} aria-label="Back to list"><ArrowLeft /></button>
      <h1>{mail.subject}</h1></header>
    <article className="detail">
      <div className="flex flex-wrap items-center gap-3"><strong>{mail.sender}</strong><Badge mail={mail}/></div>
      <p>To: {mail.recipient}</p>
      <p>Requested: {formatTime(mail.requestedAt)}</p>
      <p>{mail.finishedAt ? 'Outcome' : 'Next eligible'}: {formatTime(mail.finishedAt || mail.nextAt)}</p>
      {mail.status === 'uncertain' && <p>Message-ID: &lt;{mail.id}@outbox.local&gt;</p>}
      {mail.detail && <p role="alert">{mail.detail}</p>}
      <div className="whitespace-pre-wrap mt-8">{mail.body}</div>
    </article>
  </main>
}

export function Dashboard({ account }: { account: Account }) {
  const [folder, setFolder] = useState<Folder>('scheduled')
  const [compose, setCompose] = useState(false)
  const [selected, setSelected] = useState<Mail>()
  const [menu, setMenu] = useState(false)
  const [showFilter, setShowFilter] = useState(false)
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const cursor = history.at(-1) || ''
  function resetPage() {
    setHistory([])
    setPage(undefined)
    setError('')
  }
  const [page, setPage] = useState<MailPage>()
  const [receiptError, setReceiptError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [version, setVersion] = useState(0)
  const refresh = () => setVersion(n => n+1)
  useEffect(() => {
    const control = new AbortController()
    const check = async (key: string) => (await api<{accepted:number}>('receipts/'+key,{signal:control.signal})).accepted
    async function recover() {
      const count = await recoverReceipts(sessionStorage,account.email,check,control.signal)
      if (count && !control.signal.aborted) {
        setNotice('Confirmed '+count+' previously submitted emails.')
        setVersion(v=>v+1)
      }
    }
    void recover().catch(() => {
      if (!control.signal.aborted) setReceiptError('Could not verify the previous submission. Check both folders before rescheduling.')
    })
    return () => control.abort()
  },[account.email])
  useEffect(() => {
    if (compose) return
    const control = new AbortController()
    const query = new URLSearchParams({ q, cursor, status })
    async function fetchPage() {
      try {
        if (selected) {
          const mail = await api<Mail>('emails/detail/' + selected.id, { signal: control.signal })
          if (!control.signal.aborted) setSelected(mail)
        } else {
          const data = await api<MailPage>('emails/' + folder + '?' + query, { signal: control.signal })
          if (control.signal.aborted) return
          if (cursor && !data.rows.length) return resetPage()
          setPage(data)
        }
        if (control.signal.aborted) return
        setError('')
      } catch (e) {
        if (!control.signal.aborted) setError((e as Error).message)
      }
    }
    let timer = setTimeout(load, q ? 250 : 0)
    function again() { if (!control.signal.aborted) timer = setTimeout(load,5000) }
    function load() { void fetchPage().finally(again) }
    return () => { clearTimeout(timer); control.abort() }
  }, [folder, q, cursor, status, version, compose, selected?.id])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 5000)
    return () => clearTimeout(timer)
  }, [notice])
  function open(tab: Folder) {
    setFolder(tab)
    setQ('')
    setStatus('')
    resetPage()
    setShowFilter(false)
    refresh()
  }
  async function star(mail: Mail) {
    try {
      await api('emails/' + mail.id + '/star', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starred: !mail.starred })
      })
      refresh()
    } catch (e) { setError((e as Error).message) }
  }
  if (compose) return <Compose account={account} back={() => setCompose(false)}
    done={n => {
      setCompose(false)
      open('scheduled')
      setNotice(n + (n === 1 ? ' email scheduled' : ' emails scheduled'))
    }} />
  if (selected) return <>
    {error && <div role="alert">{error} <button onClick={refresh}>Retry</button></div>}
    <Detail mail={selected} close={() => setSelected(undefined)} />
  </>
  const filters = folder === 'scheduled' ? ['scheduled','deferred','retrying','sending'] : ['sent','failed','uncertain']
  return <div className="shell">
    <aside>
      <div className="logo" aria-label="Outbox">ONB</div>
      <div className="relative">
        <button className="profile" onClick={() => setMenu(!menu)} aria-expanded={menu}>
          {account.picture ? <img src={account.picture} alt="" referrerPolicy="no-referrer"/> : <b>{account.name[0]}</b>}
          <span className="min-w-0 text-left">
            <strong className="block truncate">{account.name}</strong>
            <small className="block truncate">{account.email}</small>
          </span><ChevronDown className="ml-auto shrink-0" size={15}/>
        </button>
        {menu && <div className="popup logout"><button onClick={async () => {
          try { await post('auth/logout', {}); location.replace('/') }
          catch (e) { setError((e as Error).message) }
        }}><LogOut/>Logout</button></div>}
      </div>
      <button className="outlineButton compose" aria-label="Compose New Email" onClick={() => setCompose(true)}>Compose</button>
      <nav>
        <small>CORE</small>
        {(['scheduled','sent'] as const).map(tab =>
          <button key={tab} aria-current={folder === tab ? 'page' : undefined} onClick={() => open(tab)}>
            {tab === 'scheduled' ? <Clock3/> : <Send/>}
            {tab === 'scheduled' ? 'Scheduled' : 'Sent'}
            <span className="ml-auto">{page?.counts[tab] ?? '–'}</span>
          </button>)}
      </nav>
    </aside>
    <main className="min-w-0 flex-1">
      <header className="tools">
        <label className="search"><Search/><input type="search" placeholder="Search" aria-label="Search emails"
          value={q} onChange={e => { setQ(e.target.value); resetPage() }}/></label>
        <button aria-label="Filter messages" aria-expanded={showFilter} onClick={() => setShowFilter(!showFilter)}><SlidersHorizontal/></button>
        <button aria-label="Refresh" onClick={refresh}><RefreshCw/></button>
      </header>
      {(showFilter || status) && <label className="filter">Filter by
        <select value={status} onChange={e => { setStatus(e.target.value); resetPage() }}>
          <option value="">All messages</option><option value="starred">Starred</option>
          {filters.map(s => <option value={s} key={s}>{labels[s as Status]}</option>)}
        </select></label>}
      {receiptError && <div role="alert">{receiptError} <button onClick={() => location.reload()}>Retry</button></div>}
      {notice && <div role="status" className="notice">{notice}</div>}
      {error && <div role="alert">{error} <button onClick={refresh}>Retry</button></div>}
      {!error && !page && <div className="state">Loading emails…</div>}
      {!error && page && !page.rows.length && <div className="state">
        {q || status ? 'No matching emails' : folder === 'scheduled' ? 'No scheduled emails' : 'No sent emails yet'}
      </div>}
      {page?.rows.map(mail => <div key={mail.id} className="row">
        <button className="mail" onClick={() => setSelected(mail)}>
          <span className="truncate" title={mail.recipient}>To: {mail.recipient}</span>
          <Badge mail={mail}/>
          <span className="truncate"><strong>{mail.subject}</strong>
            <span className="preview"> – {mail.body}</span></span>
          <time>{formatTime(mail.finishedAt || mail.nextAt)}</time>
        </button>
        <button aria-label="Star message" aria-pressed={mail.starred} onClick={() => star(mail)}>
          <Star fill={mail.starred ? '#ffbe43' : 'none'}/>
        </button>
      </div>)}
      {page && (cursor || page.nextCursor) && <footer className="flex items-center justify-end gap-4 p-4">
        Page {history.length+1} · {page.total} matching
        <button aria-label="Previous page" disabled={!cursor} onClick={() => {setPage(undefined); setHistory(history.slice(0,-1))}}><ChevronLeft/></button>
        <button aria-label="Next page" disabled={!page.nextCursor} onClick={() => {if (page.nextCursor) {setPage(undefined);setHistory([...history,page.nextCursor])}}}><ChevronRight/></button>
      </footer>}
    </main>
  </div>
}
