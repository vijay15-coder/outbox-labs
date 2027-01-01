import { Queue, Worker, DelayedError } from 'bullmq'
import { connection, concurrency } from './config.ts'
import type { Preflight } from './admission.ts'
import { heads } from './admission.ts'
import { db } from './db.ts'
import { deliver, recoverInterrupted } from './deliver.ts'
import type { Envelope } from './deliver.ts'

export const queueName = process.env.NODE_ENV === 'test' && process.env.OUTBOX_TEST_SCHEMA ? 'outbox-test-' + process.env.OUTBOX_TEST_SCHEMA : 'outbox'
export function startWorker(submit: (mail: Envelope) => Promise<string>, ready?: Preflight) {
  const queue = new Queue(queueName, { connection: { ...connection, maxRetriesPerRequest: 1 } })
  queue.on('error', error => console.error('Continuation queue:', error.name))
  const worker = new Worker<{ id: string; sender?: string }>(queueName, async (job, token) => {
    const next = await deliver(job.data.id, submit, ready)
    // Hand off after the database commit, even if a delayed retry let
    // another row move ahead. The current job owns its own BullMQ timer.
    await publish(queue, true, job.data.sender, job.data.id)
    if (next !== undefined) {
      await job.moveToDelayed(next, token)
      throw new DelayedError()
    }
  }, { connection, concurrency })
  worker.on('closed', () => void queue.close())
  worker.on('error', err => console.error('Worker:', err.message))
  worker.on('failed', job => console.error('Job interrupted:', job?.id))
  return worker
}

// PostgreSQL holds the backlog. Only the first eligible row of each sender
// needs a timer. New batches can introduce an earlier wakeup. A stale job
// must still win admission under the same lock as every other processor.
export async function publish(queue: Queue, repair = false, sender?: string, activeId?: string) {
  const client = await db.connect()
  // Only dispatcher scans use an advisory lock. Sender continuations are local.
  let acquired = false
  try {
    if (!sender) {
      const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(847205) AS acquired')
      if (!lock.acquired) return
      acquired = true
    }
    const { rows } = await client.query(heads + (sender ? ' WHERE s.id=$1' : ''), sender ? [sender] : [])
    for (let i=0; i<rows.length; i+=250) {
      const page = rows.slice(i,i+250).filter(row => row.id !== activeId && (repair || !row.published_at))
      if (!page.length) continue
      await queue.addBulk(page.map(row => ({
        name: 'deliver', data: { id: row.id, sender: row.sender },
        opts: {
          jobId: 'mail-' + row.id, delay: Math.max(0, row.next_at.getTime() - Date.now()),
          attempts: 4, backoff: { type: 'exponential', delay: 3000 },
          removeOnComplete: true, removeOnFail: true
        }
      })))
      await client.query('UPDATE deliveries SET published_at=now() WHERE id=ANY($1::uuid[]) AND published_at IS NULL',
        [page.map(row => row.id)])
    }
  } finally {
    let discard = false
    if (acquired) {
      try { await client.query('SELECT pg_advisory_unlock(847205)') }
      catch { discard = true }
    }
    client.release(discard)
  }
}

export async function dispatcher() {
  const queue = new Queue(queueName, { connection: { ...connection, maxRetriesPerRequest: 1 } })
  queue.on('error', err => console.error('Queue:', err.message))
  let stopped = false
  let pending = true
  let running: Promise<void> | undefined
  let repair = true
  function wake() {
    pending = true
    if (running || stopped) return
    running = (async () => {
      while (pending && !stopped) {
        pending = false
        const full = repair
        repair = false
        if (full) await recoverInterrupted()
        await publish(queue, full)
      }
    })().catch(error => {
      repair = true
      console.error('Queue handoff:', error.message)
    }).finally(() => { running = undefined })
  }
  let listener: Awaited<ReturnType<typeof listen>> | undefined
  let connecting = false
  async function listen() {
    const client = await db.connect()
    client.on('notification', wake)
    client.on('error', error => {
      console.error('Database listener disconnected:', error.message)
      if (listener === client) {
        listener = undefined
        client.release(true)
      }
    })
    try {
      await client.query('LISTEN mail_pending')
      return client
    } catch (error) {
      client.release(true)
      throw error
    }
  }
  async function reconnect() {
    if (stopped || listener || connecting) return
    connecting = true
    try {
      listener = await listen()
      if (stopped) listener.release(true)
      else wake()
    } catch (error) {
      console.error('Cannot listen for new mail:', (error as Error).message)
    } finally {
      connecting = false
    }
  }
  await reconnect()
  wake()
  // Only reconciles queue membership. BullMQ delayed jobs control all execution times.
  const recovery = setInterval(() => { repair = true; void reconnect(); wake() }, 30000)
  return async () => {
    stopped = true
    clearInterval(recovery)
    listener?.release(true)
    await running
    await queue.close()
  }
}
