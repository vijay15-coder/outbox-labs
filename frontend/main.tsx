import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { Dashboard } from './Dashboard.tsx'
import type { Account } from '../shared/types.ts'
import './style.css'

function Login({ configured }: { configured: boolean }) {
  const [notice, setNotice] = useState('')
  return <main className="grid min-h-screen place-items-center p-5 bg-white">
    <div className="login">
      <h1>Login</h1>
      <a
        href={configured ? '/api/auth/google' : '#'}
        className="google"
        onClick={e => {
          if (!configured) {
            e.preventDefault()
            setNotice('Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to .env and restart the API to enable Google login.')
          }
        }}
      >
        <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
          <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
          <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
          <path fill="#FBBC05" d="M10.53 28.59a14.5 14.5 0 0 1 0-9.18l-7.98-6.19a24.01 24.01 0 0 0 0 21.56l7.98-6.19z"/>
          <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
        </svg>
        Login with Google
      </a>
      <div className="flex items-center gap-3 my-5 text-xs text-neutral-400">
        <span className="h-px flex-1 bg-neutral-200" />
        <span>or sign up through email</span>
        <span className="h-px flex-1 bg-neutral-200" />
      </div>
      <form
        className="flex flex-col gap-3"
        onSubmit={e => {
          e.preventDefault()
          setNotice('Use Login with Google to sign in.')
        }}
      >
        <input
          type="email"
          placeholder="Email ID"
          aria-label="Email ID"
          className="h-[46px] w-full rounded-[10px] bg-[#f4f5f7] px-4 text-sm text-neutral-800 placeholder:text-neutral-500 outline-none focus:ring-2 focus:ring-emerald-600/30"
        />
        <input
          type="password"
          placeholder="Password"
          aria-label="Password"
          className="h-[46px] w-full rounded-[10px] bg-[#f4f5f7] px-4 text-sm text-neutral-800 placeholder:text-neutral-500 outline-none focus:ring-2 focus:ring-emerald-600/30"
        />
        <button
          type="submit"
          className="mt-2 flex items-center justify-center h-[46px] w-full rounded-[10px] bg-[#00A63E] text-sm font-medium text-white hover:bg-[#009236] transition-colors cursor-pointer"
        >
          Login
        </button>
      </form>
      {notice && <p role="status" className="mt-3 text-xs text-neutral-600">{notice}</p>}
      {location.search.includes('login=failed') &&
        <p role="alert" className="mt-3 text-xs text-red-600">Google sign-in was cancelled or failed. Please try again.</p>}
    </div>
  </main>
}
function App() {
  const [account, setAccount] = useState<Account | null>()
  const [configured, setConfigured] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    fetch('/api/me').then(async response => {
      if (response.status === 401) {
        setConfigured((await response.json()).googleConfigured === true)
        return setAccount(null)
      }
      if (!response.ok) throw new Error()
      setAccount(await response.json())
    }).catch(() => setError('Could not connect to the email service.'))
  }, [])
  if (error) return <main className="state">{error}<button onClick={() => location.reload()}>Retry</button></main>
  if (account === undefined) return <main className="state">Loading Outbox…</main>
  if (!account) return <Login configured={configured} />
  return <Dashboard account={account} />
}
createRoot(document.getElementById('root')!).render(<App />)
