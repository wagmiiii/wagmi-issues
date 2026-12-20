const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const seedData = JSON.parse(fs.readFileSync(path.join(__dirname, 'groups.json'), 'utf8'));

const poolConfig = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'repos.json'), 'utf8'));
  } catch (e) {
    return {};
  }
})();
const POOL_LABEL = process.env.SCHEDULER_LABEL || poolConfig.label || 'Stellar Wave';
const POOL_GROUP_SIZE = Math.max(1, parseInt(process.env.SCHEDULER_GROUP_SIZE, 10) || parseInt(poolConfig.groupSize, 10) || 4);
const POOL_REPOS = [...new Set(
  (process.env.SCHEDULER_REPOS
    ? process.env.SCHEDULER_REPOS.split(',')
    : (poolConfig.repos || [])
  )
    .map(r => String(r).trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/\/$/, ''))
    .filter(r => /^[\w.-]+\/[\w.-]+$/.test(r))
)];
const POOL_SYNC_INTERVAL_MS = Math.max(60 * 1000, parseInt(process.env.POOL_SYNC_INTERVAL_MS, 10) || 60 * 1000);

// Assigned contributors live in the database (table: assigned_users) and are
// refreshed automatically from GitHub. The committed JSON file is only a
// one-time seed for databases created before that table existed.
const ASSIGNED_TTL_MS = 30 * 1000;

function readAssignedSeed() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'assigned_users.json'), 'utf8'));
    return list.map(u => String(u).trim().toLowerCase()).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// Database Adapter (PostgreSQL if DATABASE_URL is set, else SQLite)
let dbAdapter;

