import { pool } from './db.js';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const workerId = crypto.randomUUID();
const workerName = `worker-${process.env.WORKER_NAME || workerId.substring(0, 8)}`;
let activeJobsCount = 0;
const POLL_INTERVAL_MS = 2000; // Poll database every 2 seconds
const HEARTBEAT_INTERVAL_MS = 5000; // Heartbeat every 5 seconds

console.log(`🤖 Starting Worker node: ${workerName} [ID: ${workerId}]`);

// 1. Worker Heartbeat Loop
const sendHeartbeat = async () => {
  try {
    // Record worker heartbeat (triggers DB updates to workers table)
    await pool.query(
      `INSERT INTO workers (id, name, status, last_heartbeat_at, current_load)
       VALUES ($1, $2, 'online', NOW(), $3)
       ON CONFLICT (id) DO UPDATE
       SET name = EXCLUDED.name,
           status = 'online',
           last_heartbeat_at = NOW(),
           current_load = EXCLUDED.current_load`,
      [workerId, workerName, activeJobsCount]
    );

    await pool.query(
      'INSERT INTO worker_heartbeats (worker_id, timestamp, load) VALUES ($1, NOW(), $2)',
      [workerId, activeJobsCount]
    );
  } catch (err) {
    console.error('❌ Failed to send heartbeat:', err.message);
  }
};

setInterval(sendHeartbeat, HEARTBEAT_INTERVAL_MS);
sendHeartbeat(); // Trigger immediately on startup

// 2. Retry Backoff Calculator
const calculateBackoff = (policy, attemptCount) => {
  const baseDelay = policy?.base_delay_ms || 1000;
  const maxDelay = policy?.max_delay_ms || 60000;
  const strategy = policy?.strategy || 'exponential';

  let delay = baseDelay;
  if (strategy === 'linear') {
    delay = baseDelay * attemptCount;
  } else if (strategy === 'exponential') {
    delay = baseDelay * Math.pow(2, attemptCount - 1);
  } // 'fixed' maintains delay = baseDelay

  delay = Math.min(delay, maxDelay);
  
  // Add proportional jitter (up to 15% random variance)
  const jitter = delay * 0.15 * Math.random();
  return delay + jitter;
};

// 3. Execution logic for a single job
const executeJob = async (job, retryPolicy) => {
  activeJobsCount++;
  const executionId = crypto.randomUUID();

  try {
    // Record execution attempt as running
    const nextAttempt = job.attempt_count + 1;
    await pool.query(
      `INSERT INTO job_executions (id, job_id, worker_id, attempt_number, status, started_at)
       VALUES ($1, $2, $3, $4, 'running', NOW())`,
      [executionId, job.id, workerId, nextAttempt]
    );

    await pool.query(
      "UPDATE jobs SET status = 'running' WHERE id = $1",
      [job.id]
    );

    await pool.query(
      `INSERT INTO job_logs (job_execution_id, log_level, message)
       VALUES ($1, 'info', $2)`,
      [executionId, `Starting job execution attempt #${nextAttempt} on ${workerName}`]
    );

    console.log(`[Job ${job.id}] Executing attempt #${nextAttempt}...`);

    // Simulate work based on payload
    const payload = job.payload || {};
    const duration = payload.duration !== undefined ? parseInt(payload.duration) : 1000;
    
    await new Promise((resolve, reject) => {
      setTimeout(() => {
        if (payload.fail) {
          reject(new Error(payload.error_message || 'Simulated execution failure'));
        } else {
          resolve();
        }
      }, duration);
    });

    // Mark completion in database
    await pool.query(
      `UPDATE job_executions
       SET status = 'completed', finished_at = NOW()
       WHERE id = $1`,
      [executionId]
    );

    await pool.query(
      `UPDATE jobs
       SET status = 'completed', completed_at = NOW()
       WHERE id = $1`,
      [job.id]
    );

    await pool.query(
      `INSERT INTO job_logs (job_execution_id, log_level, message)
       VALUES ($1, 'info', 'Job execution completed successfully')`,
      [executionId]
    );

    console.log(`✅ [Job ${job.id}] Completed successfully!`);
  } catch (err) {
    console.error(`❌ [Job ${job.id}] Failed:`, err.message);

    await pool.query(
      `UPDATE job_executions
       SET status = 'failed', finished_at = NOW(), error = $2
       WHERE id = $1`,
      [executionId, err.message]
    );

    await pool.query(
      `INSERT INTO job_logs (job_execution_id, log_level, message)
       VALUES ($1, 'error', $2)`,
      [executionId, `Execution failed: ${err.message}`]
    );

    const currentAttemptCount = job.attempt_count + 1; // updated via trigger but we use local computation for safety before commit
    if (currentAttemptCount >= job.max_attempts) {
      // Exceeded max attempts, move to Dead Letter Queue
      await pool.query(
        `INSERT INTO dead_letter_queue (job_id, queue_id, payload_snapshot, final_error)
         VALUES ($1, $2, $3, $4)`,
        [job.id, job.queue_id, JSON.stringify(job.payload), err.message]
      );

      await pool.query(
        `UPDATE jobs
         SET status = 'failed', error_message = $2, completed_at = NOW()
         WHERE id = $1`,
        [job.id, err.message]
      );

      console.log(`💀 [Job ${job.id}] Permanently failed. Sent to Dead Letter Queue.`);
    } else {
      // Calculate backoff and retry scheduling
      const delayMs = calculateBackoff(retryPolicy, currentAttemptCount);
      const runAt = new Date(Date.now() + delayMs);

      await pool.query(
        `UPDATE jobs
         SET status = 'queued',
             run_at = $2,
             claimed_by = NULL,
             claimed_at = NULL,
             error_message = $3
         WHERE id = $1`,
        [job.id, runAt, err.message]
      );

      await pool.query(
        `INSERT INTO job_logs (job_execution_id, log_level, message)
         VALUES ($1, 'info', $2)`,
        [executionId, `Scheduled retry attempt #${currentAttemptCount + 1} in ${Math.round(delayMs)}ms`]
      );

      console.log(`🔄 [Job ${job.id}] Scheduled retry in ${Math.round(delayMs)}ms`);
    }
  } finally {
    activeJobsCount--;
  }
};

