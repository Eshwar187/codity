import { pool } from './db.js';
import dotenv from 'dotenv';

dotenv.config();

const SWEEP_INTERVAL_MS = 10000; // Run sweep every 10 seconds
const WORKER_TIMEOUT_SECONDS = 15; // Worker is dead if no heartbeat for 15s
let isSweeping = false;

const runSweeperTick = async () => {
  if (isSweeping) return;
  isSweeping = true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Find stale online workers and lock their rows
    const staleWorkersRes = await client.query(
      `SELECT id, name FROM workers
       WHERE status = 'online' AND last_heartbeat_at < NOW() - CAST($1 || ' seconds' AS INTERVAL)
       FOR UPDATE`,
      [WORKER_TIMEOUT_SECONDS]
    );

    const staleWorkers = staleWorkersRes.rows;

    if (staleWorkers.length > 0) {
      console.log(`🧹 Sweeper detected ${staleWorkers.length} crashed/stale workers.`);

      for (const worker of staleWorkers) {
        console.log(`   [Crashed Worker] ID: ${worker.id}, Name: ${worker.name}`);

        // Mark worker status as offline
        await client.query(
          "UPDATE workers SET status = 'offline' WHERE id = $1",
          [worker.id]
        );

        // 2. Fetch all jobs claimed or running by this crashed worker
        const jobsRes = await client.query(
          `SELECT id, queue_id, payload, attempt_count, max_attempts
           FROM jobs
           WHERE claimed_by = $1 AND status IN ('claimed', 'running')
           FOR UPDATE`,
          [worker.id]
        );

        const abandonedJobs = jobsRes.rows;

        for (const job of abandonedJobs) {
          const nextAttempt = job.attempt_count + 1;
          console.log(`      [Reclaiming Job] ID: ${job.id} (Next Attempt: ${nextAttempt}/${job.max_attempts})`);

          // Log the worker timeout execution attempt
          const execId = crypto.randomUUID();
          await client.query(
            `INSERT INTO job_executions (id, job_id, worker_id, attempt_number, status, started_at, finished_at, error)
             VALUES ($1, $2, $3, $4, 'failed', NOW(), NOW(), 'Worker heartbeats timed out (worker crashed)')`,
            [execId, job.id, worker.id, nextAttempt]
          );

          await client.query(
            `INSERT INTO job_logs (job_execution_id, log_level, message)
             VALUES ($1, 'error', 'Execution terminated: Worker heartbeats timed out')`,
            [execId]
          );

          if (nextAttempt >= job.max_attempts) {
            // Exceeded max attempts, move to Dead Letter Queue
            await client.query(
              `INSERT INTO dead_letter_queue (job_id, queue_id, payload_snapshot, final_error)
               VALUES ($1, $2, $3, 'Worker heartbeats timed out (worker crashed)')`,
              [job.id, job.queue_id, JSON.stringify(job.payload)]
            );

            await client.query(
              `UPDATE jobs
               SET status = 'failed',
                   claimed_by = NULL,
                   claimed_at = NULL,
                   error_message = 'Worker heartbeats timed out (worker crashed)',
                   completed_at = NOW()
               WHERE id = $1`,
              [job.id]
            );

            console.log(`      💀 [Job ${job.id}] Exhausted retry attempts. Routed to DLQ.`);
          } else {
            // Reset status to queued for another worker to pick up
            await client.query(
              `UPDATE jobs
               SET status = 'queued',
                   claimed_by = NULL,
                   claimed_at = NULL,
                   error_message = 'Worker heartbeats timed out (worker crashed)'
               WHERE id = $1`,
              [job.id]
            );

            console.log(`      🔄 [Job ${job.id}] Reset to queued for execution.`);
          }
        }
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Error during sweeper tick:', err.message);
  } finally {
    client.release();
    isSweeping = false;
  }
};

// Start the sweeper loop
console.log('🧹 Starting Sweeper Tick daemon...');
setInterval(runSweeperTick, SWEEP_INTERVAL_MS);

// Run initial tick immediately
runSweeperTick();
