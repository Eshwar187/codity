import express from 'express';
import dotenv from 'dotenv';
import { pool } from './db.js';
import {
  hashPassword,
  comparePassword,
  generateToken,
  generateApiKey,
  authenticateUser,
  authenticateService
} from './auth.js';
import cronParser from 'cron-parser';
import { createServer } from 'http';
import { initWebSocketServer } from './ws.js';

dotenv.config();

const app = express();
app.use(express.json());
app.use(express.static('public'));

// API Version prefix
const API_PREFIX = '/api/v1';

// ----------------------------------------------------
// AUTH ENDPOINTS
// ----------------------------------------------------

// POST /auth/register - Onboard a new tenant, user and project
app.post(`${API_PREFIX}/auth/register`, async (req, res) => {
  const { email, password, org_name, project_name } = req.body;
  if (!email || !password || !org_name || !project_name) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Missing required registration fields' } });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Create Organization
    const orgResult = await client.query(
      'INSERT INTO organizations (name) VALUES ($1) RETURNING id, name',
      [org_name]
    );
    const org = orgResult.rows[0];

    // 2. Create User
    const passHash = await hashPassword(password);
    const userResult = await client.query(
      'INSERT INTO users (org_id, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id, email, role',
      [org.id, email, passHash, 'Owner']
    );
    const user = userResult.rows[0];

    // 3. Create Default Project and API Key
    const { rawKey, hashedKey } = generateApiKey();
    const projectResult = await client.query(
      'INSERT INTO projects (org_id, name, api_key_hash) VALUES ($1, $2, $3) RETURNING id, name',
      [org.id, project_name, hashedKey]
    );
    const project = projectResult.rows[0];

    // 4. Create Default Retry Policy
    const retryPolicyResult = await client.query(
      'INSERT INTO retry_policies (project_id, name, strategy, base_delay_ms, max_attempts, max_delay_ms) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, name',
      [project.id, 'Default Exponential Policy', 'exponential', 1000, 3, 60000]
    );
    const policy = retryPolicyResult.rows[0];

    // 5. Create Default Queue
    const queueResult = await client.query(
      'INSERT INTO queues (project_id, retry_policy_id, name, concurrency_limit) VALUES ($1, $2, $3, $4) RETURNING id, name',
      [project.id, policy.id, 'default', 5]
    );

    await client.query('COMMIT');

    const token = generateToken({ id: user.id, org_id: org.id, email: user.email, role: user.role });

    return res.status(201).json({
      message: 'Registration successful',
      user,
      org,
      project: {
        ...project,
        api_key: rawKey // Returned ONLY once upon creation
      },
      token
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('Registration failed:', err);
    if (err.code === '23505') { // Unique constraint violation
      return res.status(409).json({ error: { code: 'DUPLICATE_USER', message: 'User with this email already exists' } });
    }
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to complete registration' } });
  } finally {
    client.release();
  }
});

// POST /auth/login - Authenticate and return JWT
app.post(`${API_PREFIX}/auth/login`, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Email and password are required' } });
  }

  try {
    const result = await pool.query(
      'SELECT u.*, o.id as org_id FROM users u JOIN organizations o ON u.org_id = o.id WHERE u.email = $1',
      [email]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }

    const user = result.rows[0];
    const isMatch = await comparePassword(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' } });
    }

    const token = generateToken({ id: user.id, org_id: user.org_id, email: user.email, role: user.role });

    return res.json({
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        email: user.email,
        role: user.role,
        org_id: user.org_id
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'An internal error occurred during login' } });
  }
});

// ----------------------------------------------------
// PROJECT ENDPOINTS
// ----------------------------------------------------

