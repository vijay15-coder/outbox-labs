import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

import { isolated } from './isolated.ts'
const schema = isolated()
process.env.MIN_SEND_DELAY_MS = '150'
process.env.MAX_EMAILS_PER_HOUR_PER_SENDER = '2'
const { db } = await import('../backend/db.ts')
const { schedule } = await import('../backend/schedule.ts')
const { deliver } = await import('../backend/deliver.ts')
const { startWorker, queueName, publish } = await import('../backend/queue.ts')
const { connection } = await import('../backend/config.ts')
const { Queue } = await import('bullmq')
const queue = new Queue(queueName, { connection })

test('restart, concurrent admission, batch idempotency and history', { timeout: 45000 }, async t => {
  const owner = randomUUID()
  const boundary = 3600000 - Date.now()%3600000
  // Keep the restart assertion in a single UTC quota window.
  if (boundary < 10000) await wait(boundary + 25)
  const workers = new Set<ReturnType<typeof startWorker>>()
  t.after(async () => {
    await Promise.all([...workers].map(w => w.close()))
    await queue.close()
    await db.query("DROP SCHEMA "+schema+" CASCADE")
    await db.end()
  })
  await db.query("CREATE SCHEMA " + schema)
  await db.query(await readFile(new URL('../backend/schema.sql', import.meta.url), 'utf8'))
  await db.query("INSERT INTO users VALUES($1,'Test','owner@example.com','')", [owner])
  await db.query("UPDATE senders SET used=0,available_at=now() WHERE id IN ('test','other')")
  const draft = {
    senderId: 'test', subject: 'Restart', body: 'Integration test',
    recipients: ['first@example.org','first@example.org','second@example.org'],
    startAt: new Date(Date.now()+3500).toISOString(), delaySeconds: 0.15, hourlyLimit: 2
  }
  const key = randomUUID()
  const [one,two] = await Promise.all([schedule(owner,key,draft),schedule(owner,key,draft)])
  assert.deepEqual(one,two)
  assert.equal(one.accepted,2)
  await assert.rejects(schedule(owner,key,{ ...draft, subject: 'Different' }), /already used/)
  await schedule(owner,randomUUID(),{ ...draft, recipients: ['third@example.org'] })
  await schedule(owner,randomUUID(),{ ...draft, senderId: 'other', recipients: ['fourth@example.org'] })
  const calls = new Map<string,number>()
  let duplicate = false
  async function submit(mail: { id: string }) {
    if (calls.has(mail.id)) duplicate = true
    calls.set(mail.id, Date.now())
    await wait(25)
    return mail.id
  }
  const original = startWorker(submit)
  workers.add(original)
  await publish(queue)
  await original.close()
  workers.delete(original)
  assert.equal(calls.size,0)
  await publish(queue,true)
  for (let i=0; i<2; i++) workers.add(startWorker(submit))
  async function history() {
    return (await db.query(`SELECT d.*,b.sender_id FROM deliveries d JOIN batches b
      ON b.id=d.batch_id WHERE b.owner_id=$1 ORDER BY started_at`,[owner])).rows
  }
  let rows = await history()
  const until = Date.now()+20000
  while (Date.now()<until && rows.filter(r => r.status==='sent').length < 3) {
    await wait(150)
    rows = await history()
  }
  assert.equal(rows.length,4)
  assert.equal(calls.size,3)
  const primary = rows.filter(r => r.sender_id==='test' && r.status==='sent')
  assert.equal(primary.length,2)
  assert.ok(primary[1].started_at.getTime()-primary[0].started_at.getTime() >= 150)
  assert.ok(primary[0].started_at.getTime() >= Date.parse(draft.startAt))
  const pending = rows.find(r => r.finished_at === null)
  assert.equal(pending?.status,'deferred')
  assert.ok(pending.next_at.getTime() > Date.now())
  await deliver(primary[0].id,submit)
  assert.equal(calls.size,3)
  assert.equal(duplicate,false)
})
