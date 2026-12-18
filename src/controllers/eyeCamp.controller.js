const { pool } = require('../config/db');

let tableEnsured = false;

async function ensureEyeCampTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`eye_camp_entries\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`token_number\` INT NOT NULL,
      \`name\` VARCHAR(150) NOT NULL,
      \`phone\` VARCHAR(20) NOT NULL,
      \`age\` INT NOT NULL,
      \`occupation\` VARCHAR(150) NULL,
      \`door_no\` VARCHAR(50) NULL,
      \`street\` VARCHAR(200) NULL,
      \`area\` VARCHAR(200) NULL,
      \`city\` VARCHAR(150) NULL,
      \`pincode\` VARCHAR(10) NULL,
      \`created_by_id\` INT NULL,
      \`created_by_name\` VARCHAR(150) NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY \`ux_eye_camp_token\` (\`token_number\`),
      KEY \`ix_eye_camp_created_at\` (\`created_at\`),
      KEY \`ix_eye_camp_phone\` (\`phone\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableEnsured = true;
}

function parsePerms(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function canAccessEyeCamp(staff) {
  if (!staff) return false;
  const roleUpper = String(staff.role || '').toUpperCase();
  const perms = parsePerms(staff.permissions);
  const empId = String(staff.employeeId || staff.employee_id || '').toUpperCase();
  if (['ADMIN', 'SUPER_ADMIN', 'MD', 'HR', 'GENERAL_MANAGER'].includes(roleUpper)) return true;
  if (perms.includes('*') || perms.includes('eye_camp') || perms.includes('eye_camp_manage')) return true;
  if (empId === 'LP-EMP-173') return true;
  return false;
}

function mapRow(r) {
  return {
    id: r.id,
    tokenNumber: Number(r.token_number),
    name: r.name,
    phone: r.phone,
    age: Number(r.age),
    occupation: r.occupation || '',
    doorNo: r.door_no || '',
    street: r.street || '',
    area: r.area || '',
    city: r.city || '',
    pincode: r.pincode || '',
    createdById: r.created_by_id || null,
    createdByName: r.created_by_name || '',
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
  };
}

function buildFilterSql({ q, from, to }) {
  const where = [];
  const params = [];
  if (q && String(q).trim()) {
    const like = `%${String(q).trim()}%`;
    where.push(
      '(CAST(token_number AS CHAR) LIKE ? OR name LIKE ? OR phone LIKE ? OR occupation LIKE ? OR door_no LIKE ? OR street LIKE ? OR area LIKE ? OR city LIKE ? OR pincode LIKE ?)'
    );
    params.push(like, like, like, like, like, like, like, like, like);
  }
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(String(from).trim())) {
    where.push('DATE(CONVERT_TZ(created_at, "+00:00", "+05:30")) >= ?');
    params.push(String(from).trim());
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(to).trim())) {
    where.push('DATE(CONVERT_TZ(created_at, "+00:00", "+05:30")) <= ?');
    params.push(String(to).trim());
  }
  return {
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

async function listEyeCampEntries(req, res, next) {
  try {
    if (!canAccessEyeCamp(req.staff)) {
      return res.status(403).json({ success: false, message: 'You do not have access to Eye Camp.' });
    }
    await ensureEyeCampTable();

    const { q, from, to, page = '1', limit = '500' } = req.query;
    const { whereSql, params } = buildFilterSql({ q, from, to });
    const lim = Math.min(1000, Math.max(1, parseInt(String(limit), 10) || 500));
    const pg = Math.max(1, parseInt(String(page), 10) || 1);
    const offset = (pg - 1) * lim;

    const [rows] = await pool.query(
      `SELECT id, token_number, name, phone, age, occupation, door_no, street, area, city, pincode,
              created_by_id, created_by_name, created_at
       FROM eye_camp_entries
       ${whereSql}
       ORDER BY token_number DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, lim, offset]
    );

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN DATE(CONVERT_TZ(created_at, "+00:00", "+05:30")) = DATE(CONVERT_TZ(NOW(), "+00:00", "+05:30")) THEN 1 ELSE 0 END) AS todayCount
       FROM eye_camp_entries
       ${whereSql}`,
      params
    );

    return res.status(200).json({
      success: true,
      data: rows.map(mapRow),
      total: Number(countRow?.total || 0),
      todayCount: Number(countRow?.todayCount || 0),
      page: pg,
      limit: lim,
    });
  } catch (err) {
    next(err);
  }
}

async function createEyeCampEntry(req, res, next) {
  try {
    if (!canAccessEyeCamp(req.staff)) {
      return res.status(403).json({ success: false, message: 'You do not have access to Eye Camp.' });
    }
    await ensureEyeCampTable();

    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 150);
    const phone = String(b.phone || '').replace(/\D/g, '').slice(0, 10);
    const age = parseInt(b.age, 10);
    const occupation = String(b.occupation || '').trim().slice(0, 150) || null;
    const doorNo = String(b.doorNo || '').trim().slice(0, 50) || null;
    const street = String(b.street || '').trim().slice(0, 200) || null;
    const area = String(b.area || '').trim().slice(0, 200) || null;
    const city = String(b.city || '').trim().slice(0, 150) || null;
    const pincode = String(b.pincode || '').replace(/\D/g, '').slice(0, 6) || null;

    if (!name) {
      return res.status(400).json({ success: false, message: 'Enter the name.' });
    }
    if (!/^\d{10}$/.test(phone)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 10-digit phone number.' });
    }
    if (!age || age < 1 || age > 120) {
      return res.status(400).json({ success: false, message: 'Enter a valid age (1-120).' });
    }
    if (pincode && pincode.length !== 6) {
      return res.status(400).json({ success: false, message: 'Pincode must be 6 digits.' });
    }

    const createdById = req.staff?.id || null;
    const createdByName = String(req.staff?.fullName || req.staff?.name || '').trim().slice(0, 150) || null;

    const conn = await pool.getConnection();
    let insertedId;
    let tokenNumber;
    try {
      await conn.beginTransaction();
      const [[maxRow]] = await conn.query(
        'SELECT COALESCE(MAX(token_number), 0) + 1 AS nextToken FROM eye_camp_entries FOR UPDATE'
      );
      tokenNumber = Number(maxRow?.nextToken || 1);

      const [ins] = await conn.query(
        `INSERT INTO eye_camp_entries
          (token_number, name, phone, age, occupation, door_no, street, area, city, pincode, created_by_id, created_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [tokenNumber, name, phone, age, occupation, doorNo, street, area, city, pincode, createdById, createdByName]
      );
      insertedId = ins.insertId;
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [[created]] = await pool.query(
      `SELECT id, token_number, name, phone, age, occupation, door_no, street, area, city, pincode,
              created_by_id, created_by_name, created_at
       FROM eye_camp_entries WHERE id = ? LIMIT 1`,
      [insertedId]
    );

    return res.status(201).json({
      success: true,
      message: `Eye camp entry saved. Token #${tokenNumber}`,
      data: mapRow(created),
    });
  } catch (err) {
    next(err);
  }
}

