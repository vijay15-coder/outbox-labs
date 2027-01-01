import nodemailer from 'nodemailer'
import { identities } from './config.ts'
import { db } from './db.ts'
import { dispatcher, startWorker } from './queue.ts'

if (!identities.length) throw new Error('Configure ETHEREAL_SENDERS before starting the worker.')
const accounts = new Map(identities.map(({ id, address, password }) => [id, {
  address,
  smtp: nodemailer.createTransport({
    host: 'smtp.ethereal.email', port: 587, secure: false, requireTLS: true,
    auth: { user: address, pass: password },
    connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 60000,
    disableFileAccess: true, disableUrlAccess: true
  })
}]))
const stopDispatch = await dispatcher()
const worker = startWorker(async mail => {
  const account = accounts.get(mail.sender)
  if (!account || account.address !== mail.address) throw new Error('Sender configuration changed')
  const info = await account.smtp.sendMail({
    from: mail.address, to: mail.recipient, subject: mail.subject, text: mail.body,
    messageId: '<' + mail.id + '@outbox.local>'
  })
  if (!info.accepted.length) throw Object.assign(new Error('Rejected'), { code: 'EENVELOPE' })
  console.log('Ethereal accepted', mail.id, new Date().toISOString())
  return info.messageId
}, (sender,address) => accounts.get(sender)?.address === address)
await worker.waitUntilReady()
console.log('Mail worker ready')
let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  await worker.close()
  await stopDispatch()
  await db.end()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
