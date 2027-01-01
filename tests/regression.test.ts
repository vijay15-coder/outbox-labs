import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { once } from 'node:events'
import { isolated } from './isolated.ts'
import { Queue } from 'bullmq'

const schema = isolated()
process.env.MIN_SEND_DELAY_MS = '10'
process.env.MAX_EMAILS_PER_HOUR_PER_SENDER = '1100'
process.env.WORKER_CONCURRENCY = '2'
const { db } = await import('../backend/db.ts')
const { schedule } = await import('../backend/schedule.ts')
const { reserve, beginSubmission } = await import('../backend/admission.ts')
const { deliver, recoverInterrupted } = await import('../backend/deliver.ts')
const { publish,queueName } = await import('../backend/queue.ts')
const { connection } = await import('../backend/config.ts')
const queue = new Queue(queueName, { connection })
const owner = randomUUID()
const sql = async (query: string, values: unknown[] = []) => (await db.query(query,values)).rows
function draft(senderId: string, count: number) {
  return { senderId, subject: 'Fake', body: 'Recording only', delaySeconds: 0.05, hourlyLimit: 1100,
    startAt: new Date(Date.now()+5000).toISOString(),
    recipients: Array.from({length:count},(_,i) => 'lead'+i+'@example.org') }
}
async function overdue(sender: string, n: number) {
  const receipt = await schedule(owner,randomUUID(),draft(sender,n))
  const rows = await sql(`UPDATE deliveries SET requested_at=now()-interval '1 minute',
    next_at=now()-interval '1 minute',ready_at=now()-interval '1 minute' WHERE batch_id=$1
    RETURNING id,ordinal`, [receipt.batchId])
  return rows.sort((a,b) => a.ordinal-b.ordinal).map(row => row.id as string)
}
async function expire(id: string) {
  await sql("UPDATE deliveries SET claim_until=now()-interval '1 minute' WHERE id=$1",[id])
  await recoverInterrupted()
}

test.before(async () => {
  await sql("CREATE SCHEMA " + schema)
  await db.query(await readFile(new URL('../backend/schema.sql', import.meta.url),'utf8'))
  await sql("INSERT INTO users VALUES($1,'Fixture','owner@example.org','')",[owner])
})
test.after(async () => {
  await sql("DROP SCHEMA "+schema+" CASCADE")
  await queue.obliterate({force:false})
  await queue.close()
  await db.end()
})

test('pre-send death releases an uncharged claim and fences the old worker', async () => {
  const [id] = await overdue('fault',1)
  const stale = await reserve(id)
  assert.ok(stale && typeof stale !== 'number')
  await expire(id)
  const fresh = await reserve(id)
  assert.ok(fresh && typeof fresh !== 'number')
  assert.equal(await beginSubmission(stale),undefined)
  assert.equal((await sql('SELECT attempts FROM deliveries WHERE id=$1',[id]))[0].attempts,0)
  assert.ok(await beginSubmission(fresh))
  await expire(id)
  await deliver(id,async () => assert.fail('blind resend'))
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=$1',[id]),[{status:'uncertain',attempts:1}])
})

test('live renewal, late acceptance and cooldown across recovery', async () => {
  const [one,two] = await overdue('gap',2)
  let ended = 0
  await deliver(one,async () => {
    await sql("UPDATE deliveries SET started_at=now()-interval '11 minutes' WHERE id=$1",[one])
    await recoverInterrupted()
    assert.equal((await sql('SELECT status FROM deliveries WHERE id=$1',[one]))[0].status,'sending')
    await expire(one)
    await wait(60)
    ended = Date.now()
    return 'accepted'
  })
  assert.equal((await sql('SELECT status FROM deliveries WHERE id=$1',[one]))[0].status,'sent')
  const send = async () => {
    assert.ok(Date.now()-ended>=50)
    return 'next'
  }
  const due = await deliver(two,send)
  if (due) await wait(Math.max(0,due-Date.now()+5))
  await deliver(two,send)
  assert.equal((await sql("SELECT count(*)::int AS n FROM deliveries WHERE id=ANY($1) AND status='sent'",[[one,two]]))[0].n,2)
})