if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 30000,
    max: 5
  });

  dbAdapter = {
    type: 'postgres',
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS groups (
          id TEXT PRIMARY KEY,
          group_name TEXT NOT NULL,
          repo TEXT NOT NULL,
          repo_short TEXT NOT NULL,
          issues_json TEXT NOT NULL,
          count INTEGER NOT NULL,
          locked BOOLEAN NOT NULL DEFAULT FALSE,
          booked_by TEXT DEFAULT NULL,
          booked_at TEXT DEFAULT NULL,
          device_id TEXT DEFAULT NULL
        );

        CREATE TABLE IF NOT EXISTS reservations (
          id SERIAL PRIMARY KEY,
          group_id TEXT NOT NULL UNIQUE REFERENCES groups(id),
          username TEXT NOT NULL,
          device_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS assigned_users (
          username TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'github',
          updated_at TEXT NOT NULL
        );

        -- Open/closed state of every grouped issue, refreshed from GitHub.
        -- Closed issues are kept forever: closing is the outcome we want, and
        -- a group's history must not disappear once it is completed.
        CREATE TABLE IF NOT EXISTS issue_states (
          repo TEXT NOT NULL,
          number INTEGER NOT NULL,
          state TEXT NOT NULL,
          assignees TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo, number)
        );
      `);

      await pool.query('ALTER TABLE groups ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT FALSE');

      // Older databases restricted one reservation per device. Device IDs are
      // now optional metadata, so drop any unique/NOT NULL restriction.
      await pool.query(`
        DO $$
        DECLARE con record;
        BEGIN
          FOR con IN
            SELECT conname FROM pg_constraint
            WHERE conrelid = 'reservations'::regclass
              AND contype = 'u'
              AND pg_get_constraintdef(oid) LIKE '%device_id%'
          LOOP
            EXECUTE format('ALTER TABLE reservations DROP CONSTRAINT %I', con.conname);
          END LOOP;
        END $$;
      `);
      await pool.query('ALTER TABLE reservations ALTER COLUMN device_id DROP NOT NULL');

      // Contributors may hold one reservation per organization (up to five),
      // and owner bulk allocations can place several groups under one handle.
      // Drop legacy username uniqueness indexes that would reject those rows.
      await pool.query('DROP INDEX IF EXISTS idx_res_user_lower');
      await pool.query('DROP INDEX IF EXISTS idx_reservations_username_lower');

      // Databases created before assignees were recorded need the column added.
      await pool.query('ALTER TABLE issue_states ADD COLUMN IF NOT EXISTS assignees TEXT');

      // Only seed groups.json into an empty database. Once the scheduler is
      // running, the GitHub pool refresh owns the available groups.
      const existingGroups = await pool.query('SELECT COUNT(*) as count FROM groups');
      if (parseInt(existingGroups.rows[0].count, 10) === 0) {
        for (const item of seedData) {
          await pool.query(
            `INSERT INTO groups (id, group_name, repo, repo_short, issues_json, count)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (id) DO NOTHING`,
            [item.id, item.group_name, item.repo, item.repo_short, JSON.stringify(item.issues), item.count]
          );
        }
        console.log(`Seeded ${seedData.length} groups from groups.json`);
      }
      const assignedCount = await pool.query('SELECT COUNT(*) FROM assigned_users');
      if (parseInt(assignedCount.rows[0].count, 10) === 0) {
        const seededAt = new Date().toISOString();
        for (const u of readAssignedSeed()) {
          await pool.query(
            `INSERT INTO assigned_users (username, source, updated_at) VALUES ($1, 'seed', $2)
             ON CONFLICT (username) DO NOTHING`,
            [u, seededAt]
          );
        }
        console.log(`Seeded ${readAssignedSeed().length} assigned usernames from assigned_users.json`);
      }
      console.log('Connected to PostgreSQL (Neon). Seed verification complete.');
    },

    _assigned: null,
    _assignedAt: 0,

    async getAssignedSet() {
      const now = Date.now();
      if (this._assigned && now - this._assignedAt < ASSIGNED_TTL_MS) return this._assigned;
      const rows = (await pool.query('SELECT username FROM assigned_users')).rows;
      this._assigned = new Set(rows.map(r => r.username));
      this._assignedAt = now;
      return this._assigned;
    },

    async setGithubAssignments(usernames) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM assigned_users WHERE source = 'github'`);
        const nowIso = new Date().toISOString();
        for (const u of usernames) {
          await client.query(
            `INSERT INTO assigned_users (username, source, updated_at) VALUES ($1, 'github', $2)
             ON CONFLICT (username) DO UPDATE SET source = 'github', updated_at = $2`,
            [u, nowIso]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
      this._assigned = null;
      this._assignedAt = 0;
    },

    async getIssueStates() {
      const rows = (await pool.query('SELECT repo, number, state, assignees FROM issue_states')).rows;
      return new Map(rows.map(r => [issueStateKey(r.repo, r.number), {
        state: r.state,
        assignees: parseAssignees(r.assignees)
      }]));
    },

    async setIssueStates(entries) {
      if (!entries.length) return;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const nowIso = new Date().toISOString();
        for (const e of entries) {
          await client.query(
            `INSERT INTO issue_states (repo, number, state, assignees, updated_at) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (repo, number) DO UPDATE SET state = $3, assignees = $4, updated_at = $5`,
            [e.repo, e.number, e.state, JSON.stringify(e.assignees || []), nowIso]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async getGroups() {
      const res = await pool.query(`
        SELECT id, group_name, repo, repo_short, issues_json, count, locked, booked_by, booked_at
        FROM groups
        ORDER BY repo_short ASC, id ASC
      `);
      return res.rows.map(r => ({
        id: r.id,
        group_name: r.group_name,
        repo: r.repo,
        repo_short: r.repo_short,
        issues: JSON.parse(r.issues_json),
        count: r.count,
        locked: !!r.locked,
        booked_by: r.booked_by,
        booked_at: r.booked_at,
        is_available: r.booked_by === null
      }));
    },

    async getUserStatus(username) {
      const assigned = await this.getAssignedSet();

      if (username) {
        const usr = await pool.query(
          `SELECT r.*, g.group_name, g.repo, g.issues_json
           FROM reservations r JOIN groups g ON r.group_id = g.id
           WHERE LOWER(r.username) = LOWER($1)
           ORDER BY r.created_at DESC`,
          [username]
        );
        if (usr.rows.length > 0) {
          const reservations = usr.rows.map(r => ({
            group_id: r.group_id, group_name: r.group_name, username: r.username,
            repo: r.repo, org: orgOfRepo(r.repo), issues: JSON.parse(r.issues_json),
            created_at: r.created_at,
            is_assigned: assigned.has(r.username.toLowerCase())
          }));
          return {
            has_booked: true,
            reservation: reservations[0],
            reservations,
            reserved_orgs: [...new Set(reservations.map(r => r.org))]
          };
        }
      }

      return { has_booked: false, reservation: null, reservations: [], reserved_orgs: [] };
    },

    async book(groupId, username, deviceId, nowIso) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Serialize bookings for the same GitHub handle so two concurrent
        // requests cannot both slip past the per-organization limit.
        await client.query(
          'SELECT pg_advisory_xact_lock(hashtext(LOWER($1))::bigint)',
          [username]
        );

        // Check group
        const grpCheck = await client.query('SELECT * FROM groups WHERE id = $1 FOR UPDATE', [groupId]);
        if (grpCheck.rows.length === 0) {
          await client.query('ROLLBACK');
          return { notFound: true };
        }
        if (grpCheck.rows[0].booked_by !== null) {
          await client.query('ROLLBACK');
          return { error: `Group already claimed by @${grpCheck.rows[0].booked_by}. Choose another group.` };
        }
        if (grpCheck.rows[0].locked) {
          await client.query('ROLLBACK');
          return { error: 'Bookings for this group are locked.' };
        }

        const org = orgOfRepo(grpCheck.rows[0].repo);
        const orgCheck = await client.query(
          `SELECT r.group_id, g.repo
           FROM reservations r JOIN groups g ON r.group_id = g.id
           WHERE LOWER(r.username) = LOWER($1)
             AND LOWER(split_part(g.repo, '/', 1)) = $2
           LIMIT 1`,
          [username, org]
        );
        if (orgCheck.rows.length > 0) {
          await client.query('ROLLBACK');
          return { error: `Contributor "${username}" already has a reservation in ${org} (${orgCheck.rows[0].group_id}). Only 1 reservation per organization is allowed.` };
        }

        await client.query(
          'INSERT INTO reservations (group_id, username, device_id, created_at) VALUES ($1, $2, $3, $4)',
          [groupId, username, deviceId, nowIso]
        );

        await client.query(
          'UPDATE groups SET booked_by = $1, booked_at = $2, device_id = $3 WHERE id = $4',
          [username, nowIso, deviceId, groupId]
        );

        await client.query('COMMIT');
        return {
          group_name: grpCheck.rows[0].group_name,
          repo: grpCheck.rows[0].repo,
          org,
          issues: JSON.parse(grpCheck.rows[0].issues_json)
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async releaseBookings(items) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const released = [];
        for (const item of items) {
          const groupId = String(item.group_id || '');
          const username = String(item.username || '');
          const grp = await client.query('SELECT id FROM groups WHERE id = $1 FOR UPDATE', [groupId]);
          if (!grp.rows.length) {
            const err = new Error(`Group not found: ${groupId}`);
            err.status = 404;
            throw err;
          }
          const resv = await client.query(
            `DELETE FROM reservations
             WHERE group_id = $1 AND LOWER(username) = LOWER($2)
             RETURNING id, username`,
            [groupId, username]
          );
          if (!resv.rows.length) {
            const err = new Error(`No matching reservation for @${username} on ${groupId}`);
            err.status = 409;
            throw err;
          }
          if (item.remove_group) {
            await client.query('DELETE FROM groups WHERE id = $1', [groupId]);
            released.push({ group_id: groupId, username: resv.rows[0].username, removed: true, locked: false });
          } else {
            await client.query(
              'UPDATE groups SET booked_by = NULL, booked_at = NULL, device_id = NULL, locked = $2 WHERE id = $1',
              [groupId, !!item.locked]
            );
            released.push({ group_id: groupId, username: resv.rows[0].username, removed: false, locked: !!item.locked });
          }
        }
        await client.query('COMMIT');
        return released;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },

    async getSchedule() {
      const assigned = await this.getAssignedSet();
      const rows = await pool.query(`
        SELECT r.id as reservation_id, r.group_id, g.group_name, g.repo, g.issues_json, r.username, r.created_at
        FROM reservations r JOIN groups g ON r.group_id = g.id
        ORDER BY r.created_at DESC
      `);
      const totalGroups = (await pool.query('SELECT COUNT(*) as count FROM groups')).rows[0].count;
      const formatted = rows.rows.map(r => ({
        reservation_id: r.reservation_id,
        group_id: r.group_id,
        group_name: r.group_name,
        repo: r.repo,
        issues: JSON.parse(r.issues_json),
        username: r.username,
        created_at: r.created_at,
        is_assigned: assigned.has(r.username.toLowerCase())
      }));
      return {
        total_groups: parseInt(totalGroups, 10),
        total_reserved: formatted.length,
        total_assigned: formatted.filter(r => r.is_assigned).length,
        total_unassigned: formatted.filter(r => !r.is_assigned).length,
        available_count: parseInt(totalGroups, 10) - formatted.length,
        reservations: formatted
      };
    },

    async replaceAvailableGroups(newGroups) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const booked = (await client.query(
          'SELECT id, repo, issues_json FROM groups WHERE booked_by IS NOT NULL OR locked = TRUE'
        )).rows;
        const bookedIds = new Set(booked.map(b => b.id));
        const bookedIssueKeys = new Set();
        for (const b of booked) {
          let list = [];
          try { list = JSON.parse(b.issues_json); } catch (e) {}
          for (const issue of list) bookedIssueKeys.add(issueStateKey(b.repo, issue.number));
        }

        await client.query('DELETE FROM groups WHERE booked_by IS NULL AND locked = FALSE');
        for (const g of newGroups) {
          if (bookedIds.has(g.id)) continue;
          if ((g.issues || []).some(i => bookedIssueKeys.has(issueStateKey(g.repo, i.number)))) continue;
          await client.query(
            `INSERT INTO groups (id, group_name, repo, repo_short, issues_json, count)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [g.id, g.group_name, g.repo, g.repo_short, JSON.stringify(g.issues), g.count]
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
  };

} else {
  // SQLite Fallback
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = process.env.DB_PATH || path.join(__dirname, 'scheduler.db');
  const db = new DatabaseSync(dbPath);

  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      group_name TEXT NOT NULL,
      repo TEXT NOT NULL,
      repo_short TEXT NOT NULL,
      issues_json TEXT NOT NULL,
      count INTEGER NOT NULL,
      locked INTEGER NOT NULL DEFAULT 0,
      booked_by TEXT DEFAULT NULL,
      booked_at TEXT DEFAULT NULL,
      device_id TEXT DEFAULT NULL
    );

        CREATE TABLE IF NOT EXISTS reservations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id TEXT NOT NULL UNIQUE,
          username TEXT NOT NULL COLLATE NOCASE,
          device_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(group_id) REFERENCES groups(id)
        );

        CREATE TABLE IF NOT EXISTS assigned_users (
          username TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'github',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS issue_states (
          repo TEXT NOT NULL,
          number INTEGER NOT NULL,
          state TEXT NOT NULL,
          assignees TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (repo, number)
        );
      `);

  // Remove legacy per-device UNIQUE/NOT NULL and per-username UNIQUE
  // restrictions from existing SQLite databases. SQLite cannot drop
  // constraints, so rebuild the table once when either is present.
  const reservationSchema = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'reservations'"
  ).get();
  const hasLegacyReservationConstraint = reservationSchema && (
    /device_id\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(reservationSchema.sql) ||
    /username\s+TEXT\s+NOT\s+NULL\s+COLLATE\s+NOCASE\s+UNIQUE/i.test(reservationSchema.sql)
  );
  if (hasLegacyReservationConstraint) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN;');
    try {
      db.exec('ALTER TABLE reservations RENAME TO reservations_old;');
      db.exec(`
        CREATE TABLE reservations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          group_id TEXT NOT NULL UNIQUE,
          username TEXT NOT NULL COLLATE NOCASE,
          device_id TEXT DEFAULT NULL,
          created_at TEXT NOT NULL,
          FOREIGN KEY(group_id) REFERENCES groups(id)
        );
      `);
      db.exec(`
        INSERT INTO reservations (id, group_id, username, device_id, created_at)
        SELECT id, group_id, username, device_id, created_at FROM reservations_old;
      `);
      db.exec('DROP TABLE reservations_old;');
      db.exec('COMMIT;');
    } catch (err) {
      db.exec('ROLLBACK;');
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  try {
    db.exec('ALTER TABLE issue_states ADD COLUMN assignees TEXT');
  } catch (e) {
    // Column already exists.
  }
  const groupColumns = db.prepare('PRAGMA table_info(groups)').all();
  if (!groupColumns.some(c => c.name === 'locked')) {
    db.exec('ALTER TABLE groups ADD COLUMN locked INTEGER NOT NULL DEFAULT 0');
  }

  // Only seed groups.json into an empty database. Once the scheduler is
  // running, the GitHub pool refresh owns the available groups.
  if (db.prepare('SELECT COUNT(*) AS c FROM groups').get().c === 0) {
    const insertGroupStmt = db.prepare(`
      INSERT INTO groups (id, group_name, repo, repo_short, issues_json, count)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING
    `);
    for (const item of seedData) {
      insertGroupStmt.run(item.id, item.group_name, item.repo, item.repo_short, JSON.stringify(item.issues), item.count);
    }
    console.log(`Seeded ${seedData.length} groups from groups.json`);
  }

  if (db.prepare('SELECT COUNT(*) AS c FROM assigned_users').get().c === 0) {
    const seedAssigned = db.prepare(
      `INSERT INTO assigned_users (username, source, updated_at) VALUES (?, 'seed', ?)
       ON CONFLICT (username) DO NOTHING`
    );
    const seededAt = new Date().toISOString();
    for (const u of readAssignedSeed()) seedAssigned.run(u, seededAt);
    console.log(`Seeded ${readAssignedSeed().length} assigned usernames from assigned_users.json`);
  }

  dbAdapter = {
    type: 'sqlite',
    async init() {
      console.log(`Connected to SQLite at ${dbPath}`);
    },

    _assigned: null,
    _assignedAt: 0,

    async getAssignedSet() {
      const now = Date.now();
      if (this._assigned && now - this._assignedAt < ASSIGNED_TTL_MS) return this._assigned;
      const rows = db.prepare('SELECT username FROM assigned_users').all();
      this._assigned = new Set(rows.map(r => r.username));
      this._assignedAt = now;
      return this._assigned;
    },

    async setGithubAssignments(usernames) {
      const nowIso = new Date().toISOString();
      db.exec('BEGIN TRANSACTION;');
      try {
        db.prepare("DELETE FROM assigned_users WHERE source = 'github'").run();
        const ins = db.prepare(
          `INSERT INTO assigned_users (username, source, updated_at) VALUES (?, 'github', ?)
           ON CONFLICT (username) DO UPDATE SET source = 'github', updated_at = excluded.updated_at`
        );
        for (const u of usernames) ins.run(u, nowIso);
        db.exec('COMMIT;');
      } catch (e) {
        db.exec('ROLLBACK;');
        throw e;
      }
      this._assigned = null;
      this._assignedAt = 0;
    },
    async getIssueStates() {
      const rows = db.prepare('SELECT repo, number, state, assignees FROM issue_states').all();
      return new Map(rows.map(r => [issueStateKey(r.repo, r.number), {
        state: r.state,
        assignees: parseAssignees(r.assignees)
      }]));
    },
    async setIssueStates(entries) {
      if (!entries.length) return;
      const nowIso = new Date().toISOString();
      const ins = db.prepare(
        `INSERT INTO issue_states (repo, number, state, assignees, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (repo, number) DO UPDATE SET state = excluded.state, assignees = excluded.assignees, updated_at = excluded.updated_at`
      );
      db.exec('BEGIN TRANSACTION;');
      try {
        for (const e of entries) ins.run(e.repo, e.number, e.state, JSON.stringify(e.assignees || []), nowIso);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    },
    async getGroups() {
      const rows = db.prepare(`
        SELECT id, group_name, repo, repo_short, issues_json, count, locked, booked_by, booked_at
        FROM groups ORDER BY repo_short ASC, id ASC
      `).all();
      return rows.map(r => ({
        id: r.id, group_name: r.group_name, repo: r.repo, repo_short: r.repo_short,
        issues: JSON.parse(r.issues_json), count: r.count, locked: !!r.locked, booked_by: r.booked_by,
        booked_at: r.booked_at, is_available: r.booked_by === null
      }));
    },
    async getUserStatus(username) {
      const assigned = await this.getAssignedSet();
      if (username) {
        const rows = db.prepare(`
          SELECT r.*, g.group_name, g.repo, g.issues_json
          FROM reservations r JOIN groups g ON r.group_id = g.id
          WHERE r.username = ? COLLATE NOCASE
          ORDER BY r.created_at DESC
        `).all(username);
        if (rows.length > 0) {
          const reservations = rows.map(usr => ({
            group_id: usr.group_id, group_name: usr.group_name, username: usr.username,
            repo: usr.repo, org: orgOfRepo(usr.repo), issues: JSON.parse(usr.issues_json),
            created_at: usr.created_at,
            is_assigned: assigned.has(usr.username.toLowerCase())
          }));
          return {
            has_booked: true,
            reservation: reservations[0],
            reservations,
            reserved_orgs: [...new Set(reservations.map(r => r.org))]
          };
        }
      }
      return { has_booked: false, reservation: null, reservations: [], reserved_orgs: [] };
    },
    async book(groupId, username, deviceId, nowIso) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const targetGroup = db.prepare('SELECT * FROM groups WHERE id = ?').get(groupId);
        if (!targetGroup) {
          db.exec('ROLLBACK;');
          return { notFound: true };
        }
        if (targetGroup.booked_by !== null) {
          db.exec('ROLLBACK;');
          return { error: `Group already claimed by @${targetGroup.booked_by}. Choose another group.` };
        }
        if (targetGroup.locked) {
          db.exec('ROLLBACK;');
          return { error: 'Bookings for this group are locked.' };
        }

        const org = orgOfRepo(targetGroup.repo);
        const userRows = db.prepare(`
          SELECT r.group_id, g.repo
          FROM reservations r JOIN groups g ON r.group_id = g.id
          WHERE r.username = ? COLLATE NOCASE
        `).all(username);
        const sameOrg = userRows.find(r => orgOfRepo(r.repo) === org);
        if (sameOrg) {
          db.exec('ROLLBACK;');
          return { error: `Contributor "${username}" already has a reservation in ${org} (${sameOrg.group_id}). Only 1 reservation per organization is allowed.` };
        }

        db.prepare('INSERT INTO reservations (group_id, username, device_id, created_at) VALUES (?, ?, ?, ?)').run(groupId, username, deviceId, nowIso);
        db.prepare('UPDATE groups SET booked_by = ?, booked_at = ?, device_id = ? WHERE id = ?').run(username, nowIso, deviceId, groupId);
        db.exec('COMMIT;');
        return {
          group_name: targetGroup.group_name, repo: targetGroup.repo, org, issues: JSON.parse(targetGroup.issues_json)
        };
      } catch (e) {
        db.exec('ROLLBACK;');
        throw e;
      }
    },
    async releaseBookings(items) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const released = [];
        for (const item of items) {
          const groupId = String(item.group_id || '');
          const username = String(item.username || '');
          const grp = db.prepare('SELECT id FROM groups WHERE id = ?').get(groupId);
          if (!grp) {
            const err = new Error(`Group not found: ${groupId}`);
            err.status = 404;
            throw err;
          }
          const resv = db.prepare(
            'SELECT id, username FROM reservations WHERE group_id = ? AND username = ? COLLATE NOCASE'
          ).get(groupId, username);
          if (!resv) {
            const err = new Error(`No matching reservation for @${username} on ${groupId}`);
            err.status = 409;
            throw err;
          }
          db.prepare('DELETE FROM reservations WHERE id = ?').run(resv.id);
          if (item.remove_group) {
            db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
            released.push({ group_id: groupId, username: resv.username, removed: true, locked: false });
          } else {
            db.prepare(
              'UPDATE groups SET booked_by = NULL, booked_at = NULL, device_id = NULL, locked = ? WHERE id = ?'
            ).run(item.locked ? 1 : 0, groupId);
            released.push({ group_id: groupId, username: resv.username, removed: false, locked: !!item.locked });
          }
        }
        db.exec('COMMIT;');
        return released;
      } catch (e) {
        db.exec('ROLLBACK;');
        throw e;
      }
    },
    async getSchedule() {
      const assigned = await this.getAssignedSet();
      const rows = db.prepare(`
        SELECT r.id as reservation_id, r.group_id, g.group_name, g.repo, g.issues_json, r.username, r.created_at
        FROM reservations r JOIN groups g ON r.group_id = g.id ORDER BY r.created_at DESC
      `).all();
      const totalGroups = db.prepare('SELECT COUNT(*) as count FROM groups').get().count;
      const formatted = rows.map(r => ({
        reservation_id: r.reservation_id, group_id: r.group_id, group_name: r.group_name,
        repo: r.repo, issues: JSON.parse(r.issues_json), username: r.username,
        created_at: r.created_at,
        is_assigned: assigned.has(r.username.toLowerCase())
      }));
      return {
        total_groups: totalGroups,
        total_reserved: formatted.length,
        total_assigned: formatted.filter(r => r.is_assigned).length,
        total_unassigned: formatted.filter(r => !r.is_assigned).length,
        available_count: totalGroups - formatted.length,
        reservations: formatted
      };
    },
    async replaceAvailableGroups(newGroups) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const booked = db.prepare('SELECT id, repo, issues_json FROM groups WHERE booked_by IS NOT NULL OR locked = 1').all();
        const bookedIds = new Set(booked.map(b => b.id));
        const bookedIssueKeys = new Set();
        for (const b of booked) {
          let list = [];
          try { list = JSON.parse(b.issues_json); } catch (e) {}
          for (const issue of list) bookedIssueKeys.add(issueStateKey(b.repo, issue.number));
        }

        db.prepare('DELETE FROM groups WHERE booked_by IS NULL AND locked = 0').run();
        const ins = db.prepare(`
          INSERT INTO groups (id, group_name, repo, repo_short, issues_json, count)
          VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const g of newGroups) {
          if (bookedIds.has(g.id)) continue;
          if ((g.issues || []).some(i => bookedIssueKeys.has(issueStateKey(g.repo, i.number)))) continue;
          ins.run(g.id, g.group_name, g.repo, g.repo_short, JSON.stringify(g.issues), g.count);
        }
        db.exec('COMMIT;');
      } catch (e) {
        db.exec('ROLLBACK;');
        throw e;
      }
    }
  };
}

// App middlewares & routes
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
  next();
});
app.use(express.json({ limit: '10kb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, 'public')));

// Simple in-memory per-IP booking throttle. This does not replace GitHub
// identity verification, but blocks trivial scripted reservation spam.
const bookingAttempts = new Map();
const BOOKING_WINDOW_MS = 60_000;
const BOOKING_MAX_PER_WINDOW = 30;
function bookingRateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  let entry = bookingAttempts.get(ip);
  if (!entry || now - entry.start >= BOOKING_WINDOW_MS) {
    entry = { start: now, count: 0 };
    bookingAttempts.set(ip, entry);
  }
  entry.count += 1;
  if (entry.count > BOOKING_MAX_PER_WINDOW) {
    res.setHeader('Retry-After', String(Math.ceil((BOOKING_WINDOW_MS - (now - entry.start)) / 1000)));
    return res.status(429).json({ success: false, error: 'Too many booking attempts. Please try again later.' });
  }
  if (bookingAttempts.size > 10000) {
    for (const [key, value] of bookingAttempts) {
      if (now - value.start >= BOOKING_WINDOW_MS) bookingAttempts.delete(key);
    }
  }
  next();
}

// SSE
const sseClients = new Set();
const MAX_SSE_CLIENTS = 500;
function broadcastEvent(eventType, data) {
  const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of sseClients) {
    try {
      if (!client.write(payload)) {
        client.end();
        sseClients.delete(client);
      }
    } catch (e) { sseClients.delete(client); }
  }
}

app.get('/api/events', (req, res) => {
  if (sseClients.size >= MAX_SSE_CLIENTS) {
    return res.status(503).json({ success: false, error: 'Too many live connections. Please try again shortly.' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive'
  });
  res.write(': connected\n\n');
  sseClients.add(res);
  const cleanup = () => { clearInterval(hb); sseClients.delete(res); };
  const hb = setInterval(() => {
    if (!sseClients.has(res)) return;
    try { res.write(': heartbeat\n\n'); } catch (e) { cleanup(); }
  }, 20000);
  req.on('close', cleanup);
  res.on('error', cleanup);
});

// GET /api/groups
app.get('/api/groups', async (req, res) => {
  try {
    const groups = await decorateMany(await dbAdapter.getGroups());
    res.json({ success: true, groups });
  } catch (err) {
    console.error('getGroups error:', err);
    res.status(500).json({ success: false, error: 'Unable to load groups.' });
  }
});

// GET /api/user-status
app.get('/api/user-status', async (req, res) => {
  const username = typeof req.query.username === 'string' ? req.query.username.trim() : '';
  if (username.length > 40) return res.status(400).json({ success: false, error: 'Invalid username.' });

  try {
    const status = await dbAdapter.getUserStatus(username);
    res.json(status);
  } catch (err) {
    console.error('userStatus error:', err);
    res.status(500).json({ success: false, error: 'Unable to load user status.' });
  }
});

// POST /api/book
app.post('/api/book', bookingRateLimit, async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const cleanUser = typeof body.username === 'string' ? body.username.trim() : '';
  const cleanDevice = typeof body.device_id === 'string' ? body.device_id.trim() : '';
  const cleanGroup = typeof body.group_id === 'string' ? body.group_id.trim() : '';

  if (!cleanUser || cleanUser.length < 2 || cleanUser.length > 40 || !/^[a-zA-Z0-9_\-]+$/.test(cleanUser)) {
    return res.status(400).json({ success: false, error: 'Valid username (letters, numbers, _, -) required.' });
  }
  if (cleanDevice.length > 120) {
    return res.status(400).json({ success: false, error: 'Invalid device identifier.' });
  }
  if (!cleanGroup || cleanGroup.length > 160 || !/^[a-zA-Z0-9._-]+$/.test(cleanGroup)) {
    return res.status(400).json({ success: false, error: 'Group ID is required.' });
  }

  const nowIso = new Date().toISOString();

  try {
    const result = await dbAdapter.book(cleanGroup, cleanUser, cleanDevice || null, nowIso);
    if (result.notFound) {
      return res.status(404).json({ success: false, error: 'Group not found.' });
    }
    if (result.error) {
      return res.status(409).json({ success: false, error: result.error });
    }

    // Explicit audit log to stdout for permanent log tracing
    console.log(`[BOOKING] @${cleanUser} reserved "${cleanGroup}" at ${nowIso}`);

    broadcastEvent('booked', {
      group_id: cleanGroup,
      booked_by: cleanUser,
      booked_at: nowIso
    });

    res.json({
      success: true,
      message: `Group ${result.group_name} reserved successfully!`,
      reservation: {
        group_id: cleanGroup,
        group_name: result.group_name,
        username: cleanUser,
        repo: result.repo,
        org: result.org,
        issues: result.issues,
        created_at: nowIso
      }
    });
  } catch (err) {
    console.error('Booking error:', err);
    res.status(500).json({ success: false, error: 'Unable to complete reservation.' });
  }
});

// GET /api/schedule — public read-only board for maintainers, contributors,
// and agents. Device identifiers are never exposed.
app.get('/api/schedule', async (req, res) => {
  try {
    const data = await dbAdapter.getSchedule();
    const reservations = await decorateMany(data.reservations);
    res.json({
      success: true,
      ...data,
      reservations,
      total_assigned: reservations.filter(r => r.is_assigned).length,
      total_unassigned: reservations.filter(r => !r.is_assigned).length,
      total_completed: reservations.filter(r => r.completion === 'completed').length,
      total_taken_by_others: reservations.filter(r => r.taken_by_others).length,
      // A group whose issues are all closed is finished work, not pending work.
      total_pending: reservations.filter(r => !r.is_assigned && !r.taken_by_others && r.completion !== 'completed').length
    });
  } catch (err) {
    console.error('schedule error:', err);
    res.status(500).json({ success: false, error: 'Unable to load schedule.' });
  }
});

// --- Admin booking release --------------------------------------------------
const ADMIN_GITHUB_USERS = new Set(
  (process.env.SCHEDULER_ADMIN_USERS || 'wagmiiii,bolabeatz')
    .split(',').map(u => u.trim().toLowerCase()).filter(Boolean)
);

async function isSchedulerAdmin(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  try {
    const base = process.env.GITHUB_API_BASE || 'https://api.github.com';
    const response = await fetch(`${base}/user`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'wagmi-issues-scheduler',
        Authorization: `Bearer ${match[1]}`
      }
    });
    if (!response.ok) return false;
    const user = await response.json();
    return ADMIN_GITHUB_USERS.has(String(user.login || '').toLowerCase());
  } catch (err) {
    return false;
  }
}

app.post('/api/admin/bookings/release', async (req, res) => {
  if (!(await isSchedulerAdmin(req))) {
    return res.status(401).json({ success: false, error: 'Admin authentication required.' });
  }
  const items = req.body && Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length || items.length > 100) {
    return res.status(400).json({ success: false, error: 'Between 1 and 100 booking items are required.' });
  }
  for (const item of items) {
    const groupId = item && typeof item.group_id === 'string' ? item.group_id.trim() : '';
    const username = item && typeof item.username === 'string' ? item.username.trim() : '';
    if (!groupId || groupId.length > 160 || !/^[a-zA-Z0-9._-]+$/.test(groupId)) {
      return res.status(400).json({ success: false, error: 'Invalid group_id.' });
    }
    if (!username || username.length < 2 || username.length > 40 || !/^[a-zA-Z0-9_\-]+$/.test(username)) {
      return res.status(400).json({ success: false, error: 'Invalid username.' });
    }
  }
  try {
    const released = await dbAdapter.releaseBookings(items.map(item => ({
      group_id: item.group_id.trim(),
      username: item.username.trim(),
      locked: !!item.locked,
      remove_group: !!item.remove_group
    })));
    console.log(`[ADMIN] released ${released.length} booking(s)`);
    broadcastEvent('pool_updated', { refreshed_at: new Date().toISOString() });
    res.json({ success: true, released });
  } catch (err) {
    console.error('Admin release error:', err);
    res.status(err.status || 500).json({
      success: false,
      error: err.status ? err.message : 'Unable to release bookings.'
    });
  }
});

// --- GitHub assignment sync -------------------------------------------------
// A booking counts as assigned when the booked contributor is themselves among
// the assignees of at least one of their issues. Issue ownership by some
// other account does not count. Results are stored in assigned_users, so they
// survive redeploys and restarts.
//
// Issue open/closed state is stored in issue_states. Closed issues are marked,
// never deleted: closing is the outcome we want, and a group's record must not
// vanish once the work is finished.
const GH_API_BASE = process.env.GITHUB_API_BASE || 'https://api.github.com';
const SYNC_INTERVAL_MS = Math.max(60 * 1000, parseInt(process.env.ASSIGNMENT_SYNC_INTERVAL_MS, 10) || 15 * 60 * 1000);

function orgOfRepo(repo) {
  return String(repo || '').split('/')[0].trim().toLowerCase();
}

function issueStateKey(repo, number) {
  return `${String(repo).toLowerCase()}#${number}`;
}

function parseAssignees(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    return Array.isArray(list) ? list.map(String) : [];
  } catch (e) {
    return [];
  }
}

// Attach GitHub state to a group or reservation so the UI can mark closed
// issues and completed groups.
function decorateGroup(group, stateMap) {
  const issues = (group.issues || []).map(i => {
    const stored = stateMap.get(issueStateKey(group.repo, i.number));
    return { ...i, state: (stored && stored.state) || null, assignees: (stored && stored.assignees) || [] };
  });
  const total = issues.length;
  const closed = issues.filter(i => i.state === 'closed').length;
  let completion = null;
  if (total > 0) {
    if (closed === total) completion = 'completed';
    else if (closed > 0) completion = 'partial';
    else if (issues.every(i => i.state === 'open')) completion = 'open';
  }

  // A booking stops meaning "this contributor is working on it" as soon as the
  // issues are assigned to somebody else on GitHub. Say so instead of leaving
  // the row looking merely reserved.
  const booker = String(group.booked_by || group.username || '').toLowerCase();
  const takenBy = [];
  const seen = new Set();
  for (const issue of issues) {
    for (const assignee of issue.assignees) {
      const key = String(assignee).toLowerCase();
      if (!key || key === booker || seen.has(key)) continue;
      seen.add(key);
      takenBy.push(assignee);
    }
  }
  const bookerAssigned = !!booker &&
    issues.some(i => i.assignees.some(a => String(a).toLowerCase() === booker));

  return {
    ...group,
    issues,
    issues_total: total,
    issues_closed: closed,
    completion,
    assigned_to: takenBy,
    taken_by_others: takenBy.length > 0 && !bookerAssigned
  };
}

async function decorateMany(groups) {
  const stateMap = await dbAdapter.getIssueStates();
  return groups.map(g => decorateGroup(g, stateMap));
}

async function ghGet(p) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'wagmi-issues-scheduler'
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`${GH_API_BASE}${p}`, { headers });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function mapLimit(items, limit, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
}

// --- Automatic available-pool refresh ---------------------------------------
// Periodically rebuilds the unbooked groups from currently open, unassigned
// "Stellar Wave" issues across POOL_REPOS. New issues enter the pool, while
// closed or newly assigned issues leave it. Booked groups are never touched.
async function fetchOpenUnassignedIssues(repo) {
  const issues = [];
  const seen = new Set();
  for (let page = 1; page <= 10; page += 1) {
    const query = `state=open&labels=${encodeURIComponent(POOL_LABEL)}&per_page=100&page=${page}&sort=created&direction=asc`;
    const data = await ghGet(`/repos/${repo}/issues?${query}`);
    if (!Array.isArray(data)) throw new Error('Unexpected GitHub response');
    for (const item of data) {
      if (!item || item.pull_request) continue;
      if (item.state !== 'open') continue;
      if (Array.isArray(item.assignees) && item.assignees.length > 0) continue;
      if (seen.has(item.number)) continue;
      seen.add(item.number);
      issues.push({
        number: item.number,
        url: item.html_url || `https://github.com/${repo}/issues/${item.number}`
      });
    }
    if (data.length < 100) break;
  }
  return issues.sort((a, b) => a.number - b.number);
}

function buildGroupsForRepo(repo, issues, usedIds) {
  const repoShort = repo.split('/').pop();
  const slugBase = repoShort.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const groups = [];
  for (let i = 0; i < issues.length; i += POOL_GROUP_SIZE) {
    let n = 1;
    while (usedIds.has(`${slugBase}-group-${n}`)) n += 1;
    const id = `${slugBase}-group-${n}`;
    usedIds.add(id);
    const chunk = issues.slice(i, i + POOL_GROUP_SIZE);
    groups.push({
      id,
      group_name: `${repoShort} - Group ${n}`,
      repo,
      repo_short: repoShort,
      issues: chunk,
      count: chunk.length
    });
  }
  return groups;
}

async function refreshPoolFromGitHub() {
  if (!POOL_REPOS.length) {
    throw new Error('No repositories configured (repos.json / SCHEDULER_REPOS)');
  }
  const current = await dbAdapter.getGroups();
  const bookedGroups = current.filter(g => g.booked_by || g.locked);
  const usedIds = new Set(bookedGroups.map(g => g.id));
  const bookedIssueKeys = new Set();
  for (const g of bookedGroups) {
    for (const issue of (g.issues || [])) {
      bookedIssueKeys.add(issueStateKey(g.repo, issue.number));
    }
  }

  const existingAvailableByRepo = new Map();
  for (const g of current.filter(g => !g.booked_by && !g.locked)) {
    const key = String(g.repo).toLowerCase();
    if (!existingAvailableByRepo.has(key)) existingAvailableByRepo.set(key, []);
    existingAvailableByRepo.get(key).push(g);
  }

  const refreshed = new Map();
  const errors = [];
  await mapLimit(POOL_REPOS, 3, async (repo) => {
    try {
      const issues = await fetchOpenUnassignedIssues(repo);
      refreshed.set(repo, issues.filter(i => !bookedIssueKeys.has(issueStateKey(repo, i.number))));
    } catch (err) {
      errors.push(`${repo}: ${err.message}`);
    }
  });

  if (refreshed.size === 0) {
    throw new Error(`Could not refresh any repository (${errors[0] || 'no repositories configured'}); kept previous pool.`);
  }

  const nextGroups = [];
  const refreshedLower = new Set([...refreshed.keys()].map(r => r.toLowerCase()));

  // Keep available groups for repositories whose GitHub lookup failed, and
  // drop groups for repositories that are no longer configured.
  for (const [repoKey, groups] of existingAvailableByRepo) {
    if (refreshedLower.has(repoKey)) continue;
    if (!POOL_REPOS.some(r => r.toLowerCase() === repoKey)) continue;
    for (const g of groups) {
      if (usedIds.has(g.id)) continue;
      usedIds.add(g.id);
      nextGroups.push(g);
    }
  }

  let unassignedIssues = 0;
  for (const repo of POOL_REPOS) {
    const issues = refreshed.get(repo);
    if (!issues) continue;
    unassignedIssues += issues.length;
    nextGroups.push(...buildGroupsForRepo(repo, issues, usedIds));
  }

  await dbAdapter.replaceAvailableGroups(nextGroups);

  const refreshedAt = new Date().toISOString();
  const groupsAvailable = nextGroups.length + current.filter(g => g.locked && !g.booked_by).length;
  broadcastEvent('pool_updated', {
    refreshed_at: refreshedAt,
    groups_available: groupsAvailable
  });

  return {
    repos_checked: refreshed.size,
    repos_failed: errors.length,
    unassigned_issues: unassignedIssues,
    groups_available: groupsAvailable,
    refreshed_at: refreshedAt,
    errors
  };
}

let poolInFlight = null;
let poolQueued = false;

async function runPoolRefresh(reason) {
  if (poolInFlight) {
    poolQueued = true;
    return poolInFlight;
  }
  poolInFlight = (async () => {
    try {
      const result = await refreshPoolFromGitHub();
      console.log(`[POOL:${reason}] refreshed ${result.repos_checked} repo(s), ${result.groups_available} available group(s), ${result.unassigned_issues} unassigned issue(s); ${result.repos_failed} repo error(s)`);
      return result;
    } catch (err) {
      console.error(`[POOL:${reason}] skipped: ${err.message}`);
      throw err;
    } finally {
      poolInFlight = null;
      if (poolQueued) {
        poolQueued = false;
        setTimeout(() => { runPoolRefresh('queued').catch(() => {}); }, 5000).unref?.();
      }
    }
  })();
  return poolInFlight;
}

async function syncAssignedFromGitHub() {
  if (!process.env.GITHUB_TOKEN) {
    throw new Error('GITHUB_TOKEN is not configured on the server');
  }
  const groups = await dbAdapter.getGroups();
  const booked = groups.filter(g => g.booked_by && Array.isArray(g.issues) && g.issues.length);

  const found = [];
  const errors = [];
  const states = new Map();
  let fetched = 0;
  let issuesClosed = 0;
  let groupsAssigned = 0;
  let groupsAssignedToOthers = 0;
  let groupsCompleted = 0;
  let groupsPartial = 0;

  await mapLimit(booked, 5, async (g) => {
    const me = String(g.booked_by).toLowerCase();
    let assignedToMe = false;
    let assignedToAnyone = false;
    let closedHere = 0;
    let seenHere = 0;

    for (const issue of g.issues) {
      try {
        const data = await ghGet(`/repos/${g.repo}/issues/${issue.number}`);
        fetched += 1;
        seenHere += 1;
        // Closed issues keep their assignees, so they still count as evidence
        // of assignment. They are recorded as closed rather than removed.
        const state = data.state === 'closed' ? 'closed' : 'open';
        if (state === 'closed') { closedHere += 1; issuesClosed += 1; }
        const assigneeLogins = (data.assignees || []).map(a => a.login);
        states.set(issueStateKey(g.repo, issue.number), {
          repo: String(g.repo).toLowerCase(), number: issue.number, state, assignees: assigneeLogins
        });
        const owners = assigneeLogins.map(a => String(a).toLowerCase());
        if (owners.length) assignedToAnyone = true;
        if (owners.includes(me)) assignedToMe = true;
      } catch (err) {
        errors.push(`${g.repo}#${issue.number}: ${err.message}`);
      }
    }

    if (seenHere > 0 && closedHere === g.issues.length) groupsCompleted += 1;
    else if (closedHere > 0) groupsPartial += 1;

    if (assignedToMe) {
      groupsAssigned += 1;
      found.push(me);
    } else if (assignedToAnyone) {
      groupsAssignedToOthers += 1;
    }
  });

  // A revoked token or a rate limit must never erase real assignment data, so
  // a sync only writes when it could actually read GitHub.
  if (fetched === 0) {
    throw new Error(`Could not read any issue from GitHub (${errors[0] || 'no issues fetched'}); kept previous state.`);
  }
  if (errors.length / fetched > 0.1) {
    throw new Error(`GitHub lookups failed for ${errors.length}/${fetched} issues; kept previous state. First: ${errors[0]}`);
  }

  await dbAdapter.setIssueStates([...states.values()]);
  const usernames = [...new Set(found)];
  await dbAdapter.setGithubAssignments(usernames);
  return {
    groups_checked: booked.length,
    groups_assigned: groupsAssigned,
    groups_assigned_to_others: groupsAssignedToOthers,
    groups_completed: groupsCompleted,
    groups_partial: groupsPartial,
    assigned_users: usernames.length,
    issues_checked: fetched,
    issues_closed: issuesClosed,
    users: usernames.sort(),
    errors
  };
}

// One reconcile at a time; a burst of webhooks collapses into one queued run.
let syncInFlight = null;
let syncQueued = false;

async function runSync(reason) {
  if (syncInFlight) {
    syncQueued = true;
    return syncInFlight;
  }
  syncInFlight = (async () => {
    try {
      const result = await syncAssignedFromGitHub();
      console.log(`[SYNC:${reason}] ${result.assigned_users} contributor(s) assigned across ${result.groups_assigned}/${result.groups_checked} booked group(s); ${result.issues_closed}/${result.issues_checked} issue(s) closed; ${result.groups_completed} completed, ${result.groups_partial} partial; ${result.errors.length} lookup error(s)`);
      return result;
    } catch (err) {
      console.error(`[SYNC:${reason}] skipped: ${err.message}`);
      throw err;
    } finally {
      syncInFlight = null;
      if (syncQueued) {
        syncQueued = false;
        setTimeout(() => { runSync('queued').catch(() => {}); }, 5000).unref?.();
      }
    }
  })();
  return syncInFlight;
}

// POST /api/webhooks/github (GitHub `issues` / `issue_comment` events)
// The shared secret is mandatory: an unauthenticated caller could otherwise
// make the deployment fan out hundreds of API calls per request.
function handleGitHubWebhook(req, res) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) {
    return res.status(503).json({ success: false, error: 'GITHUB_WEBHOOK_SECRET is not configured on the server' });
  }

  const provided = Buffer.from(String(req.headers['x-hub-signature-256'] || ''));
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.alloc(0)).digest('hex'));
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
  }

  const event = String(req.headers['x-github-event'] || 'unknown');
  if (event === 'ping') return res.json({ success: true, pong: true });
  if (!process.env.GITHUB_TOKEN) {
    return res.status(503).json({ success: false, error: 'GITHUB_TOKEN is not configured on the server' });
  }

  // Acknowledge immediately: GitHub gives us 10s and a reconcile is hundreds
  // of API calls.
  res.status(202).json({ success: true, queued: true, event });
  runSync(`webhook:${event}`).catch(() => {});
  if (event === 'issues') runPoolRefresh(`webhook:${event}`).catch(() => {});
}
app.post('/api/webhooks/github', handleGitHubWebhook);
// Legacy path retained so an existing GitHub webhook keeps working.
app.post('/api/admin/gh-webhook', handleGitHubWebhook);