// POST /projects - Create a project
app.post(`${API_PREFIX}/projects`, authenticateUser, async (req, res) => {
  const { name } = req.body;
  if (!name) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Project name is required' } });
  }

  try {
    const { rawKey, hashedKey } = generateApiKey();
    const result = await pool.query(
      'INSERT INTO projects (org_id, name, api_key_hash) VALUES ($1, $2, $3) RETURNING id, name, created_at',
      [req.user.org_id, name, hashedKey]
    );

    return res.status(201).json({
      project: {
        ...result.rows[0],
        api_key: rawKey // Only returned once on creation
      }
    });
  } catch (err) {
    console.error('Project creation error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to create project' } });
  }
});

// GET /projects - List all projects for user's organization
app.get(`${API_PREFIX}/projects`, authenticateUser, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, created_at FROM projects WHERE org_id = $1 ORDER BY name ASC',
      [req.user.org_id]
    );
    return res.json({ projects: result.rows });
  } catch (err) {
    console.error('List projects error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to list projects' } });
  }
});

// ----------------------------------------------------
// QUEUE ENDPOINTS
// ----------------------------------------------------

// POST /projects/:id/queues - Create a queue (requires priority, concurrency_limit, retry_policy)
app.post(`${API_PREFIX}/projects/:id/queues`, authenticateUser, async (req, res) => {
  const projectId = req.params.id;
  const { name, concurrency_limit, retry_policy_id } = req.body;

  if (!name) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Queue name is required' } });
  }

  try {
    // Check project ownership
    const projectCheck = await pool.query(
      'SELECT id FROM projects WHERE id = $1 AND org_id = $2',
      [projectId, req.user.org_id]
    );
    if (projectCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found or access denied' } });
    }

    const result = await pool.query(
      'INSERT INTO queues (project_id, retry_policy_id, name, concurrency_limit) VALUES ($1, $2, $3, $4) RETURNING *',
      [projectId, retry_policy_id || null, name, concurrency_limit !== undefined ? concurrency_limit : 5]
    );

    return res.status(201).json({ queue: result.rows[0] });
  } catch (err) {
    console.error('Queue creation error:', err);
    if (err.code === '23505') {
      return res.status(409).json({ error: { code: 'DUPLICATE_QUEUE', message: 'A queue with this name already exists in the project' } });
    }
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to create queue' } });
  }
});

// GET /projects/:id/queues - List queues under a project
app.get(`${API_PREFIX}/projects/:id/queues`, authenticateUser, async (req, res) => {
  const projectId = req.params.id;
  try {
    const projectCheck = await pool.query(
      'SELECT id FROM projects WHERE id = $1 AND org_id = $2',
      [projectId, req.user.org_id]
    );
    if (projectCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found or access denied' } });
    }

    const result = await pool.query(
      'SELECT q.*, r.name as retry_policy_name FROM queues q LEFT JOIN retry_policies r ON q.retry_policy_id = r.id WHERE q.project_id = $1 ORDER BY q.name ASC',
      [projectId]
    );
    return res.json({ queues: result.rows });
  } catch (err) {
    console.error('List queues error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to list queues' } });
  }
});

// PATCH /queues/:id - Update queue config / pause / resume
app.patch(`${API_PREFIX}/queues/:id`, authenticateUser, async (req, res) => {
  const queueId = req.params.id;
  const { is_paused, concurrency_limit, retry_policy_id } = req.body;

  try {
    // Enforce org boundary
    const queueCheck = await pool.query(
      'SELECT q.id FROM queues q JOIN projects p ON q.project_id = p.id WHERE q.id = $1 AND p.org_id = $2',
      [queueId, req.user.org_id]
    );
    if (queueCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Queue not found or access denied' } });
    }

    // Dynamic update building
    const updates = [];
    const values = [];
    let valIdx = 1;

    if (is_paused !== undefined) {
      updates.push(`is_paused = $${valIdx++}`);
      values.push(is_paused);
    }
    if (concurrency_limit !== undefined) {
      updates.push(`concurrency_limit = $${valIdx++}`);
      values.push(concurrency_limit);
    }
    if (retry_policy_id !== undefined) {
      updates.push(`retry_policy_id = $${valIdx++}`);
      values.push(retry_policy_id);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'No configuration values provided to update' } });
    }

    values.push(queueId);
    const queryStr = `UPDATE queues SET ${updates.join(', ')} WHERE id = $${valIdx} RETURNING *`;
    const result = await pool.query(queryStr, values);

    return res.json({ queue: result.rows[0] });
  } catch (err) {
    console.error('Queue update error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to update queue configuration' } });
  }
});

