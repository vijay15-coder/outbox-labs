import type { Draft } from '../shared/types.ts'

// Only the UUID and payload digest survive a refresh in this tab.
export async function submission(storage: Storage, owner: string, draft: Draft) {
  const bytes = new TextEncoder().encode(JSON.stringify([owner,draft]))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  const hash = Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2,'0')).join('')
  const slot = await prefix(owner) + hash
  const key = storage.getItem(slot) || crypto.randomUUID()
  storage.setItem(slot,key)
  return { key, confirm: () => storage.removeItem(slot) }
}

async function prefix(owner: string) {
  const bytes = new TextEncoder().encode(owner)
  const hash = await crypto.subtle.digest('SHA-256',bytes)
  return 'outbox.pending.' + Array.from(new Uint8Array(hash),v => v.toString(16).padStart(2,'0')).join('') + '.'
}

// Recover a committed receipt even when the original start has already passed.
export async function recoverReceipts(storage: Storage, owner: string,
  check: (key: string) => Promise<number>, signal: AbortSignal) {
  const scope = await prefix(owner)
  let accepted = 0
  for (let i=storage.length-1; i>=0; i--) {
    const slot = storage.key(i)
    if (!slot?.startsWith(scope)) continue
    const key = storage.getItem(slot)
    if (!key || signal.aborted) continue
    const count = await check(key)
    if (signal.aborted) return 0
    if (count > 0) {
      accepted += count
      storage.removeItem(slot)
    }
  }
  return accepted
}
