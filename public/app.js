// Application State
let token = localStorage.getItem('jwt_token') || '';
let selectedProject = localStorage.getItem('selected_project') ? JSON.parse(localStorage.getItem('selected_project')) : null;
let projects = [];
let currentView = 'queues';
let jobsPage = 1;
const jobsLimit = 15;
let socket = null;
let fallbackPollInterval = null;

// Initialize App
document.addEventListener('DOMContentLoaded', () => {
  if (token) {
    showDashboard();
  } else {
    showAuth();
  }
});

// ----------------------------------------------------
// AUTH & VIEW NAVIGATION
// ----------------------------------------------------
const switchAuthTab = (tab) => {
  document.getElementById('tab-btn-login').classList.toggle('active', tab === 'login');
  document.getElementById('tab-btn-register').classList.toggle('active', tab === 'register');
  document.getElementById('login-form').classList.toggle('hidden', tab !== 'login');
  document.getElementById('register-form').classList.toggle('hidden', tab !== 'register');
  document.getElementById('auth-error').classList.add('hidden');
};

const showAuth = () => {
  document.getElementById('auth-screen').classList.remove('hidden');
  document.getElementById('dashboard-screen').classList.add('hidden');
  stopPolling();
  closeSocket();
};

const showDashboard = () => {
  document.getElementById('auth-screen').classList.add('hidden');
  document.getElementById('dashboard-screen').classList.remove('hidden');
  
  // Set User Display
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    document.getElementById('user-display').textContent = payload.email;
  } catch (err) {
    document.getElementById('user-display').textContent = 'User Account';
  }

  loadProjects();
  initWebSocket();
};

const handleLogout = () => {
  token = '';
  selectedProject = null;
  projects = [];
  localStorage.removeItem('jwt_token');
  localStorage.removeItem('selected_project');
  showAuth();
};

const switchNav = (viewName) => {
  currentView = viewName;
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.id === `nav-btn-${viewName}`);
  });
  document.querySelectorAll('.view').forEach(view => {
    view.classList.toggle('hidden', view.id !== `view-${viewName}`);
  });

  refreshCurrentView();
};

const refreshCurrentView = () => {
  if (currentView === 'queues') loadQueues();
  if (currentView === 'jobs') loadJobs();
  if (currentView === 'workers') loadWorkers();
  if (currentView === 'submit') populateQueueSelectors();
};

// ----------------------------------------------------
// API REQUEST HELPER
// ----------------------------------------------------
const apiCall = async (endpoint, method = 'GET', body = null, useApiKey = false) => {
  const headers = { 'Content-Type': 'application/json' };
  
  if (useApiKey && selectedProject?.api_key) {
    headers['Authorization'] = `Bearer ${selectedProject.api_key}`;
  } else if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const options = { method, headers };
  if (body) options.body = JSON.stringify(body);

  const res = await fetch(`/api/v1${endpoint}`, options);
  const data = await res.json();
  
  if (!res.ok) {
    if (res.status === 401 && !useApiKey) {
      handleLogout();
    }
    throw new Error(data.error?.message || `Request failed with status ${res.status}`);
  }
  return data;
};

// ----------------------------------------------------
// ACTIONS & HANDLERS
// ----------------------------------------------------
const handleLogin = async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  const errorBox = document.getElementById('auth-error');

  try {
    const res = await apiCall('/auth/login', 'POST', { email, password });
    token = res.token;
    localStorage.setItem('jwt_token', token);
    showDashboard();
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  }
};

const handleRegister = async (e) => {
  e.preventDefault();
  const email = document.getElementById('reg-email').value;
  const password = document.getElementById('reg-password').value;
  const org_name = document.getElementById('reg-org').value;
  const project_name = document.getElementById('reg-project').value;
  const errorBox = document.getElementById('auth-error');

  try {
    const res = await apiCall('/auth/register', 'POST', { email, password, org_name, project_name });
    token = res.token;
    selectedProject = res.project;
    localStorage.setItem('jwt_token', token);
    localStorage.setItem('selected_project', JSON.stringify(selectedProject));
    showDashboard();
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  }
};

