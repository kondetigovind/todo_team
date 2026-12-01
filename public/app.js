'use strict';

const state = {
  user: null,
  authMode: 'login', // 'login' | 'register'
  activeView: 'personal', // 'personal' | 'team'
  selectedTeamId: 'all', // 'all' | number
  statusFilter: 'all', // 'all' | 'pending' | 'completed'
  assignedToMeOnly: false,
  searchQuery: '',
  sortBy: 'due_date',
  tasks: [],
  teams: [],
  directoryUsers: [],
};

// DOM helper
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function initialsOf(name) {
  const parts = String(name || '?').trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return String(name || '?').slice(0, 2).toUpperCase();
}

function showToast(message, type = 'default') {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3200);
}

async function api(url, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      credentials: 'same-origin',
      ...options,
    });
  } catch {
    throw new Error(
      'Unable to reach the server. Please make sure the server is running ("npm start") and try again.'
    );
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Modal helpers
function openModal(id) {
  $(id).classList.remove('hidden');
}

function closeModal(id) {
  $(id).classList.add('hidden');
}

function closeAllModals() {
  document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
}

// Date formatting & due badge calculation
function getDueMeta(dueDate, status) {
  if (!dueDate) {
    return { label: 'No due date', cls: '' };
  }
  const todayStr = new Date().toISOString().slice(0, 10);
  if (status === 'completed') {
    return { label: `Due ${dueDate}`, cls: '' };
  }
  if (dueDate < todayStr) {
    return { label: `Overdue (${dueDate})`, cls: 'due-overdue' };
  }
  if (dueDate === todayStr) {
    return { label: `Due Today (${dueDate})`, cls: 'due-soon' };
  }
  const diffDays = Math.round(
    (new Date(dueDate + 'T00:00:00') - new Date(todayStr + 'T00:00:00')) / 86400000
  );
  if (diffDays <= 2) {
    return { label: `Due in ${diffDays}d (${dueDate})`, cls: 'due-soon' };
  }
  return { label: `Due ${dueDate}`, cls: '' };
}

// Auth UI
function setAuthMode(mode) {
  state.authMode = mode;
  const isReg = mode === 'register';
  $('tab-login').classList.toggle('active', !isReg);
  $('tab-register').classList.toggle('active', isReg);
  $('register-fields').classList.toggle('hidden', !isReg);
  $('auth-submit-btn').textContent = isReg ? 'Create Account & Enter' : 'Sign In to Dashboard';
  $('auth-password').setAttribute('autocomplete', isReg ? 'new-password' : 'current-password');
  $('auth-error').classList.add('hidden');
}

function showAuthError(msg) {
  const el = $('auth-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function renderRootView() {
  const loggedIn = Boolean(state.user);
  $('auth-view').classList.toggle('hidden', loggedIn);
  $('dashboard-view').classList.toggle('hidden', !loggedIn);
  if (loggedIn) {
    renderProfile();
    renderWorkspace();
  }
}

function renderProfile() {
  const u = state.user;
  if (!u) return;
  const avatar = $('user-avatar');
  avatar.textContent = initialsOf(u.name);
  avatar.style.background = u.avatar_color || '#4f46e5';
  $('user-name').textContent = u.name;
  $('user-role').textContent = u.role || 'Member';
  $('user-email').textContent = u.email;
}

async function loadDashboardData() {
  const [tasksData, teamsData, usersData] = await Promise.all([
    api('/api/tasks?scope=all'),
    api('/api/teams'),
    api('/api/users/search'),
  ]);
  state.tasks = tasksData.tasks || [];
  state.teams = teamsData.teams || [];
  state.directoryUsers = usersData.users || [];

  // Reset selectedTeamId if team was deleted
  if (
    state.selectedTeamId !== 'all' &&
    !state.teams.some((t) => t.id === Number(state.selectedTeamId))
  ) {
    state.selectedTeamId = 'all';
  }

  renderWorkspace();
}

function getScopedTasks() {
  return state.tasks.filter((task) => {
    if (state.activeView === 'personal') {
      return task.scope === 'personal';
    }
    if (task.scope !== 'team') return false;
    if (state.selectedTeamId !== 'all' && task.team_id !== Number(state.selectedTeamId)) {
      return false;
    }
    return true;
  });
}

function getVisibleTasks(scopedTasks) {
  let list = scopedTasks.filter((t) => {
    if (state.statusFilter !== 'all' && t.status !== state.statusFilter) return false;
    if (state.activeView === 'team' && state.assignedToMeOnly && t.assigned_to !== state.user.id) {
      return false;
    }
    if (state.searchQuery.trim()) {
      const q = state.searchQuery.trim().toLowerCase();
      const hay = `${t.title} ${t.description} ${t.team_name || ''} ${t.assignee_name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const priorityRank = { high: 0, medium: 1, low: 2 };
  list = [...list].sort((a, b) => {
    if (state.sortBy === 'completion_desc') return b.completion - a.completion;
    if (state.sortBy === 'completion_asc') return a.completion - b.completion;
    if (state.sortBy === 'priority') {
      return (priorityRank[a.priority] ?? 1) - (priorityRank[b.priority] ?? 1);
    }
    // due_date
    if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
    const da = a.due_date || '9999-12-31';
    const db = b.due_date || '9999-12-31';
    if (da !== db) return da.localeCompare(db);
    return b.id - a.id;
  });

  return list;
}

function renderSidebar() {
  const personalPending = state.tasks.filter(
    (t) => t.scope === 'personal' && t.status === 'pending'
  ).length;
  const teamPending = state.tasks.filter(
    (t) => t.scope === 'team' && t.status === 'pending'
  ).length;

  $('badge-personal-pending').textContent = personalPending;
  $('badge-team-pending').textContent = teamPending;

  $('nav-personal').classList.toggle('active', state.activeView === 'personal');
  $('nav-team').classList.toggle('active', state.activeView === 'team');

  const teamListEl = $('sidebar-team-list');
  if (state.teams.length === 0) {
    teamListEl.innerHTML = `<div class="muted-text" style="padding:4px 6px;font-size:0.8rem;">No teams yet. Click "Create Team" to start one.</div>`;
    return;
  }

  teamListEl.innerHTML = state.teams
    .map((team) => {
      const isActive =
        state.activeView === 'team' && Number(state.selectedTeamId) === Number(team.id);
      return `
        <button type="button" class="sidebar-team-item ${isActive ? 'active' : ''}" data-team-id="${team.id}">
          <span>${escapeHtml(team.name)}</span>
          <span class="team-count-pill">${team.pending_tasks} open</span>
        </button>
      `;
    })
    .join('');

  teamListEl.querySelectorAll('.sidebar-team-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeView = 'team';
      state.selectedTeamId = Number(btn.dataset.teamId);
      renderWorkspace();
    });
  });
}

function renderTeamToolbarSelect() {
  const select = $('team-filter-select');
  const options = ['<option value="all">All My Teams</option>'];
  for (const t of state.teams) {
    options.push(`<option value="${t.id}">${escapeHtml(t.name)} (${t.members.length})</option>`);
  }
  select.innerHTML = options.join('');
  select.value = String(state.selectedTeamId);
}

function renderWorkspace() {
  renderSidebar();

  const isTeam = state.activeView === 'team';
  const activeTeam =
    isTeam && state.selectedTeamId !== 'all'
      ? state.teams.find((t) => t.id === Number(state.selectedTeamId))
      : null;

  $('view-title').textContent = isTeam
    ? activeTeam
      ? `Team: ${activeTeam.name}`
      : 'Team Tasks'
    : 'Personal Tasks';

  $('view-subtitle').textContent = isTeam
    ? activeTeam
      ? activeTeam.description || `${activeTeam.members.length} team member(s) collaborating here.`
      : 'Collaborate on shared tasks across your teams and review shifted personal items.'
    : 'Manage your individual tasks, due dates, completion %, and shift items to a team anytime.';

  const assignedActive = isTeam && state.assignedToMeOnly;
  $('btn-add-task').textContent = isTeam ? '＋ Add Team Task' : '＋ Add Task';
  $('team-toolbar-controls').classList.toggle('hidden', !isTeam);
  $('filter-assigned-me').classList.toggle('hidden', !isTeam);
  $('filter-assigned-me').classList.toggle('active', assignedActive);

  if (isTeam) {
    renderTeamToolbarSelect();
  }

  const scopedTasks = getScopedTasks();
  const totalCount = scopedTasks.length;
  const pendingCount = scopedTasks.filter((t) => t.status === 'pending').length;
  const completedCount = scopedTasks.filter((t) => t.status === 'completed').length;
  const avgPct =
    totalCount > 0
      ? Math.round(scopedTasks.reduce((acc, t) => acc + t.completion, 0) / totalCount)
      : 0;

  $('stat-total').textContent = totalCount;
  $('stat-pending').textContent = pendingCount;
  $('stat-completed').textContent = completedCount;
  $('stat-avg').textContent = `${avgPct}%`;

  $('count-all').textContent = totalCount;
  $('count-pending').textContent = pendingCount;
  $('count-completed').textContent = completedCount;

  document.querySelectorAll('.filter-btn[data-status]').forEach((btn) => {
    btn.classList.toggle('active', !assignedActive && btn.dataset.status === state.statusFilter);
  });

  const visibleTasks = getVisibleTasks(scopedTasks);
  renderTaskList(visibleTasks);
}

function renderTaskList(tasks) {
  const container = $('task-list');

  if (state.activeView === 'team' && state.teams.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>No Teams Yet</h3>
        <p>Create a team to collaborate on shared tasks or shift personal tasks into a team workspace.</p>
        <button type="button" class="btn btn-primary" id="empty-create-team-btn">＋ Create Your First Team</button>
      </div>
    `;
    $('empty-create-team-btn').addEventListener('click', openCreateTeamModal);
    return;
  }

  if (tasks.length === 0) {
    const label =
      state.statusFilter === 'pending'
        ? 'pending'
        : state.statusFilter === 'completed'
          ? 'completed'
          : '';
    container.innerHTML = `
      <div class="empty-state">
        <h3>No ${escapeHtml(label)} tasks found</h3>
        <p>Click "${state.activeView === 'team' ? '＋ Add Team Task' : '＋ Add Task'}" to create one, or adjust your filters.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = tasks
    .map((task) => {
      const due = getDueMeta(task.due_date, task.status);
      const isCompleted = task.status === 'completed';
      const priorityLabel = task.priority.charAt(0).toUpperCase() + task.priority.slice(1);

      return `
        <article class="task-card ${isCompleted ? 'completed' : ''}" data-task-id="${task.id}">
          <div class="task-main">
            <div class="task-card-header">
              <h3 class="task-title">${escapeHtml(task.title)}</h3>
              <span class="pill pill-priority-${escapeHtml(task.priority)}">${escapeHtml(priorityLabel)}</span>
              <span class="pill ${isCompleted ? 'pill-status-completed' : 'pill-status-pending'}">
                ${isCompleted ? 'Completed' : 'Pending'}
              </span>
              ${task.scope === 'team' && task.team_name ? `<span class="pill pill-team">Team: ${escapeHtml(task.team_name)}</span>` : ''}
              ${task.shifted_from_personal ? `<span class="pill pill-shifted">Shifted from Personal</span>` : ''}
            </div>

            ${task.description ? `<p class="task-desc">${escapeHtml(task.description)}</p>` : ''}

            <div class="task-meta-row">
              <span class="due-badge ${due.cls}">📅 ${escapeHtml(due.label)}</span>
              ${
                task.scope === 'team'
                  ? `<span>Assignee: <strong>${escapeHtml(task.assignee_name || 'Unassigned')}</strong></span>`
                  : ''
              }
              <span>Created by ${escapeHtml(task.owner_name)}</span>
            </div>

            <div class="progress-block">
              <div class="progress-header">
                <span>Completion Progress</span>
                <strong class="task-pct-label">${task.completion}%</strong>
              </div>
              <div class="progress-track">
                <div class="progress-fill" style="width: ${task.completion}%"></div>
              </div>
              <div class="progress-slider-row">
                <input
                  type="range"
                  class="inline-range"
                  min="0"
                  max="100"
                  step="5"
                  value="${task.completion}"
                  aria-label="Adjust completion percentage for ${escapeHtml(task.title)}"
                />
                <span class="muted-text" style="font-size:0.75rem;">Drag to update %</span>
              </div>
            </div>
          </div>

          <div class="task-actions">
            <div class="task-actions-row">
              <button type="button" class="btn btn-sm ${isCompleted ? 'btn-ghost' : 'btn-success-soft'} btn-toggle-complete">
                ${isCompleted ? '↺ Reopen' : '✓ Mark Complete'}
              </button>
              ${
                task.scope === 'personal'
                  ? `<button type="button" class="btn btn-sm btn-secondary btn-shift-team">↗ Shift to Team</button>`
                  : `<button type="button" class="btn btn-sm btn-ghost btn-move-personal">↙ Move to Personal</button>`
              }
            </div>
            <div class="task-actions-row">
              <button type="button" class="btn btn-xs btn-ghost btn-edit-task">Edit</button>
              <button type="button" class="btn btn-xs btn-ghost btn-danger-text btn-delete-task">Delete</button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');

  // Wire task card interactions
  container.querySelectorAll('.task-card').forEach((card) => {
    const taskId = Number(card.dataset.taskId);
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return;

    const range = card.querySelector('.inline-range');
    const pctLabel = card.querySelector('.task-pct-label');
    const fill = card.querySelector('.progress-fill');

    range.addEventListener('input', () => {
      pctLabel.textContent = `${range.value}%`;
      fill.style.width = `${range.value}%`;
    });

    range.addEventListener('change', async () => {
      const completion = Number(range.value);
      try {
        const res = await api(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify({ completion }),
        });
        replaceTaskInState(res.task);
        showToast(
          res.task.completion === 100
            ? 'Task reached 100% and moved to Completed!'
            : `Updated progress to ${res.task.completion}%`,
          'success'
        );
      } catch (err) {
        showToast(err.message, 'error');
        renderWorkspace();
      }
    });

    card.querySelector('.btn-toggle-complete').addEventListener('click', async () => {
      const nextStatus = task.status === 'completed' ? 'pending' : 'completed';
      try {
        const res = await api(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
        replaceTaskInState(res.task);
        showToast(
          nextStatus === 'completed' ? 'Task marked as complete!' : 'Task reopened as pending.',
          'success'
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const shiftBtn = card.querySelector('.btn-shift-team');
    if (shiftBtn) {
      shiftBtn.addEventListener('click', () => openShiftModal(task));
    }

    const movePersonalBtn = card.querySelector('.btn-move-personal');
    if (movePersonalBtn) {
      movePersonalBtn.addEventListener('click', async () => {
        try {
          const res = await api(`/api/tasks/${taskId}/shift`, {
            method: 'POST',
            body: JSON.stringify({ targetScope: 'personal' }),
          });
          replaceTaskInState(res.task);
          await refreshTeamsOnly();
          showToast('Task moved back to Personal Tasks.', 'success');
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    }

    card.querySelector('.btn-edit-task').addEventListener('click', () => openTaskModal(task));

    card.querySelector('.btn-delete-task').addEventListener('click', async () => {
      if (!window.confirm(`Delete "${task.title}"?`)) return;
      try {
        await api(`/api/tasks/${taskId}`, { method: 'DELETE' });
        state.tasks = state.tasks.filter((t) => t.id !== taskId);
        await refreshTeamsOnly();
        renderWorkspace();
        showToast('Task deleted.');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function replaceTaskInState(updatedTask) {
  const idx = state.tasks.findIndex((t) => t.id === updatedTask.id);
  if (idx >= 0) {
    state.tasks[idx] = updatedTask;
  } else {
    state.tasks.unshift(updatedTask);
  }
  renderWorkspace();
}

async function refreshTeamsOnly() {
  const data = await api('/api/teams');
  state.teams = data.teams || [];
}

// Add/Edit Task Modal
function populateTaskTeamDropdowns(selectedTeamId, selectedAssigneeId) {
  const teamSelect = $('task-team-select');
  teamSelect.innerHTML = state.teams
    .map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`)
    .join('');

  if (selectedTeamId) {
    teamSelect.value = String(selectedTeamId);
  } else if (state.selectedTeamId !== 'all') {
    teamSelect.value = String(state.selectedTeamId);
  }

  populateAssigneeDropdown('task-assignee-select', Number(teamSelect.value), selectedAssigneeId);
}

function populateAssigneeDropdown(selectId, teamId, selectedAssigneeId) {
  const team = state.teams.find((t) => t.id === Number(teamId));
  const select = $(selectId);
  const opts = ['<option value="">Unassigned</option>'];
  if (team) {
    for (const m of team.members) {
      opts.push(`<option value="${m.id}">${escapeHtml(m.name)} (${escapeHtml(m.role)})</option>`);
    }
  }
  select.innerHTML = opts.join('');
  if (selectedAssigneeId !== undefined && selectedAssigneeId !== null) {
    select.value = String(selectedAssigneeId);
  } else if (state.user) {
    select.value = String(state.user.id);
  }
}

function openTaskModal(existingTask = null) {
  const isEdit = Boolean(existingTask);
  const scope = isEdit ? existingTask.scope : state.activeView;

  if (!isEdit && scope === 'team' && state.teams.length === 0) {
    showToast('Create a team first before adding a team task.', 'error');
    openCreateTeamModal();
    return;
  }

  $('modal-task-title').textContent = isEdit
    ? `Edit ${scope === 'team' ? 'Team' : 'Personal'} Task`
    : `Add ${scope === 'team' ? 'Team' : 'Personal'} Task`;

  $('task-id').value = isEdit ? existingTask.id : '';
  $('task-scope').value = scope;
  $('task-title').value = isEdit ? existingTask.title : '';
  $('task-description').value = isEdit ? existingTask.description : '';
  $('task-due-date').value = isEdit && existingTask.due_date ? existingTask.due_date : '';
  $('task-priority').value = isEdit ? existingTask.priority : 'medium';

  const pct = isEdit ? existingTask.completion : 0;
  $('task-completion').value = pct;
  $('task-completion-value').textContent = `${pct}%`;

  const showTeamFields = scope === 'team';
  $('task-team-fields').classList.toggle('hidden', !showTeamFields);
  if (showTeamFields) {
    populateTaskTeamDropdowns(
      isEdit ? existingTask.team_id : null,
      isEdit ? existingTask.assigned_to : state.user.id
    );
    $('task-team-select').disabled = isEdit;
  }

  openModal('modal-task');
  $('task-title').focus();
}

// Create Team Modal
function renderSuggestedUserChips(containerId, inputId, excludeEmails = []) {
  const container = $(containerId);
  const candidates = state.directoryUsers.filter(
    (u) => u.id !== state.user.id && !excludeEmails.includes(u.email)
  );
  if (candidates.length === 0) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = candidates
    .map(
      (u) =>
        `<button type="button" class="chip-btn" data-email="${escapeHtml(u.email)}">+ ${escapeHtml(u.name)} (${escapeHtml(u.email)})</button>`
    )
    .join('');

  container.querySelectorAll('.chip-btn').forEach((chip) => {
    chip.addEventListener('click', () => {
      const input = $(inputId);
      const email = chip.dataset.email;
      if (inputId === 'invite-email-input') {
        input.value = email;
      } else {
        const current = input.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (!current.includes(email)) {
          current.push(email);
          input.value = current.join(', ');
        }
      }
    });
  });
}

function openCreateTeamModal() {
  $('team-name').value = '';
  $('team-description').value = '';
  $('team-member-emails').value = '';
  renderSuggestedUserChips('suggested-users-create', 'team-member-emails');
  openModal('modal-create-team');
  $('team-name').focus();
}

// Shift Personal Task to Team Modal
function openShiftModal(task) {
  $('shift-task-id').value = task.id;
  $('shift-task-name').textContent = task.title;

  const hasTeams = state.teams.length > 0;
  $('shift-no-teams').classList.toggle('hidden', hasTeams);
  $('shift-fields').classList.toggle('hidden', !hasTeams);
  $('btn-confirm-shift').classList.toggle('hidden', !hasTeams);
  $('btn-shift-create-team').classList.toggle('hidden', hasTeams);

  if (hasTeams) {
    const select = $('shift-team-select');
    select.innerHTML = state.teams
      .map((t) => `<option value="${t.id}">${escapeHtml(t.name)} (${t.members.length} members)</option>`)
      .join('');
    populateAssigneeDropdown('shift-assignee-select', Number(select.value), state.user.id);
  }

  openModal('modal-shift');
}

// Team Details / Invite Member Modal
function openTeamDetailsModal() {
  if (state.teams.length === 0) {
    showToast('Create a team first to manage members.', 'error');
    openCreateTeamModal();
    return;
  }

  const select = $('manage-team-select');
  select.innerHTML = state.teams
    .map((t) => `<option value="${t.id}">${escapeHtml(t.name)}</option>`)
    .join('');

  if (state.selectedTeamId !== 'all') {
    select.value = String(state.selectedTeamId);
  }

  renderTeamDetailsBody(Number(select.value));
  openModal('modal-team-details');
}

function renderTeamDetailsBody(teamId) {
  const team = state.teams.find((t) => t.id === Number(teamId));
  if (!team) return;

  $('manage-team-desc').textContent = team.description || 'No description provided.';
  $('invite-email-input').value = '';

  const memberEmails = team.members.map((m) => m.email);
  renderSuggestedUserChips('suggested-users-invite', 'invite-email-input', memberEmails);

  const isOwner = team.my_role === 'owner';
  $('btn-delete-team').classList.toggle('hidden', !isOwner);

  const list = $('team-member-list');
  list.innerHTML = team.members
    .map((m) => {
      const canRemove =
        (isOwner && m.id !== state.user.id) || (!isOwner && m.id === state.user.id);
      return `
        <li class="member-item">
          <div class="member-info">
            <span class="mini-avatar" style="background:${escapeHtml(m.avatar_color)}">${escapeHtml(initialsOf(m.name))}</span>
            <div>
              <div style="font-weight:600;font-size:0.9rem;">
                ${escapeHtml(m.name)}
                ${m.member_role === 'owner' ? '<span class="pill pill-team">Owner</span>' : ''}
              </div>
              <div class="muted-text" style="font-size:0.78rem;">${escapeHtml(m.email)} · ${escapeHtml(m.role)}</div>
            </div>
          </div>
          ${
            canRemove
              ? `<button type="button" class="btn btn-xs btn-ghost btn-danger-text btn-remove-member" data-user-id="${m.id}">
                  ${m.id === state.user.id ? 'Leave' : 'Remove'}
                </button>`
              : ''
          }
        </li>
      `;
    })
    .join('');

  list.querySelectorAll('.btn-remove-member').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = Number(btn.dataset.userId);
      try {
        await api(`/api/teams/${team.id}/members/${targetId}`, { method: 'DELETE' });
        await loadDashboardData();
        if (targetId === state.user.id) {
          closeModal('modal-team-details');
          showToast(`You left ${team.name}.`);
        } else {
          renderTeamDetailsBody(team.id);
          showToast('Member removed from team.');
        }
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// Edit Profile Modal
function openProfileModal() {
  $('profile-name-input').value = state.user.name;
  $('profile-role-input').value = state.user.role || '';
  const color = state.user.avatar_color || '#4f46e5';
  $('profile-color-input').value = color;
  document.querySelectorAll('#profile-color-swatches .swatch').forEach((sw) => {
    sw.classList.toggle('selected', sw.dataset.color.toLowerCase() === color.toLowerCase());
  });
  openModal('modal-profile');
}

// Event Listeners
function bindEvents() {
  // Auth tabs & password visibility
  $('tab-login').addEventListener('click', () => setAuthMode('login'));
  $('tab-register').addEventListener('click', () => setAuthMode('register'));

  $('btn-toggle-password').addEventListener('click', () => {
    const input = $('auth-password');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('btn-toggle-password').textContent = showing ? 'Show' : 'Hide';
  });

  // Auth submit
  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('auth-error').classList.add('hidden');
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;

    try {
      if (state.authMode === 'register') {
        const name = $('auth-name').value.trim();
        const role = $('auth-role').value.trim();
        const data = await api('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({ name, role, email, password }),
        });
        state.user = data.user;
        showToast(`Welcome, ${state.user.name}!`, 'success');
      } else {
        const data = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email, password }),
        });
        state.user = data.user;
        showToast(`Signed in as ${state.user.name}`, 'success');
      }
      renderRootView();
      await loadDashboardData();
    } catch (err) {
      showAuthError(err.message);
    }
  });

  // Quick demo login buttons
  document.querySelectorAll('.demo-login-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const data = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ email: btn.dataset.email, password: 'password123' }),
        });
        state.user = data.user;
        renderRootView();
        await loadDashboardData();
        showToast(`Signed in as ${state.user.name}`, 'success');
      } catch (err) {
        showAuthError(err.message);
      }
    });
  });

  // Sidebar navigation
  $('nav-personal').addEventListener('click', () => {
    state.activeView = 'personal';
    state.assignedToMeOnly = false;
    renderWorkspace();
  });

  $('nav-team').addEventListener('click', () => {
    state.activeView = 'team';
    renderWorkspace();
  });

  $('btn-create-team').addEventListener('click', openCreateTeamModal);

  // Profile & Logout
  $('btn-edit-profile').addEventListener('click', openProfileModal);
  $('btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    state.user = null;
    state.tasks = [];
    state.teams = [];
    renderRootView();
    showToast('Signed out.');
  });

  // Topbar search & sort
  $('search-input').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderWorkspace();
  });

  $('sort-select').addEventListener('change', (e) => {
    state.sortBy = e.target.value;
    renderWorkspace();
  });

  // Toolbar controls
  $('btn-add-task').addEventListener('click', () => openTaskModal(null));
  $('btn-invite-member').addEventListener('click', openTeamDetailsModal);
  $('btn-manage-team').addEventListener('click', openTeamDetailsModal);

  $('team-filter-select').addEventListener('change', (e) => {
    const val = e.target.value;
    state.selectedTeamId = val === 'all' ? 'all' : Number(val);
    renderWorkspace();
  });

  document.querySelectorAll('.filter-btn[data-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = btn.dataset.status;
      state.assignedToMeOnly = false;
      renderWorkspace();
    });
  });

  $('filter-assigned-me').addEventListener('click', () => {
    state.assignedToMeOnly = true;
    state.statusFilter = 'all';
    renderWorkspace();
  });

  // Modal close buttons
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllModals();
  });

  // Task Modal range + quick %
  $('task-completion').addEventListener('input', (e) => {
    $('task-completion-value').textContent = `${e.target.value}%`;
  });

  document.querySelectorAll('.quick-pct').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('task-completion').value = btn.dataset.pct;
      $('task-completion-value').textContent = `${btn.dataset.pct}%`;
    });
  });

  $('task-team-select').addEventListener('change', (e) => {
    populateAssigneeDropdown('task-assignee-select', Number(e.target.value), state.user.id);
  });

  $('task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const taskId = $('task-id').value;
    const scope = $('task-scope').value;
    const payload = {
      title: $('task-title').value.trim(),
      description: $('task-description').value.trim(),
      due_date: $('task-due-date').value || null,
      priority: $('task-priority').value,
      completion: Number($('task-completion').value),
      scope,
    };

    if (scope === 'team') {
      payload.team_id = Number($('task-team-select').value);
      const assigneeVal = $('task-assignee-select').value;
      payload.assigned_to = assigneeVal ? Number(assigneeVal) : null;
    }

    try {
      if (taskId) {
        const res = await api(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        replaceTaskInState(res.task);
        showToast('Task updated!', 'success');
      } else {
        const res = await api('/api/tasks', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (res.task.status === 'pending') {
          if (state.statusFilter === 'completed') {
            state.statusFilter = 'pending';
          }
          if (scope === 'team') {
            if (state.assignedToMeOnly && res.task.assigned_to !== state.user.id) {
              state.assignedToMeOnly = false;
              state.statusFilter = 'pending';
            }
            if (state.selectedTeamId !== 'all' && Number(state.selectedTeamId) !== res.task.team_id) {
              state.selectedTeamId = res.task.team_id;
            }
          }
        }
        replaceTaskInState(res.task);
        showToast('Task added!', 'success');
      }
      closeModal('modal-task');
      await refreshTeamsOnly();
      renderWorkspace();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Create Team submit
  $('create-team-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('team-name').value.trim();
    const description = $('team-description').value.trim();
    const memberEmails = $('team-member-emails').value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const res = await api('/api/teams', {
        method: 'POST',
        body: JSON.stringify({ name, description, memberEmails }),
      });
      await loadDashboardData();
      state.activeView = 'team';
      state.selectedTeamId = res.team.id;
      renderWorkspace();
      closeModal('modal-create-team');
      if (res.missingEmails && res.missingEmails.length > 0) {
        showToast(
          `Team "${res.team.name}" created. Unregistered emails skipped: ${res.missingEmails.join(', ')}`
        );
      } else {
        showToast(`Team "${res.team.name}" created!`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Shift Personal -> Team
  $('shift-team-select').addEventListener('change', (e) => {
    populateAssigneeDropdown('shift-assignee-select', Number(e.target.value), state.user.id);
  });

  $('btn-shift-create-team').addEventListener('click', () => {
    closeModal('modal-shift');
    openCreateTeamModal();
  });

  $('shift-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const taskId = Number($('shift-task-id').value);
    const teamId = Number($('shift-team-select').value);
    const assigneeVal = $('shift-assignee-select').value;
    const assignedTo = assigneeVal ? Number(assigneeVal) : null;

    try {
      const res = await api(`/api/tasks/${taskId}/shift`, {
        method: 'POST',
        body: JSON.stringify({ targetScope: 'team', teamId, assignedTo }),
      });
      replaceTaskInState(res.task);
      await refreshTeamsOnly();
      renderWorkspace();
      closeModal('modal-shift');
      showToast(`Shifted task to ${res.task.team_name}!`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Manage team / Invite member
  $('manage-team-select').addEventListener('change', (e) => {
    renderTeamDetailsBody(Number(e.target.value));
  });

  $('invite-member-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const teamId = Number($('manage-team-select').value);
    const email = $('invite-email-input').value.trim();
    try {
      await api(`/api/teams/${teamId}/members`, {
        method: 'POST',
        body: JSON.stringify({ email }),
      });
      await loadDashboardData();
      renderTeamDetailsBody(teamId);
      showToast('Member added to team!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btn-delete-team').addEventListener('click', async () => {
    const teamId = Number($('manage-team-select').value);
    const team = state.teams.find((t) => t.id === teamId);
    if (!team) return;
    if (!window.confirm(`Delete team "${team.name}" and all its team tasks?`)) return;
    try {
      await api(`/api/teams/${teamId}`, { method: 'DELETE' });
      await loadDashboardData();
      closeModal('modal-team-details');
      showToast(`Team "${team.name}" deleted.`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Profile modal
  document.querySelectorAll('#profile-color-swatches .swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      $('profile-color-input').value = sw.dataset.color;
      document.querySelectorAll('#profile-color-swatches .swatch').forEach((other) => {
        other.classList.toggle('selected', other === sw);
      });
    });
  });

  $('profile-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await api('/api/auth/profile', {
        method: 'PATCH',
        body: JSON.stringify({
          name: $('profile-name-input').value.trim(),
          role: $('profile-role-input').value.trim(),
          avatar_color: $('profile-color-input').value,
        }),
      });
      state.user = res.user;
      renderProfile();
      await loadDashboardData();
      closeModal('modal-profile');
      showToast('Profile updated!', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

// Bootstrap
async function init() {
  bindEvents();
  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
    renderRootView();
    await loadDashboardData();
  } catch {
    state.user = null;
    renderRootView();
  }
}

init();