// GET /queues/:id/stats - Throughput, success rate, backlog size
app.get(`${API_PREFIX}/queues/:id/stats`, authenticateUser, async (req, res) => {
  const queueId = req.params.id;
  try {
    // Tenant ownership check
    const queueCheck = await pool.query(
      'SELECT q.id FROM queues q JOIN projects p ON q.project_id = p.id WHERE q.id = $1 AND p.org_id = $2',
      [queueId, req.user.org_id]
    );
    if (queueCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Queue not found or access denied' } });
    }

    const statsQuery = `
      SELECT
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'queued') as backlog_size,
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'running') as active_count,
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'completed') as total_completed,
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'failed') as total_failed,
        (SELECT COUNT(*) FROM dead_letter_queue WHERE queue_id = $1) as dlq_size,
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'completed' AND completed_at >= NOW() - INTERVAL '1 hour') as throughput_last_hour,
        (SELECT COUNT(*) FROM jobs WHERE queue_id = $1 AND status = 'failed' AND completed_at >= NOW() - INTERVAL '1 hour') as failures_last_hour
    `;

    const statsRes = await pool.query(statsQuery, [queueId]);
    const row = statsRes.rows[0];

    const completed = parseInt(row.total_completed) || 0;
    const failed = parseInt(row.total_failed) || 0;
    const totalProcessed = completed + failed;
    const successRate = totalProcessed > 0 ? (completed / totalProcessed) * 100 : 100;

    return res.json({
      queue_id: queueId,
      backlog_size: parseInt(row.backlog_size),
      active_count: parseInt(row.active_count),
      dlq_size: parseInt(row.dlq_size),
      throughput_last_hour: parseInt(row.throughput_last_hour),
      success_rate: parseFloat(successRate.toFixed(2)),
      raw: row
    });
  } catch (err) {
    console.error('Queue stats error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to retrieve queue statistics' } });
  }
});

// ----------------------------------------------------
// JOB ENDPOINTS
// ----------------------------------------------------