test('reverse arrival and two owners competing for one remaining UTC slot', async () => {
  const ids = await overdue('quota',4)
  await sql("UPDATE batches SET gap_ms=10 WHERE sender_id='quota'")
  const other = randomUUID()
  await sql("INSERT INTO users VALUES($1,'Other','other@example.org','')",[other])
  const batch = await schedule(other,randomUUID(),draft('quota',1))
  const [row] = await sql("UPDATE deliveries SET ready_at=now()-interval '5 seconds',next_at=now()-interval '5 seconds' WHERE batch_id=$1 RETURNING id",[batch.batchId])
  await sql("UPDATE senders SET used=1099,window_at=date_trunc('hour',now()) WHERE id='quota'")
  const calls: string[] = []
  const submit = async ({id}:{id:string}) => { calls.push(id); await wait(15); return id }
  await Promise.all([row.id,...ids.slice().reverse(),ids[0]].map(id => deliver(id,submit)))
  assert.deepEqual(calls,[ids[0]])
  const pending = await sql("SELECT id,status,next_at,attempts FROM deliveries WHERE id=ANY($1) AND finished_at IS NULL ORDER BY next_at",[[...ids,row.id]])
  assert.deepEqual(pending.map(r=>r.id),[...ids.slice(1),row.id])
  assert.ok(pending.every(r => r.status==='deferred' && r.attempts===0))
  assert.equal(new Set(pending.map(r=>+r.next_at)).size,4)
  assert.equal(+pending[0].next_at % 3600000,0)
  // Advance the durable gates under controlled fixture time.
  await sql("UPDATE senders SET window_at=window_at-interval '1 hour',available_at=now() WHERE id='quota'")
  await sql("UPDATE batches SET available_at=now() WHERE sender_id='quota'")
  await deliver(ids[1],submit)
  assert.deepEqual(calls,[ids[0],ids[1]])
  assert.equal((await sql("SELECT used FROM senders WHERE id='quota'"))[0].used,1)
})

