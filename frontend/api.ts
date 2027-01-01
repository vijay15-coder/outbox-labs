export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api/' + path, options)
  if (response.status === 401 && path !== 'me') location.replace('/')
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(data?.error || (response.status === 404 ? 'Email not found.' : 'Unable to reach Outbox. Try again.'))
  }
  return response.status === 204 ? undefined as T : response.json()
}

export function post<T>(path: string, data: unknown, key?: string) {
  return api<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) },
    body: JSON.stringify(data)
  })
}

export const formatTime = (value: string) => new Date(value).toLocaleString(undefined, {
  dateStyle: 'medium', timeStyle: 'long'
})
export const zone = Intl.DateTimeFormat().resolvedOptions().timeZone

export function localInput(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0,16)
}

// Enumerate both offsets around a local transition, including half-hour folds.
// Round-tripping rejects nonexistent wall times in the spring gap.
export function instants(input: string) {
  const wall = Date.parse(input + 'Z')
  if (!Number.isFinite(wall)) return []
  const offsets = new Set([-1,0,1].map(day => new Date(wall + day*86400000).getTimezoneOffset()))
  return [...offsets].map(offset => new Date(wall + offset*60000))
    .filter(date => localInput(date) === input).map(date => date.toISOString()).sort()
}
