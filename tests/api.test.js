const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createDatabase } = require('../src/db');
const { createApp } = require('../src/app');

class TestClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }

  async request(path, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (this.cookie) {
      headers.Cookie = this.cookie;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers,
    });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      if (pair.endsWith('=')) {
        this.cookie = '';
      } else {
        this.cookie = pair;
      }
    }

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }

    return { status: res.status, data: json, headers: res.headers };
  }
}

describe('Todo & Team Task Application API', () => {
  let server;
  let baseUrl;
  let db;

  before(async () => {
    db = createDatabase(':memory:', { seed: false });
    const app = createApp(db, { sessionSecret: 'test-secret-key-12345' });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });

  it('serves the login & dashboard HTML page', async () => {
    const res = await fetch(`${baseUrl}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('TaskFlow'));
    assert.ok(html.includes('Personal Tasks'));
    assert.ok(html.includes('Team Tasks'));
    assert.ok(html.includes('Create Team'));
  });

  it('blocks unauthenticated access to protected endpoints', async () => {
    const client = new TestClient(baseUrl);
    const me = await client.request('/api/auth/me');
    assert.equal(me.status, 401);

    const tasks = await client.request('/api/tasks');
    assert.equal(tasks.status, 401);
  });

  it('registers, logs out, logs in, and updates profile', async () => {
    const alice = new TestClient(baseUrl);

    const reg = await alice.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Alice Vance',
        email: 'alice@test.dev',
        password: 'password123',
        role: 'Designer',
      }),
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.email, 'alice@test.dev');
    assert.equal(reg.data.user.password_hash, undefined);

    const me = await alice.request('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.data.user.name, 'Alice Vance');

    const badLogin = await new TestClient(baseUrl).request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@test.dev', password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    await alice.request('/api/auth/logout', { method: 'POST' });
    const afterLogout = await alice.request('/api/auth/me');
    assert.equal(afterLogout.status, 401);

    const relogin = await alice.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@test.dev', password: 'password123' }),
    });
    assert.equal(relogin.status, 200);

    const profileUpdate = await alice.request('/api/auth/profile', {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Alice V.', role: 'Staff Designer', avatar_color: '#0d9488' }),
    });
    assert.equal(profileUpdate.status, 200);
    assert.equal(profileUpdate.data.user.name, 'Alice V.');
    assert.equal(profileUpdate.data.user.avatar_color, '#0d9488');
  });

  it('creates personal tasks with due date & completion %, updates completion, and filters pending/completed', async () => {
    const alice = new TestClient(baseUrl);
    await alice.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@test.dev', password: 'password123' }),
    });

    const createRes = await alice.request('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title: 'Build design tokens',
        description: 'Define spacing and colors',
        due_date: '2026-12-15',
        completion: 40,
        priority: 'high',
        scope: 'personal',
      }),
    });
    assert.equal(createRes.status, 201);
    const taskId = createRes.data.task.id;
    assert.equal(createRes.data.task.due_date, '2026-12-15');
    assert.equal(createRes.data.task.completion, 40);
    assert.equal(createRes.data.task.status, 'pending');

    // Update completion to 100 -> automatically transitions to completed
    const completeRes = await alice.request(`/api/tasks/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify({ completion: 100 }),
    });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.data.task.completion, 100);
    assert.equal(completeRes.data.task.status, 'completed');

    // Filter completed vs pending
    const completedList = await alice.request('/api/tasks?scope=personal&status=completed');
    assert.equal(completedList.status, 200);
    assert.equal(completedList.data.tasks.length, 1);

    const pendingList = await alice.request('/api/tasks?scope=personal&status=pending');
    assert.equal(pendingList.status, 200);
    assert.equal(pendingList.data.tasks.length, 0);

    // Reopen -> transitions back to pending
    const reopenRes = await alice.request(`/api/tasks/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: 'pending' }),
    });
    assert.equal(reopenRes.status, 200);
    assert.equal(reopenRes.data.task.status, 'pending');
    assert.equal(reopenRes.data.task.completion, 50);
  });

  it('creates a team, invites a user, shifts a personal task to the team, and isolates access', async () => {
    const alice = new TestClient(baseUrl);
    await alice.request('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'alice@test.dev', password: 'password123' }),
    });

    const bob = new TestClient(baseUrl);
    const bobReg = await bob.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bob Builder',
        email: 'bob@test.dev',
        password: 'password123',
        role: 'Engineer',
      }),
    });
    assert.equal(bobReg.status, 201);
    const bobId = bobReg.data.user.id;

    // Create a new personal task for Alice
    const personalRes = await alice.request('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        title: 'API rate limiter spec',
        due_date: '2026-12-20',
        completion: 25,
        scope: 'personal',
      }),
    });
    const personalTaskId = personalRes.data.task.id;

    // Bob cannot read or shift Alice's personal task
    const bobForbidden = await bob.request(`/api/tasks/${personalTaskId}/shift`, {
      method: 'POST',
      body: JSON.stringify({ targetScope: 'team', teamId: 1 }),
    });
    assert.equal(bobForbidden.status, 404);

    // Alice creates a team
    const teamRes = await alice.request('/api/teams', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Platform Core',
        description: 'Backend reliability',
      }),
    });
    assert.equal(teamRes.status, 201);
    const teamId = teamRes.data.team.id;

    // Alice invites Bob
    const inviteRes = await alice.request(`/api/teams/${teamId}/members`, {
      method: 'POST',
      body: JSON.stringify({ email: 'bob@test.dev' }),
    });
    assert.equal(inviteRes.status, 201);
    assert.equal(inviteRes.data.team.members.length, 2);

    // Alice shifts her personal task to Platform Core and assigns it to Bob
    const shiftRes = await alice.request(`/api/tasks/${personalTaskId}/shift`, {
      method: 'POST',
      body: JSON.stringify({
        targetScope: 'team',
        teamId,
        assignedTo: bobId,
      }),
    });
    assert.equal(shiftRes.status, 200);
    assert.equal(shiftRes.data.task.scope, 'team');
    assert.equal(shiftRes.data.task.team_id, teamId);
    assert.equal(shiftRes.data.task.assigned_to, bobId);
    assert.equal(shiftRes.data.task.shifted_from_personal, 1);

    // Bob now sees the shifted task in his team tasks!
    const bobTeamTasks = await bob.request(`/api/tasks?scope=team&teamId=${teamId}`);
    assert.equal(bobTeamTasks.status, 200);
    assert.equal(bobTeamTasks.data.tasks.length, 1);
    assert.equal(bobTeamTasks.data.tasks[0].title, 'API rate limiter spec');

    // Bob updates completion on the team task
    const bobUpdate = await bob.request(`/api/tasks/${personalTaskId}`, {
      method: 'PATCH',
      body: JSON.stringify({ completion: 100 }),
    });
    assert.equal(bobUpdate.status, 200);
    assert.equal(bobUpdate.data.task.status, 'completed');

    // Outsider Charlie cannot see the team task
    const charlie = new TestClient(baseUrl);
    await charlie.request('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Charlie',
        email: 'charlie@test.dev',
        password: 'password123',
      }),
    });
    const charlieTasks = await charlie.request('/api/tasks?scope=all');
    assert.equal(charlieTasks.data.tasks.length, 0);
  });
});