app.use((err, req, res, next) => {
  console.error('Request error:', err);
  if (res.headersSent) return next(err);
  const badJson = err && (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400));
  res.status(badJson ? 400 : 500).json({
    success: false,
    error: badJson ? 'Invalid JSON body.' : 'Internal server error.'
  });
});

// Start server
async function initWithRetry(attempts = 5) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await dbAdapter.init();
      return;
    } catch (err) {
      console.error(`[DB] Initialization attempt ${attempt} failed:`, err);
      if (attempt >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, Math.min(10000, attempt * 2000)));
    }
  }
}

(async () => {
  await initWithRetry();
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Issue Scheduler Server running on http://localhost:${PORT} [${dbAdapter.type.toUpperCase()}]`);
  });

  if (process.env.GITHUB_TOKEN) {
    runSync('startup').catch(() => {});
  } else {
    console.log('[SYNC] GITHUB_TOKEN not set: assignment sync disabled');
  }
  const reconcile = setInterval(() => { runSync('interval').catch(() => {}); }, SYNC_INTERVAL_MS);
  reconcile.unref();
  console.log(`[SYNC] Reconciling assigned status and issue state from GitHub every ${Math.round(SYNC_INTERVAL_MS / 60000)} min`);

  if (!process.env.GITHUB_TOKEN) {
    console.log('[POOL] GITHUB_TOKEN not set: pool refresh will use unauthenticated GitHub API limits');
  }
  runPoolRefresh('startup').catch(() => {});
  const poolReconcile = setInterval(() => { runPoolRefresh('interval').catch(() => {}); }, POOL_SYNC_INTERVAL_MS);
  poolReconcile.unref();
  console.log(`[POOL] Refreshing available groups from GitHub every ${Math.round(POOL_SYNC_INTERVAL_MS / 60000)} min`);
})().catch(err => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
