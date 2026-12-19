const { pool } = require('../config/db');

let tableEnsured = false;

const VALID_TASKS = new Set([
  ...Array.from({ length: 37 }, (_, i) => `p${i + 1}`),
  ...Array.from({ length: 23 }, (_, i) => `s${i + 1}`),
]);

async function ensureChecklistTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`front_office_checklists\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`employee_id\` INT NOT NULL,
      \`employee_name\` VARCHAR(150) NOT NULL,
      \`checklist_date\` VARCHAR(10) NOT NULL,
      \`done_json\` LONGTEXT NOT NULL,
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY \`uq_foc_emp_date\` (\`employee_id\`, \`checklist_date\`),
      INDEX \`idx_foc_date\` (\`checklist_date\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableEnsured = true;
}

function parsePerms(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const p = JSON.parse(raw);
      return Array.isArray(p) ? p : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isValidYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ''))) return false;
  const [y, m, d] = String(str).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function todayIstYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function toIstIsoString(val) {
  const dt = val ? new Date(val) : new Date();
  if (Number.isNaN(dt.getTime())) return new Date().toISOString();
  const istMs = dt.getTime() + 19800000;
  return new Date(istMs).toISOString().slice(0, 19) + '+05:30';
}

function formatRow(r) {
  let done = [];
  try {
    const parsed = JSON.parse(r.done_json || '[]');
    if (Array.isArray(parsed)) done = parsed;
  } catch {
    done = [];
  }
  return {
    employeeId: String(r.employee_id),
    employeeName: r.employee_name || '',
    date: String(r.checklist_date).slice(0, 10),
    done,
    updatedAt: toIstIsoString(r.updated_at),
  };
}

/**
 * PUT /api/v1/front-office-checklist/:date
 */
async function saveChecklist(req, res, next) {
  try {
    await ensureChecklistTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = parsePerms(req.staff?.permissions);
    const isMD = ['MD', 'ADMIN', 'SUPER_ADMIN'].includes(roleUpper) || perms.includes('*');
    const canSave = isMD || perms.includes('frontoffice_checklist');
    if (!canSave) {
      return res.status(403).json({ success: false, message: 'You do not have access to the Front Office Checklist.' });
    }

    const urlDate = String(req.params.date || '').trim();
    if (!isValidYmd(urlDate)) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }

    const body = req.body || {};
    if (body.date !== undefined && String(body.date).trim() !== urlDate) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }
    if (!Array.isArray(body.done)) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }

    const canViewAll = isMD || perms.includes('frontoffice_checklist_view');
    const today = todayIstYmd();
    const yesterday = addDaysYmd(today, -1);
    if (urlDate > today) {
      return res.status(400).json({ success: false, message: 'Future dates are not allowed.' });
    }
    if (urlDate < yesterday && !canViewAll) {
      return res.status(400).json({ success: false, message: 'This date can no longer be changed.' });
    }

    const deduped = [];
    const seen = new Set();
    for (const rawKey of body.done) {
      const key = String(rawKey ?? '').trim();
      if (!VALID_TASKS.has(key)) {
        return res.status(400).json({ success: false, message: `Unknown task: ${key}.` });
      }
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(key);
      }
    }

    const [staffRows] = await pool.query(
      'SELECT full_name FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const empName = String(staffRows[0]?.full_name || req.staff?.fullName || req.staff?.name || 'Staff').trim();

    await pool.query(
      `INSERT INTO front_office_checklists (employee_id, employee_name, checklist_date, done_json)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         employee_name = VALUES(employee_name),
         done_json = VALUES(done_json),
         updated_at = CURRENT_TIMESTAMP`,
      [staffId, empName, urlDate, JSON.stringify(deduped)]
    );

    const [saved] = await pool.query(
      'SELECT * FROM front_office_checklists WHERE employee_id = ? AND checklist_date = ? LIMIT 1',
      [staffId, urlDate]
    );

    return res.status(200).json({
      success: true,
      data: formatRow(saved[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/front-office-checklist?scope=mine|all&from=YYYY-MM-DD&to=YYYY-MM-DD
 */
async function getChecklists(req, res, next) {
  try {
    await ensureChecklistTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const scope = String(req.query.scope || '').trim().toLowerCase();
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();

    if (!['mine', 'all'].includes(scope) || !isValidYmd(from) || !isValidYmd(to) || from > to) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }

    const dFrom = new Date(`${from}T00:00:00Z`);
    const dTo = new Date(`${to}T00:00:00Z`);
    const spanDays = Math.round((dTo - dFrom) / 86400000) + 1;
    if (spanDays > 92) {
      return res.status(400).json({ success: false, message: 'Invalid request.' });
    }

    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = parsePerms(req.staff?.permissions);
    const isMD = ['MD', 'ADMIN', 'SUPER_ADMIN'].includes(roleUpper) || perms.includes('*');

    if (scope === 'all') {
      if (!isMD && !perms.includes('frontoffice_checklist_view')) {
        return res.status(403).json({ success: false, message: 'You do not have access to the Front Office Checklist.' });
      }
    } else {
      if (!isMD && !perms.includes('frontoffice_checklist') && !perms.includes('frontoffice_checklist_view')) {
        return res.status(403).json({ success: false, message: 'You do not have access to the Front Office Checklist.' });
      }
    }

    const where = ['checklist_date BETWEEN ? AND ?'];
    const params = [from, to];
    if (scope === 'mine') {
      where.push('employee_id = ?');
      params.push(staffId);
    }

    const [rows] = await pool.query(
      `SELECT * FROM front_office_checklists
       WHERE ${where.join(' AND ')}
       ORDER BY checklist_date DESC, updated_at DESC`,
      params
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatRow),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  saveChecklist,
  getChecklists,
};