test('1,001 jobs drain in order through two worker processes with bounded wakeups', {timeout: 190000}, async t => {
  const calls: { id: string; recipient: string; time: number; pid: number }[] = []
  const children = [1,2].map(() => fork(new URL('./fake-worker.ts',import.meta.url),[],{execArgv:[]}))
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exit = once(child,'exit')
      child.send('stop')
      await exit
    }))
  })
  await Promise.all(children.map(child => new Promise<void>((resolve,reject) => {
    child.once('error',reject)
    child.on('message',m => {
      if (m==='ready') resolve()
      else if (typeof m==='object' && m && 'sender' in m && m.sender==='load') {
        calls.push({ ...m as unknown as typeof calls[number], pid: child.pid! })
      }
    })
  })))
  // Both processes are ready before racing for the final sender slot.
  const ids = await overdue('racing',2)
  ids.push(...await overdue('racing',1))
  await sql("UPDATE senders SET used=1099,window_at=date_trunc('hour',now()) WHERE id='racing'")
  const races = children.map(child => once(child,'message'))
  children[0].send({ race: ids[0] })
  children[1].send({ race: ids[2] })
  await Promise.all(races)
  await wait(50)
  const race = await sql('SELECT attempts,status FROM deliveries WHERE id=ANY($1)',[ids])
  assert.equal(race.filter(r=>r.status==='sent').length,1)
  assert.equal(race.filter(r=>r.status==='deferred').length,2)
  assert.equal(race.reduce((n,r)=>n+r.attempts,0),1)
  // Exercise a second independent sender while the first stays deferred.
  const [parallelId] = await overdue('order2',1)
  const receiptReady = once(children[1],'message')
  children[1].send({race:parallelId})
  await receiptReady
  assert.equal((await sql('SELECT status FROM deliveries WHERE id=$1',[parallelId]))[0].status,'sent')
  const data = draft('load',1001)
  const key = randomUUID()
  const started = Date.now()
  const receipt = await schedule(owner,key,data)
  const accepted = Date.now()-started
  assert.equal(receipt.accepted,1001)
  await publish(queue,true,'load')
  await publish(queue,true,'load')
  const timer = await queue.getDelayed()
  assert.equal(timer.filter(j => j.data.sender==='load').length,1)
  await timer.find(j => j.data.sender==='load')!.remove()
  await publish(queue,true,'load')
  assert.equal((await queue.getDelayed()).filter(j => j.data.sender==='load').length,1)
  const deadline = started+170000
  let sent = 0
  while (sent<1001 && Date.now()<deadline) {
    await wait(500)
    sent = (await sql("SELECT count(*)::int AS n FROM deliveries WHERE batch_id=$1 AND status='sent'",[receipt.batchId]))[0].n
  }
  calls.sort((a,b) => a.time-b.time)
  const [stats] = await sql(`SELECT sum(attempts)::int AS attempts,count(distinct recipient)::int AS recipients,
    count(*) FILTER(WHERE started_at<requested_at)::int AS early,
    count(*) FILTER(WHERE previous>started_at)::int AS inversions
    FROM (SELECT *,lag(started_at) OVER(ORDER BY ordinal) previous FROM deliveries WHERE batch_id=$1) d`,[receipt.batchId])
  const gaps = calls.slice(1).map((c,i)=>c.time-calls[i].time)
  const lag = calls.map((c,i)=>c.time-Date.parse(data.startAt)-i*50).sort((a,b)=>a-b)
  console.log({acceptedMs:accepted, elapsedMs:Date.now()-started, sent, ...stats, processes:new Set(calls.map(c=>c.pid)).size,
    minGap:Math.min(...gaps), lagP95:lag[950], distinct:new Set(calls.map(c=>c.id)).size})
  assert.equal(sent,1001)
  assert.equal((await sql("SELECT used FROM senders WHERE id='load'"))[0].used<=1001,true)
  assert.equal(stats.attempts,1001)
  assert.equal(stats.recipients,1001)
  assert.equal(stats.early,0)
  assert.equal(stats.inversions,0)
  assert.deepEqual(calls.map(c=>c.recipient),data.recipients)
  assert.equal(new Set(calls.map(c=>c.id)).size,1001)
  assert.ok(Math.min(...gaps)>=50)
  assert.deepEqual(await schedule(owner,key,data),receipt)
})


