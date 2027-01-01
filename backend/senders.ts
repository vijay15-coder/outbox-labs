import { readFile, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'

const env = await readFile('.env', 'utf8')
if (!/^ETHEREAL_SENDERS=\[\]\s*$/m.test(env)) throw new Error('Requires ETHEREAL_SENDERS=[] in .env')
const senders: { id: string; address: string; password: string }[] = []
for (const id of ['primary', 'secondary']) {
  // Nodemailer caches test credentials per process.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    "import mail from 'nodemailer'; console.log(JSON.stringify(await mail.createTestAccount()))"
  ], { encoding: 'utf8', timeout: 30000 })
  if (result.status !== 0) throw new Error('Ethereal account creation failed. Check network connectivity.')
  const { user, pass } = JSON.parse(result.stdout)
  senders.push({ id, address: user, password: pass })
}
if (senders[0].address === senders[1].address) throw new Error('Ethereal returned a duplicate account')
await writeFile('.env', env.replace(/^ETHEREAL_SENDERS=\[\]/m, () => 'ETHEREAL_SENDERS=' + JSON.stringify(senders)))
console.log('Two Ethereal accounts saved in .env')
