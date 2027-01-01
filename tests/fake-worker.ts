import { isolated } from './isolated.ts'
isolated()
const { startWorker } = await import('../backend/queue.ts')
const { deliver } = await import('../backend/deliver.ts')
const { db } = await import('../backend/db.ts')

// No transport module or credentials. Record exactly the calls entering submit.
const worker = startWorker(async mail => {
  process.send!({ id: mail.id, recipient: mail.recipient, sender: mail.sender, time: Date.now() })
  return mail.id
})
await worker.waitUntilReady()
process.send!('ready')
process.on('message', async message => {
  if (typeof message === 'object' && message && 'race' in message && typeof message.race==='string') {
    await deliver(message.race,async mail => mail.id)
    process.send!('finished')
    return
  }
  if (message !== 'stop') return
  await worker.close()
  await db.end()
  process.disconnect()
})
