import type { Sender } from '../shared/types.ts'

export function required(key: string) {
  const value = process.env[key]
  if (!value) throw new Error('Missing ' + key + '. See .env.example')
  return value
}
function positive(key: string, fallback: number, max: number) {
  const value = Number(process.env[key] ?? fallback)
  if (!Number.isInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + key)
  return value
}
export const concurrency = positive('WORKER_CONCURRENCY', 5, 100)
export const minGap = positive('MIN_SEND_DELAY_MS', 2000, 86400000)
export const maxHourly = positive('MAX_EMAILS_PER_HOUR_PER_SENDER', 200, 1000000)
export const connection = {
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: positive('REDIS_PORT', 6379, 65535),
  password: process.env.REDIS_PASSWORD || undefined
}
export type Identity = Sender & { password: string }
export const identities: Identity[] = JSON.parse(process.env.ETHEREAL_SENDERS || '[]')
if (!Array.isArray(identities) || identities.some(s => !/^[a-z0-9_-]+$/i.test(s.id) ||
    !/^[^@\s]+@ethereal\.email$/i.test(s.address) || !s.password) ||
    new Set(identities.map(s => s.id)).size !== identities.length ||
    new Set(identities.map(s => s.address.toLowerCase())).size !== identities.length) {
  throw new Error('Invalid or duplicate Ethereal identity')
}
