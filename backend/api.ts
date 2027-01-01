import express from 'express'
import session from 'express-session'
import connectPg from 'connect-pg-simple'
import helmet from 'helmet'
import { OAuth2Client } from 'google-auth-library'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { db, transaction } from './db.ts'
import isUUID from 'validator/lib/isUUID.js'
import { identities, maxHourly, minGap, required } from './config.ts'
import { InputError, schedule } from './schedule.ts'

declare module 'express-session' {
  interface SessionData { owner?: string; state?: string }
}
const origin = required('APP_ORIGIN')
const secret = required('SESSION_SECRET')
if (secret.length < 32) throw new Error('SESSION_SECRET needs at least 32 characters')
const google = process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
  ? new OAuth2Client(process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET,
      origin + '/api/auth/callback')
  : undefined
if (!google && process.env.NODE_ENV === 'production') throw new Error('Google OAuth credentials are required')
const app = express()
const Store = connectPg(session)
const secure = origin.startsWith('https://')
if (secure) app.set('trust proxy', 1)
app.use(helmet({
  contentSecurityPolicy: { directives: { imgSrc: ["'self'", "data:", "https://*.googleusercontent.com"],
    upgradeInsecureRequests: secure ? [] : null } }
}))
app.use('/api', session({
  name: 'outbox.sid', secret, resave: false, saveUninitialized: false,
  store: new Store({ pool: db, pruneSessionInterval: 900 }),
  cookie: { sameSite: 'lax', httpOnly: true, secure, maxAge: 86400000 }
}))
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  if (req.method !== 'GET' && req.get('origin') !== origin) return res.sendStatus(403)
  next()
})
app.use(express.json({ limit: '4mb' }))
app.get('/api/health', async (_req, res) => {
  await db.query('SELECT 1')
  res.json({ ok: true })
})
app.get('/api/auth/google', (req, res) => {
  if (!google) return res.status(503).send('Configure Google OAuth credentials in .env and restart the API.')
  req.session.state = randomUUID()
  res.redirect(google.generateAuthUrl({ scope: ['openid','email','profile'], state: req.session.state }))
})
app.get('/api/auth/callback', async (req, res) => {
  if (!google) return res.sendStatus(503)
  const { code, state } = req.query
  const expected = req.session.state
  delete req.session.state
  if (!expected || expected !== state || typeof code !== 'string') return res.redirect('/?login=failed')
  try {
    const { tokens } = await google.getToken(code)
    const ticket = await google.verifyIdToken({ idToken: tokens.id_token!, audience: required('GOOGLE_CLIENT_ID') })
    const user = ticket.getPayload()
    if (!user?.email_verified || !user.email || !user.sub) return res.redirect('/?login=failed')
    await db.query(`INSERT INTO users(id,name,email,picture) VALUES($1,$2,$3,$4)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,email=excluded.email,picture=excluded.picture`,
      [user.sub, user.name || user.email, user.email, user.picture || ''])
    await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()))
    req.session.owner = user.sub
    res.redirect('/')
  } catch {
    res.redirect('/?login=failed')
  }
})
app.use('/api', (req, res, next) => {
  if (!req.session.owner) return res.status(401).json({ error: 'Sign in to continue.', googleConfigured: !!google })
  next()
})
app.post('/api/auth/logout', (req, res, next) => {
  req.session.destroy(error => {
    if (error) return next(error)
    res.clearCookie('outbox.sid').sendStatus(204)
  })
})
app.get('/api/me', async (req, res) => {
  const { rows: [profile] } = await db.query('SELECT name,email,picture FROM users WHERE id=$1', [req.session.owner])
  if (!profile) return res.status(401).json({error:'Sign in to continue.',googleConfigured:!!google})
  res.json({ ...profile, senders: identities.map(({ id,address }) => ({ id,address })),
    minDelay: minGap / 1000, maxHourly })
})
app.post('/api/emails/schedule', async (req, res) => {
  res.status(202).json(await schedule(req.session.owner!, req.get('Idempotency-Key') || '', req.body))
})
app.get('/api/receipts/:key', async (req,res) => {
  if (!isUUID(req.params.key,'4')) throw new InputError('Invalid submission key')
  const { rows: [receipt] } = await db.query(`SELECT b.id AS "batchId",count(*)::int AS accepted
    FROM batches b JOIN deliveries d ON d.batch_id=b.id
    WHERE b.owner_id=$1 AND b.request_id=$2 GROUP BY b.id`, [req.session.owner, req.params.key])
  res.json(receipt || { accepted: 0 })
})
app.patch('/api/emails/:id/star', async (req, res) => {
  if (!isUUID(req.params.id) || typeof req.body?.starred !== 'boolean') throw new InputError('Invalid star value')
  const result = await db.query(`UPDATE deliveries d SET starred=$1 FROM batches b
    WHERE d.batch_id=b.id AND b.owner_id=$2 AND d.id=$3`,
    [req.body.starred, req.session.owner, req.params.id])
  res.sendStatus(result.rowCount ? 204 : 404)
})
const mailFields = `d.id,d.recipient,b.subject,b.body,s.address AS sender,
  d.requested_at AS "requestedAt",d.next_at AS "nextAt",d.finished_at AS "finishedAt",
  d.status,d.detail,d.starred`
