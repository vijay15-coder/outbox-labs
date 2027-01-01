# ReachInbox email scheduler

Implementation brief and acceptance plan · 48-hour assignment

The product takes a list of leads and one message, schedules an individual delivery for each recipient, and shows the user what is pending and what happened. The business context describes a larger outreach product. The deliverable ends at scheduling, simulated SMTP submission, and delivery history.

## 1. Scope and evidence

The assignment supplies the hard constraints and submission rules. The four-page candidate guide adds recommended structure, example routes and evaluator priorities. The [Figma design](https://www.figma.com/design/kOTwGlESjijCYnMgtHfvfU/Outbox-Labs-Assignment?node-id=59-4050) was inaccessible during analysis. The four supplied screenshots cover seven visual states. Exact fonts, dimensions, breakpoints, additional frames and prototype interactions remain unverified.

| Area | Required | Proposed implementation |
| --- | --- | --- |
| API | TypeScript, Express.js, relational persistence | Express, PostgreSQL, migrations, runtime validation and typed responses |
| Scheduling | Persistent Redis and BullMQ, delayed delivery, no cron of any kind | Separate worker process, durable handoff from PostgreSQL, one job per delivery |
| SMTP | Ethereal Email, multiple senders | Nodemailer with at least two configured Ethereal accounts, chosen in From |
| Throughput | Configurable concurrency, minimum gap, shared configurable hourly quota, automatic deferral | Shared per-sender controls in PostgreSQL plus batch settings, enforced when work becomes due |
| Frontend | React or Next.js, modern styling, real Google OAuth, close visual match | React, TypeScript, Vite, Tailwind CSS and reusable components |
| Infrastructure | Redis and PostgreSQL or MySQL, Docker recommended | Docker Compose, persistent volumes, health checks, separate API and worker commands |
| Review | Private repository, two reviewers, README, original code, demo up to five minutes, assumptions | One monorepo with backend and frontend folders and reproducible setup |

Docker, the ORM, exact endpoints, default numerical limits, and a modal versus a separate page are choices. TypeScript is mandatory on the backend and strongly preferred on the frontend. The load demonstration is a bonus. The load behavior itself is required.

## 2. User journey and design inventory

Use the white application frames as the visual reference. The dark canvas, frame captions and selection outline belong to the design viewer. Preserve the compact typography, light dividers, rounded pale-gray fields, green outlines, mint selection background and generous white space. Use live account data, counts and timestamps.

| Screenshot ending | Visible details | Functional interpretation |
| --- | --- | --- |
| 122056 | Centered bordered Login card, Google logo and pale green button, divider, Email ID, Password and green Login | Implement real Google sign-in, progress, cancellation and retry. The brief specifies Google only. Password authentication would need a separate working signup/login flow. Omit inactive fields for the first release and document the visual difference. |
| 122109 | Pixel-style wordmark, profile photo, name, email, chevron, outlined Compose, CORE label, clock and paper-plane navigation, right-aligned counts | Default to Scheduled after login. Put logout in the profile dropdown. Keep the profile at the top of the sidebar on desktop and accessible from a compact header on small screens. |
| 122109 | Search bar, filter, refresh, recipient, orange clock badge, bold subject, muted preview, thin separators and star | Use compact list rows. Show the actual recipient email even when a display name exists. Make status and full local time accessible. Search by recipient or subject, filter by status and refresh the current list if these controls ship. |
| 122136 upper left | Sent selected, gray Sent badges, recipient, subject and preview | Include sent time and distinct failed status as required by the brief. Use actual failure time for failed rows. Keep counts consistent with the list, including failures in history. |
| 122136 upper right | Back arrow, subject, sender avatar and address, recipient, date, formatted body, images, star, archive and trash icons | A read-only message detail view is a useful visual extension. Attachments, archive and deletion require extra storage or lifecycle rules. The written requirements cover viewing scheduled and sent emails. |
| 122136 lower left and right | Full-page Compose New Email, back arrow, From dropdown, editable To, Upload List, recipient chips and overflow count, Subject, Delay between 2 emails, Hourly Limit, editor, formatting toolbar, attachment and clock icons, Send Later | Support typed recipients and CSV/TXT upload, select an authorized sender, show valid total and invalid/duplicate counts. Include seconds in the delay label. Keep the message if validation or scheduling fails. |
| 122146 | Top-right Send Later popover with calendar, Pick date & time, Tomorrow, tomorrow at 10 AM, 11 AM and 3 PM, Cancel and Done. Header action reads Send. | Proposed behavior: a bare Tomorrow preserves local clock time on the next calendar date. Done applies the selection. Cancel restores the preceding selection. Show the chosen time and zone before the final Schedule action. Use the same backend for immediate sends if added. |

Visual extras include password login, stars, rich-text controls, attachments, inbox-like detail actions and instant send. Prioritize the working required flow and visual layout. Every visible action should work or be clearly unavailable. The screenshots omit several required states. Include loading, empty, errors with retry, scheduling in progress, success feedback, upload errors, failed SMTP and hourly deferral. Use keyboard-accessible controls, focus return on popover close, readable status text alongside color and responsive layouts.

## 3. Identity, senders and recipient input

- Register a Google web client with the exact callback URI. Request openid, email and profile. Verify state, validate the ID token with a maintained library, use the Google subject as the account identity, establish a server-side session, then redirect to the dashboard. Handle denied consent, expired sessions and logout. Protect write requests against CSRF, use HttpOnly cookies and Secure cookies over HTTPS. Keep the session store persistent across API restarts. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [Express sessions](https://expressjs.com/en/resources/middleware/session.html)
- Google identifies the dashboard user. The From dropdown selects an authorized Ethereal SMTP identity. Bind each sender ID to its own credentials on the server. Check access on every request and scope records, counts and searches to the signed-in user. Logout ends dashboard access while accepted deliveries continue. [Ethereal](https://ethereal.email/)
- Parse quoted CSV, header or single-column files, UTF-8 BOM, CRLF, blank lines, whitespace and text lists. For a multi-column CSV, prefer an email header or ask for a column. Count unique valid recipients, show skipped rows and let the user inspect the result. Merge manual entries and imports. Preserve first-seen order. Trim spaces and normalize the domain. Preserve local-part case and plus tags. Deduplicate within the batch. A separate intentional batch may reuse an address. [CSV parsing](https://www.papaparse.com/docs)
- Apply file size, recipient count and field length bounds that accommodate 1,000+ leads. Revalidate on the server. Reject empty recipients, malformed addresses, newline injection in headers, blank subject/body, unauthorized sender, invalid or past start time, nonfinite values and invalid limits. A delayed API retry for an already accepted request returns the original result even if its start time has passed.
- Show local time and timezone. Send an ISO timestamp with an explicit offset, store UTC instants, display local time with date and zone. Validate nonexistent or ambiguous local times. Use the same interpretation for presets and manual dates. [PostgreSQL time types](https://www.postgresql.org/docs/current/datatype-datetime.html)

## 4. Proposed API and durable data

| Route | Contract |
| --- | --- |
| GET /api/auth/google and GET /api/auth/callback | Start Google sign-in and complete the verified session |
| GET /api/me and POST /api/auth/logout | Return name, email and avatar, or invalidate the session |
| GET /api/senders | Return allowed sender IDs, labels and addresses |
| POST /api/emails/schedule | Accept Idempotency-Key, senderId, recipients, subject, body, startAt, delaySeconds and hourlyLimit. Return 202 after durable commit with batch ID, accepted count and effective settings. |
| GET /api/emails/scheduled | Return user-owned pending rows, original schedule, next eligible time, status and counts |
| GET /api/emails/sent | Return user-owned sent and failed rows with actual event time and safe failure details. Clearly surface unresolved attempts separately. |

Use shared TypeScript request and response types, stable cursor pagination and indexed filters. Sort scheduled by next time then ID, history by most recent outcome then ID. Return structured errors with field details. Use 401 for expired sessions, 403 for unauthorized senders, 409 for a reused key with changed payload, 422 for validation and 503 when durable acceptance is unavailable. The dashboard should refresh as jobs change status without requiring a page reload.

| Table | Important fields and constraints |
| --- | --- |
| users, sessions, sender_access | Unique Google subject, profile, session expiry, sender authorization |
| senders | Address, credential reference, enabled state, shared pacing state |
| batches | Owner, sender, subject/body, start, gap, cap, request key and payload fingerprint. Unique owner plus request key. |
| deliveries | ID, batch, recipient, ordinal, requested time, next eligible time, state, claim token, attempt count, last error, SMTP ID, sent/failed timestamps. Unique recipient per batch. |
| outbox | Delivery ID, operation version, desired execution time, publish state and claim expiry |
| quota windows and attempts | Sender and batch usage by UTC hour, next allowed start, attempt identifier, timestamp and outcome |

Keep message content in PostgreSQL and pass only the delivery ID and necessary scheduling metadata to BullMQ. Index owner/status/time, sender/due time, and pending outbox work. Retain delivery history independently of queue cleanup. Redact credentials and message bodies from logs.

## 5. Scheduling algorithm and restart behavior

1. Generate one request key per compose submission and reuse it on uncertain retries. A single PostgreSQL transaction creates the batch, deliveries and outbox rows. A unique key handles concurrent duplicate requests. Respond after commit without waiting for SMTP or a sequence of Redis calls. [PostgreSQL conflict handling](https://www.postgresql.org/docs/current/sql-insert.html)
2. A continuous outbox consumer wakes on database notifications and drains pending work on startup, reconnect and lease expiry. Use bounded batches and locks to share work. A notification is only a wake-up signal. The rows persist through outages. This handoff uses no cron. [Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) · [PostgreSQL row locking](https://www.postgresql.org/docs/current/sql-select.html)
3. Publish delayed jobs in chunks with stable IDs such as mail-<deliveryUUID> and delay equal to max(0, nextEligibleAt minus current time). Acknowledge publication after Redis accepts the jobs. A crash between publish and acknowledgement reuses the same ID. Queue IDs help while retained. The database remains the final guard after job cleanup. [Bulk enqueue](https://docs.bullmq.io/guide/queues/adding-bulks) · [Job IDs](https://docs.bullmq.io/guide/jobs/job-ids)
4. Workers reload the record, skip terminal states, check due time, claim atomically and apply shared limits. Commit the claim before SMTP. Keep the transaction short. If blocked, persist the next eligible time, move the active job to delayed using its lock token and signal DelayedError. Recover interrupted moves from durable state. Quota deferral consumes no SMTP retry budget. [BullMQ processing steps](https://docs.bullmq.io/patterns/process-step-jobs)
5. Submit one recipient per SMTP envelope. On acceptance store the message ID and actual acceptance time. Record permanent rejection as failed. Retry only definite transient failures using bounded exponential backoff and jitter. Each retry must pass the limiter again. [BullMQ retry handling](https://docs.bullmq.io/guide/retrying-failing-jobs)
6. Persist PostgreSQL and Redis volumes. Enable Redis AOF and noeviction. On shutdown stop accepting work and drain active jobs. On startup or Redis recovery, reconcile pending deliveries with missing jobs in chunks. Reuse existing jobs, repair failed queue entries when safe and preserve original due times. Handle stale in-flight attempts separately. [Redis durability](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/) · [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production) · [Worker shutdown](https://docs.bullmq.io/guide/workers/graceful-shutdown)

### Failure boundaries

| Interruption | Recovery and acceptance condition |
| --- | --- |
| Before database commit | No partial batch. A retry may create it. |
| After commit, before Redis accepts | Outbox survives. On recovery the batch appears once and receives jobs. |
| After Redis accepts, before outbox acknowledgement | Repeat publication safely by stable ID and check delivery state. |
| Worker stopped before the due time | Start again before the deadline and observe the original schedule. If offline past the due time, send as soon as allowed and show lateness. |
| Worker dies before irreversible SMTP work | Reclaim an expired pre-send lease with a new token. A stale worker must fail its conditional transition to sending. |
| SMTP may have accepted, but the result is missing | Mark as needs review after timeout, retain attempt evidence and block blind retries. Check the Ethereal capture before any manual retry. |
| Sent persisted, queue acknowledgement lost | Replayed job sees sent and exits without SMTP. |

SMTP acceptance and a PostgreSQL write cannot share one atomic commit. The guide's check-send-update example leaves a crash window. A stable Message-ID aids investigation. Standard SMTP cannot guarantee both zero duplicates and zero lost sends in every crash. The proposed policy favors duplicate prevention and exposes uncertainty to the operator. A single Ethereal capture is the observable success criterion. [SMTP timeout and duplicate handling, RFC 5321 §4.5.3.2.6](https://www.rfc-editor.org/rfc/rfc5321.html#section-4.5.3.2.6)

## 6. Concurrency, delay and load

Proposed defaults are illustrative. Configure WORKER_CONCURRENCY=5 per process, MIN_SEND_DELAY_MS=2000 and MAX_EMAILS_PER_HOUR_PER_SENDER=200. The assignment permits global or per-sender limits. Use per-sender limits so independent accounts can progress concurrently. A batch can request a longer gap or lower hourly cap. Display effective values and reject settings outside the permitted range.

- Plan recipient i at start plus i times the batch gap, starting at zero. Apply hourly spillover during planning. Recheck when work is due because other batches, retries and downtime can change capacity.
- Use one shared sender gate across workers. Serialize admission for each sender with database row locks in consistent order. Check sender and batch limits together using database time. Reserve capacity and record the attempt atomically. Use an in-flight guard per sender and wait for the configured gap after completion before the next submission for that sender. Enforce a longer batch gap independently. Other senders run in parallel. Conservative spacing lowers throughput when SMTP is slow.
- Use fixed UTC clock hours [HH:00, next HH:00). Count admitted SMTP attempts conservatively, including failures, so a crash cannot free a possibly used slot. Skip quota consumption for simple deferrals. Clock-hour windows allow traffic on both sides of an hour boundary. The minimum gap still applies.
- If blocked, compute the latest of the requested time, sender and batch pacing times, retry time and applicable next-hour boundaries. Assign distinct projected slots in original due-time and upload order. Update the dashboard. Recheck at execution. Keep blocked jobs delayed and release the worker immediately. Preserve order where possible and avoid waking every deferred job at the same instant. [BullMQ delayed jobs](https://docs.bullmq.io/guide/jobs/delayed) · [FIFO and parallel workers](https://docs.bullmq.io/guide/jobs/fifo)
- Load example: 1,000 recipients, one free sender, 10:00 UTC start, 2-second gap, 200 per hour, negligible SMTP latency. Rows 1–200 start around 10:00–10:06:38. Row 201 becomes eligible at 11:00, row 401 at 12:00, row 601 at 13:00, row 801 at 14:00. Row 1,000 is eligible around 14:06:38. Longer SMTP calls or retries push this later. A 20-second gap alone fits at most 180 starts in a full hour.

## 7. Verification checklist

| Test | Pass condition |
| --- | --- |
| Google OAuth | Real sign-in returns to dashboard with correct name, email and avatar. Denial, expired session and logout work. Another user cannot read or schedule against unauthorized resources. |
| Compose and parsing | CSV with quoted names, duplicate rows, blank lines, invalid entries and TXT leads produces the same valid count at preview and submit. All-invalid input is blocked. |
| Scheduling | Verify custom time, tomorrow presets, cancel, timezone conversion, past time, missing subject/body, invalid limits and double click. One request key creates exactly one batch. |
| Multiple senders | Two configured accounts produce separate Ethereal captures with correct From, To, subject and body. Verify no recipient sees the rest of the list. |
| Dashboard | Both tabs show correct counts, time, recipient, subject and status. Loading, empty, error, retry, long subjects, failed sends, deferrals and refresh work. Compare against screenshots. |
| Restart | Schedule successive emails, send one, stop API and workers, restart before another is due. Verify original timestamps, counts and exactly one Ethereal capture per successful delivery. Repeat with a job overdue. |
| Crash recovery | Inject failures at each boundary in section 5. Check database state, queue and SMTP submission count. Verify no blind retry after uncertain acceptance. |
| Parallel workers | Run two worker processes with concurrency above one. Race jobs for the last hourly slot. Only one gets it. Log actual per-sender gaps and check that two different senders progress. |
| Hour rollover | Configure a low cap, submit more than the cap and cross the real UTC hour boundary or use a controlled test clock. Verify deferred rows return automatically in order without failed attempts. |
| Load | Exercise 1,000+ jobs using isolated test SMTP instrumentation. Measure API acceptance time, unique rows, queue counts, attempts, deferrals and duplicates. Use Ethereal for the end-to-end demonstration. |
| Dependency failures | Stop Redis during publication, restart workers, simulate SMTP rejection and retry, restart Redis with persistence and test missing-job recovery. Database outage must prevent a false success response. |

## 8. Delivery plan

| Elapsed hours | Deliverable |
| --- | --- |
| 0–4 | Monorepo, Docker health checks and volumes, Google callback setup, two Ethereal accounts, environment examples and SMTP smoke test |
| 4–14 | Database migrations, authentication and ownership, schedule and list APIs, outbox, delayed jobs and a working SMTP path |
| 14–24 | Shared limits, restart recovery, concurrent claims, failure classification, tests against Redis and PostgreSQL |
| 24–36 | React dashboard, Google login, compose and file parsing, Send Later, lists, feedback and visual comparison |
| 36–43 | End-to-end tests, restart recording rehearsal, 1,000-job test, fixes and documentation |
| 43–48 | Fresh setup verification, final recording, access verification and submission buffer |

README coverage should include prerequisites, installation, migrations, Docker startup, Redis persistence, separate API and worker commands, frontend startup, Google redirect URI, sessions, Ethereal account setup, environment variables, API examples, schema and queue flow, recovery, concurrency, limits, retry policy, test commands, feature mapping, assumptions and trade-offs. Provide .env.example with placeholders. Keep credentials, sessions and real lead files private. [Docker Compose readiness](https://docs.docker.com/compose/how-tos/startup-order/)

Demo outline, target 4 minutes 30 seconds:

1. 0:00–0:35. Sign in with Google and show both folders.
2. 0:35–1:30. Choose a sender, upload a small CSV, demonstrate the valid count, enter subject/body and choose a near-future start, delay and hourly limit.
3. 1:30–2:10. Show Scheduled, allow the first send and show Sent plus Ethereal capture.
4. 2:10–3:30. Stop the API and worker while another email is pending. Restart before it is due. Show the original time, the new result and one capture for each message.
5. 3:30–4:30. Show the gap between attempts and an excess row deferred to the next hour. Show the documented trade-offs and repository setup.

Submit original work in a private GitHub repository. Use the two reviewer handles verbatim from the original assignment, verify the account identities and invitation status, and ensure reviewers can access the demo. The 48-hour deadline runs from receipt. An exact due timestamp requires the receipt time.