// 4. Poller & Claimer Tick
const pollAndClaim = async () => {
  try {
    // Fetch all active queues
    const queuesRes = await pool.query(
      'SELECT id, name FROM queues WHERE is_paused = FALSE'
    );

    for (const queue of queuesRes.rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Lock queue to serialize capacity checking across workers
        const lockRes = await client.query(
          `SELECT q.concurrency_limit, q.is_paused, r.strategy, r.base_delay_ms, r.max_attempts, r.max_delay_ms
           FROM queues q
           LEFT JOIN retry_policies r ON q.retry_policy_id = r.id
           WHERE q.id = $1 FOR UPDATE OF q`,
          [queue.id]
        );

        if (lockRes.rows.length === 0 || lockRes.rows[0].is_paused) {
          await client.query('COMMIT');
          client.release();
          continue;
        }

        const policyInfo = lockRes.rows[0];
        const concurrencyLimit = policyInfo.concurrency_limit;

        // Count currently running/claimed jobs for this queue
        const runningRes = await client.query(
          `SELECT COUNT(*) FROM jobs
           WHERE queue_id = $1 AND status IN ('claimed', 'running')`,
          [queue.id]
        );
        const runningCount = parseInt(runningRes.rows[0].count);

        const availableCapacity = concurrencyLimit - runningCount;

        if (availableCapacity <= 0) {
          await client.query('COMMIT');
          client.release();
          continue;
        }

        // Claim up to capacity with atomic SKIP LOCKED updates
        const claimSql = `
          UPDATE jobs
          SET status = 'claimed',
              claimed_by = $1,
              claimed_at = NOW()
          WHERE id IN (
            SELECT id FROM jobs
            WHERE queue_id = $2 AND status = 'queued' AND run_at <= NOW()
            ORDER BY priority DESC, run_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $3
          )
          RETURNING *
        `;

        const claimRes = await client.query(claimSql, [workerId, queue.id, availableCapacity]);
        const claimedJobs = claimRes.rows;

        await client.query('COMMIT');
        client.release();

        if (claimedJobs.length > 0) {
          console.log(`🎯 [Queue: ${queue.name}] Claimed ${claimedJobs.length} jobs.`);
          for (const job of claimedJobs) {
            // Run asynchronously so worker doesn't block polling other queues
            executeJob(job, policyInfo);
          }
        }
      } catch (err) {
        await client.query('ROLLBACK');
        client.release();
        console.error(`❌ Claim failed for queue ${queue.name}:`, err.message);
      }
    }
  } catch (err) {
    console.error('❌ Poller error:', err.message);
  }

  // Schedule next polling cycle
  setTimeout(pollAndClaim, POLL_INTERVAL_MS);
};

// Start poller loop
pollAndClaim();

// Graceful Shutdown
const handleShutdown = async () => {
  console.log('🛑 Graceful shutdown initiated. Setting worker status to draining...');
  try {
    await pool.query(
      "UPDATE workers SET status = 'draining' WHERE id = $1",
      [workerId]
    );

    // Wait for active tasks to finish (or timeout after 10s)
    let checks = 0;
    while (activeJobsCount > 0 && checks < 20) {
      console.log(`⌛ Waiting for ${activeJobsCount} active jobs to finish...`);
      await new Promise(r => setTimeout(r, 500));
      checks++;
    }

    await pool.query(
      "UPDATE workers SET status = 'offline' WHERE id = $1",
      [workerId]
    );
    console.log('✅ Worker marked offline. Shutting down pool.');
    await pool.end();
    process.exit(0);
  } catch (err) {
    console.error('Shutdown error:', err.message);
    process.exit(1);
  }
};

process.on('SIGTERM', handleShutdown);
process.on('SIGINT', handleShutdown);
