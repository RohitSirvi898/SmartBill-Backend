# SmartBill AI — Backend API & OCR Worker

SmartBill AI Backend is a TypeScript REST API and asynchronous OCR processing service built with Express 5, MongoDB/Mongoose, Redis/BullMQ, AWS S3, Google Gemini AI, Twilio Verify, and Firebase Cloud Messaging (FCM).

It powers invoice capture, reliable asynchronous AI extraction with human-in-the-loop (HITL) verification, atomic supplier ledger accounting, multi-invoice payment settlement, and privacy-conscious push notifications.

---

## Architecture Overview

The backend runs as two independent Node.js processes backed by MongoDB and Redis:

```text
React Native App
      │
      ▼  HTTPS (/api/v1)
┌──────────────────────────┐        ┌──────────────────────────┐
│  SmartBill API Server    │        │  SmartBill OCR Worker    │
│  dist/index.js           │        │  dist/workers/           │
│  (Express 5 + PM2)       │        │  invoiceWorker.main.js   │
└─────┬──────────┬─────────┘        └─────┬──────────┬─────────┘
      │          │                        │          │
      ▼          ▼                        ▼          ▼
   MongoDB     AWS S3                  Redis       Gemini AI
 (Replica Set) (Private)             (BullMQ)   (Structured OCR)
```

### Key Architectural Properties

- **Asynchronous OCR Pipeline (`202 Accepted`):** Invoice uploads persist the image to AWS S3 and create a `PROCESSING` record with a durable enqueue intent in MongoDB before returning `202`. If Redis is temporarily unavailable, a bounded reconciliation loop enqueues pending intents once Redis recovers.
- **Direct S3 Retrieval & No Expiring URLs in Queues:** BullMQ job payloads carry only invoice identifiers and processing generation numbers—never presigned URLs. Workers download directly from S3 with validated user-scoped namespaces, byte limits, and timeouts.
- **Global BullMQ Rate Limiting:** A shared BullMQ limiter caps OCR job starts at **15 jobs per 60 seconds** across workers (configurable via `INVOICE_OCR_RATE_LIMIT_MAX` and `INVOICE_OCR_RATE_LIMIT_DURATION_MS`). Producer and worker Redis connections are isolated with bounded API producer timeouts so outages fail fast without hanging HTTP requests.
- **Generation & Lease Fencing:** Every processing attempt uses a monotonically increasing `processing_generation` and conditional MongoDB claim guards so duplicate, delayed, or stale worker executions cannot overwrite `NEEDS_REVIEW`, `VERIFIED`, `PAID`, or newer retry generations.
- **HITL Verification & Ledger Consistency:** AI extraction never updates supplier balances. Only human verification (`PUT /api/v1/invoices/:id/verify`) transitions an invoice to `VERIFIED` + `UNPAID` and increments the supplier balance inside a MongoDB transaction with idempotent conditional guards.
- **Atomic Payment Settlement:** Multi-invoice payments (`POST /api/v1/payments`) validate ownership and payable state, persist payment proof to S3, mark invoices `PAID` without overwriting `VERIFIED`, and decrement supplier balances inside a transaction.
- **Privacy-Conscious Notifications:** FCM payloads include the intended recipient `accountId` and use generic notification text (no merchant names, amounts, or invoice details on lock screens). Registration uses a conditional token/registration-ID model so delayed logouts cannot erase newer sessions.

---

## Invoice Lifecycle

SmartBill V2 separates OCR processing state (`ocr_status`) from payment settlement state (`payment_status`), while maintaining backward compatibility with the legacy `status` field:

| Lifecycle Stage | `ocr_status` | `payment_status` | Financial Impact |
| :--- | :--- | :--- | :--- |
| Newly uploaded | `PROCESSING` | `NOT_APPLICABLE` | None |
| OCR succeeded | `NEEDS_REVIEW` | `NOT_APPLICABLE` | None |
| OCR permanently unreadable / failed | `FAILED` | `NOT_APPLICABLE` | None |
| Human verified | `VERIFIED` | `UNPAID` | Supplier balance incremented (once, transactional) |
| Payment settled | `VERIFIED` | `PAID` | Supplier balance decremented (once, transactional) |

