export const hour = 3_600_000
export const windowStart = (time: number) => Math.floor(time / hour) * hour

// Plan a batch in upload order. Other batches and outages are accounted for at admission.
export function plan(count: number, start: number, gap: number, cap: number) {
  const slots: number[] = []
  let next = start
  let window = windowStart(start)
  let used = 0
  while (slots.length < count) {
    if (next >= window + hour || used === cap) {
      next = Math.max(next, window + hour)
      window = windowStart(next)
      used = 0
    }
    slots.push(next)
    used++
    next += gap
  }
  return slots
}

export type Gate = { available: number; used: number; window: number; cap: number }
export function eligible(now: number, due: number, ...gates: Gate[]) {
  let next = Math.max(now, due)
  for (const gate of gates) {
    next = Math.max(next, gate.available)
    if (gate.used >= gate.cap) next = Math.max(next, gate.window + hour)
  }
  return next
}

export function failure(error: unknown, attempt: number) {
  const { responseCode, code, command, rejectedErrors } = (error ?? {}) as {
    responseCode?: number; code?: string; command?: string; rejectedErrors?: { responseCode?: number }[]
  }
  // A temporary or permanent reply is stronger evidence than the transport's
  // umbrella code (including EENVELOPE for a single rejected recipient).
  const reply = responseCode ?? (code==='EENVELOPE' && rejectedErrors?.length===1
    ? rejectedErrors[0]?.responseCode : undefined)
  if (reply && reply >= 400 && reply < 500) {
    return attempt < 3 ? 'retrying' : 'failed'
  }
  if ((reply && reply >= 500) || code === 'EAUTH' || code === 'EENVELOPE') {
    return 'failed'
  }
  if (command === 'CONN' || code === 'EDNS') {
    return attempt < 3 ? 'retrying' : 'failed'
  }
  return 'uncertain'
}
