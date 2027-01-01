import type { PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import { transaction } from './db.ts'
import { eligible, hour, windowStart } from './domain.ts'
import { minGap, maxHourly } from './config.ts'

export type Envelope = {
  id: string; sender: string; address: string; recipient: string
  subject: string; body: string; attempt: number
}
type Usage = { available_at: Date; window_at: Date; used: number }
type Sender = Usage & { id: string; address: string }
type Head = Usage & {
  id: string; ready_at: Date; batch_id: string; hourly_limit: number; gap_ms: number
}
type Reservation = { id: string; sender: string; token: string }

function gate(row: Usage, cap: number) {
  return { available: row.available_at.getTime(), window: row.window_at.getTime(), used: row.used, cap }
}

// Only one head per identity needs a BullMQ wakeup. A retry's ready_at
// includes its backoff. Projected times never determine tie breaking.
export const heads = `SELECT s.id AS sender, head.id, head.next_at, head.published_at
  FROM senders s CROSS JOIN LATERAL (
    SELECT d.id,greatest(d.ready_at,b.available_at,s.available_at,
      CASE WHEN s.used>=${maxHourly} THEN s.window_at+interval '1 hour' END,
      CASE WHEN b.used>=b.hourly_limit THEN b.window_at+interval '1 hour' END) AS next_at,
      d.published_at FROM batches b CROSS JOIN LATERAL (
      SELECT id,next_at,published_at,ready_at,ordinal FROM deliveries
      WHERE batch_id=b.id AND status IN ('scheduled','deferred','retrying')
      ORDER BY ready_at,ordinal LIMIT 1
    ) d WHERE b.sender_id=s.id
    ORDER BY greatest(statement_timestamp(),s.available_at,
      CASE WHEN s.used>=${maxHourly} THEN s.window_at+interval '1 hour' END,
      d.ready_at,b.available_at,
      CASE WHEN b.used>=b.hourly_limit THEN b.window_at+interval '1 hour' END),
      d.ready_at,b.created_at,b.id,d.ordinal LIMIT 1
  ) head`

// Project the remaining backlog only at a quota boundary. Merge the batch
// heads again at each slot so a long batch gap leaves room for another batch.
export async function project(client: PoolClient, sender: Sender, now: number) {
  const { rows } = await client.query<Head>(`SELECT d.id,d.batch_id,d.ready_at,
    b.available_at,b.window_at,b.used,b.hourly_limit,b.gap_ms
    FROM batches b JOIN deliveries d ON d.batch_id=b.id WHERE b.sender_id=$1
    AND d.status IN ('scheduled','deferred','retrying')
    ORDER BY d.ready_at,b.created_at,b.id,d.ordinal`, [sender.id])
  const groups = new Map<string, { items: Head[]; index: number; usage: ReturnType<typeof gate> }>()
  for (const row of rows) {
    if (!groups.has(row.batch_id)) groups.set(row.batch_id, { items: [], index: 0, usage: gate(row,row.hourly_limit) })
    groups.get(row.batch_id)!.items.push(row)
  }
  const shared = gate(sender, maxHourly)
  const ids: string[] = []
  const times: Date[] = []
  while (groups.size) {
    let first: ReturnType<typeof groups.get>
    let due = Infinity
    const floor = eligible(now,now,shared)
    for (const group of groups.values()) {
      const row = group.items[group.index]
      const at = eligible(floor, row.ready_at.getTime(), group.usage)
      if (at < due || (at === due && first && row.ready_at < first.items[first.index].ready_at)) {
        first = group
        due = at
      }
    }
    const group = first!
    const row = group.items[group.index++]
    const slot = due
    ids.push(row.id)
    times.push(new Date(slot))
    for (const [usage, gap] of [[shared,minGap],[group.usage,row.gap_ms]] as const) {
      if (usage.window !== windowStart(slot)) usage.used = 0
      usage.window = windowStart(slot)
      usage.used++
      usage.available = slot + gap
    }
    if (group.index === group.items.length) groups.delete(row.batch_id)
  }
  await client.query(`UPDATE deliveries d SET next_at=p.slot,
      status=CASE WHEN status='retrying' THEN status ELSE 'deferred' END
    FROM unnest($1::uuid[],$2::timestamptz[]) p(id,slot)
    WHERE d.id=p.id AND (d.next_at IS DISTINCT FROM p.slot OR d.status='scheduled')`, [ids,times])
}

async function lockSender(client: PoolClient, id: string): Promise<Sender | undefined> {
  const { rows } = await client.query(`SELECT s.* FROM senders s JOIN batches b ON b.sender_id=s.id
    JOIN deliveries d ON d.batch_id=b.id WHERE d.id=$1 FOR UPDATE OF s`, [id])
  return rows[0]
}

async function inspect(client: PoolClient, id: string, sender: Sender) {
  const { rows: [item] } = await client.query(`SELECT d.next_at,d.ready_at,d.claim_id,d.claim_until,b.*
    FROM deliveries d JOIN batches b ON b.id=d.batch_id WHERE d.id=$1
    AND d.status IN ('scheduled','deferred','retrying') FOR UPDATE OF d,b`, [id])
  if (!item) return
  const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS instant')
  const now = clock.instant.getTime()
  const next = eligible(now, item.ready_at.getTime(), gate(sender,maxHourly), gate(item,item.hourly_limit))
  const { rows: [busy] } = await client.query(`SELECT d.id FROM deliveries d JOIN batches b ON b.id=d.batch_id
    WHERE b.sender_id=$1 AND (d.status='sending' OR (d.claim_id IS NOT NULL AND d.claim_until>now()))
    LIMIT 1`, [sender.id])
  return { item, now, next, busy }
}

export async function reserve(id: string): Promise<Reservation | number | undefined> {
  return transaction(async client => {
    const sender = await lockSender(client,id)
    if (!sender) return
    const state = await inspect(client,id,sender)
    if (!state) return
    const { item, now, next, busy } = state
    if (busy) return now + Math.max(100,Math.min(minGap,5000))
    const { rows: [head] } = await client.query(heads + ' WHERE s.id=$1', [sender.id])
    if (next > now || head.id !== id) {
      if (next >= windowStart(now) + hour && item.next_at < next) await project(client,sender,now)
      else if (next > now && item.next_at < next) await client.query(`UPDATE deliveries SET next_at=$2,
        status=CASE WHEN status='retrying' THEN status ELSE 'deferred' END WHERE id=$1`, [id,new Date(next)])
      if (head.id !== id) return
      return next
    }
    const token = randomUUID()
    await client.query(`UPDATE deliveries SET claim_id=$2,claim_until=clock_timestamp()+interval '30 seconds'
      WHERE id=$1`, [id,token])
    return { id, sender: sender.id, token }
  })
}

// Charge admission only after fencing a still-live reservation. A crash before
// this commit is reclaimable. From this commit on, SMTP might have run.
export type Preflight = (sender: string, address: string) => boolean

export async function beginSubmission(claim: Reservation, ready?: Preflight): Promise<Envelope | undefined> {
  return transaction(async client => {
    const sender = await lockSender(client,claim.id)
    if (!sender || sender.id !== claim.sender) return
    const { rows: [item] } = await client.query(`SELECT d.recipient,d.attempts,d.batch_id,b.*,
      clock_timestamp() AS instant FROM deliveries d JOIN batches b ON b.id=d.batch_id
      WHERE d.id=$1 AND d.claim_id=$2 AND d.claim_until>clock_timestamp()
      AND d.status IN ('scheduled','deferred','retrying') FOR UPDATE OF d,b`, [claim.id,claim.token])
    if (!item) return
    const now = item.instant.getTime()
    // A late reply may extend the cooldown between these two commits.
    if (eligible(now,now,gate(sender,maxHourly),gate(item,item.hourly_limit)) > now) {
      await client.query('UPDATE deliveries SET claim_id=NULL,claim_until=NULL,published_at=NULL WHERE id=$1', [claim.id])
      return
    }
    if (ready && !ready(sender.id,sender.address)) {
      await client.query(`UPDATE deliveries SET status='failed',finished_at=clock_timestamp(),
        detail='Sender configuration changed before submission.',claim_id=NULL,claim_until=NULL WHERE id=$1`,[claim.id])
      return
    }
    const window = new Date(windowStart(now))
    for (const [table, key, gap] of [['senders', sender.id, minGap], ['batches', item.batch_id, item.gap_ms]] as const) {
      await client.query(`UPDATE ${table} SET used=CASE WHEN window_at=$2 THEN used+1 ELSE 1 END,
        window_at=$2, available_at=$3 WHERE id=$1`, [key, window, new Date(now + gap)])
    }
    await client.query(`UPDATE deliveries SET status='sending', attempts=attempts+1,
      started_at=$2,claim_until=clock_timestamp()+interval '10 minutes',detail=NULL WHERE id=$1`,
      [claim.id, new Date(now)])
    return {
      id: claim.id, sender: sender.id, address: sender.address, recipient: item.recipient,
      subject: item.subject, body: item.body, attempt: item.attempts + 1
    }
  })
}

export async function release(client: PoolClient, sender: string, batch: string) {
  const { rows: [usage] } = await client.query(`UPDATE senders SET available_at=clock_timestamp()+($2::int+1) * interval '1 millisecond'
    WHERE id=$1 RETURNING *`, [sender, minGap])
  const { rows: [group] } = await client.query(`UPDATE batches SET available_at=clock_timestamp()+(gap_ms+1) * interval '1 millisecond'
    WHERE id=$1 RETURNING used,hourly_limit`, [batch])
  if (usage.used >= maxHourly || group.used >= group.hourly_limit) {
    const { rows: [clock] } = await client.query('SELECT clock_timestamp() AS instant')
    await project(client,usage,clock.instant.getTime())
  }
}
