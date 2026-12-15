const { pool } = require('../config/db');
const { getManagedTeamIds } = require('../utils/teamScope');

let tableEnsured = false;

async function ensureEmployeeLeadsTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`employee_leads\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`staff_id\` INT NOT NULL,
      \`employee_id\` VARCHAR(64) NULL,
      \`staff_name\` VARCHAR(150) NOT NULL,
      \`branch_location\` VARCHAR(120) NULL,
      \`department\` VARCHAR(120) NULL,
      \`client_name\` VARCHAR(150) NOT NULL,
      \`phone_number\` VARCHAR(25) NOT NULL,
      \`default_location\` VARCHAR(255) NULL,
      \`default_lat\` DECIMAL(10, 7) NULL,
      \`default_lng\` DECIMAL(10, 7) NULL,
      \`captured_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`client_location\` VARCHAR(255) NULL,
      \`remarks\` TEXT NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_emp_lead_staff\` (\`staff_id\`),
      INDEX \`idx_emp_lead_captured\` (\`captured_at\`),
      INDEX \`idx_emp_lead_phone\` (\`phone_number\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableEnsured = true;
}

function parsePerms(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw || '[]'); } catch (_) { return []; }
  }
  return [];
}

function formatRow(r) {
  return {
    id: r.id,
    staffId: r.staff_id,
    employeeId: r.employee_id || '',
    staffName: r.staff_name || '',
    branch: r.branch_location || '',
    department: r.department || '',
    clientName: r.client_name || '',
    phoneNumber: r.phone_number || '',
    defaultLocation: r.default_location || '',
    defaultLat: r.default_lat != null ? Number(r.default_lat) : null,
    defaultLng: r.default_lng != null ? Number(r.default_lng) : null,
    capturedAt: r.captured_at ? new Date(r.captured_at).toISOString() : null,
    clientLocation: r.client_location || '',
    remarks: r.remarks || '',
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

/**
 * POST /api/v1/employee-leads
 * Any authenticated staff member can submit a lead source entry.
 */
async function createEmployeeLead(req, res, next) {
  try {
    await ensureEmployeeLeadsTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const {
      clientName,
      phoneNumber,
      defaultLocation,
      defaultLat,
      defaultLng,
      capturedAt,
      clientLocation,
      remarks,
    } = req.body || {};

    const cleanName = String(clientName || '').trim();
    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Client name is required.' });
    }

    const digits = String(phoneNumber || '').replace(/\D/g, '');
    const cleanPhone = digits.length > 10 ? digits.slice(-10) : digits;
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 10-digit phone number.' });
    }

    const [staffRows] = await pool.query(
      'SELECT id, employee_id, full_name, branch_location, department FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const staff = staffRows[0] || {};
    const empCode = staff.employee_id || req.staff?.employeeId || '';
    const staffName = staff.full_name || req.staff?.fullName || req.staff?.name || 'Staff';
    const branch = staff.branch_location || req.staff?.branch || '';
    const dept = staff.department || req.staff?.department || '';

    const latVal = defaultLat != null && Number.isFinite(Number(defaultLat)) ? Number(defaultLat) : null;
    const lngVal = defaultLng != null && Number.isFinite(Number(defaultLng)) ? Number(defaultLng) : null;
    const capDate = capturedAt && !Number.isNaN(new Date(capturedAt).getTime())
      ? new Date(capturedAt)
      : new Date();

    const [ins] = await pool.query(
      `INSERT INTO employee_leads
        (staff_id, employee_id, staff_name, branch_location, department,
         client_name, phone_number, default_location, default_lat, default_lng,
         captured_at, client_location, remarks)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        staffId,
        empCode,
        staffName,
        branch,
        dept,
        cleanName.slice(0, 150),
        cleanPhone,
        String(defaultLocation || '').trim().slice(0, 255) || null,
        latVal,
        lngVal,
        capDate,
        String(clientLocation || '').trim().slice(0, 255) || null,
        String(remarks || '').trim() || null,
      ]
    );

    const [rows] = await pool.query('SELECT * FROM employee_leads WHERE id = ? LIMIT 1', [ins.insertId]);
    return res.status(201).json({
      success: true,
      message: 'Lead submitted successfully.',
      data: formatRow(rows[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/employee-leads
 * Management (MD/HR/GM/Sales Head) sees all; Team Lead sees team + own; Employee sees own.
 */
async function getEmployeeLeads(req, res, next) {
  try {
    await ensureEmployeeLeadsTable();
    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = parsePerms(req.staff?.permissions);
    const isAllViewer =
      callerId === 'admin-api' ||
      ['MD', 'ADMIN', 'SUPER_ADMIN', 'HR', 'GENERAL_MANAGER', 'SALES_HEAD'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('reports_all') ||
      perms.includes('reports_employee');

    const { staffId, branch, from, to, q, mineOnly, limit = '200' } = req.query;
    const where = [];
    const params = [];

    if (mineOnly === 'true' || !isAllViewer) {
      if (mineOnly !== 'true' && !isAllViewer) {
        const managedTeamIds = await getManagedTeamIds(callerId);
        const isLead = ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || perms.includes('reports_own_team') || managedTeamIds.length > 0;
        if (isLead && managedTeamIds.length > 0) {
          const ph = managedTeamIds.map(() => '?').join(', ');
          where.push(`(el.staff_id = ? OR s.team_id IN (${ph}))`);
          params.push(callerId, ...managedTeamIds);
        } else {
          where.push('el.staff_id = ?');
          params.push(callerId);
        }
      } else {
        where.push('el.staff_id = ?');
        params.push(callerId);
      }
    }

    if (staffId && staffId !== 'ALL') {
      where.push('el.staff_id = ?');
      params.push(staffId);
    }
    if (branch && branch !== 'ALL') {
      where.push('el.branch_location = ?');
      params.push(branch);
    }
    if (from && /^\d{4}-\d{2}-\d{2}$/.test(String(from))) {
      where.push('DATE(el.captured_at) >= ?');
      params.push(String(from));
    }
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(to))) {
      where.push('DATE(el.captured_at) <= ?');
      params.push(String(to));
    }
    if (q && String(q).trim()) {
      const like = `%${String(q).trim()}%`;
      where.push('(el.client_name LIKE ? OR el.phone_number LIKE ? OR el.client_location LIKE ? OR el.staff_name LIKE ? OR el.remarks LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const maxRows = Math.min(500, Math.max(1, parseInt(String(limit), 10) || 200));

    const [rows] = await pool.query(
      `SELECT el.*
       FROM employee_leads el
       LEFT JOIN staff_users s ON el.staff_id = s.id
       ${whereSql}
       ORDER BY el.captured_at DESC, el.id DESC
       LIMIT ?`,
      [...params, maxRows]
    );

    const formatted = rows.map(formatRow);
    const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const todayCount = formatted.filter((r) => (r.capturedAt || '').slice(0, 10) === todayIst).length;

    return res.status(200).json({
      success: true,
      data: formatted,
      total: formatted.length,
      summary: { total: formatted.length, today: todayCount },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createEmployeeLead,
  getEmployeeLeads,
};
