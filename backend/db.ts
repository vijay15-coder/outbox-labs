import pg from 'pg'
import { required } from './config.ts'

export const db = new pg.Pool({ connectionString: required('DATABASE_URL'), connectionTimeoutMillis: 5000 })
db.on('error', error => console.error('Idle database connection:', error.message))

export async function transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
