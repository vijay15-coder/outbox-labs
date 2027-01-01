import { db, transaction } from './db.ts'
import { failure } from './domain.ts'
import { beginSubmission, release, reserve } from './admission.ts'
import type { Envelope, Preflight } from './admission.ts'
export type { Envelope } from './admission.ts'

type Submit = (mail: Envelope) => Promise<string>

export async function deliver(id: string, submit: Submit, ready?: Preflight): Promise<number | undefined> {
  const claim = await reserve(id)
  if (!claim || typeof claim === 'number') return claim
  const mail = await beginSubmission(claim,ready)
  if (!mail) return

  // A slow, live SMTP transaction must keep its sender exclusion. If the
  // database disconnects, an expired sending lease is ambiguous, never replayable.
  const heartbeat = setInterval(() => {
    void db.query(`UPDATE deliveries SET claim_until=clock_timestamp()+interval '10 minutes'
      WHERE id=$1 AND claim_id=$2 AND status='sending'`, [id,claim.token])
      .catch(() => console.error('Unable to renew delivery lease:', id))
  }, 30000)
  let messageId: string | null = null
  let status: 'sent' | ReturnType<typeof failure> = 'sent'
  try {
    messageId = await submit(mail)
  } catch (error) {
    status = failure(error, mail.attempt)
  } finally {
    clearInterval(heartbeat)
  }
  const detail = {
    sent: null, failed: 'SMTP rejected the message or retries were exhausted.',
    retrying: 'Temporary SMTP failure. Retrying automatically.',
    uncertain: 'SMTP acceptance is unknown. Check Ethereal before resending.'
  }[status]
  // A reply may arrive after recovery. Preserve positive evidence and extend
  // both cooldowns. Never reopen a recovered attempt for an automatic retry.
  return transaction(async client => {
    await client.query('SELECT id FROM senders WHERE id=$1 FOR UPDATE', [mail.sender])
    const { rows: [result] } = await client.query(`UPDATE deliveries SET
      status=CASE WHEN status='uncertain' AND $2='retrying' THEN 'failed' ELSE $2 END,
      smtp_id=$3,detail=CASE WHEN status='uncertain' AND $2='retrying'
        THEN 'Late temporary rejection. Check the attempt before rescheduling.' ELSE $4 END,
      finished_at=CASE WHEN $2='retrying' AND status='sending' THEN NULL ELSE clock_timestamp() END,
      ready_at=CASE WHEN $2='retrying' AND status='sending'
        THEN clock_timestamp()+$5::int * interval '1 millisecond' ELSE ready_at END,
      claim_id=NULL,claim_until=NULL
      WHERE id=$1 AND status IN ('sending','uncertain') AND claim_id=$6
      RETURNING batch_id,ready_at,status`,
      [id,status,messageId,detail,Math.round(5000 * 2 ** (mail.attempt-1) + Math.random()*1000),claim.token])
    if (!result) return
    if (result.status === 'retrying') {
      await client.query('UPDATE deliveries SET next_at=ready_at WHERE id=$1', [id])
    }
    await release(client,mail.sender,result.batch_id)
    if (result.status === 'retrying') return result.ready_at.getTime() as number
  })
}

export async function recoverInterrupted() {
  const { rows } = await db.query(`SELECT d.id,b.sender_id FROM deliveries d JOIN batches b ON b.id=d.batch_id
    WHERE (d.claim_until<=now() AND d.finished_at IS NULL)
       OR (d.status='sending' AND d.claim_until IS NULL AND d.started_at<now()-interval '10 minutes')`)
  for (const row of rows) {
    await transaction(async client => {
      await client.query('SELECT id FROM senders WHERE id=$1 FOR UPDATE', [row.sender_id])
      const { rows: [item] } = await client.query(`UPDATE deliveries SET status='uncertain',
        finished_at=clock_timestamp(),claim_until=NULL,
        detail='Worker interrupted during SMTP. Verify the Ethereal capture before resending.'
        WHERE id=$1 AND status='sending' AND (claim_until<=now() OR
          (claim_until IS NULL AND started_at<now()-interval '10 minutes')) RETURNING batch_id`, [row.id])
      if (item) await release(client,row.sender_id,item.batch_id)
      else await client.query(`UPDATE deliveries SET claim_id=NULL,claim_until=NULL,published_at=NULL
        WHERE id=$1 AND claim_until<=now() AND status IN ('scheduled','deferred','retrying')`, [row.id])
    })
  }
}