const loadProjects = async () => {
  try {
    const res = await apiCall('/projects');
    projects = res.projects;
    
    const selector = document.getElementById('project-selector');
    selector.innerHTML = '';
    
    projects.forEach(proj => {
      const opt = document.createElement('option');
      opt.value = proj.id;
      opt.textContent = proj.name;
      selector.appendChild(opt);
    });

    if (selectedProject && projects.some(p => p.id === selectedProject.id)) {
      selector.value = selectedProject.id;
    } else if (projects.length > 0) {
      // Pick first project if none selected
      const firstProj = projects[0];
      // Note: Full API Key is only visible once upon registration.
      // If we are logging in afterwards, we may not have the raw key stored.
      selectedProject = { id: firstProj.id, name: firstProj.name };
      localStorage.setItem('selected_project', JSON.stringify(selectedProject));
      selector.value = firstProj.id;
    }

    renderApiKeyBox();
    refreshCurrentView();
  } catch (err) {
    console.error('Failed to load projects:', err);
  }
};

const handleProjectChange = () => {
  const selector = document.getElementById('project-selector');
  const proj = projects.find(p => p.id === selector.value);
  if (proj) {
    selectedProject = { id: proj.id, name: proj.name };
    localStorage.setItem('selected_project', JSON.stringify(selectedProject));
    renderApiKeyBox();
    refreshCurrentView();
  }
};

const renderApiKeyBox = () => {
  const keyCode = document.getElementById('api-key-code');
  if (selectedProject && selectedProject.api_key) {
    keyCode.textContent = selectedProject.api_key;
  } else {
    keyCode.textContent = 'API Key Hidden (Re-register to retrieve new credential)';
  }
};

const copyApiKey = () => {
  if (selectedProject?.api_key) {
    navigator.clipboard.writeText(selectedProject.api_key);
    alert('API Key copied to clipboard!');
  } else {
    alert('No plain-text API key stored in this session. Create a new project to get a fresh API key.');
  }
};