const owned = `FROM deliveries d JOIN batches b ON d.batch_id=b.id
  JOIN senders s ON s.id=b.sender_id WHERE b.owner_id=$1`
app.get('/api/emails/detail/:id', async (req,res) => {
  if (!isUUID(req.params.id)) return res.status(404).json({ error: 'Email not found.' })
  const { rows: [mail] } = await db.query('SELECT ' + mailFields + ' ' + owned + ' AND d.id=$2',
    [req.session.owner,req.params.id])
  if (!mail) return res.status(404).json({ error: 'Email not found.' })
  res.json(mail)
})
app.get('/api/emails/:folder', async (req, res) => {
  const folder = req.params.folder
  if (folder !== 'scheduled' && folder !== 'sent') return res.sendStatus(404)
  const offset = Number(req.query.offset ?? 0)
  if (!Number.isSafeInteger(offset) || offset < 0) throw new InputError('Invalid page')
  const search = String(req.query.q ?? '').slice(0,255)
  const status = String(req.query.status ?? '')
  const args = [req.session.owner, search, status]
  const base = owned
  if (search.includes('\0') || status.includes('\0')) throw new InputError('Invalid search')
  const time = folder === 'scheduled' ? 'd.next_at' : 'd.finished_at'
  const cursor = String(req.query.cursor ?? '')
  const [instant,id] = cursor.split('|')
  if (cursor && (cursor.split('|').length !== 2 || !isUUID(id || '') ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(instant) ||
      !Number.isFinite(Date.parse(instant)) ||
      new Date(instant).toISOString().slice(0,23) !== instant.slice(0,23) || offset)) throw new InputError('Invalid cursor')
  const scheduled = 'd.finished_at IS NULL'
  const filter = `${base} AND ${folder === 'scheduled' ? scheduled : 'd.finished_at IS NOT NULL'}
    AND ($2='' OR strpos(lower(d.recipient),lower($2))>0 OR strpos(lower(b.subject),lower($2))>0)
    AND ($3='' OR d.status=$3 OR ($3='starred' AND d.starred))`
  const page = await transaction(async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const { rows: [counts] } = await client.query(`SELECT
      count(*) FILTER (WHERE ${scheduled})::int AS scheduled,
      count(d.finished_at)::int AS sent ${base}`, [req.session.owner])
    const { rows: [{ total }] } = await client.query('SELECT count(*)::int AS total ' + filter, args)
    const asc = folder === 'scheduled'
    // Preserve PostgreSQL's microseconds. JavaScript Date truncation loses
    // sub-millisecond ties and can repeat rows across page boundaries.
    const seek = cursor ? ` AND (${time} ${asc ? '>' : '<'} $4::timestamptz
      OR (${time}=$4::timestamptz AND d.id>$5::uuid))` : ''
    const { rows } = await client.query(`SELECT ${mailFields},
      to_char(${time} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS boundary
      ${filter}${seek} ORDER BY ${time} ${asc ? 'ASC' : 'DESC'},d.id LIMIT 26 ${cursor ? '' : 'OFFSET $4'}`,
      cursor ? [...args,instant,id] : [...args,offset])
    const last = rows[24]
    const nextCursor = rows.length>25 ? last.boundary+'|'+last.id : null
    return { rows: rows.slice(0,25).map(({boundary,...row}) => row), total, counts, nextCursor }
  })
  res.json(page)
})
app.use('/api', (_req, res) => res.sendStatus(404))
const dist = fileURLToPath(new URL('../frontend/dist/', import.meta.url))
app.use(express.static(dist))
app.get('/', (_req, res) => res.sendFile('index.html', { root: dist }))
app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message, field: err.field })
  if (err.status === 413 || err.status === 400) return res.status(err.status).json({ error: 'Invalid or oversized request.' })
  console.error('API:', err.name)
  res.status(503).json({ error: 'Service unavailable. Please retry.' })
})
export { app }
if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(Number(process.env.PORT || 3000), () => console.log('API ready'))
  function shutdown() { server.close(() => void db.end()) }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