test('HTTP validation, owner isolation, receipts and changing pages', async t => {
  const { createRequire } = await import('node:module')
  const { sign } = createRequire(import.meta.url)('cookie-signature')
  const secret = randomUUID()
  const origin = 'http://127.0.0.1'
  Object.assign(process.env,{APP_ORIGIN:origin,SESSION_SECRET:secret,GOOGLE_CLIENT_ID:'',GOOGLE_CLIENT_SECRET:''})
  const { app } = await import('../backend/api.ts')
  const server = app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr==='object')
  async function session(user: string) {
    const sid = randomUUID()
    await sql(`INSERT INTO session VALUES($1,$2,now()+interval '1 hour')`,
      [sid,{owner:user,cookie:{path:'/',httpOnly:true,originalMaxAge:3600000,expires:new Date(Date.now()+3600000)}}])
    return 'outbox.sid='+encodeURIComponent('s:'+sign(sid,secret))
  }
  const own = await session(owner)
  const foreign = await session(randomUUID())
  const port = addr.port
  async function request(path: string, cookie=own, body?: unknown, key=randomUUID(), method=body?'POST':'GET') {
    return fetch(origin+':'+port+'/api/'+path,{method,headers:{
      cookie,origin,'content-type':'application/json','idempotency-key':key
    },body:JSON.stringify(body)})
  }
  const route = 'emails/schedule'
  const data = draft('parallel',32)
  // An actual SQL error after the batch insert must undo the entire submission.
  await sql(`CREATE FUNCTION reject_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture interruption'; END $$`)
  try {
    await sql('CREATE TRIGGER cancel_batch BEFORE INSERT ON deliveries FOR EACH ROW EXECUTE FUNCTION reject_batch()')
    assert.equal((await request(route,own,data)).status,503)
  } finally {
    await sql('DROP TRIGGER IF EXISTS cancel_batch ON deliveries')
    await sql('DROP FUNCTION IF EXISTS reject_batch()')
  }
  assert.equal((await sql("SELECT count(*)::int AS n FROM batches WHERE sender_id='parallel'"))[0].n,0)
  for (const patch of [{subject:'s\0'}, {body:'x\0y'}, {recipients:['a@example.org',' ']},
    {subject:'a\r\nb'}, {delaySeconds:0.0099}, {delaySeconds:86400.0001}, {delaySeconds:[]},
    {hourlyLimit:0},{hourlyLimit:1101},{startAt:'2035-02-30T01:00:00Z'}, {startAt:'2035-01-01T00:00:00'}]) {
    assert.equal((await request(route,own,{...data,...patch})).status,422,JSON.stringify(patch))
  }
  assert.equal((await request(route,'',data)).status,401)
  const bad = await request(route,own,{...data,body:'x\0'})
  assert.equal((await bad.json()).field,'body')
  assert.equal((await request(route,own,{...data,senderId:'unknown'})).status,403)
  const key = randomUUID()
  const res = await request(route,own,data,key)
  assert.equal(res.status,202)
  const receipt = await res.json()
  assert.equal(receipt.accepted,32)
  assert.equal((await (await request('receipts/'+key)).json()).accepted,32)
  assert.equal((await (await request('receipts/'+key,foreign)).json()).accepted,0)
  assert.deepEqual(await (await request(route,own,data,key)).json(),receipt)
  assert.equal((await request(route,own,{...data,body:'changed'},key)).status,409)
  const folder = 'emails/scheduled?q=lead'
  await sql("UPDATE deliveries SET next_at=date_trunc('minute',now()) WHERE batch_id=$1",[receipt.batchId])
  const before = await (await request(folder)).json()
  assert.ok(before.nextCursor)
  assert.ok(before.rows.length===25)
  const first = before.rows[0]
  assert.equal((await request('emails/detail/'+first.id,foreign)).status,404)
  assert.equal((await request('emails/'+first.id+'/star',foreign,{starred:true},randomUUID(),'PATCH')).status,404)
  assert.equal((await (await request(folder,foreign)).json()).total,0)
  await sql("UPDATE deliveries SET status='failed',finished_at=clock_timestamp() WHERE id=$1",[first.id])
  const after = await (await request(folder+'&cursor='+encodeURIComponent(before.nextCursor))).json()
  assert.equal(after.total,before.total-1)
  assert.equal(after.rows.length,Math.min(25,before.total-25))
  assert.ok(after.rows.every((r:{id:string})=>!before.rows.some((a:{id:string})=>a.id===r.id)))
  assert.equal((await (await request('emails/detail/'+first.id)).json()).status,'failed')
  assert.equal((await request('emails/sent?cursor=invalid')).status,422)
  assert.equal((await request('auth/logout',own,{})).status,204)
  assert.equal((await request('me')).status,401)
})

test('temporary RCPT rejection, backoff, permanent refusal and ambiguous DATA',async () => {
  const [id] = await overdue('order',1)
  const retry = await deliver(id,async () => { throw {code:'EENVELOPE',responseCode:451,command:'RCPT TO'} })
  assert.ok(retry && retry>Date.now())
  await deliver(id,async () => assert.fail('backoff skipped'))
  assert.equal((await sql('SELECT attempts FROM deliveries WHERE id=$1',[id]))[0].attempts,1)
  await sql("UPDATE deliveries SET ready_at=now() WHERE id=$1",[id])
  await sql("UPDATE batches SET available_at=now() WHERE sender_id='order'")
  await sql("UPDATE senders SET available_at=now() WHERE id='order'")
  await deliver(id,async () => { throw {code:'EENVELOPE',responseCode:550} })
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=$1',[id]),[{status:'failed',attempts:2}])
  const [ambiguous] = await overdue('test',1)
  await deliver(ambiguous,async () => { throw {code:'ETIMEDOUT',command:'DATA'} })
  await deliver(ambiguous,async () => assert.fail('replayed unknown outcome'))
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=$1',[ambiguous]),[{status:'uncertain',attempts:1}])
})