// POST /queues/:id/jobs - Submit a job (immediate, delayed, scheduled/recurring/cron, or batch)
// Supports API Key or JWT authentication.
app.post(`${API_PREFIX}/queues/:id/jobs`, authenticateService, async (req, res) => {
  const queueId = req.params.id;
  const body = req.body;

  // 1. Validate Queue ID exists
  try {
    const queueCheck = await pool.query('SELECT id, retry_policy_id FROM queues WHERE id = $1', [queueId]);
    if (queueCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Queue not found' } });
    }
    const queue = queueCheck.rows[0];

    // Helper: Insert single job utilizing Postgres ON CONFLICT for Idempotency
    const insertSingleJob = async (jobItem, batchId = null) => {
      const {
        payload = {},
        priority = 0,
        run_at = new Date(),
        idempotency_key = null,
        max_attempts = 3
      } = jobItem;

      const sql = `
        INSERT INTO jobs (queue_id, payload, priority, run_at, idempotency_key, max_attempts, batch_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (queue_id, idempotency_key) WHERE idempotency_key IS NOT NULL
        DO UPDATE SET id = jobs.id -- No-op that allows returning existing row
        RETURNING *
      `;
      const result = await pool.query(sql, [
        queueId,
        JSON.stringify(payload),
        priority,
        run_at,
        idempotency_key,
        max_attempts,
        batchId
      ]);
      return result.rows[0];
    };

    // Case A: Batch Submission (Array passed in request body or `{ jobs: [...] }`)
    const jobsArray = Array.isArray(body) ? body : (body.jobs && Array.isArray(body.jobs) ? body.jobs : null);
    if (jobsArray) {
      const batchId = crypto.randomUUID();
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const insertedJobs = [];
        for (const jobItem of jobsArray) {
          const inserted = await insertSingleJob(jobItem, batchId);
          insertedJobs.push(inserted);
        }
        await client.query('COMMIT');
        return res.status(201).json({
          message: 'Batch jobs submitted successfully',
          batch_id: batchId,
          count: insertedJobs.length,
          jobs: insertedJobs
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    // Case B: Scheduled/Recurring Cron Job registration
    if (body.cron) {
      const { cron, name = 'cron-job', payload = {} } = body;
      try {
        const interval = cronParser.parseExpression(cron);
        const nextRun = interval.next().toDate();

        const sql = `
          INSERT INTO scheduled_jobs (queue_id, name, cron_expression, payload, next_run_at)
          VALUES ($1, $2, $3, $4, $5)
          RETURNING *
        `;
        const schedRes = await pool.query(sql, [queueId, name, cron, JSON.stringify(payload), nextRun]);
        return res.status(201).json({
          message: 'Scheduled cron job created successfully',
          scheduled_job: schedRes.rows[0]
        });
      } catch (cronErr) {
        return res.status(400).json({ error: { code: 'INVALID_CRON', message: 'Cron expression parsing failed: ' + cronErr.message } });
      }
    }

    // Case C: Single Job Submission
    const job = await insertSingleJob(body);
    return res.status(201).json({ job });
  } catch (err) {
    console.error('Job submission error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to submit job' } });
  }
});

// GET /jobs/:id - Get job details and attempt logs
app.get(`${API_PREFIX}/jobs/:id`, authenticateService, async (req, res) => {
  const jobId = req.params.id;
  try {
    const jobRes = await pool.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
    if (jobRes.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found' } });
    }

    const executionsRes = await pool.query(
      'SELECT * FROM job_executions WHERE job_id = $1 ORDER BY attempt_number ASC',
      [jobId]
    );

    const executions = executionsRes.rows;
    for (const exec of executions) {
      const logsRes = await pool.query(
        'SELECT * FROM job_logs WHERE job_execution_id = $1 ORDER BY timestamp ASC',
        [exec.id]
      );
      exec.logs = logsRes.rows;
    }

    return res.json({
      job: jobRes.rows[0],
      executions
    });
  } catch (err) {
    console.error('Get job error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to retrieve job details' } });
  }
});

// POST /jobs/:id/retry - Manually requeue a job (from DLQ or failed state)
app.post(`${API_PREFIX}/jobs/:id/retry`, authenticateService, async (req, res) => {
  const jobId = req.params.id;
  try {
    const jobCheck = await pool.query('SELECT * FROM jobs WHERE id = $1', [jobId]);
    if (jobCheck.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Job not found' } });
    }

    const job = jobCheck.rows[0];
    if (job.status !== 'failed') {
      return res.status(400).json({ error: { code: 'INVALID_STATE', message: `Only failed jobs can be retried (current status is ${job.status})` } });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Clear DLQ entries if exists
      await client.query('DELETE FROM dead_letter_queue WHERE job_id = $1', [jobId]);

      // Reset job status to queued
      const updateRes = await client.query(
        `UPDATE jobs
         SET status = 'queued',
             attempt_count = 0,
             run_at = NOW(),
             claimed_by = NULL,
             claimed_at = NULL,
             error_message = NULL
         WHERE id = $1
         RETURNING *`,
        [jobId]
      );

      await client.query('COMMIT');
      return res.json({ message: 'Job requeued successfully', job: updateRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('Retry job error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to manually requeue job' } });
  }
});

// GET /jobs - Feed/Explorer
app.get(`${API_PREFIX}/jobs`, authenticateService, async (req, res) => {
  const { queue_id, status, page = 1, limit = 50 } = req.query;

  const offset = (parseInt(page) - 1) * parseInt(limit);
  const conditions = [];
  const values = [];
  let valIdx = 1;

  if (queue_id) {
    conditions.push(`queue_id = $${valIdx++}`);
    values.push(queue_id);
  }

  if (status) {
    conditions.push(`status = $${valIdx++}`);
    values.push(status);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const listSql = `
      SELECT * FROM jobs
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${valIdx} OFFSET $${valIdx + 1}
    `;

    const countSql = `
      SELECT COUNT(*) FROM jobs
      ${whereClause}
    `;

    const [listRes, countRes] = await Promise.all([
      pool.query(listSql, [...values, parseInt(limit), offset]),
      pool.query(countSql, values)
    ]);

    return res.json({
      jobs: listRes.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total_count: parseInt(countRes.rows[0].count)
      }
    });
  } catch (err) {
    console.error('List jobs error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to retrieve jobs list' } });
  }
});

