# Distributed Job Scheduling Platform

A production-ready, highly reliable distributed job scheduling platform designed for PostgreSQL (Supabase) as the single source of record. 

This platform handles immediate, delayed, recurring (cron), and batch jobs. It implements concurrency limits per queue (using advisory and row locks), atomic claiming (`FOR UPDATE SKIP LOCKED`), heartbeats, worker failure sweep reclamation, and Dead Letter Queue (DLQ) routing.

---

## 🏗️ Architecture Summary

- **Stateless API Layer**: Handles queue management, job submission (with idempotency, cron expressions, and batch operations), log queries, and worker registrations.
- **Worker Daemon**: Independently polls unpaused queues, checks concurrency capacity, atomically claims available jobs, executes tasks, and reports heartbeats.
- **Scheduler Daemon**: Lightweight cron-tick process that scans scheduled cron jobs and creates execution targets.
- **Sweeper Daemon**: Scans worker records and reclaims abandoned tasks from crashed or stalled worker nodes.
- **WebSocket Gateway**: Integrates with PostgreSQL's `LISTEN/NOTIFY` protocol to deliver real-time state changes to connected dashboards.

---

## 🚀 Setup Instructions

### 1. Database Setup (Supabase)
1. Go to your [Supabase Dashboard](https://supabase.com) and create a new project.
2. Navigate to the **SQL Editor** tab.
3. Open `schema.sql` from this repository, copy its content, paste it into the editor, and click **Run**.
4. Navigate to your project settings under **Database** and copy the **Connection string** (URI format, starting with `postgresql://` or `postgres://`).

### 2. Install Backend Dependencies
In your local workspace directory, run:
```bash
npm install
```

### 3. Configure Environment Variables
Create a `.env` file in the project root:
```env
DATABASE_URL=your_supabase_connection_string_here
JWT_SECRET=your_super_secret_jwt_key
PORT=3000
```

---

## 🛠️ Running Services

You can run individual microservices in separate terminal sessions:

```bash
# Start the stateless REST API & WebSocket server
npm run api

# Start the worker daemon
npm run worker

# Start the cron-scheduler tick process
npm run scheduler

# Start the worker crash sweeper
npm run sweeper
```

### 🧪 Automated Integration Verification
We have built an end-to-end integration test runner. To execute the automated verification suite:
```bash
npm run verify
```

---

## 📡 API Verification (cURL / Postman Commands)

### 1. Onboard / Register Tenant (Generates Organization, User, Project, default Queue, and project API Key)
```bash
curl -X POST http://localhost:3000/api/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{
    "email": "owner@codity.com",
    "password": "securepassword123",
    "org_name": "Acme Corp",
    "project_name": "Production Scheduler"
  }'
```
> **Note**: Take note of the `token` (User JWT) and the `project.api_key` (Worker authentication) returned in the response.

### 2. Login User
```bash
curl -X POST http://localhost:3000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{
    "email": "owner@codity.com",
    "password": "securepassword123"
  }'
```

### 3. Create a Project Queue (Requires User JWT authorization)
Replace `{PROJECT_ID}` with the project ID returned during registration, and `{USER_JWT}` with the token:
```bash
curl -X POST http://localhost:3000/api/v1/projects/{PROJECT_ID}/queues \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {USER_JWT}" \
  -d '{
    "name": "high-priority-billing",
    "concurrency_limit": 3
  }'
```

### 4. Pause or Resume a Queue
Replace `{QUEUE_ID}` with your queue's ID:
```bash
curl -X PATCH http://localhost:3000/api/v1/queues/{QUEUE_ID} \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {USER_JWT}" \
  -d '{
    "is_paused": true
  }'
```

### 5. Submit an Immediate Job (Idempotency and API-Key Authorized)
Replace `{QUEUE_ID}` with the queue ID, and `{PROJECT_API_KEY}` with the project's API key:
```bash
curl -X POST http://localhost:3000/api/v1/queues/{QUEUE_ID}/jobs \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {PROJECT_API_KEY}" \
  -d '{
    "payload": { "transaction_id": "tx_998877", "amount": 250.00 },
    "priority": 10,
    "idempotency_key": "payment_tx_998877"
  }'
```

### 6. Submit a Delayed Job
```bash
# Set run_at to a UTC timestamp in the future
curl -X POST http://localhost:3000/api/v1/queues/{QUEUE_ID}/jobs \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {PROJECT_API_KEY}" \
  -d '{
    "payload": { "backup_id": "bk_daily" },
    "run_at": "2026-12-31T23:59:59.000Z"
  }'
```

### 7. Submit a Batch of Jobs
```bash
curl -X POST http://localhost:3000/api/v1/queues/{QUEUE_ID}/jobs \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {PROJECT_API_KEY}" \
  -d '[
    { "payload": { "task_index": 1, "duration": 500 } },
    { "payload": { "task_index": 2, "duration": 800 } },
    { "payload": { "task_index": 3, "duration": 1200 } }
  ]'
```

### 8. Create a Recurring Scheduled Cron Job
```bash
curl -X POST http://localhost:3000/api/v1/queues/{QUEUE_ID}/jobs \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer {PROJECT_API_KEY}" \
  -d '{
    "cron": "*/5 * * * *",
    "name": "Every 5 Minutes DB Cleanup",
    "payload": { "action": "vacuum" }
  }'
```

### 9. Get Job Execution History and Logs
Replace `{JOB_ID}` with the job's ID:
```bash
curl -X GET http://localhost:3000/api/v1/jobs/{JOB_ID} \
  -H "Authorization: Bearer {PROJECT_API_KEY}"
```

### 10. Manually Requeue a Failed Job / DLQ Entry
```bash
curl -X POST http://localhost:3000/api/v1/jobs/{JOB_ID}/retry \
  -H "Authorization: Bearer {PROJECT_API_KEY}"
```

### 11. Retrieve Queue Statistics
```bash
curl -X GET http://localhost:3000/api/v1/queues/{QUEUE_ID}/stats \
  -H "Authorization: Bearer {USER_JWT}"
```

### 12. List Registered Workers and Active Load
```bash
curl -X GET http://localhost:3000/api/v1/workers \
  -H "Authorization: Bearer {USER_JWT}"
```
