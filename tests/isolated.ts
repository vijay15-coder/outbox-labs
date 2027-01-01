// Use explicit test settings. Never load .env or reuse the application queue.
export function isolated() {
  const schema = process.env.OUTBOX_TEST_SCHEMA ?? 'fixture_' + crypto.randomUUID().replaceAll('-','')
  if (!/^fixture_[0-9a-f]{32}$/.test(schema)) throw new Error('Invalid fixture schema')
  process.env.OUTBOX_TEST_SCHEMA = schema
  process.env.PGOPTIONS = '-c search_path=' + schema
  const url = new URL(process.env.DATABASE_URL || '')
  const host = process.env.REDIS_HOST || '127.0.0.1'
  if (![url.hostname,host].every(name => ['localhost','127.0.0.1'].includes(name)) ||
      url.pathname !== '/outbox_test' || url.search || process.env.REDIS_PORT !== '6380') {
    throw new Error('Use dedicated loopback outbox_test and Redis port 6380. See README.')
  }
  process.env.GOOGLE_CLIENT_ID = ''
  process.env.GOOGLE_CLIENT_SECRET = ''
  process.env.NODE_ENV = 'test'
  process.env.REDIS_HOST = host
  process.env.REDIS_PASSWORD = ''
  process.env.ETHEREAL_SENDERS = JSON.stringify(['test','other','load','racing','gap','fault','quota','order','parallel','racing2','death','lost','parallel2','epoch','order2']
    .map(id => ({ id, address: id+'@ethereal.email', password: 'fixture' })))
  return schema
}