// ----------------------------------------------------
// WORKER ENDPOINTS (INTERNAL / HEARTBEAT)
// ----------------------------------------------------

// POST /workers/:id/heartbeat - Worker liveness update
app.post(`${API_PREFIX}/workers/:id/heartbeat`, authenticateService, async (req, res) => {
  const workerId = req.params.id;
  const { name = 'generic-worker', status = 'online', load = 0 } = req.body;

  try {
    // 1. Upsert worker registration
    const upsertSql = `
      INSERT INTO workers (id, name, status, last_heartbeat_at, current_load)
      VALUES ($1, $2, $3, NOW(), $4)
      ON CONFLICT (id) DO UPDATE
      SET name = EXCLUDED.name,
          status = EXCLUDED.status,
          last_heartbeat_at = NOW(),
          current_load = EXCLUDED.current_load
      RETURNING *
    `;
    const workerRes = await pool.query(upsertSql, [workerId, name, status, load]);

    // 2. Append heartbeat record
    await pool.query(
      'INSERT INTO worker_heartbeats (worker_id, timestamp, load) VALUES ($1, NOW(), $2)',
      [workerId, load]
    );

    return res.json({
      message: 'Heartbeat recorded successfully',
      worker: workerRes.rows[0]
    });
  } catch (err) {
    console.error('Worker heartbeat error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to save heartbeat' } });
  }
});

// GET /workers - List all workers and workloads
app.get(`${API_PREFIX}/workers`, authenticateService, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM workers ORDER BY status ASC, last_heartbeat_at DESC'
    );
    return res.json({ workers: result.rows });
  } catch (err) {
    console.error('List workers error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to retrieve workers list' } });
  }
});

// ----------------------------------------------------
// RETRY POLICIES
// ----------------------------------------------------

// POST /projects/:id/retry-policies - Create a retry policy
app.post(`${API_PREFIX}/projects/:id/retry-policies`, authenticateUser, async (req, res) => {
  const projectId = req.params.id;
  const { name, strategy, base_delay_ms, max_attempts, max_delay_ms } = req.body;

  if (!name || !strategy || !max_attempts) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'name, strategy, and max_attempts are required' } });
  }

  try {
    const check = await pool.query('SELECT id FROM projects WHERE id = $1 AND org_id = $2', [projectId, req.user.org_id]);
    if (check.rows.length === 0) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Project not found' } });
    }

    const sql = `
      INSERT INTO retry_policies (project_id, name, strategy, base_delay_ms, max_attempts, max_delay_ms)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `;
    const result = await pool.query(sql, [
      projectId,
      name,
      strategy,
      base_delay_ms || 1000,
      max_attempts,
      max_delay_ms || 60000
    ]);

    return res.status(201).json({ retry_policy: result.rows[0] });
  } catch (err) {
    console.error('Create policy error:', err);
    return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to create retry policy' } });
  }
});

// ----------------------------------------------------
// SERVER STARTUP & WS INTEGRATION
// ----------------------------------------------------
const server = createServer(app);
initWebSocketServer(server);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`📡 Distributed Job Scheduler REST API running on http://localhost:${PORT}`);
});
export default server;
