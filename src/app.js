const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const {
  COOKIE_NAME,
  SESSION_TTL_MS,
  hashPassword,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
  parseCookies,
} = require('./auth');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    avatar_color: row.avatar_color,
    created_at: row.created_at,
  };
}

function getOrCreateSecret(secretOption) {
  if (secretOption) return secretOption;
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const secretPath = path.join(__dirname, '..', 'data', '.session_secret');
  try {
    if (fs.existsSync(secretPath)) {
      return fs.readFileSync(secretPath, 'utf8').trim();
    }
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    const generated = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretPath, generated, { mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(32).toString('hex');
  }
}

function normalizeTaskCompletionAndStatus(inputCompletion, inputStatus, existing = null) {
  let completion =
    inputCompletion !== undefined
      ? Number(inputCompletion)
      : existing
        ? existing.completion
        : 0;

  if (!Number.isFinite(completion)) completion = 0;
  completion = Math.max(0, Math.min(100, Math.round(completion)));

  let status = inputStatus !== undefined ? inputStatus : existing ? existing.status : 'pending';

  if (inputStatus === 'completed' && inputCompletion === undefined) {
    completion = 100;
  } else if (inputStatus === 'pending' && inputCompletion === undefined && completion === 100) {
    completion = 50;
  }

  if (completion === 100) {
    status = 'completed';
  } else {
    status = 'pending';
  }

  return { completion, status };
}

/**
 * Create the HTTP request handler bound to a SQLite database.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ sessionSecret?: string, publicDir?: string }} [options]
 */
function createApp(db, options = {}) {
  const sessionSecret = getOrCreateSecret(options.sessionSecret);
  const publicDir = options.publicDir || path.join(__dirname, '..', 'public');

  function getSessionUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    let token = cookies[COOKIE_NAME];
    if (!token && req.headers.authorization?.startsWith('Bearer ')) {
      token = req.headers.authorization.slice(7).trim();
    }
    const payload = verifySessionToken(token, sessionSecret);
    if (!payload) return null;
    const row = db
      .prepare('SELECT id, name, email, role, avatar_color, created_at FROM users WHERE id = ?')
      .get(payload.uid);
    return row ? sanitizeUser(row) : null;
  }

  function setSessionCookie(userId) {
    const token = signSessionToken(userId, sessionSecret);
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`;
  }

  function clearSessionCookie() {
    return `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
  }

  function isTeamMember(teamId, userId) {
    const row = db
      .prepare('SELECT member_role FROM team_members WHERE team_id = ? AND user_id = ?')
      .get(teamId, userId);
    return row || null;
  }

  function fetchTaskById(taskId) {
    return db
      .prepare(
        `
        SELECT
          t.*,
          owner.name AS owner_name,
          owner.email AS owner_email,
          owner.avatar_color AS owner_color,
          assignee.name AS assignee_name,
          assignee.email AS assignee_email,
          assignee.avatar_color AS assignee_color,
          tm.name AS team_name
        FROM tasks t
        JOIN users owner ON owner.id = t.owner_id
        LEFT JOIN users assignee ON assignee.id = t.assigned_to
        LEFT JOIN teams tm ON tm.id = t.team_id
        WHERE t.id = ?
      `
      )
      .get(taskId);
  }

  function canAccessTask(task, userId) {
    if (!task) return false;
    if (task.scope === 'personal') {
      return task.owner_id === userId;
    }
    if (task.scope === 'team' && task.team_id) {
      return Boolean(isTeamMember(task.team_id, userId));
    }
    return false;
  }

  function getUserTeams(userId) {
    const teams = db
      .prepare(
        `
        SELECT
          tm.id, tm.name, tm.description, tm.created_by, tm.created_at,
          my.member_role AS my_role,
          (SELECT COUNT(*) FROM tasks tk WHERE tk.team_id = tm.id AND tk.scope = 'team') AS total_tasks,
          (SELECT COUNT(*) FROM tasks tk WHERE tk.team_id = tm.id AND tk.scope = 'team' AND tk.status = 'pending') AS pending_tasks,
          (SELECT COUNT(*) FROM tasks tk WHERE tk.team_id = tm.id AND tk.scope = 'team' AND tk.status = 'completed') AS completed_tasks
        FROM teams tm
        JOIN team_members my ON my.team_id = tm.id AND my.user_id = ?
        ORDER BY tm.created_at DESC, tm.id DESC
      `
      )
      .all(userId);

    const membersStmt = db.prepare(
      `
      SELECT u.id, u.name, u.email, u.role, u.avatar_color, m.member_role, m.joined_at
      FROM team_members m
      JOIN users u ON u.id = m.user_id
      WHERE m.team_id = ?
      ORDER BY CASE WHEN m.member_role = 'owner' THEN 0 ELSE 1 END, u.name ASC
    `
    );

    return teams.map((team) => ({
      ...team,
      members: membersStmt.all(team.id),
    }));
  }

  function serveStatic(reqPath, res) {
    let targetPath = reqPath === '/' ? '/index.html' : reqPath;
    targetPath = path.normalize(targetPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.join(publicDir, targetPath);

    if (!fullPath.startsWith(publicDir)) {
      sendJson(res, 403, { error: 'Forbidden' });
      return;
    }

    fs.stat(fullPath, (err, stats) => {
      if (err || !stats.isFile()) {
        // Fallback to index.html for SPA routes
        const indexPath = path.join(publicDir, 'index.html');
        fs.readFile(indexPath, (idxErr, content) => {
          if (idxErr) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(content);
        });
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      fs.readFile(fullPath, (readErr, content) => {
        if (readErr) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal server error');
          return;
        }
        res.writeHead(200, { 'Content-Type': contentType });
        res.end(content);
      });
    });
  }

  return async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    try {
      // Static assets & non-API routes
      if (!pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        serveStatic(pathname, res);
        return;
      }

      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true });
        return;
      }

      // Auth: Register
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const role = String(body.role || 'Team Member').trim() || 'Team Member';
        const avatarColor = /^#[0-9a-fA-F]{6}$/.test(body.avatar_color || '')
          ? body.avatar_color
          : '#4f46e5';

        if (!name || name.length < 2) {
          sendJson(res, 400, { error: 'Name must be at least 2 characters.' });
          return;
        }
        if (!email || !email.includes('@')) {
          sendJson(res, 400, { error: 'Please provide a valid email address.' });
          return;
        }
        if (password.length < 6) {
          sendJson(res, 400, { error: 'Password must be at least 6 characters.' });
          return;
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
        if (existing) {
          sendJson(res, 409, { error: 'An account with this email already exists.' });
          return;
        }

        const result = db
          .prepare(
            'INSERT INTO users (name, email, role, avatar_color, password_hash) VALUES (?, ?, ?, ?, ?)'
          )
          .run(name, email, role, avatarColor, hashPassword(password));

        const userId = Number(result.lastInsertRowid);
        const user = sanitizeUser(
          db
            .prepare('SELECT id, name, email, role, avatar_color, created_at FROM users WHERE id = ?')
            .get(userId)
        );
        sendJson(
          res,
          201,
          { user },
          { 'Set-Cookie': setSessionCookie(user.id) }
        );
        return;
      }

      // Auth: Login
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');

        if (!email || !password) {
          sendJson(res, 400, { error: 'Email and password are required.' });
          return;
        }

        const row = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
        if (!row || !verifyPassword(password, row.password_hash)) {
          sendJson(res, 401, { error: 'Invalid email or password.' });
          return;
        }

        const user = sanitizeUser(row);
        sendJson(
          res,
          200,
          { user },
          { 'Set-Cookie': setSessionCookie(user.id) }
        );
        return;
      }

      // Auth: Logout
      if (method === 'POST' && pathname === '/api/auth/logout') {
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
        return;
      }

      // Auth: Current user
      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Not authenticated' });
          return;
        }
        sendJson(res, 200, { user });
        return;
      }

      // Protected routes below
      const currentUser = getSessionUser(req);
      if (!currentUser) {
        sendJson(res, 401, { error: 'Authentication required' });
        return;
      }

      // Profile update
      if (method === 'PATCH' && pathname === '/api/auth/profile') {
        const body = await readJsonBody(req);
        const name = body.name !== undefined ? String(body.name).trim() : currentUser.name;
        const role = body.role !== undefined ? String(body.role).trim() : currentUser.role;
        const avatarColor =
          body.avatar_color && /^#[0-9a-fA-F]{6}$/.test(body.avatar_color)
            ? body.avatar_color
            : currentUser.avatar_color;

        if (!name || name.length < 2) {
          sendJson(res, 400, { error: 'Name must be at least 2 characters.' });
          return;
        }

        db.prepare('UPDATE users SET name = ?, role = ?, avatar_color = ? WHERE id = ?').run(
          name,
          role || 'Team Member',
          avatarColor,
          currentUser.id
        );

        const updated = sanitizeUser(
          db
            .prepare('SELECT id, name, email, role, avatar_color, created_at FROM users WHERE id = ?')
            .get(currentUser.id)
        );
        sendJson(res, 200, { user: updated });
        return;
      }

      // User search (for inviting teammates)
      if (method === 'GET' && pathname === '/api/users/search') {
        const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
        const users = q
          ? db
              .prepare(
                `
                SELECT id, name, email, role, avatar_color
                FROM users
                WHERE lower(name) LIKE ? OR lower(email) LIKE ?
                ORDER BY name ASC
                LIMIT 15
              `
              )
              .all(`%${q}%`, `%${q}%`)
          : db
              .prepare('SELECT id, name, email, role, avatar_color FROM users ORDER BY name ASC LIMIT 15')
              .all();
        sendJson(res, 200, { users });
        return;
      }

      // Teams: List
      if (method === 'GET' && pathname === '/api/teams') {
        const teams = getUserTeams(currentUser.id);
        sendJson(res, 200, { teams });
        return;
      }

      // Teams: Create
      if (method === 'POST' && pathname === '/api/teams') {
        const body = await readJsonBody(req);
        const name = String(body.name || '').trim();
        const description = String(body.description || '').trim();
        const memberEmails = Array.isArray(body.memberEmails) ? body.memberEmails : [];

        if (!name || name.length < 2) {
          sendJson(res, 400, { error: 'Team name must be at least 2 characters.' });
          return;
        }

        const teamRes = db
          .prepare('INSERT INTO teams (name, description, created_by) VALUES (?, ?, ?)')
          .run(name, description, currentUser.id);
        const teamId = Number(teamRes.lastInsertRowid);

        const addMemberStmt = db.prepare(
          'INSERT OR IGNORE INTO team_members (team_id, user_id, member_role) VALUES (?, ?, ?)'
        );
        addMemberStmt.run(teamId, currentUser.id, 'owner');

        const missingEmails = [];
        for (const rawEmail of memberEmails) {
          const email = String(rawEmail || '').trim().toLowerCase();
          if (!email || email === currentUser.email) continue;
          const found = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
          if (found) {
            addMemberStmt.run(teamId, found.id, 'member');
          } else {
            missingEmails.push(email);
          }
        }

        const teams = getUserTeams(currentUser.id);
        const createdTeam = teams.find((t) => t.id === teamId);
        sendJson(res, 201, { team: createdTeam, missingEmails });
        return;
      }

      // Teams: Add member
      const addMemberMatch = pathname.match(/^\/api\/teams\/(\d+)\/members$/);
      if (method === 'POST' && addMemberMatch) {
        const teamId = Number(addMemberMatch[1]);
        if (!isTeamMember(teamId, currentUser.id)) {
          sendJson(res, 403, { error: 'You are not a member of this team.' });
          return;
        }
        const body = await readJsonBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        if (!email) {
          sendJson(res, 400, { error: 'Member email is required.' });
          return;
        }
        const target = db.prepare('SELECT id, name, email, role, avatar_color FROM users WHERE email = ?').get(email);
        if (!target) {
          sendJson(res, 404, { error: `No registered user found with email ${email}.` });
          return;
        }
        if (isTeamMember(teamId, target.id)) {
          sendJson(res, 409, { error: `${target.name} is already a member of this team.` });
          return;
        }
        db.prepare('INSERT INTO team_members (team_id, user_id, member_role) VALUES (?, ?, ?)').run(
          teamId,
          target.id,
          'member'
        );
        const teams = getUserTeams(currentUser.id);
        sendJson(res, 201, { team: teams.find((t) => t.id === teamId), addedMember: target });
        return;
      }

      // Teams: Remove member / leave
      const removeMemberMatch = pathname.match(/^\/api\/teams\/(\d+)\/members\/(\d+)$/);
      if (method === 'DELETE' && removeMemberMatch) {
        const teamId = Number(removeMemberMatch[1]);
        const targetUserId = Number(removeMemberMatch[2]);
        const myMembership = isTeamMember(teamId, currentUser.id);
        if (!myMembership) {
          sendJson(res, 403, { error: 'You are not a member of this team.' });
          return;
        }
        if (targetUserId !== currentUser.id && myMembership.member_role !== 'owner') {
          sendJson(res, 403, { error: 'Only team owners can remove other members.' });
          return;
        }
        const targetMembership = isTeamMember(teamId, targetUserId);
        if (!targetMembership) {
          sendJson(res, 404, { error: 'Member not found in this team.' });
          return;
        }
        if (targetMembership.member_role === 'owner') {
          const { count } = db
            .prepare("SELECT COUNT(*) AS count FROM team_members WHERE team_id = ? AND member_role = 'owner'")
            .get(teamId);
          if (count <= 1) {
            sendJson(res, 400, { error: 'Team owner cannot leave without deleting the team.' });
            return;
          }
        }
        db.prepare('DELETE FROM team_members WHERE team_id = ? AND user_id = ?').run(teamId, targetUserId);
        db.prepare('UPDATE tasks SET assigned_to = NULL WHERE team_id = ? AND assigned_to = ?').run(
          teamId,
          targetUserId
        );
        sendJson(res, 200, { ok: true });
        return;
      }

      // Teams: Delete
      const deleteTeamMatch = pathname.match(/^\/api\/teams\/(\d+)$/);
      if (method === 'DELETE' && deleteTeamMatch) {
        const teamId = Number(deleteTeamMatch[1]);
        const myMembership = isTeamMember(teamId, currentUser.id);
        if (!myMembership || myMembership.member_role !== 'owner') {
          sendJson(res, 403, { error: 'Only the team owner can delete this team.' });
          return;
        }
        db.prepare('DELETE FROM teams WHERE id = ?').run(teamId);
        sendJson(res, 200, { ok: true });
        return;
      }

      // Tasks: List
      if (method === 'GET' && pathname === '/api/tasks') {
        const scope = url.searchParams.get('scope') || 'all';
        const teamIdParam = url.searchParams.get('teamId');
        const statusParam = url.searchParams.get('status') || 'all';
        const assignedToParam = url.searchParams.get('assignedTo');

        const conditions = [];
        const params = [];

        if (scope === 'personal') {
          conditions.push("t.scope = 'personal' AND t.owner_id = ?");
          params.push(currentUser.id);
        } else if (scope === 'team') {
          conditions.push(
            "t.scope = 'team' AND t.team_id IN (SELECT team_id FROM team_members WHERE user_id = ?)"
          );
          params.push(currentUser.id);
          if (teamIdParam && teamIdParam !== 'all') {
            conditions.push('t.team_id = ?');
            params.push(Number(teamIdParam));
          }
        } else {
          conditions.push(
            "((t.scope = 'personal' AND t.owner_id = ?) OR (t.scope = 'team' AND t.team_id IN (SELECT team_id FROM team_members WHERE user_id = ?)))"
          );
          params.push(currentUser.id, currentUser.id);
        }

        if (statusParam === 'pending' || statusParam === 'completed') {
          conditions.push('t.status = ?');
          params.push(statusParam);
        }

        if (assignedToParam === 'me') {
          conditions.push('t.assigned_to = ?');
          params.push(currentUser.id);
        } else if (assignedToParam && Number.isInteger(Number(assignedToParam))) {
          conditions.push('t.assigned_to = ?');
          params.push(Number(assignedToParam));
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const tasks = db
          .prepare(
            `
            SELECT
              t.*,
              owner.name AS owner_name,
              owner.email AS owner_email,
              owner.avatar_color AS owner_color,
              assignee.name AS assignee_name,
              assignee.email AS assignee_email,
              assignee.avatar_color AS assignee_color,
              tm.name AS team_name
            FROM tasks t
            JOIN users owner ON owner.id = t.owner_id
            LEFT JOIN users assignee ON assignee.id = t.assigned_to
            LEFT JOIN teams tm ON tm.id = t.team_id
            ${whereClause}
            ORDER BY
              CASE WHEN t.status = 'pending' THEN 0 ELSE 1 END,
              CASE WHEN t.due_date IS NULL OR t.due_date = '' THEN 1 ELSE 0 END,
              t.due_date ASC,
              t.id DESC
          `
          )
          .all(...params);

        sendJson(res, 200, { tasks });
        return;
      }

      // Tasks: Create
      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody(req);
        const title = String(body.title || '').trim();
        const description = String(body.description || '').trim();
        const dueDate = body.due_date ? String(body.due_date).trim() : null;
        const priority = ['low', 'medium', 'high'].includes(body.priority) ? body.priority : 'medium';
        const scope = body.scope === 'team' ? 'team' : 'personal';

        if (!title) {
          sendJson(res, 400, { error: 'Task title is required.' });
          return;
        }

        let teamId = null;
        let assignedTo = currentUser.id;

        if (scope === 'team') {
          teamId = Number(body.team_id);
          if (!teamId || !isTeamMember(teamId, currentUser.id)) {
            sendJson(res, 403, { error: 'You must select a valid team you belong to.' });
            return;
          }
          if (body.assigned_to === null || body.assigned_to === '') {
            assignedTo = null;
          } else if (body.assigned_to !== undefined) {
            const candidate = Number(body.assigned_to);
            if (!isTeamMember(teamId, candidate)) {
              sendJson(res, 400, { error: 'Assignee must be a member of the selected team.' });
              return;
            }
            assignedTo = candidate;
          }
        }

        const { completion, status } = normalizeTaskCompletionAndStatus(body.completion, body.status);

        const result = db
          .prepare(
            `
            INSERT INTO tasks (
              title, description, due_date, completion, status, priority,
              scope, owner_id, team_id, assigned_to
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
          )
          .run(
            title,
            description,
            dueDate,
            completion,
            status,
            priority,
            scope,
            currentUser.id,
            teamId,
            assignedTo
          );

        const created = fetchTaskById(Number(result.lastInsertRowid));
        sendJson(res, 201, { task: created });
        return;
      }

      // Tasks: Shift between personal and team
      const shiftMatch = pathname.match(/^\/api\/tasks\/(\d+)\/shift$/);
      if (method === 'POST' && shiftMatch) {
        const taskId = Number(shiftMatch[1]);
        const existing = fetchTaskById(taskId);
        if (!existing || !canAccessTask(existing, currentUser.id)) {
          sendJson(res, 404, { error: 'Task not found.' });
          return;
        }

        const body = await readJsonBody(req);
        const targetScope = body.targetScope === 'personal' ? 'personal' : 'team';

        if (targetScope === 'team') {
          const teamId = Number(body.teamId);
          if (!teamId || !isTeamMember(teamId, currentUser.id)) {
            sendJson(res, 403, { error: 'Select a valid team you belong to.' });
            return;
          }

          let assignedTo = currentUser.id;
          if (body.assignedTo === null || body.assignedTo === '') {
            assignedTo = null;
          } else if (body.assignedTo !== undefined) {
            const candidate = Number(body.assignedTo);
            if (!isTeamMember(teamId, candidate)) {
              sendJson(res, 400, { error: 'Assignee must be a member of the target team.' });
              return;
            }
            assignedTo = candidate;
          }

          db.prepare(
            `
            UPDATE tasks
            SET scope = 'team',
                team_id = ?,
                assigned_to = ?,
                shifted_from_personal = 1,
                shifted_at = datetime('now'),
                updated_at = datetime('now')
            WHERE id = ?
          `
          ).run(teamId, assignedTo, taskId);
        } else {
          db.prepare(
            `
            UPDATE tasks
            SET scope = 'personal',
                team_id = NULL,
                owner_id = ?,
                assigned_to = ?,
                shifted_from_personal = 0,
                shifted_at = NULL,
                updated_at = datetime('now')
            WHERE id = ?
          `
          ).run(currentUser.id, currentUser.id, taskId);
        }

        const updated = fetchTaskById(taskId);
        sendJson(res, 200, { task: updated });
        return;
      }

      // Tasks: Update
      const taskIdMatch = pathname.match(/^\/api\/tasks\/(\d+)$/);
      if (method === 'PATCH' && taskIdMatch) {
        const taskId = Number(taskIdMatch[1]);
        const existing = fetchTaskById(taskId);
        if (!existing || !canAccessTask(existing, currentUser.id)) {
          sendJson(res, 404, { error: 'Task not found.' });
          return;
        }

        const body = await readJsonBody(req);
        const title = body.title !== undefined ? String(body.title).trim() : existing.title;
        if (!title) {
          sendJson(res, 400, { error: 'Task title cannot be empty.' });
          return;
        }
        const description =
          body.description !== undefined ? String(body.description).trim() : existing.description;
        const dueDate =
          body.due_date !== undefined
            ? body.due_date
              ? String(body.due_date).trim()
              : null
            : existing.due_date;
        const priority =
          body.priority !== undefined && ['low', 'medium', 'high'].includes(body.priority)
            ? body.priority
            : existing.priority;

        let assignedTo = existing.assigned_to;
        if (existing.scope === 'team' && body.assigned_to !== undefined) {
          if (body.assigned_to === null || body.assigned_to === '') {
            assignedTo = null;
          } else {
            const candidate = Number(body.assigned_to);
            if (!isTeamMember(existing.team_id, candidate)) {
              sendJson(res, 400, { error: 'Assignee must belong to this team.' });
              return;
            }
            assignedTo = candidate;
          }
        }

        const { completion, status } = normalizeTaskCompletionAndStatus(
          body.completion,
          body.status,
          existing
        );

        db.prepare(
          `
          UPDATE tasks
          SET title = ?,
              description = ?,
              due_date = ?,
              completion = ?,
              status = ?,
              priority = ?,
              assigned_to = ?,
              updated_at = datetime('now')
          WHERE id = ?
        `
        ).run(title, description, dueDate, completion, status, priority, assignedTo, taskId);

        const updated = fetchTaskById(taskId);
        sendJson(res, 200, { task: updated });
        return;
      }

      // Tasks: Delete
      if (method === 'DELETE' && taskIdMatch) {
        const taskId = Number(taskIdMatch[1]);
        const existing = fetchTaskById(taskId);
        if (!existing || !canAccessTask(existing, currentUser.id)) {
          sendJson(res, 404, { error: 'Task not found.' });
          return;
        }

        db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      const status = err.status || 500;
      sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  };
}

module.exports = {
  createApp,
};