async function deleteEyeCampEntry(req, res, next) {
  try {
    if (!canAccessEyeCamp(req.staff)) {
      return res.status(403).json({ success: false, message: 'You do not have access to Eye Camp.' });
    }
    await ensureEyeCampTable();

    const id = parseInt(req.params.id, 10);
    if (!id) {
      return res.status(400).json({ success: false, message: 'Invalid entry id.' });
    }
    const [del] = await pool.query('DELETE FROM eye_camp_entries WHERE id = ?', [id]);
    if (!del.affectedRows) {
      return res.status(404).json({ success: false, message: 'Eye camp entry not found.' });
    }
    return res.status(200).json({ success: true, message: 'Entry deleted.' });
  } catch (err) {
    next(err);
  }
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

async function exportEyeCampCsv(req, res, next) {
  try {
    if (!canAccessEyeCamp(req.staff)) {
      return res.status(403).json({ success: false, message: 'You do not have access to Eye Camp.' });
    }
    await ensureEyeCampTable();

    const { q, from, to } = req.query;
    const { whereSql, params } = buildFilterSql({ q, from, to });
    const [rows] = await pool.query(
      `SELECT id, token_number, name, phone, age, occupation, door_no, street, area, city, pincode,
              created_by_name, created_at
       FROM eye_camp_entries
       ${whereSql}
       ORDER BY token_number ASC, id ASC`,
      params
    );

    const header = [
      'Token No', 'Name', 'Phone', 'Age', 'Occupation',
      'Door No', 'Street', 'Area / Village', 'City / Town', 'Pincode',
      'Entered By', 'Entered On',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const r of rows) {
      const enteredOn = r.created_at
        ? new Date(r.created_at).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata' })
        : '';
      lines.push([
        r.token_number,
        r.name,
        r.phone,
        r.age,
        r.occupation || '',
        r.door_no || '',
        r.street || '',
        r.area || '',
        r.city || '',
        r.pincode || '',
        r.created_by_name || '',
        enteredOn,
      ].map(csvCell).join(','));
    }

    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Lena_Eye_Camp_Customers_${todayStr}.csv"`);
    return res.status(200).send('\uFEFF' + lines.join('\r\n'));
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listEyeCampEntries,
  createEyeCampEntry,
  deleteEyeCampEntry,
  exportEyeCampCsv,
};
