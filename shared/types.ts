export type Sender = { id: string; address: string }
export type Profile = { name: string; email: string; picture: string }
export type Account = Profile & { senders: Sender[]; minDelay: number; maxHourly: number }
export type Draft = {
  senderId: string
  recipients: string[]
  subject: string
  body: string
  startAt: string
  delaySeconds: number
  hourlyLimit: number
}
export type Receipt = { batchId: string; accepted: number; delaySeconds: number; hourlyLimit: number }
export type Folder = 'scheduled' | 'sent'
export type Status = 'scheduled' | 'deferred' | 'retrying' | 'sending' | 'sent' | 'failed' | 'uncertain'
export type Mail = {
  id: string; recipient: string; subject: string; body: string; sender: string
  requestedAt: string; nextAt: string; finishedAt: string | null
  status: Status; detail: string | null; starred: boolean
}
export type MailPage = { rows: Mail[]; counts: Record<Folder, number>; total: number; nextCursor: string | null }
