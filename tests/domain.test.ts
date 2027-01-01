import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, hour, windowStart, eligible, failure } from '../backend/domain.ts'
import { collect } from '../shared/leads.ts'
import { localInput } from '../frontend/api.ts'

test('1,000 recipients retain order across five hourly windows', () => {
  const start = Date.parse('2027-01-01T10:00:00Z')
  const slots = plan(1000, start, 2000, 200)
  assert.equal(slots.length, 1000)
  assert.equal(slots[199], start + 398000)
  assert.equal(slots[200], start + hour)
  assert.equal(slots[999], start + 4 * hour + 398000)
  for (let i=1; i<slots.length; i++) assert.ok(slots[i] - slots[i-1] >= 2000)
})

test('a delay crossing midnight still applies when the quota resets', () => {
  assert.deepEqual(plan(3, 24*hour-300, 2000, 1), [24*hour-300,24*hour+1700,25*hour])
})
test('slow batches cross several windows without compressing their delay', () => {
  assert.deepEqual(plan(3, 1, hour*3, 2), [1,3*hour+1,6*hour+1])
})
test('release is bounded by the sender, batch, and requested time together', () => {
  const sender = { used: 200, cap: 200, window: 0, available: 5000 }
  const batch = { used: 1, cap: 5, window: 0, available: 9000 }
  assert.equal(eligible(50, 1000, sender, batch), hour)
  assert.equal(eligible(hour, 0, sender, batch), hour)
  assert.equal(eligible(50, 1000, { ...sender, used: 199 }, batch), 9000)
  assert.equal(eligible(50, hour*3, sender, batch), hour*3)
  assert.equal(eligible(50, 1000, { ...sender, used: 0 }, { ...batch, cap: 1 }), hour)
})
test('large workloads respect both constraints for varied start times', () => {
  for (const gap of [1, 2000, 17001, 86400000]) {
    for (const cap of [1,3,200,10000]) {
      let previous = -Infinity
      const usage = new Map<number,number>()
      for (const slot of plan(1200, hour-1500, gap, cap)) {
        const window = windowStart(slot)
        usage.set(window, (usage.get(window) || 0)+1)
        assert.ok(usage.get(window)! <= cap)
        assert.ok(slot-previous >= gap)
        previous = slot
      }
    }
  }
})
test('an unknown outcome after DATA never triggers an automatic resend', () => {
  assert.equal(failure({ code: 'ETIMEDOUT', command: 'DATA' }, 1), 'uncertain')
  assert.equal(failure(new Error('connection dropped'), 1), 'uncertain')
})
test('definite transient errors retry within a bounded budget', () => {
  assert.equal(failure({ responseCode: 421 }, 1), 'retrying')
  assert.equal(failure({ responseCode: 450 }, 3), 'failed')
  assert.equal(failure({ responseCode: 550 }, 1), 'failed')
  assert.equal(failure({ code: 'EDNS' }, 1), 'retrying')
})
test('address parsing preserves order, local parts and plus tags while dropping duplicates', () => {
  assert.deepEqual(collect([' A@EXAMPLE.org ', '', 'invalid', 'A@example.org', 'a+x@EXAMPLE.org', 'a@example.org'],
    value => value.includes('@')), {
    recipients: ['A@example.org','a+x@example.org','a@example.org'], invalid: 1, duplicates: 1
  })
})
test('date picker preserves the intended local minute', () => {
  const time = new Date(2027, 1, 1, 18, 30)
  assert.equal(localInput(time), '2027-02-01T18:30')
  assert.equal(Date.parse(localInput(time)), time.getTime())
})


test('RCPT TO temporary envelope replies outrank broad transport codes', () => {
  assert.equal(failure({code:'EENVELOPE',rejectedErrors:[{responseCode:451}]},1),'retrying')
  for (const code of ['EENVELOPE','EAUTH']) {
    assert.equal(failure({code,responseCode:451,command:'RCPT TO'},1),'retrying')
    assert.equal(failure({code,responseCode:451,command:'RCPT TO'},3),'failed')
    assert.equal(failure({code,responseCode:550,command:'RCPT TO'},1),'failed')
  }
  assert.equal(failure({command:'DATA',code:'ECONNRESET'},1),'uncertain')
})

test('CSV replacement rejects missing, extra and ambiguous columns without keeping old recipients', async () => {
  const { replacement, skipped } = await import('../frontend/import.ts')
  const file = (text:string,name='leads.csv') => new File([text],name)
  const result = await replacement(file('\uFEFFname,email\r\n"X,Y",a@example.org\r\nB,a@EXAMPLE.ORG\r\nC,bad\r\nD,\r\n'))
  assert.equal(result.error,'')
  assert.equal(skipped(result.rows).length,3)
  for (const input of ['email,name\nx@example.org', 'name,email\nY,b@example.org,extra',
    'email,email address\na@example.org,b@example.org','a@example.org,B','email\n"bad','invalid','']) {
    const failed = await replacement(file(input))
    assert.ok(failed.error,input)
    assert.deepEqual(failed.rows,[])
  }
  assert.deepEqual((await replacement(file('a@example.org; b@example.org','list.txt'))).rows,['a@example.org','b@example.org'])
  assert.ok((await replacement(file('a'.repeat(2000001)))).error)
  assert.ok((await replacement(file('a@example.org\n'.repeat(10001)))).error)
})

test('a lost response reuses a tab-scoped UUID until the receipt is acknowledged', async () => {
  const { submission, recoverReceipts } = await import('../frontend/submission.ts')
  const entries = new Map<string,string>()
  const storage = {get length(){return entries.size},key:(index:number)=>[...entries.keys()][index],getItem:(key:string)=>entries.get(key),setItem:(key:string,v:string)=>entries.set(key,v),
    removeItem:(key:string)=>entries.delete(key)} as unknown as Storage
  const draft = {senderId:'test',subject:'sample',body:'sample',recipients:['a@example.org'],
    delaySeconds:1,hourlyLimit:1,startAt:'2035-02-01T13:00:00Z'}
  const pending = await submission(storage,'one',draft)
  assert.equal((await submission(storage,'one',{...draft})).key,pending.key)
  assert.notEqual((await submission(storage,'two',draft)).key,pending.key)
  assert.notEqual((await submission(storage,'one',{...draft,subject:'other'})).key,pending.key)
  assert.ok(!JSON.stringify([...entries]).includes('example.org'))
  assert.equal(await recoverReceipts(storage,'one',async key=>key===pending.key?1:0,new AbortController().signal),1)
  pending.confirm()
  assert.notEqual((await submission(storage,'one',draft)).key,pending.key)
})

test('reject the missing spring minute and expose both fall offsets',async () => {
  const previous = process.env.TZ
  try {
    process.env.TZ='America/New_York'
    const { instants } = await import('../frontend/api.ts')
    assert.deepEqual(instants('2027-03-14T02:30'),[])
    assert.deepEqual(instants('2027-11-07T01:30'),['2027-11-07T05:30:00.000Z','2027-11-07T06:30:00.000Z'])
  } finally {
    if (previous===undefined) delete process.env.TZ
    else process.env.TZ=previous
  }
})