test('SQL failure after acceptance blocks replay, Redis publication can be retried after a lost ack', async () => {
  const [id] = await overdue('other',1)
  let calls = 0
  await sql("ALTER TABLE deliveries ADD CONSTRAINT simulated_failure CHECK(status <> 'sent' OR id <> '"+id+"')")
  try {
    await assert.rejects(deliver(id,async () => {calls++; return 'recorded'}), {code:'23514'})
  } finally {
    await sql('ALTER TABLE deliveries DROP CONSTRAINT simulated_failure')
  }
  await deliver(id,async () => assert.fail('replayed sending row'))
  await expire(id)
  await deliver(id,async () => assert.fail('replayed uncertain row'))
  assert.equal(calls,1)
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=$1',[id]),[{status:'uncertain',attempts:1}])
  const receipt = await schedule(owner,randomUUID(),draft('racing2',1))
  const offline = { addBulk:async () => { throw new Error('Redis unavailable') } } as unknown as Queue
  await assert.rejects(publish(offline,true,'racing2'), /Redis unavailable/)
  const [pending] = await sql('SELECT id,published_at FROM deliveries WHERE batch_id=$1',[receipt.batchId])
  assert.equal(pending.published_at,null)
  await publish(queue,true,'racing2')
  await sql('UPDATE deliveries SET published_at=NULL WHERE id=$1',[pending.id])
  await publish(queue,false,'racing2')
  assert.equal((await queue.getDelayed()).filter(job=>job.data.id===pending.id).length,1)
  await (await queue.getJob('mail-'+pending.id))!.remove()
})


test('abrupt process exit on both sides of the submission fence', async () => {
  const [before] = await overdue('death',1)
  const [after] = await overdue('lost',1)
  async function crash(id: string,phase:string) {
    const child = fork(new URL('./crash-fixture.ts',import.meta.url),[id,phase],{execArgv:[]})
    let recorded = false
    child.on('message',m => { if (m==='recorded') recorded = true })
    const [code] = await once(child,'exit')
    assert.equal(code,phase==='after'?22:21)
    assert.equal(recorded,phase==='after')
    await expire(id)
  }
  await crash(before,'before')
  await deliver(before,async mail => mail.id)
  await crash(after,'after')
  await deliver(after,async () => assert.fail('duplicate after process exit'))
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=ANY($1) ORDER BY status',[[before,after]]),
    [{status:'sent',attempts:1},{status:'uncertain',attempts:1}])
})

test('sender configuration drift stops before charging an attempt',async () => {
  const [id] = await overdue('parallel2',1)
  await deliver(id,async () => assert.fail('submitted without an account'),()=>false)
  assert.deepEqual(await sql('SELECT status,attempts FROM deliveries WHERE id=$1',[id]),[{status:'failed',attempts:0}])
})

test('a persisted UTC deferral is picked up in order after a controlled window reset',async t => {
  const { startWorker } = await import('../backend/queue.ts')
  const ids = await overdue('epoch',3)
  await sql("UPDATE senders SET used=1100,window_at=date_trunc('hour',now()) WHERE id='epoch'")
  const calls:string[] = []
  const worker = startWorker(async mail => { calls.push(mail.id); return mail.id })
  t.after(async () => { await worker.close() })
  await deliver(ids[2],async () => assert.fail('over quota'))
  await publish(queue,true,'epoch')
  const delayed = (await queue.getDelayed()).find(j => j.data.sender==='epoch')
  assert.equal(delayed?.data.id,ids[0])
  assert.equal((await sql('SELECT sum(attempts)::int AS n FROM deliveries WHERE id=ANY($1)',[ids]))[0].n,0)
  // Shift only the fixture's consumed window and elapsed timer. Keep next_at
  // as projected to prove admission checks the durable gate anew.
  await sql("UPDATE senders SET window_at=window_at-interval '1 hour' WHERE id='epoch'")
  await delayed!.changeDelay(20)
  for (let n=0;n<60 && calls.length<3;n++) await wait(100)
  assert.deepEqual(calls,ids)
  assert.equal((await sql("SELECT used FROM senders WHERE id='epoch'"))[0].used,3)
})