Contradictory or partially populated lifecycle states are rejected consistently across hydrated document resolution, lean queries, MongoDB filters, and aggregation expressions.

---

## Tech Stack & Prerequisites

### Stack

- **Runtime & Framework:** Node.js (`>=20`), Express `5.1`, TypeScript `5.9` (ESM)
- **Database:** MongoDB (replica set required for transactions), Mongoose `8.19`
- **Queue & Caching:** Redis, BullMQ `6.3`, `ioredis`
- **AI Extraction:** Google Generative AI SDK (`@google/generative-ai`, default `gemini-3.1-flash-lite`)
- **Storage:** AWS S3 SDK (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`)
- **Auth & Messaging:** Twilio Verify, `jsonwebtoken`, `bcrypt`, Firebase Admin SDK
- **Scheduling & Uploads:** `node-cron` (optional, disabled in V2), `multer` (private temp dir outside `public/`)
- **Testing & Tooling:** Jest `30`, `ts-jest`, Supertest, `mongodb-memory-server`, ESLint, `tsx`, `tsc-alias`

### Prerequisites

- Node.js 20+
- MongoDB replica set (local or Atlas)
- Redis 6+ (local or managed)
- AWS S3 bucket and IAM credentials
- Google Gemini API key
- Twilio Verify service credentials
- Firebase Admin service account JSON (optional for FCM delivery)

---

## Project Structure

```text
Backend/
├── .env.example                 # Environment variable template
├── ecosystem.config.cjs         # PM2 config (API cluster + 1 forked worker)
├── eslint.config.mts            # ESLint configuration
├── jest.config.ts               # Unit/database Jest configuration
├── jest.integration.config.ts   # Live Redis/BullMQ integration Jest config
├── package.json
├── tsconfig.json
└── src/
    ├── app.ts                   # Express app, middleware, health & routes
    ├── index.ts                 # API server entry point
    ├── constant.ts
    ├── config/
    │   ├── env.ts               # Centralized env loader & role-based validator
    │   └── twilio.ts            # Twilio Verify client
    ├── controllers/             # Invoice, Payment, Supplier, User handlers
    ├── db/                      # MongoDB connection setup
    ├── jobs/                    # Optional legacy billing cron
    ├── middleware/              # JWT auth, error handler, private Multer config
    ├── models/                  # Invoice, Payment, Supplier, User schemas
    ├── queues/                  # BullMQ queue & isolated Redis configs
    ├── routes/                  # Express route definitions
    ├── scripts/
    │   └── migrateInvoiceLifecycle.ts  # Idempotent dry-run/apply lifecycle backfill
    ├── services/
    │   ├── invoiceEnqueue.service.ts   # Durable enqueue intents & reconciliation
    │   └── notification.service.ts     # FCM notification helper
    ├── tests/                   # Unit, DB, and Redis/BullMQ integration tests
    ├── utils/                   # S3, Gemini, Firebase, lifecycle, validation
    └── workers/
        ├── invoiceWorker.ts     # Worker processor & exported startWorker()
        └── invoiceWorker.main.ts # Dedicated executable worker entry point
```

---

## Environment Configuration

`src/config/env.ts` resolves the environment file relative to the repository root for both source (`tsx`) and compiled (`dist/`) entry points:

1. Prefers `.secrets/.env` if present.
2. Falls back to `.env` in the repository root.
3. Never overrides already-set `process.env` variables.
4. Set `SKIP_ENV_FILE=true` in CI or isolated test runs to use injected `process.env` variables exclusively.

Setup locally:

```bash
mkdir -p .secrets
cp .env.example .secrets/.env
chmod 700 .secrets
chmod 600 .secrets/.env
```

Never commit `.secrets/`, `.env`, or real credentials.

### Environment Variables

| Variable | Role | Required | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | API | No (default `8000`) | HTTP port for Express |
| `MONGODB_URL` | API, Worker | Yes | MongoDB connection string |
| `ACCESS_TOKEN_SECRET` | API | Yes | JWT signing secret for access tokens |
| `ACCESS_TOKEN_EXPIRY` | API | No (default `15m`) | Access token TTL |
| `REFRESH_TOKEN_EXPIRY_DAYS` | API | No (default `60`) | Device refresh token TTL in days |
| `CORS_ORIGIN` | API | No (default `*`) | Allowed CORS origin |
| `TWILIO_ACCOUNT_SID` | API | Yes | Twilio account SID |
| `TWILIO_AUTH_TOKEN` | API | Yes | Twilio auth token |
| `TWILIO_VERIFY_SERVICE_SID` | API | Yes | Twilio Verify service SID |
| `AWS_REGION` | API, Worker | Yes | AWS region for S3 |
| `AWS_ACCESS_KEY_ID` | API, Worker | Yes | AWS access key ID |
| `AWS_SECRET_ACCESS_KEY` | API, Worker | Yes | AWS secret access key |
| `AWS_S3_BUCKET_NAME` | API, Worker | Yes | S3 bucket name for invoices & proofs |
| `GEMINI_API_KEY` | Worker | Yes | Google Gemini API key |
| `GEMINI_MODEL` | Worker | No | Gemini model (`gemini-3.1-flash-lite`) |
| `GEMINI_TIMEOUT_MS` | Worker | No (`30000`) | Gemini request timeout (ms); retries are owned by BullMQ (`INTERNAL_GEMINI_ATTEMPTS = 1`) so every request passes through the shared limiter |
| `REDIS_URL` | API, Worker | Recommended | Redis connection URI (e.g. `redis://127.0.0.1:6379`) |
| `REDIS_HOST`, `REDIS_PORT`, `REDIS_PASSWORD` | API, Worker | Fallback | Used when `REDIS_URL` is unset |
| `INVOICE_WORKER_CONCURRENCY` | Worker | No (`2`) | BullMQ worker concurrency |
| `INVOICE_OCR_RATE_LIMIT_MAX` | Worker | No (`15`) | Max OCR jobs per rate-limit window |
| `INVOICE_OCR_RATE_LIMIT_DURATION_MS` | Worker | No (`60000`) | Rate-limit window length (ms) |
| `INVOICE_OCR_AUTO_ATTEMPTS` | API, Worker | No (`3`) | Automatic BullMQ retry attempts |
| `INVOICE_ENQUEUE_TIMEOUT_MS` | API | No (`2500`) | Bounded enqueue timeout |
| `INVOICE_QUEUE_STATUS_TIMEOUT_MS` | API, Worker | No | Bounded timeout for BullMQ queue status/diagnostics checks |
| `INVOICE_RECONCILE_INTERVAL_MS` | Worker | No (`30000`) | Durable enqueue reconciliation interval |
| `REDIS_PRODUCER_CONNECT_TIMEOUT_MS` | API | No (`2000`) | API producer Redis connect timeout |
| `REDIS_PRODUCER_COMMAND_TIMEOUT_MS` | API | No (`2000`) | API producer Redis command timeout |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | API, Worker | Optional | Single-line Firebase Admin service account JSON |
| `ENABLE_BILLING_CRON` | API | No (`false`) | Keep `false` in V2 (client uses local Notifee reminders) |
| `UPLOAD_TEMP_DIR` | API | No (`tmp/uploads`) | Private temp dir (must stay outside `public/`) |
| `MAX_UPLOAD_SIZE_BYTES` | API | No (`10485760`) | Max upload size (10 MB) |
| `MAX_UPLOAD_FIELDS` | API | No (`20`) | Max multipart fields |
| `MAX_UPLOAD_PARTS` | API | No (`25`) | Max multipart parts |
| `OPS_ADMIN_TOKEN` | API | Optional | Token required for `/api/v1/invoices/ops/status` |
| `SKIP_ENV_FILE` | All | Optional | Set `true` to ignore `.secrets/.env` and `.env` |

Startup calls `assertRuntimeEnv("api")` or `assertRuntimeEnv("worker")` before connecting to MongoDB or processing jobs, failing fast if required variables are missing.

---

## API Reference

Base prefix: `/api/v1`

### Health

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` / `POST` | `/health` | No | Returns `200 { "status": "ok" }` |

### Users & Authentication (`/api/v1/users`)

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/send` | No | Send SMS OTP via Twilio Verify |
| `POST` | `/verify` | No | Verify OTP (`deviceId` required) and issue access/refresh tokens |
| `POST` | `/refresh-token` | No | Rotate/refresh access token for a device session |
| `PUT` | `/update` | JWT | Update user profile & business metadata |
| `POST` | `/update-fcm-token` | JWT | Register or conditionally clear FCM token with registration ID |
| `GET` | `/active-sessions` | JWT | List active device sessions |
| `POST` | `/logout-device` | JWT | Revoke session for a specific device |
| `POST` | `/logout-all` | JWT | Revoke all device sessions |

### Invoices (`/api/v1/invoices`)

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/create` | JWT | Upload invoice (`multipart/form-data`, field `file`), persist intent, return `202` |
| `POST` | `/save` | JWT | Legacy-compatible save routed through authorized upload & atomic verification |
| `GET` | `/` | JWT | Dashboard summary and filtered invoice lists (supports `?status=NEEDS_REVIEW\|FAILED\|PROCESSING`) |
| `GET` | `/reminders/eligible` | JWT | Eligible unpaid verified invoices with authoritative due dates for local Notifee reminders |
| `GET` | `/ops/status` | JWT + `x-ops-token` | Protected queue/worker operational diagnostics (requires `OPS_ADMIN_TOKEN`) |
| `GET` | `/supplier/:supplier_id` | JWT | List invoices for a supplier |
| `GET` | `/:invoice_id` | JWT | Invoice detail with freshly signed S3 view URL |
| `PUT` | `/:id/verify` | JWT | Atomically verify invoice (`VERIFIED` / `UNPAID`) and update supplier balance |
| `POST` | `/:id/retry` | JWT | Retry OCR on a `FAILED` invoice (optional replacement `file` upload) |
| `POST` | `/:id/manual-review` | JWT | Move a `FAILED` invoice to `NEEDS_REVIEW` without changing balances |

### Payments (`/api/v1/payments`)

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/` | JWT | Transactionally settle one or more payable invoices with required proof upload (`file`) |
| `GET` | `/` | JWT | List authenticated user's payments |
| `GET` | `/:payment_id` | JWT | Payment detail with signed proof URL and linked invoices |

### Suppliers (`/api/v1/suppliers`)

| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/` | JWT | Aggregated supplier directory with balances and invoice counts |

---

## Running Locally

### Install Dependencies

```bash
npm install
```

### Development (Two Terminals)

```bash
# Terminal 1: API server (live reload)
npm run dev

# Terminal 2: Dedicated invoice OCR worker
npm run worker:invoices
```

### Production Build & Start

```bash
# Compile TypeScript and rewrite path aliases
npm run build

# Start API server
npm start

# Start dedicated invoice worker (separate process)
npm run start:worker:invoices
```

> **Important:** Always run the worker via `dist/workers/invoiceWorker.main.js` (or `src/workers/invoiceWorker.main.ts`). Importing `invoiceWorker.ts` does not auto-start the worker, keeping Jest imports safe and supporting PM2 fork mode cleanly.

---

## Testing & Verification

```bash
# TypeScript type-check
npx tsc --noEmit

# Production build
npm run build

# Unit & database test suites (uses mongodb-memory-server; Docker not required)
npm test

# Live Redis/BullMQ integration suite (uses disposable localhost Redis via Docker)
npm run test:integration

# Lint modified files
npx eslint <files>

# Whitespace check
git diff --check
```

---

## Database Migration & Backups

### Lifecycle Backfill Script

`src/scripts/migrateInvoiceLifecycle.ts` idempotently backfills `ocr_status` and `payment_status` on historical documents missing either field without modifying legacy `status` or recalculating supplier balances. It defaults to **dry-run mode**.

```bash
# Read-only dry run (default)
npx tsx src/scripts/migrateInvoiceLifecycle.ts

# Apply changes only after verifying a recoverable backup and reviewing conflicts
npx tsx src/scripts/migrateInvoiceLifecycle.ts --apply
```

Contradictory or historical `PROCESSING` records without enqueue metadata are reported for manual review and are never silently auto-repaired.

### Backup & Restore Discipline

- Take a logical backup with `mongodump` to a protected path outside the Git repository (`chmod 600`), passing connection strings via secure config/environment (never logged or echoed in CLI args).
- Record timestamp, archive size, and SHA-256 checksum.
- Verify restorability using an isolated temporary MongoDB instance before running any write migration.
- Retain an off-host copy separate from the production EC2 instance.

---

## PM2 Production Deployment & Rollback

### Process Topology

Production on EC2 runs two single-instance forked PM2 processes with `ENABLE_BILLING_CRON=false`:

- `smartbill-api` — `dist/index.js` (`fork`, `1` instance)
- `smartbill-invoice-worker` — `dist/workers/invoiceWorker.main.js` (`fork`, `1` instance)

> **Warning:** `ecosystem.config.cjs` ships with a generic cluster configuration (`smartbill_server` with `instances: "max"` and `smartbill_invoice_worker` with `instances: 1`). Do **not** run `pm2 start ecosystem.config.cjs` alongside the existing `smartbill-api` / `smartbill-invoice-worker` production processes, or duplicate processes and memory exhaustion can occur on small instances.

```bash
# Build release
npm ci
npm run build

# Start single-instance production processes
pm2 start dist/index.js --name smartbill-api
pm2 start dist/workers/invoiceWorker.main.js --name smartbill-invoice-worker

# Verify status and logs
pm2 list
pm2 logs smartbill-invoice-worker --lines 50
redis-cli CLIENT LIST | wc -l
curl -fsS http://127.0.0.1:8000/api/v1/health

# Persist process list across reboots
pm2 save
```

> Confirm the worker log prints `MongoDB connect !!` and `Invoice worker ready`, and confirm Redis shows active worker connections.

### Rollback

- Keep the previous release directory intact (including its compiled `dist/` and `node_modules/`). Do not assume `git checkout` alone restores compiled artifacts.
- To roll back, repoint PM2 to the previous release's `dist/index.js`, restore prior env configuration if needed, verify `/api/v1/health` returns `200`, and run `pm2 save`.
- Because V2 preserves backward-compatible legacy `status` values and keeps `migrateInvoiceLifecycle.ts` additive, historical data remains compatible with prior releases.

---

## Known Limitations

- **Single FCM token per user account:** The current model stores one `fcmToken` (with a registration ID for safe conditional cleanup) per user rather than a multi-device token table.
- **Single-instance worker scaling:** Production starts with 1 forked worker; BullMQ rate limiting coordinates across workers if scaled later, but memory on small EC2 instances (`~1 GB RAM`) warrants swap and monitoring.
- **Billing cron disabled in V2:** Legacy server-side due-date cron (`ENABLE_BILLING_CRON=false`) is disabled in favor of privacy-preserving, offline-first local Notifee reminders on the Android client.
- **Historical `PROCESSING` records:** Any legacy `PROCESSING` invoices created before durable enqueue metadata existed require bounded manual inspection rather than automatic replay.
- **Legacy `public/` static middleware:** `src/app.ts` still mounts `express.static("public")` (while explicitly returning `404` for `/temp`); all uploads strictly use `UPLOAD_TEMP_DIR` outside `public/`.

---

## License

ISC License — Author: **Rohit Sirvi**.
