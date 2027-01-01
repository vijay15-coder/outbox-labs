// Use the installed Windows bsdtar. Never recurse over the workspace.
import { copyFileSync, constants, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../',import.meta.url))
const manifest = [
  '.gitignore', '.github/workflows/check.yml', 'README.md', 'REQUIREMENTS.md', 'ReachInbox-audit.md',
  'package.json', 'package-lock.json', 'tsconfig.json', 'scripts/review.mjs',
  'backend/admission.ts', 'backend/api.ts', 'backend/config.ts', 'backend/db.ts', 'backend/deliver.ts',
  'backend/domain.ts', 'backend/migrate.ts', 'backend/queue.ts', 'backend/schedule.ts',
  'backend/schema.sql', 'backend/senders.ts', 'backend/setup.ts', 'backend/worker.ts',
  'frontend/api.ts', 'frontend/Compose.tsx', 'frontend/Dashboard.tsx', 'frontend/import.ts',
  'frontend/index.html', 'frontend/main.tsx', 'frontend/style.css', 'frontend/submission.ts',
  'frontend/vite.config.ts', 'shared/leads.ts', 'shared/types.ts', 'tests/crash-fixture.ts',
  'tests/domain.test.ts', 'tests/fake-worker.ts', 'tests/integration.test.ts',
  'tests/isolated.ts', 'tests/regression.test.ts'
]
const work = mkdtempSync(join(root, '.audit-build-review-'))
const stage = join(work,'review')
try {
  for (const name of manifest) {
    const destination = join(stage,name)
    mkdirSync(dirname(destination),{recursive:true})
    copyFileSync(join(root,name),destination,constants.COPYFILE_EXCL)
  }
  const compose = readFileSync(join(root,'compose.yaml'),'utf8')
  writeFileSync(join(stage,'compose.yaml'),compose.replace(/^      POSTGRES_PASSWORD:.*$/m,
    '      POSTGRES_PASSWORD: local-fixture'))
  writeFileSync(join(stage,'.env.example'),[
    'DATABASE_URL=postgres://outbox:local-fixture@127.0.0.1:5432/outbox',
    'REDIS_HOST=127.0.0.1','REDIS_PORT=6379','PORT=3000','APP_ORIGIN=http://localhost:5173',
    'SESSION_SECRET=','GOOGLE_CLIENT_ID=','GOOGLE_CLIENT_SECRET=','ETHEREAL_SENDERS=[]',
    'WORKER_CONCURRENCY=5','MIN_SEND_DELAY_MS=2000','MAX_EMAILS_PER_HOUR_PER_SENDER=200',''
  ].join('\n'))
  mkdirSync(join(stage,'examples'))
  writeFileSync(join(stage,'examples/demo.csv'),[
    'name,email','"Demo, One",one@example.org','Two,two@example.org','Duplicate,one@EXAMPLE.ORG',
    'Invalid,missing-domain','Three,three@example.org',''
  ].join('\n'))
  const archive = join(work,'source.zip')
  const names = [...manifest,'compose.yaml','.env.example','examples/demo.csv']
  execFileSync('tar.exe',['-a','-cf',archive,'--',...names],{cwd:stage})
  const entries = execFileSync('tar.exe',['-tf',archive],{encoding:'utf8'}).trim().split(/\r?\n/)
  if (names.length!==entries.length || names.some(name => !entries.includes(name))) {
    throw new Error('Review archive failed the manifest check')
  }
  copyFileSync(archive,join(root,'Outbox-reviewed.zip'),constants.COPYFILE_EXCL)
  console.log('Validated '+entries.length+' review files, including the lockfile.')
} finally {
  rmSync(work,{recursive:true,force:true})
}
