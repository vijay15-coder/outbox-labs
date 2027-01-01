import { isolated } from './isolated.ts'
isolated()
const { reserve,beginSubmission } = await import('../backend/admission.ts')
const { deliver } = await import('../backend/deliver.ts')
const [id,phase] = process.argv.slice(2)
if (phase==='after') {
  await deliver(id,async () => {
    // Simulated external acceptance, no durable worker result.
    process.send!('recorded', () => process.exit(22))
    return new Promise<string>(()=>{})
  })
} else {
  const claim = await reserve(id)
  if (claim && typeof claim!=='number') process.exit(21)
}
process.exit(1)
