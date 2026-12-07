const crypto = require('crypto');
const { pool } = require('../config/db');

let tablesEnsured = false;

async function ensureWhatsAppTables() {
  if (tablesEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_groups (
      id VARCHAR(64) PRIMARY KEY,
      employee_id VARCHAR(64) NOT NULL,
      name VARCHAR(80) NOT NULL,
      cug_number VARCHAR(20) NOT NULL DEFAULT '',
      status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
      created_by VARCHAR(64) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_wg_emp_name (employee_id, name),
      INDEX idx_wg_emp (employee_id),
      INDEX idx_wg_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_daily_reports (
      id VARCHAR(64) PRIMARY KEY,
      employee_id VARCHAR(64) NOT NULL,
      report_date DATE NOT NULL,
      remarks VARCHAR(300) NOT NULL DEFAULT '',
      submitted_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      UNIQUE KEY uq_wdr_emp_date (employee_id, report_date),
      INDEX idx_wdr_date (report_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_group_daily (
      id VARCHAR(64) PRIMARY KEY,
      report_id VARCHAR(64) NOT NULL,
      group_id VARCHAR(64) NOT NULL,
      employee_id VARCHAR(64) NOT NULL,
      report_date DATE NOT NULL,
      current_members INT NOT NULL DEFAULT 0,
      members_added INT NOT NULL DEFAULT 0,
      members_left INT NOT NULL DEFAULT 0,
      total_contacts_saved INT NOT NULL DEFAULT 0,
      new_contacts_saved INT NOT NULL DEFAULT 0,
      UNIQUE KEY uq_wgd_group_date (group_id, report_date),
      INDEX idx_wgd_report (report_id),
      INDEX idx_wgd_emp_date (employee_id, report_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_group_daily_revisions (
      id VARCHAR(64) PRIMARY KEY,
      line_id VARCHAR(64) NOT NULL,
      current_members INT NOT NULL,
      members_added INT NOT NULL,
      members_left INT NOT NULL,
      total_contacts_saved INT NOT NULL,
      new_contacts_saved INT NOT NULL,
      changed_by VARCHAR(64) NOT NULL,
      changed_at DATETIME NOT NULL,
      INDEX idx_wgdr_line (line_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tablesEnsured = true;
}

function genId(prefix) {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

function parsePerms(p) {
  if (Array.isArray(p)) return p;
  if (typeof p === 'string') {
    try {
      return JSON.parse(p || '[]');
    } catch (_) {
      return [];
    }
  }
  return [];
}

function isMDUser(staff) {
  if (!staff) return false;
  const r = String(staff.role || '').toUpperCase();
  const perms = parsePerms(staff.permissions);
  return ['MD', 'ADMIN', 'SUPER_ADMIN'].includes(r) || perms.includes('*');
}

function todayIstYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysYmd(ymd, deltaDays) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function toYmd(v) {
  if (!v) return '';
  if (v instanceof Date) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(v).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s;
}

function isValidYmd(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function errResp(res, status, message) {
  return res.status(status).json({ success: false, message, error: message });
}

function formatGroup(g) {
  return {
    id: String(g.id),
    employeeId: String(g.employee_id),
    name: g.name,
    cugNumber: g.cug_number || '',
    status: g.status || 'active',
  };
}

function formatLine(l) {
  return {
    id: String(l.id),
    groupId: String(l.group_id),
    employeeId: String(l.employee_id),
    date: toYmd(l.report_date),
    currentMembers: Number(l.current_members || 0),
    membersAdded: Number(l.members_added || 0),
    membersLeft: Number(l.members_left || 0),
    totalContactsSaved: Number(l.total_contacts_saved || 0),
    newContactsSaved: Number(l.new_contacts_saved || 0),
  };
}

function validateGroupFields({ name, cugNumber }, requireName = true) {
  if (requireName || name !== undefined) {
    const cleanName = String(name || '').trim();
    if (cleanName.length < 2 || cleanName.length > 80) {
      return 'Group name must be between 2 and 80 characters.';
    }
  }
  if (cugNumber !== undefined && cugNumber !== null && String(cugNumber).trim() !== '') {
    const cleanCug = String(cugNumber).trim();
    if (!/^[6-9]\d{9}$/.test(cleanCug)) {
      return 'CUG number must be empty or a valid 10-digit mobile number starting with 6 to 9.';
    }
  }
  return null;
}

async function resolveEmployeeId(rawId) {
  const s = String(rawId || '').trim();
  if (!s) return '';
  const [rows] = await pool.query(
    'SELECT id FROM staff_users WHERE CAST(id AS CHAR) = ? OR employee_id = ? LIMIT 1',
    [s, s]
  );
  return rows.length > 0 ? String(rows[0].id) : s;
}

/**
 * 1. GET /whatsapp/groups
 */
async function getGroups(req, res, next) {
  try {
    await ensureWhatsAppTables();
    const scope = String(req.query.scope || 'mine').toLowerCase();
    const md = isMDUser(req.staff);

    if (scope === 'all') {
      if (!md) return errResp(res, 403, 'Only MD can view all WhatsApp groups.');
      const [rows] = await pool.query('SELECT * FROM whatsapp_groups ORDER BY created_at DESC');
      return res.status(200).json({ success: true, data: rows.map(formatGroup) });
    }

    const empId = String(req.staff.id);
    const [rows] = await pool.query(
      "SELECT * FROM whatsapp_groups WHERE employee_id = ? AND status = 'active' ORDER BY name ASC",
      [empId]
    );
    return res.status(200).json({ success: true, data: rows.map(formatGroup) });
  } catch (err) {
    next(err);
  }
}

/**
 * 2. POST /whatsapp/groups (Employee creates own; MD may specify employeeId)
 */
async function createGroup(req, res, next) {
  try {
    await ensureWhatsAppTables();
    const md = isMDUser(req.staff);
    const { employeeId, name, cugNumber = '' } = req.body || {};
    const empId = md && employeeId ? await resolveEmployeeId(employeeId) : String(req.staff.id);
    if (!empId) return errResp(res, 400, 'employeeId is required.');

    const validationErr = validateGroupFields({ name, cugNumber }, true);
    if (validationErr) return errResp(res, 400, validationErr);

    const cleanName = String(name).trim();
    const cleanCug = String(cugNumber || '').trim();

    const [dup] = await pool.query(
      'SELECT id FROM whatsapp_groups WHERE employee_id = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1',
      [empId, cleanName]
    );
    if (dup.length > 0) {
      return errResp(res, 409, 'This employee already has a group with this name.');
    }

    const id = genId('wg_');
    await pool.query(
      `INSERT INTO whatsapp_groups (id, employee_id, name, cug_number, status, created_by)
       VALUES (?, ?, ?, ?, 'active', ?)`,
      [id, empId, cleanName, cleanCug, String(req.staff.id)]
    );

    const [rows] = await pool.query('SELECT * FROM whatsapp_groups WHERE id = ? LIMIT 1', [id]);
    return res.status(201).json({ success: true, data: formatGroup(rows[0]) });
  } catch (err) {
    next(err);
  }
}

/**
 * 3. PATCH /whatsapp/groups/:id (Employee own groups, or MD)
 */
async function updateGroup(req, res, next) {
  try {
    await ensureWhatsAppTables();
    const md = isMDUser(req.staff);

    const { id } = req.params;
    const [existingRows] = await pool.query('SELECT * FROM whatsapp_groups WHERE id = ? LIMIT 1', [id]);
    if (existingRows.length === 0) {
      return errResp(res, 404, 'WhatsApp group not found.');
    }
    const cur = existingRows[0];

    if (!md && String(cur.employee_id) !== String(req.staff.id)) {
      return errResp(res, 403, 'You can only update your own WhatsApp groups.');
    }

    const { name, cugNumber, status } = req.body || {};
    const validationErr = validateGroupFields({ name, cugNumber }, false);
    if (validationErr) return errResp(res, 400, validationErr);

    if (status !== undefined && !['active', 'inactive'].includes(status)) {
      return errResp(res, 400, 'Status must be active or inactive.');
    }

    const nextName = name !== undefined ? String(name).trim() : cur.name;
    const nextCug = cugNumber !== undefined ? String(cugNumber || '').trim() : cur.cug_number;
    const nextStatus = status !== undefined ? status : cur.status;

    if (nextName.toLowerCase() !== cur.name.toLowerCase()) {
      const [dup] = await pool.query(
        'SELECT id FROM whatsapp_groups WHERE employee_id = ? AND LOWER(TRIM(name)) = LOWER(?) AND id <> ? LIMIT 1',
        [cur.employee_id, nextName, id]
      );
      if (dup.length > 0) {
        return errResp(res, 409, 'This employee already has a group with this name');
      }
    }

    await pool.query(
      'UPDATE whatsapp_groups SET name = ?, cug_number = ?, status = ? WHERE id = ?',
      [nextName, nextCug, nextStatus, id]
    );

    const [updatedRows] = await pool.query('SELECT * FROM whatsapp_groups WHERE id = ? LIMIT 1', [id]);
    return res.status(200).json({ success: true, data: formatGroup(updatedRows[0]) });
  } catch (err) {
    next(err);
  }
}

/**
 * 4. GET /whatsapp/reports
 */
async function getReports(req, res, next) {
  try {
    await ensureWhatsAppTables();
    const scope = String(req.query.scope || 'mine').toLowerCase();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const md = isMDUser(req.staff);

    if (scope === 'all' && !md) {
      return errResp(res, 403, 'Only MD can view all employees WhatsApp reports.');
    }
    if (!isValidYmd(from) || !isValidYmd(to)) {
      return errResp(res, 400, 'Both from and to dates (YYYY-MM-DD) are required.');
    }
    if (from > to) {
      return errResp(res, 400, 'from date must not be after to date.');
    }

    const empId = String(req.staff.id);
    const reportQuery = scope === 'all'
      ? 'SELECT * FROM whatsapp_daily_reports WHERE report_date BETWEEN ? AND ? ORDER BY report_date DESC, updated_at DESC'
      : 'SELECT * FROM whatsapp_daily_reports WHERE employee_id = ? AND report_date BETWEEN ? AND ? ORDER BY report_date DESC, updated_at DESC';
    const reportParams = scope === 'all' ? [from, to] : [empId, from, to];

    const [reports] = await pool.query(reportQuery, reportParams);
    const reportIds = reports.map((r) => r.id);
    const empIds = Array.from(new Set(reports.map((r) => String(r.employee_id)).filter(Boolean)));

    let empNameMap = {};
    if (empIds.length > 0) {
      const [staffRows] = await pool.query(
        `SELECT id, full_name FROM staff_users WHERE CAST(id AS CHAR) IN (${empIds.map(() => '?').join(',')})`,
        empIds
      );
      staffRows.forEach((s) => {
        empNameMap[String(s.id)] = s.full_name || '';
      });
    }

    let linesByReport = {};
    let revisionsByReport = {};
    if (reportIds.length > 0) {
      const ph = reportIds.map(() => '?').join(',');
      const [lines] = await pool.query(
        `SELECT * FROM whatsapp_group_daily WHERE report_id IN (${ph})`,
        reportIds
      );
      lines.forEach((l) => {
        if (!linesByReport[l.report_id]) linesByReport[l.report_id] = [];
        linesByReport[l.report_id].push(formatLine(l));
      });

      const [revs] = await pool.query(
        `SELECT r.*, l.report_id, l.group_id
         FROM whatsapp_group_daily_revisions r
         INNER JOIN whatsapp_group_daily l ON r.line_id = l.id
         WHERE l.report_id IN (${ph})
         ORDER BY r.changed_at ASC`,
        reportIds
      );
      revs.forEach((rv) => {
        if (!revisionsByReport[rv.report_id]) revisionsByReport[rv.report_id] = [];
        revisionsByReport[rv.report_id].push({
          report_id: String(rv.report_id),
          group_id: String(rv.group_id),
          at: rv.changed_at ? new Date(rv.changed_at).toISOString() : '',
          by: String(rv.changed_by),
          before: {
            currentMembers: Number(rv.current_members || 0),
            membersAdded: Number(rv.members_added || 0),
            membersLeft: Number(rv.members_left || 0),
            totalContactsSaved: Number(rv.total_contacts_saved || 0),
            newContactsSaved: Number(rv.new_contacts_saved || 0),
          },
        });
      });
    }

    const data = reports.map((r) => ({
      id: String(r.id),
      employeeId: String(r.employee_id),
      employeeName: empNameMap[String(r.employee_id)] || '',
      date: toYmd(r.report_date),
      remarks: r.remarks || '',
      submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : '',
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : '',
      lines: linesByReport[r.id] || [],
      revisions: revisionsByReport[r.id] || [],
    }));

    // Baseline: for every group in scope, latest line dated before `from`
    const baselineQuery = scope === 'all'
      ? `SELECT l.* FROM whatsapp_group_daily l
         INNER JOIN (
           SELECT group_id, MAX(report_date) AS max_date
           FROM whatsapp_group_daily
           WHERE report_date < ?
           GROUP BY group_id
         ) latest ON l.group_id = latest.group_id AND l.report_date = latest.max_date`
      : `SELECT l.* FROM whatsapp_group_daily l
         INNER JOIN (
           SELECT group_id, MAX(report_date) AS max_date
           FROM whatsapp_group_daily
           WHERE employee_id = ? AND report_date < ?
           GROUP BY group_id
         ) latest ON l.group_id = latest.group_id AND l.report_date = latest.max_date
         WHERE l.employee_id = ?`;
    const baselineParams = scope === 'all' ? [from] : [empId, from, empId];
    const [baselineRows] = await pool.query(baselineQuery, baselineParams);

    return res.status(200).json({
      success: true,
      data,
      baseline: baselineRows.map(formatLine),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 5. PUT /whatsapp/reports/:date
 */
async function upsertReport(req, res, next) {
  try {
    await ensureWhatsAppTables();
    const date = String(req.params.date || '').trim();
    if (!isValidYmd(date)) {
      return errResp(res, 400, 'Invalid report date. Use YYYY-MM-DD.');
    }

    const today = todayIstYmd();
    const minDate = addDaysYmd(today, -7);
    if (date > today) {
      return errResp(res, 400, 'Report date cannot be in the future.');
    }
    if (date < minDate) {
      return errResp(res, 400, 'Report date cannot be older than 7 days.');
    }

    const { remarks = '', lines } = req.body || {};
    const cleanRemarks = String(remarks || '').trim();
    if (cleanRemarks.length > 300) {
      return errResp(res, 400, 'Remarks must be at most 300 characters.');
    }

    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 100) {
      return errResp(res, 400, 'Report must contain between 1 and 100 group lines.');
    }

    const empId = String(req.staff.id);
    const seenGroups = new Set();

    // Load employee's groups to verify ownership & active status
    const [empGroups] = await pool.query(
      'SELECT * FROM whatsapp_groups WHERE employee_id = ?',
      [empId]
    );
    const groupMap = new Map(empGroups.map((g) => [String(g.id), g]));

    const validatedLines = [];
    for (const raw of lines) {
      const groupId = String(raw?.groupId || '').trim();
      if (!groupId) return errResp(res, 400, 'Each line must include groupId.');
      if (seenGroups.has(groupId)) {
        return errResp(res, 400, 'Each group may appear only once in a report.');
      }
      seenGroups.add(groupId);

      const grp = groupMap.get(groupId);
      if (!grp || grp.status !== 'active') {
        return errResp(res, 403, 'You can only report active groups assigned to you.');
      }

      const nums = {
        currentMembers: raw.currentMembers,
        membersAdded: raw.membersAdded,
        membersLeft: raw.membersLeft,
        totalContactsSaved: raw.totalContactsSaved,
        newContactsSaved: raw.newContactsSaved,
      };
      for (const [k, val] of Object.entries(nums)) {
        if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 10000000) {
          return errResp(res, 400, `${k} must be a whole number from 0 to 10,000,000.`);
        }
      }

      if (nums.newContactsSaved > nums.totalContactsSaved) {
        return errResp(res, 400, 'newContactsSaved cannot exceed totalContactsSaved.');
      }

      const [prevRows] = await pool.query(
        'SELECT current_members FROM whatsapp_group_daily WHERE group_id = ? AND report_date < ? ORDER BY report_date DESC LIMIT 1',
        [groupId, date]
      );
      const prevCurrent = prevRows.length > 0 ? Number(prevRows[0].current_members || 0) : 0;
      if (nums.membersLeft > prevCurrent + nums.membersAdded) {
        return errResp(res, 400, `membersLeft cannot exceed previous currentMembers (${prevCurrent}) plus membersAdded (${nums.membersAdded}).`);
      }

      validatedLines.push({ groupId, ...nums });
    }

    const now = new Date();
    const [existingReports] = await pool.query(
      'SELECT * FROM whatsapp_daily_reports WHERE employee_id = ? AND report_date = ? LIMIT 1',
      [empId, date]
    );

    let reportId;
    if (existingReports.length > 0) {
      reportId = existingReports[0].id;
      await pool.query(
        'UPDATE whatsapp_daily_reports SET remarks = ?, updated_at = ? WHERE id = ?',
        [cleanRemarks, now, reportId]
      );
    } else {
      reportId = genId('wdr_');
      await pool.query(
        `INSERT INTO whatsapp_daily_reports (id, employee_id, report_date, remarks, submitted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [reportId, empId, date, cleanRemarks, now, now]
      );
    }

    for (const line of validatedLines) {
      const [existingLine] = await pool.query(
        'SELECT * FROM whatsapp_group_daily WHERE group_id = ? AND report_date = ? LIMIT 1',
        [line.groupId, date]
      );
      if (existingLine.length > 0) {
        const old = existingLine[0];
        const numbersChanged =
          Number(old.current_members) !== line.currentMembers ||
          Number(old.members_added) !== line.membersAdded ||
          Number(old.members_left) !== line.membersLeft ||
          Number(old.total_contacts_saved) !== line.totalContactsSaved ||
          Number(old.new_contacts_saved) !== line.newContactsSaved;

        if (numbersChanged) {
          await pool.query(
            `INSERT INTO whatsapp_group_daily_revisions (
              id, line_id, current_members, members_added, members_left, total_contacts_saved, new_contacts_saved, changed_by, changed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              genId('wgdr_'),
              old.id,
              old.current_members,
              old.members_added,
              old.members_left,
              old.total_contacts_saved,
              old.new_contacts_saved,
              empId,
              now,
            ]
          );
        }
        await pool.query(
          `UPDATE whatsapp_group_daily
           SET report_id = ?, current_members = ?, members_added = ?, members_left = ?, total_contacts_saved = ?, new_contacts_saved = ?
           WHERE id = ?`,
          [
            reportId,
            line.currentMembers,
            line.membersAdded,
            line.membersLeft,
            line.totalContactsSaved,
            line.newContactsSaved,
            old.id,
          ]
        );
      } else {
        await pool.query(
          `INSERT INTO whatsapp_group_daily (
            id, report_id, group_id, employee_id, report_date,
            current_members, members_added, members_left, total_contacts_saved, new_contacts_saved
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            genId('wgd_'),
            reportId,
            line.groupId,
            empId,
            date,
            line.currentMembers,
            line.membersAdded,
            line.membersLeft,
            line.totalContactsSaved,
            line.newContactsSaved,
          ]
        );
      }
    }

    const [savedReportRows] = await pool.query('SELECT * FROM whatsapp_daily_reports WHERE id = ? LIMIT 1', [reportId]);
    const [savedLines] = await pool.query('SELECT * FROM whatsapp_group_daily WHERE report_id = ?', [reportId]);
    const [savedRevs] = await pool.query(
      `SELECT rv.*, l.report_id, l.group_id
       FROM whatsapp_group_daily_revisions rv
       INNER JOIN whatsapp_group_daily l ON rv.line_id = l.id
       WHERE l.report_id = ?
       ORDER BY rv.changed_at ASC`,
      [reportId]
    );
    const [empNameRows] = await pool.query('SELECT full_name FROM staff_users WHERE id = ? LIMIT 1', [empId]);
    const r = savedReportRows[0];

    return res.status(200).json({
      success: true,
      data: {
        id: String(r.id),
        employeeId: String(r.employee_id),
        employeeName: empNameRows[0]?.full_name || '',
        date: toYmd(r.report_date),
        remarks: r.remarks || '',
        submittedAt: r.submitted_at ? new Date(r.submitted_at).toISOString() : '',
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : '',
        lines: savedLines.map(formatLine),
        revisions: savedRevs.map((rv) => ({
          report_id: String(rv.report_id),
          group_id: String(rv.group_id),
          at: rv.changed_at ? new Date(rv.changed_at).toISOString() : '',
          by: String(rv.changed_by),
          before: {
            currentMembers: Number(rv.current_members || 0),
            membersAdded: Number(rv.members_added || 0),
            membersLeft: Number(rv.members_left || 0),
            totalContactsSaved: Number(rv.total_contacts_saved || 0),
            newContactsSaved: Number(rv.new_contacts_saved || 0),
          },
        })),
      },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getGroups,
  createGroup,
  updateGroup,
  getReports,
  upsertReport,
};