// ----------------------------------------------------
// QUEUES VIEW
// ----------------------------------------------------
const loadQueues = async () => {
  if (!selectedProject) return;
  const queuesContainer = document.getElementById('queues-list');

  try {
    const res = await apiCall(`/projects/${selectedProject.id}/queues`);
    const queues = res.queues;
    
    if (queues.length === 0) {
      queuesContainer.innerHTML = '<div class="card"><p class="subtitle">No queues defined for this project yet.</p></div>';
      return;
    }

    queuesContainer.innerHTML = '';
    for (const q of queues) {
      // Fetch queue stats
      let stats = { backlog_size: 0, active_count: 0, dlq_size: 0, throughput_last_hour: 0, success_rate: 100 };
      try {
        stats = await apiCall(`/queues/${q.id}/stats`);
      } catch (err) {
        console.error(`Failed to fetch stats for queue ${q.name}:`, err);
      }

      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="queue-card-header">
          <div class="queue-title">
            <h3>${q.name}</h3>
            <span class="project-tag">Queue Limit: ${q.concurrency_limit}</span>
          </div>
          <span class="badge ${q.is_paused ? 'paused' : 'active'}">${q.is_paused ? 'Paused' : 'Active'}</span>
        </div>
        
        <div class="queue-stats-grid">
          <div class="stat-item">
            <span class="stat-label">Backlog Size</span>
            <span class="stat-value">${stats.backlog_size}</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">Throughput (1h)</span>
            <span class="stat-value">${stats.throughput_last_hour} / hr</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">Active / Running</span>
            <span class="stat-value">${stats.active_count}</span>
          </div>
          <div class="stat-item">
            <span class="stat-label">DLQ Failures</span>
            <span class="stat-value" style="color: ${stats.dlq_size > 0 ? 'var(--color-danger)' : 'inherit'}">${stats.dlq_size}</span>
          </div>
        </div>

        <div class="queue-card-actions">
          <button class="btn btn-secondary btn-sm" onclick="toggleQueuePause('${q.id}', ${q.is_paused})">
            ${q.is_paused ? 'Resume' : 'Pause'}
          </button>
          <button class="btn btn-primary btn-sm" onclick="exploreQueueJobs('${q.id}')">Explore Jobs</button>
        </div>
      `;
      queuesContainer.appendChild(card);
    }
  } catch (err) {
    queuesContainer.innerHTML = `<div class="error-msg">${err.message}</div>`;
  }
};

const toggleQueuePause = async (queueId, currentPausedState) => {
  try {
    await apiCall(`/queues/${queueId}`, 'PATCH', { is_paused: !currentPausedState });
    loadQueues();
  } catch (err) {
    alert(`Failed to toggle queue: ${err.message}`);
  }
};

const exploreQueueJobs = (queueId) => {
  switchNav('jobs');
  document.getElementById('filter-queue').value = queueId;
  loadJobs();
};

// Queue Modal Actions
const showCreateQueueModal = () => {
  document.getElementById('queue-modal').classList.remove('hidden');
};

const hideCreateQueueModal = () => {
  document.getElementById('queue-modal').classList.add('hidden');
  document.getElementById('create-queue-form').reset();
};

const handleCreateQueue = async (e) => {
  e.preventDefault();
  const name = document.getElementById('queue-name').value;
  const concurrency_limit = parseInt(document.getElementById('queue-concurrency').value);

  try {
    await apiCall(`/projects/${selectedProject.id}/queues`, 'POST', { name, concurrency_limit });
    hideCreateQueueModal();
    loadQueues();
  } catch (err) {
    alert(`Failed to create queue: ${err.message}`);
  }
};

// ----------------------------------------------------
// JOB EXPLORER VIEW
// ----------------------------------------------------
const loadJobs = async () => {
  if (!selectedProject) return;

  // Build filter dropdown lists if needed
  await populateQueueSelectors();

  const queueId = document.getElementById('filter-queue').value;
  const status = document.getElementById('filter-status').value;
  const tbody = document.getElementById('jobs-tbody');

  let url = `/jobs?page=${jobsPage}&limit=${jobsLimit}`;
  if (queueId) url += `&queue_id=${queueId}`;
  if (status) url += `&status=${status}`;

  try {
    const res = await apiCall(url, 'GET', null, true);
    tbody.innerHTML = '';
    
    if (res.jobs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align: center; color: var(--color-text-secondary);">No matching job executions found.</td></tr>';
      return;
    }

    res.jobs.forEach(job => {
      const tr = document.createElement('tr');
      tr.className = 'clickable';
      tr.onclick = (e) => {
        // Prevent click trigger if interacting with Action buttons
        if (e.target.tagName !== 'BUTTON') {
          openJobDrawer(job.id);
        }
      };

      const dateStr = new Date(job.run_at).toLocaleTimeString();
      const createdStr = new Date(job.created_at).toLocaleTimeString();
      
      tr.innerHTML = `
        <td><code style="font-size: 0.75rem;">${job.id.substring(0, 13)}...</code></td>
        <td><span class="queue-name-tag" id="q-tag-${job.queue_id}">${job.queue_id.substring(0, 8)}...</span></td>
        <td><span class="badge ${job.status}">${job.status}</span></td>
        <td>${job.priority}</td>
        <td>${job.attempt_count}/${job.max_attempts}</td>
        <td>${dateStr}</td>
        <td>${createdStr}</td>
        <td>
          ${job.status === 'failed' ? `<button class="btn btn-secondary btn-sm" onclick="requeueJob('${job.id}')">Requeue</button>` : '-'}
        </td>
      `;
      tbody.appendChild(tr);

      // Async label resolution for queue name
      resolveQueueName(job.queue_id);
    });

    document.getElementById('page-indicator').textContent = `Page ${jobsPage}`;
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="8" class="error-msg">${err.message}</td></tr>`;
  }
};

const queueCache = {};
const resolveQueueName = async (queueId) => {
  if (queueCache[queueId]) {
    updateQueueTags(queueId, queueCache[queueId]);
    return;
  }
  try {
    // Queues lists are loaded. We look locally first
    const match = queuesListCache.find(q => q.id === queueId);
    if (match) {
      queueCache[queueId] = match.name;
      updateQueueTags(queueId, match.name);
      return;
    }
  } catch (err) {}
};

const updateQueueTags = (queueId, name) => {
  document.querySelectorAll(`#q-tag-${queueId}`).forEach(tag => {
    tag.textContent = name;
  });
};

const changeJobsPage = (dir) => {
  if (jobsPage + dir < 1) return;
  jobsPage += dir;
  loadJobs();
};

const requeueJob = async (jobId) => {
  try {
    await apiCall(`/jobs/${jobId}/retry`, 'POST', null, true);
    alert('Job requeued successfully!');
    loadJobs();
  } catch (err) {
    alert(`Failed to requeue job: ${err.message}`);
  }
};

let queuesListCache = [];
const populateQueueSelectors = async () => {
  if (!selectedProject || queuesListCache.length > 0) return;
  try {
    const res = await apiCall(`/projects/${selectedProject.id}/queues`);
    queuesListCache = res.queues;

    const filterSel = document.getElementById('filter-queue');
    const submitSel = document.getElementById('submit-queue');

    // Populate Filters selector
    filterSel.innerHTML = '<option value="">All Queues</option>';
    queuesListCache.forEach(q => {
      const opt = document.createElement('option');
      opt.value = q.id;
      opt.textContent = q.name;
      filterSel.appendChild(opt);
    });

    // Populate Submit form selector
    submitSel.innerHTML = '';
    queuesListCache.forEach(q => {
      const opt = document.createElement('option');
      opt.value = q.id;
      opt.textContent = q.name;
      submitSel.appendChild(opt);
    });
  } catch (err) {
    console.error('Failed to populate queues list:', err);
  }
};

// ----------------------------------------------------
// JOB DETAILS DRAWER
// ----------------------------------------------------
const openJobDrawer = async (jobId) => {
  const drawer = document.getElementById('job-drawer');
  drawer.classList.remove('hidden');

  // Fill placeholder indicators
  document.getElementById('det-id').textContent = jobId;
  document.getElementById('det-queue').textContent = 'Loading...';
  document.getElementById('det-status').className = 'badge';
  document.getElementById('det-status').textContent = 'Loading...';
  document.getElementById('det-priority').textContent = '';
  document.getElementById('det-attempts').textContent = '';
  document.getElementById('det-runat').textContent = '';
  document.getElementById('det-payload').textContent = '{}';
  document.getElementById('det-timeline').innerHTML = 'Loading execution events...';
  document.getElementById('det-logs').innerHTML = 'Loading logs...';

  try {
    const { job, executions } = await apiCall(`/jobs/${jobId}`, 'GET', null, true);
    
    const queueName = queueCache[job.queue_id] || job.queue_id;
    document.getElementById('det-queue').textContent = queueName;
    
    const statusBadge = document.getElementById('det-status');
    statusBadge.textContent = job.status;
    statusBadge.className = `badge ${job.status}`;

    document.getElementById('det-priority').textContent = job.priority;
    document.getElementById('det-attempts').textContent = `${job.attempt_count} / ${job.max_attempts}`;
    document.getElementById('det-runat').textContent = new Date(job.run_at).toLocaleString();
    document.getElementById('det-payload').textContent = JSON.stringify(job.payload, null, 2);

    // Render Timeline
    const timeline = document.getElementById('det-timeline');
    timeline.innerHTML = '';
    
    if (executions.length === 0) {
      timeline.innerHTML = '<p class="subtitle" style="font-size: 0.8rem;">No execution records created yet.</p>';
    } else {
      executions.forEach(exec => {
        const item = document.createElement('div');
        item.className = `timeline-item ${exec.status}`;
        
        const dateStr = new Date(exec.started_at).toLocaleTimeString();
        item.innerHTML = `
          <strong>Attempt #${exec.attempt_number}</strong>: 
          Status: <i>${exec.status}</i> 
          ${exec.error ? `<span style="color: var(--color-danger);">(${exec.error})</span>` : ''}
          <span class="timeline-time">${dateStr}</span>
        `;
        timeline.appendChild(item);
      });
    }

    // Render Logs
    const logContainer = document.getElementById('det-logs');
    logContainer.innerHTML = '';
    
    let allLogs = [];
    executions.forEach(exec => {
      if (exec.logs && exec.logs.length > 0) {
        allLogs = allLogs.concat(exec.logs);
      }
    });

    if (allLogs.length === 0) {
      logContainer.innerHTML = 'No logs recorded.';
    } else {
      allLogs.forEach(log => {
        const logLine = document.createElement('div');
        logLine.style.color = log.log_level === 'error' ? 'var(--color-danger)' : '#a7f3d0';
        logLine.textContent = `[${new Date(log.timestamp).toLocaleTimeString()}] [${log.log_level.toUpperCase()}] ${log.message}`;
        logContainer.appendChild(logLine);
      });
    }
  } catch (err) {
    console.error('Failed to load job drawer info:', err);
  }
};

const closeJobDrawer = () => {
  document.getElementById('job-drawer').classList.add('hidden');
};

// ----------------------------------------------------
// WORKER MONITOR VIEW
// ----------------------------------------------------
const loadWorkers = async () => {
  const tbody = document.getElementById('workers-tbody');
  try {
    const res = await apiCall('/workers', 'GET', null, true);
    tbody.innerHTML = '';

    if (res.workers.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align: center; color: var(--color-text-secondary);">No worker processes registered.</td></tr>';
      return;
    }

    res.workers.forEach(w => {
      const tr = document.createElement('tr');
      const heartbeatTime = new Date(w.last_heartbeat_at).toLocaleTimeString();
      const startedAt = new Date(w.created_at).toLocaleDateString();
      
      tr.innerHTML = `
        <td><strong>${w.name}</strong><br><small style="color: var(--color-text-secondary); font-size: 0.7rem;">${w.id}</small></td>
        <td><span class="badge ${w.status === 'online' ? 'active' : 'paused'}">${w.status}</span></td>
        <td><strong>${w.current_load}</strong> jobs running</td>
        <td>${heartbeatTime}</td>
        <td>${startedAt}</td>
      `;
      tbody.appendChild(tr);
    });
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="5" class="error-msg">${err.message}</td></tr>`;
  }
};

// ----------------------------------------------------
// SUBMIT JOB VIEW
// ----------------------------------------------------
const handleSubmitJob = async (e) => {
  e.preventDefault();
  const queueId = document.getElementById('submit-queue').value;
  const priority = parseInt(document.getElementById('submit-priority').value);
  const max_attempts = parseInt(document.getElementById('submit-max-attempts').value);
  const payloadStr = document.getElementById('submit-payload').value;
  const delaySec = parseInt(document.getElementById('submit-delay-sec').value) || 0;
  const cron = document.getElementById('submit-cron').value;
  const idempotency_key = document.getElementById('submit-idempotency').value || null;
  const statusBox = document.getElementById('submit-status');

  statusBox.className = 'status-message';
  statusBox.textContent = 'Submitting job...';
  statusBox.classList.remove('hidden');

  let payload = {};
  try {
    payload = JSON.parse(payloadStr);
  } catch (err) {
    statusBox.className = 'status-message error';
    statusBox.textContent = 'Invalid JSON in Payload field.';
    return;
  }

  // Calculate run_at if delay specified
  let run_at = new Date();
  if (delaySec > 0) {
    run_at = new Date(Date.now() + (delaySec * 1000));
  }

  const jobConfig = { payload, priority, max_attempts, run_at };
  if (idempotency_key) jobConfig.idempotency_key = idempotency_key;
  if (cron) jobConfig.cron = cron;

  try {
    const res = await apiCall(`/queues/${queueId}/jobs`, 'POST', jobConfig, true);
    statusBox.className = 'status-message success';
    statusBox.textContent = res.scheduled_job 
      ? `Success! Recurring cron job created. ID: ${res.scheduled_job.id}`
      : `Success! Job created. ID: ${res.job.id}`;
    
    document.getElementById('job-submission-form').reset();
    document.getElementById('submit-payload').value = '{\n  "duration": 1000,\n  "fail": false,\n  "error_message": "External API Timeout"\n}';
  } catch (err) {
    statusBox.className = 'status-message error';
    statusBox.textContent = `Submission failed: ${err.message}`;
  }
};

// ----------------------------------------------------
// WEBSOCKET REAL-TIME SUB/PUB
// ----------------------------------------------------
const initWebSocket = () => {
  closeSocket();
  stopPolling();

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socketUrl = `${protocol}//${window.location.host}/ws/live`;
  
  console.log(`🔌 Connecting to Live WebSocket stream on ${socketUrl}...`);
  socket = new WebSocket(socketUrl);

  socket.onopen = () => {
    console.log('🔌 WebSocket connection established.');
    updateSocketIndicator(true);
  };

  socket.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      console.log('📡 WS Notification:', payload);
      
      // Auto-trigger UI updates when data changes in Postgres
      if (payload.table === 'jobs' || payload.table === 'queues' || payload.table === 'workers') {
        refreshCurrentView();
      }
    } catch (err) {}
  };

  socket.onclose = () => {
    console.warn('🔌 WebSocket disconnected. Enabling fallback polling...');
    updateSocketIndicator(false);
    startPollingFallback();
  };

  socket.onerror = (err) => {
    console.error('🔌 WebSocket encountered an error:', err);
    socket.close();
  };
};

const closeSocket = () => {
  if (socket) {
    socket.close();
    socket = null;
  }
};

const updateSocketIndicator = (isConnected) => {
  const dot = document.getElementById('socket-dot');
  const txt = document.getElementById('socket-text');
  
  if (isConnected) {
    dot.className = 'dot connected';
    txt.textContent = 'WebSocket: Connected (Real-Time)';
  } else {
    dot.className = 'dot disconnected';
    txt.textContent = 'WebSocket: Offline (Polling Fallback active)';
  }
};

// Fallback polling if WebSockets fail
const startPollingFallback = () => {
  stopPolling();
  console.log('🔄 Fallback polling started (interval 5s)');
  fallbackPollInterval = setInterval(() => {
    refreshCurrentView();
  }, 5000);
};

const stopPolling = () => {
  if (fallbackPollInterval) {
    clearInterval(fallbackPollInterval);
    fallbackPollInterval = null;
  }
};
