import { createHash, randomUUID } from 'node:crypto'
import isEmail from 'validator/lib/isEmail.js'
import isUUID from 'validator/lib/isUUID.js'
import isISO8601 from 'validator/lib/isISO8601.js'
import { collect } from '../shared/leads.ts'
import type { Draft, Receipt } from '../shared/types.ts'
import { identities, maxHourly, minGap } from './config.ts'
import { transaction } from './db.ts'
import { plan, windowStart } from './domain.ts'
import { project } from './admission.ts'

export class InputError extends Error {
  status: number
  field?: string
  constructor(message: string, status = 422, field?: string) {
    super(message)
    this.field = field
    this.status = status
  }
}

export async function schedule(owner: string, key: string, data: Draft): Promise<Receipt> {
  if (typeof key !== 'string' || !isUUID(key, '4')) throw new InputError('A UUID v4 Idempotency-Key is required.',422,'Idempotency-Key')
  const sender = identities.find(s => s.id === data?.senderId)
  if (!sender) throw new InputError('Choose an authorized sender.',403,'senderId')
  const { recipients, subject, body, startAt, delaySeconds, hourlyLimit } = data
  if (!Array.isArray(recipients) || !recipients.length || recipients.length > 10000 ||
      recipients.some(r => typeof r !== 'string' || !r.trim() || r.length > 320 || /[\0\r\n]/.test(r))) {
    throw new InputError('Supply between 1 and 10,000 email addresses.',422,'recipients')
  }
  const leads = collect(recipients, isEmail)
  if (leads.invalid || !leads.recipients.length) throw new InputError('Check the recipient addresses.',422,'recipients')
  if (typeof subject !== 'string' || !subject.trim() || subject.length > 255 || /[\0\r\n]/.test(subject)) {
    throw new InputError('Enter a single-line subject up to 255 characters.',422,'subject')
  }
  if (typeof body !== 'string' || !body.trim() || body.length > 50000 || body.includes('\0')) {
    throw new InputError('Enter a message up to 50,000 characters without null bytes.',422,'body')
  }
  if (typeof startAt !== 'string' || !isISO8601(startAt, { strict: true }) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)$/.test(startAt) || !Number.isFinite(Date.parse(startAt))) {
    throw new InputError('Choose a date and time with a time zone.',422,'startAt')
  }
  if (typeof delaySeconds !== 'number') throw new InputError('Enter a numeric delay.',422,'delaySeconds')
  const gap = Math.round(delaySeconds * 1000)
  if (!Number.isFinite(gap) || delaySeconds !== gap / 1000 ||
      gap < minGap || gap > 86400000 ||
      !Number.isInteger(hourlyLimit) || hourlyLimit < 1 || hourlyLimit > maxHourly) {
    throw new InputError('Delay or hourly limit is outside the allowed range.',422,
      !Number.isInteger(hourlyLimit) || hourlyLimit < 1 || hourlyLimit > maxHourly ? 'hourlyLimit' : 'delaySeconds')
  }
  const start = Date.parse(startAt)
  const fingerprint = createHash('sha256').update(JSON.stringify([
    sender.id, leads.recipients, subject, body, start, gap, hourlyLimit
  ])).digest('hex')
  return transaction(async client => {
    const id = randomUUID()
    await client.query('INSERT INTO senders(id,address) VALUES($1,$2) ON CONFLICT(id) DO NOTHING',
      [sender.id, sender.address])
    const { rows: [stored] } = await client.query('SELECT * FROM senders WHERE id=$1 FOR NO KEY UPDATE', [sender.id])
    if (stored.address !== sender.address) throw new InputError('This sender ID belongs to a different Ethereal address. Choose a new ID.', 409)
    const created = await client.query(`INSERT INTO batches
      (id,owner_id,request_id,fingerprint,sender_id,subject,body,start_at,gap_ms,hourly_limit)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT(owner_id,request_id) DO NOTHING RETURNING id`,
      [id, owner, key, fingerprint, sender.id, subject, body, startAt, gap, hourlyLimit])
    if (!created.rowCount) {
      const { rows: [existing] } = await client.query(
        'SELECT id,fingerprint FROM batches WHERE owner_id=$1 AND request_id=$2', [owner, key])
      if (existing.fingerprint !== fingerprint) throw new InputError('This submission key was already used.', 409)
      return { batchId: existing.id, accepted: leads.recipients.length, delaySeconds, hourlyLimit }
    }
    const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS instant')
    if (start <= clock.instant.getTime()) throw new InputError('Choose a future start time.',422,'startAt')
    const dates = plan(leads.recipients.length, start, gap, hourlyLimit).map(t => new Date(t))
    await client.query(`INSERT INTO deliveries(batch_id, recipient, ordinal, requested_at, ready_at, next_at, status)
      SELECT $1, email, n, $2::timestamptz + (n-1) * $3::int * interval '1 millisecond',
        slot, slot, CASE WHEN slot > $2::timestamptz + (n-1) * $3::int * interval '1 millisecond'
        THEN 'deferred' ELSE 'scheduled' END
      FROM unnest($4::text[], $5::timestamptz[]) WITH ORDINALITY AS leads(email,slot,n)`,
      [id, startAt, gap, leads.recipients, dates])
    // A new competing batch can arrive after the sender has filled its window.
    if (stored.used >= maxHourly && stored.window_at.getTime() === windowStart(clock.instant.getTime())) {
      await project(client,stored,clock.instant.getTime())
    }
    await client.query("SELECT pg_notify('mail_pending', '')")
    return { batchId: id, accepted: leads.recipients.length, delaySeconds, hourlyLimit }
  })
}
