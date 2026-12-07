const crypto = require('crypto');
const { pool } = require('../config/db');

let tablesEnsured = false;

async function ensureReconnectTables() {
  if (tablesEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS lead_reconnects (
      id VARCHAR(64) PRIMARY KEY,
      report_key VARCHAR(191) NOT NULL,
      attempt_no INT NOT NULL DEFAULT 1,
      entry_key VARCHAR(191) NOT NULL,
      employee_id VARCHAR(64) NOT NULL,
      customer_phone VARCHAR(30) NULL,
      customer_name VARCHAR(150) NULL,
      status ENUM('PENDING', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
      reason VARCHAR(120) NULL,
      due_date VARCHAR(20) NULL,
      due_time VARCHAR(20) NULL,
      outcome VARCHAR(120) NULL,
      completed_at VARCHAR(40) NULL,
      payload JSON NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_lr_report_attempt (report_key, attempt_no),
      INDEX idx_lr_emp (employee_id),
      INDEX idx_lr_status (status),
      INDEX idx_lr_due (due_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS lead_ledger_items (
      id VARCHAR(64) PRIMARY KEY,
      kind ENUM('activity', 'followup') NOT NULL,
      natural_key VARCHAR(191) NOT NULL,
      employee_id VARCHAR(64) NOT NULL,
      entry_key VARCHAR(191) NOT NULL,
      reconnect_id VARCHAR(64) NULL,
      payload JSON NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_lli_kind_key (kind, natural_key),
      INDEX idx_lli_emp (employee_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tablesEnsured = true;
}

function genId(prefix) {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

function parseJsonSafe(val, fallback) {
  if (val && typeof val === 'object') return val;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val);
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
}

function isManagementUser(staff) {
  if (!staff) return false;
  const r = String(staff.role || '').toUpperCase();
  const desig = String(staff.designation || '').toLowerCase();
  const perms = parseJsonSafe(staff.permissions, []);
  return (
    ['MD', 'ADMIN', 'SUPER_ADMIN', 'GENERAL_MANAGER', 'SALES_HEAD', 'HR', 'IT_HEAD'].includes(r) ||
    perms.includes('*') ||
    perms.includes('reports_all') ||
    desig.includes('general manager') ||
    desig.includes('sales head') ||
    desig.includes('it head')
  );
}

async function visibleEmployeeIds(reqStaff) {
  if (!reqStaff || !reqStaff.id) return { all: false, ids: new Set() };
  if (isManagementUser(reqStaff)) return { all: true, ids: new Set() };

  const callerIds = new Set([String(reqStaff.id)]);
  if (reqStaff.employeeId) callerIds.add(String(reqStaff.employeeId));

  const [rows] = await pool.query(
    'SELECT id, employee_id, role, designation, permissions, managed_teams, team_id FROM staff_users WHERE id = ? LIMIT 1',
    [reqStaff.id]
  );
  const dbUser = rows[0];
  if (dbUser) {
    if (isManagementUser(dbUser)) return { all: true, ids: new Set() };
    if (dbUser.employee_id) callerIds.add(String(dbUser.employee_id));

    const managedTeams = parseJsonSafe(dbUser.managed_teams, []);
    const [ledTeams] = await pool.query('SELECT id FROM teams WHERE lead_id = ?', [reqStaff.id]);
    const teamIds = Array.from(new Set([
      ...ledTeams.map((t) => Number(t.id)),
      ...managedTeams.map((t) => Number(t)).filter((n) => Number.isFinite(n) && n > 0),
    ]));

    const rUpper = String(dbUser.role || '').toUpperCase();
    const desigLower = String(dbUser.designation || '').toLowerCase();
    const perms = parseJsonSafe(dbUser.permissions, []);
    const isLead = teamIds.length > 0 || ['LEAD', 'TEAM_LEAD'].includes(rUpper) || desigLower.includes('team lead') || perms.includes('reports_own_team');

    if (isLead && teamIds.length > 0) {
      const [members] = await pool.query(
        `SELECT id, employee_id FROM staff_users WHERE team_id IN (${teamIds.map(() => '?').join(',')})`,
        teamIds
      );
      members.forEach((m) => {
        if (m.id != null) callerIds.add(String(m.id));
        if (m.employee_id) callerIds.add(String(m.employee_id));
      });
    }
  }

  return { all: false, ids: callerIds };
}

function hydrateReconnect(row) {
  const payload = parseJsonSafe(row.payload, {});
  return {
    ...payload,
    id: String(row.id),
    reportKey: row.report_key,
    attemptNo: Number(row.attempt_no || 1),
    entryKey: row.entry_key,
    employeeId: String(row.employee_id),
    customerPhone: row.customer_phone || payload.customerPhone || '',
    customerName: row.customer_name || payload.customerName || '',
    status: row.status,
    reason: row.reason || payload.reason || '',
    dueDate: row.due_date || payload.dueDate || '',
    dueTime: row.due_time || payload.dueTime || '',
    outcome: row.outcome || payload.outcome || '',
    completedAt: row.completed_at || payload.completedAt || '',
  };
}

function hydrateLedgerItem(row) {
  const payload = parseJsonSafe(row.payload, {});
  return {
    ...payload,
    id: String(row.id),
    employeeId: String(row.employee_id),
    entryKey: row.entry_key,
    ...(row.reconnect_id ? { reconnectId: String(row.reconnect_id) } : {}),
  };
}

/**
 * 6. GET /reconnects
 */
async function getReconnects(req, res, next) {
  try {
    await ensureReconnectTables();
    const scope = String(req.query.scope || 'mine').toLowerCase();
    const selfIds = new Set([String(req.staff.id)]);
    if (req.staff.employeeId) selfIds.add(String(req.staff.employeeId));

    const vis = scope === 'all' ? await visibleEmployeeIds(req.staff) : { all: false, ids: selfIds };

    let reconnectRows = [];
    let ledgerRows = [];

    if (vis.all) {
      [reconnectRows] = await pool.query('SELECT * FROM lead_reconnects ORDER BY created_at DESC');
      [ledgerRows] = await pool.query('SELECT * FROM lead_ledger_items ORDER BY created_at DESC');
    } else {
      const idList = Array.from(vis.ids);
      if (idList.length > 0) {
        const ph = idList.map(() => '?').join(',');
        [reconnectRows] = await pool.query(`SELECT * FROM lead_reconnects WHERE employee_id IN (${ph}) ORDER BY created_at DESC`, idList);
        [ledgerRows] = await pool.query(`SELECT * FROM lead_ledger_items WHERE employee_id IN (${ph}) ORDER BY created_at DESC`, idList);
      }
    }

    const activities = [];
    const followUps = [];
    ledgerRows.forEach((row) => {
      if (row.kind === 'activity') activities.push(hydrateLedgerItem(row));
      else if (row.kind === 'followup') followUps.push(hydrateLedgerItem(row));
    });

    return res.status(200).json({
      success: true,
      data: {
        reconnects: reconnectRows.map(hydrateReconnect),
        activities,
        followUps,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 7. POST /reconnects/sync
 */
async function syncReconnects(req, res, next) {
  try {
    await ensureReconnectTables();
    const { reconnects = [], activities = [], followUps = [] } = req.body || {};

    if (!Array.isArray(reconnects) || !Array.isArray(activities) || !Array.isArray(followUps)) {
      return res.status(400).json({ success: false, message: 'reconnects, activities, and followUps must be arrays.' });
    }
    if (reconnects.length > 200 || activities.length > 400 || followUps.length > 200) {
      return res.status(400).json({ success: false, message: 'Batch limit exceeded (max 200 reconnects, 400 activities, 200 followUps).' });
    }

    const mgmt = isManagementUser(req.staff);
    const selfIds = new Set([String(req.staff.id)]);
    if (req.staff.employeeId) selfIds.add(String(req.staff.employeeId));
    const canOwn = (empId) => mgmt || selfIds.has(String(empId));

    const savedReconnects = [];
    const rejected = [];

    for (const item of reconnects) {
      const incomingId = item?.id ? String(item.id).trim() : '';
      const reportKey = item?.reportKey ? String(item.reportKey).trim() : '';
      const entryKey = item?.entryKey ? String(item.entryKey).trim() : '';
      const employeeId = item?.employeeId != null ? String(item.employeeId).trim() : '';
      const status = String(item?.status || '').trim();
      const attemptNo = Number(item?.attemptNo || 1);

      if (!incomingId || !reportKey || !entryKey || !employeeId || !['PENDING', 'COMPLETED', 'CANCELLED'].includes(status)) {
        if (incomingId) rejected.push(incomingId);
        continue;
      }
      if (!canOwn(employeeId)) {
        rejected.push(incomingId);
        continue;
      }

      const [existingRows] = await pool.query(
        'SELECT * FROM lead_reconnects WHERE report_key = ? AND attempt_no = ? LIMIT 1',
        [reportKey, attemptNo]
      );

      if (existingRows.length > 0) {
        const cur = existingRows[0];
        const curPayload = parseJsonSafe(cur.payload, {});
        const curHistory = Array.isArray(curPayload.history) ? curPayload.history : [];
        const incHistory = Array.isArray(item.history) ? item.history : [];

        // Never go backwards: keep server copy if COMPLETED/CANCELLED vs incoming PENDING, or shorter history
        const isBackwardsStatus = ['COMPLETED', 'CANCELLED'].includes(cur.status) && status === 'PENDING';
        const isShorterHistory = incHistory.length < curHistory.length;

        if (isBackwardsStatus || isShorterHistory) {
          savedReconnects.push(hydrateReconnect(cur));
          continue;
        }

        const updatedPayload = { ...curPayload, ...item, id: String(cur.id) };
        await pool.query(
          `UPDATE lead_reconnects
           SET entry_key = ?, employee_id = ?, customer_phone = ?, customer_name = ?,
               status = ?, reason = ?, due_date = ?, due_time = ?, outcome = ?, completed_at = ?, payload = ?
           WHERE id = ?`,
          [
            entryKey,
            employeeId,
            item.customerPhone || null,
            item.customerName || null,
            status,
            item.reason || null,
            item.dueDate || null,
            item.dueTime || null,
            item.outcome || null,
            item.completedAt || null,
            JSON.stringify(updatedPayload),
            cur.id,
          ]
        );
        const [fresh] = await pool.query('SELECT * FROM lead_reconnects WHERE id = ? LIMIT 1', [cur.id]);
        savedReconnects.push(hydrateReconnect(fresh[0]));
      } else {
        const serverId = incomingId || genId('rc_');
        const payload = { ...item, id: serverId };
        await pool.query(
          `INSERT INTO lead_reconnects (
            id, report_key, attempt_no, entry_key, employee_id,
            customer_phone, customer_name, status, reason, due_date, due_time, outcome, completed_at, payload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            serverId,
            reportKey,
            attemptNo,
            entryKey,
            employeeId,
            item.customerPhone || null,
            item.customerName || null,
            status,
            item.reason || null,
            item.dueDate || null,
            item.dueTime || null,
            item.outcome || null,
            item.completedAt || null,
            JSON.stringify(payload),
          ]
        );
        const [fresh] = await pool.query('SELECT * FROM lead_reconnects WHERE id = ? LIMIT 1', [serverId]);
        savedReconnects.push(hydrateReconnect(fresh[0]));
      }
    }

    const insertLedgerOnce = async (items, kind) => {
      for (const item of items) {
        const id = item?.id ? String(item.id).trim() : '';
        const employeeId = item?.employeeId != null ? String(item.employeeId).trim() : '';
        const entryKey = item?.entryKey ? String(item.entryKey).trim() : '';
        const naturalKey = kind === 'activity'
          ? String(item?.key || id).trim()
          : String(item?.sourceKey || id).trim();

        if (!id || !employeeId || !entryKey || !naturalKey || !canOwn(employeeId)) {
          continue;
        }
        await pool.query(
          `INSERT IGNORE INTO lead_ledger_items (id, kind, natural_key, employee_id, entry_key, reconnect_id, payload)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            kind,
            naturalKey,
            employeeId,
            entryKey,
            item.reconnectId ? String(item.reconnectId) : null,
            JSON.stringify(item),
          ]
        );
      }
    };

    await insertLedgerOnce(activities, 'activity');
    await insertLedgerOnce(followUps, 'followup');

    return res.status(200).json({
      success: true,
      data: {
        reconnects: savedReconnects,
        rejected,
      },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getReconnects,
  syncReconnects,
};
