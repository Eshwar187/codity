import { pool } from './db.js';
import cronParser from 'cron-parser';
import dotenv from 'dotenv';

dotenv.config();

const TICK_INTERVAL_MS = 5000; // 5 seconds
let isTicking = false;

const runSchedulerTick = async () => {
  if (isTicking) return;
  isTicking = true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Fetch due scheduled jobs and lock the rows to prevent multiple instances from processing
    const selectSql = `
      SELECT * FROM scheduled_jobs
      WHERE is_active = TRUE AND next_run_at <= NOW()
      FOR UPDATE
    `;
    const result = await client.query(selectSql);
    const dueJobs = result.rows;

    if (dueJobs.length > 0) {
      console.log(`⏰ Scheduler found ${dueJobs.length} scheduled jobs due for execution.`);

      for (const schedJob of dueJobs) {
        // 2. Insert into the jobs table
        const insertJobSql = `
          INSERT INTO jobs (queue_id, payload, run_at, max_attempts)
          VALUES ($1, $2, NOW(), 3)
          RETURNING id
        `;
        const jobRes = await client.query(insertJobSql, [
          schedJob.queue_id,
          JSON.stringify(schedJob.payload)
        ]);

        console.log(`   [Triggered] Job ${jobRes.rows[0].id} created from scheduled cron config "${schedJob.name}"`);

        // 3. Compute next run time
        let nextRunAt;
        try {
          const interval = cronParser.parseExpression(schedJob.cron_expression);
          nextRunAt = interval.next().toDate();
        } catch (cronErr) {
          console.error(`   ⚠️ Failed to parse cron expression for job ${schedJob.id}:`, cronErr);
          // Set to 1 hour from now as a safety fallback
          nextRunAt = new Date(Date.now() + 3600000);
        }

        // 4. Update the scheduled job's next_run_at
        await client.query(
          'UPDATE scheduled_jobs SET next_run_at = $1 WHERE id = $2',
          [nextRunAt, schedJob.id]
        );
      }
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Error during scheduler tick:', err);
  } finally {
    client.release();
    isTicking = false;
  }
};

// Start the scheduler loop
console.log('⏰ Starting Scheduler Tick daemon...');
setInterval(runSchedulerTick, TICK_INTERVAL_MS);

// Run initial tick immediately
runSchedulerTick();
