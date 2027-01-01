import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

if (existsSync('.env')) {
  console.log('Existing .env preserved')
} else {
  const sample = readFileSync('.env.example','utf8')
  const config = sample.replace(/^SESSION_SECRET=/m, 'SESSION_SECRET=' + randomBytes(48).toString('hex'))
  writeFileSync('.env', config, { flag: 'wx', mode: 0o600 })
  console.log('Created .env. Add Google OAuth credentials and run npm run senders.')
}
