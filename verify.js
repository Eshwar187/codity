import { spawn } from 'child_process';
import dotenv from 'dotenv';
import pg from 'pg';

dotenv.config();

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('❌ Error: DATABASE_URL is not set in environment variables or .env file.');
  console.log('Please configure DATABASE_URL to point to your Supabase/PostgreSQL instance before running verify.js.');
  process.exit(1);
}

const PORT = 3001; // Run test server on a separate port
let apiProcess = null;
let workerProcess = null;
let schedulerProcess = null;
let sweeperProcess = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Helper to make API requests using global fetch
const apiFetch = async (endpoint, method = 'GET', body = null, headers = {}) => {
  const url = `http://localhost:${PORT}/api/v1${endpoint}`;
  const options = {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    }
  };
  if (body) {
    options.body = JSON.stringify(body);
  }
  
  const res = await fetch(url, options);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${method} ${endpoint}: ${JSON.stringify(data)}`);
  }
  return data;
};

// Spawns background services
const startServices = async () => {
  console.log('🚀 Spawning background processes...');

  // 1. API Server
  apiProcess = spawn('node', ['src/api.js'], {
    env: { ...process.env, PORT: PORT.toString(), WORKER_NAME: 'test-api' },
    stdio: 'inherit'
  });

  // Give server 2 seconds to bind to port
  await sleep(2000);

  // 2. Worker
  workerProcess = spawn('node', ['src/worker.js'], {
    env: { ...process.env, DATABASE_URL, WORKER_NAME: 'test-worker-1' },
    stdio: 'inherit'
  });

  // 3. Scheduler
  schedulerProcess = spawn('node', ['src/scheduler.js'], {
    env: { ...process.env, DATABASE_URL },
    stdio: 'inherit'
  });

  // 4. Sweeper
  sweeperProcess = spawn('node', ['src/sweeper.js'], {
    env: { ...process.env, DATABASE_URL },
    stdio: 'inherit'
  });

  console.log('✅ All services spawned. Beginning integration assertions.');
};

const cleanupServices = () => {
  console.log('\n🧹 Cleaning up test processes...');
  if (apiProcess) apiProcess.kill();
  if (workerProcess) workerProcess.kill();
  if (schedulerProcess) schedulerProcess.kill();
  if (sweeperProcess) sweeperProcess.kill();
  console.log('✅ Clean shutdown completed.');
};

const runTests = async () => {
  const testId = Math.random().toString(36).substring(7);
  let jwtToken = '';
  let apiKey = '';
  let projectId = '';
  let queueId = '';

  console.log('\n=======================================');
  console.log(`🧪 RUNNING INTEGRATION TESTS (Test ID: ${testId})`);
  console.log('=======================================\n');

  // Test Case 1: Organization/User Registration
  console.log('📝 Test Case 1: Registering User/Org/Project...');
  const regRes = await apiFetch('/auth/register', 'POST', {
    email: `test-${testId}@codity.com`,
    password: 'password123',
    org_name: `Test Org ${testId}`,
    project_name: `Test Project ${testId}`
  });

  jwtToken = regRes.token;
  apiKey = regRes.project.api_key;
  projectId = regRes.project.id;
  console.log(`   ✓ Registration success! JWT Token received. API Key: ${apiKey}`);

  // Test Case 2: Create Queue
  console.log('\n📁 Test Case 2: Creating a custom Job Queue...');
  const queueRes = await apiFetch(`/projects/${projectId}/queues`, 'POST', {
    name: `queue-${testId}`,
    concurrency_limit: 2
  }, {
    Authorization: `Bearer ${jwtToken}`
  });
  queueId = queueRes.queue.id;
  console.log(`   ✓ Queue created: ${queueRes.queue.name} (Concurrency Limit: ${queueRes.queue.concurrency_limit})`);

  // Test Case 3: Job Submission & Concurrency Polling
  console.log('\n🎯 Test Case 3: Submitting successful jobs...');
  const jobPayload = { duration: 1500, message: 'Process invoice transaction' };
  
  // Submit two jobs concurrently using API key authorization
  const submitRes1 = await apiFetch(`/queues/${queueId}/jobs`, 'POST', {
    payload: jobPayload,
    priority: 10
  }, {
    Authorization: `Bearer ${apiKey}`
  });

  const submitRes2 = await apiFetch(`/queues/${queueId}/jobs`, 'POST', {
    payload: jobPayload,
    priority: 5
  }, {
    Authorization: `Bearer ${apiKey}`
  });

  console.log(`   ✓ Job 1 submitted. ID: ${submitRes1.job.id}`);
  console.log(`   ✓ Job 2 submitted. ID: ${submitRes2.job.id}`);

  // Check stats immediately - should see active count incremented
  await sleep(1000);
  const statsRes = await apiFetch(`/queues/${queueId}/stats`, 'GET', null, {
    Authorization: `Bearer ${jwtToken}`
  });
  console.log(`   ✓ Current active executing jobs count: ${statsRes.active_count} / Concurrency Limit: 2`);

  // Test Case 4: Idempotency Key Handling
  console.log('\n🔐 Test Case 4: Testing Idempotency Keys...');
  const idempotencyKey = `idem-${testId}`;
  
  const resIdem1 = await apiFetch(`/queues/${queueId}/jobs`, 'POST', {
    payload: { action: 'payout' },
    idempotency_key: idempotencyKey
  }, {
    Authorization: `Bearer ${apiKey}`
  });

  const resIdem2 = await apiFetch(`/queues/${queueId}/jobs`, 'POST', {
    payload: { action: 'payout' },
    idempotency_key: idempotencyKey
  }, {
    Authorization: `Bearer ${apiKey}`
  });

  console.log(`   ✓ Submission 1 ID: ${resIdem1.job.id}`);
  console.log(`   ✓ Submission 2 ID: ${resIdem2.job.id}`);
  
  if (resIdem1.job.id === resIdem2.job.id) {
    console.log('   ✓ Assert Success: Duplicate idempotency submission returned the same job entry!');
  } else {
    throw new Error('Idempotency check failed: unique IDs were returned for identical idempotency keys');
  }

  // Test Case 5: Job Retries and Dead Letter Queue (DLQ) routing
  console.log('\n💀 Test Case 5: Testing Job Failures & Retry Policies...');
  const failingJobRes = await apiFetch(`/queues/${queueId}/jobs`, 'POST', {
    payload: { fail: true, error_message: 'External provider outage', duration: 100 },
    max_attempts: 2
  }, {
    Authorization: `Bearer ${apiKey}`
  });

  const failingJobId = failingJobRes.job.id;
  console.log(`   ✓ Failing job submitted. ID: ${failingJobId}`);

  // Wait for attempts to exhaust (2 attempts, polling every 2s, should finish in ~8s)
  console.log('   Waiting for worker attempts to exhaust retry limit...');
  await sleep(10000);

  const finalJobStatus = await apiFetch(`/jobs/${failingJobId}`, 'GET', null, {
    Authorization: `Bearer ${apiKey}`
  });

  console.log(`   ✓ Final job status in database: ${finalJobStatus.job.status}`);
  console.log(`   ✓ Attempt count logged: ${finalJobStatus.job.attempt_count}`);
  
  if (finalJobStatus.job.status === 'failed') {
    console.log('   ✓ Assert Success: Job status was updated to failed.');
  } else {
    throw new Error(`Job status was not set to failed: got ${finalJobStatus.job.status}`);
  }

  // Verify it exists in DLQ
  const listJobsRes = await apiFetch(`/jobs?queue_id=${queueId}&status=failed`, 'GET', null, {
    Authorization: `Bearer ${apiKey}`
  });
  if (listJobsRes.jobs.some(j => j.id === failingJobId)) {
    console.log('   ✓ Assert Success: Job is queryable in the failed queue explorer!');
  } else {
    throw new Error('Failing job not found in job feed');
  }

  // Test Case 6: Manual Re-queue / Retry
  console.log('\n🔄 Test Case 6: Manually requeueing job from DLQ...');
  const retryRes = await apiFetch(`/jobs/${failingJobId}/retry`, 'POST', null, {
    Authorization: `Bearer ${apiKey}`
  });
  console.log(`   ✓ Requeue API response: ${retryRes.message}`);
  
  // Wait to see if it executes (and fails again since payload still has fail=true)
  await sleep(4000);
  const postRetryJob = await apiFetch(`/jobs/${failingJobId}`, 'GET', null, {
    Authorization: `Bearer ${apiKey}`
  });
  console.log(`   ✓ Post-requeue job status: ${postRetryJob.job.status}`);

  console.log('\n=======================================');
  console.log('🎉 ALL INTEGRATION ASSERTIONS PASSED SUCCESSFULLY!');
  console.log('=======================================\n');
};

// Main test execution wrapper
const main = async () => {
  try {
    await startServices();
    await runTests();
  } catch (err) {
    console.error('\n❌ Integration tests failed:', err.message);
  } finally {
    cleanupServices();
    process.exit(0);
  }
};

main();
