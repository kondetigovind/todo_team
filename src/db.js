const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword } = require('./auth');

/**
 * Initialize SQLite database and ensure all tables exist.
 * @param {string} dbPath
 * @param {{ seed?: boolean }} [options]
 * @returns {DatabaseSync}
 */
function createDatabase(dbPath = path.join(__dirname, '..', 'data', 'todo.db'), options = {}) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL DEFAULT 'Product Builder',
      avatar_color TEXT NOT NULL DEFAULT '#6366f1',
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS team_members (
      team_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      member_role TEXT NOT NULL DEFAULT 'member',
      joined_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (team_id, user_id),
      FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      due_date TEXT,
      completion INTEGER NOT NULL DEFAULT 0 CHECK (completion >= 0 AND completion <= 100),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
      priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high')),
      scope TEXT NOT NULL DEFAULT 'personal' CHECK (scope IN ('personal', 'team')),
      owner_id INTEGER NOT NULL,
      team_id INTEGER,
      assigned_to INTEGER,
      shifted_from_personal INTEGER NOT NULL DEFAULT 0,
      shifted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE CASCADE,
      FOREIGN KEY (assigned_to) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  if (options.seed !== false) {
    seedDemoData(db);
  }

  return db;
}

/**
 * Seed initial demo users, team, and tasks when database is empty.
 * @param {DatabaseSync} db
 */
function seedDemoData(db) {
  const { count } = db.prepare('SELECT COUNT(*) AS count FROM users').get();
  if (count > 0) return;

  const insertUser = db.prepare(`
    INSERT INTO users (name, email, role, avatar_color, password_hash)
    VALUES (?, ?, ?, ?, ?)
  `);

  const alexRes = insertUser.run(
    'Alex Rivera',
    'alex@example.com',
    'Product Lead',
    '#4f46e5',
    hashPassword('password123')
  );
  const mayaRes = insertUser.run(
    'Maya Lin',
    'maya@example.com',
    'Frontend Engineer',
    '#0d9488',
    hashPassword('password123')
  );
  const samRes = insertUser.run(
    'Sam Patel',
    'sam@example.com',
    'Backend Engineer',
    '#d97706',
    hashPassword('password123')
  );

  const alexId = Number(alexRes.lastInsertRowid);
  const mayaId = Number(mayaRes.lastInsertRowid);
  const samId = Number(samRes.lastInsertRowid);

  const teamRes = db.prepare(`
    INSERT INTO teams (name, description, created_by)
    VALUES (?, ?, ?)
  `).run('Core Product Team', 'Q4 launch roadmap, design reviews, and release prep', alexId);
  const teamId = Number(teamRes.lastInsertRowid);

  const addMember = db.prepare(`
    INSERT INTO team_members (team_id, user_id, member_role)
    VALUES (?, ?, ?)
  `);
  addMember.run(teamId, alexId, 'owner');
  addMember.run(teamId, mayaId, 'member');
  addMember.run(teamId, samId, 'member');

  const today = new Date();
  const offsetDate = (days) => {
    const d = new Date(today);
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
  };

  const insertTask = db.prepare(`
    INSERT INTO tasks (
      title, description, due_date, completion, status, priority,
      scope, owner_id, team_id, assigned_to, shifted_from_personal, shifted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  // Personal tasks for Alex
  insertTask.run(
    'Prepare quarterly OKR draft',
    'Outline key metrics for onboarding activation and team collaboration.',
    offsetDate(2),
    65,
    'pending',
    'high',
    'personal',
    alexId,
    null,
    alexId,
    0,
    null
  );
  insertTask.run(
    'Review weekly reading notes',
    'Summarize architecture patterns from engineering blog posts.',
    offsetDate(5),
    30,
    'pending',
    'low',
    'personal',
    alexId,
    null,
    alexId,
    0,
    null
  );
  insertTask.run(
    'Renew cloud workspace subscription',
    'Verify billing invoice and seat count.',
    offsetDate(-1),
    100,
    'completed',
    'medium',
    'personal',
    alexId,
    null,
    alexId,
    0,
    null
  );

  // Team tasks
  insertTask.run(
    'Finalize authentication flow & session security',
    'Verify password hashing, session cookies, and login error handling.',
    offsetDate(1),
    80,
    'pending',
    'high',
    'team',
    alexId,
    teamId,
    samId,
    1,
    new Date().toISOString()
  );
  insertTask.run(
    'Design dashboard responsive layout',
    'Ensure top-left profile, task progress bars, and modals work smoothly on mobile.',
    offsetDate(3),
    50,
    'pending',
    'medium',
    'team',
    mayaId,
    teamId,
    mayaId,
    0,
    null
  );
  insertTask.run(
    'Set up team onboarding checklist',
    'Document how new team members get invited and assigned.',
    offsetDate(-2),
    100,
    'completed',
    'low',
    'team',
    alexId,
    teamId,
    alexId,
    0,
    null
  );
}

module.exports = {
  createDatabase,
  seedDemoData,
};
