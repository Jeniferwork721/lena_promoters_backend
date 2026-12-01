const { pool } = require('../config/db');

let tableEnsured = false;
async function ensureCandidatesTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`hr_candidates\` (
      \`id\` INT AUTO_INCREMENT PRIMARY KEY,
      \`candidate_code\` VARCHAR(40) NULL,
      \`name\` VARCHAR(150) NOT NULL,
      \`mobile_number\` VARCHAR(20) NOT NULL,
      \`alt_number\` VARCHAR(20) NULL,
      \`email\` VARCHAR(150) NULL,
      \`location\` VARCHAR(150) NULL,
      \`gender\` VARCHAR(30) NULL,
      \`walkin_branch\` VARCHAR(120) NULL,
      \`qualification\` VARCHAR(150) NULL,
      \`work_experience\` VARCHAR(150) NULL,
      \`department\` VARCHAR(120) NULL,
      \`resume_url\` TEXT NULL,
      \`resume_name\` VARCHAR(255) NULL,
      \`call_status\` VARCHAR(80) NOT NULL DEFAULT 'Connected',
      \`candidate_status\` VARCHAR(80) NOT NULL DEFAULT 'Scheduled for Walk-in',
      \`walkin_date\` DATE NULL,
      \`walkin_time\` VARCHAR(30) NULL,
      \`follow_up_date\` DATE NULL,
      \`follow_up_time\` VARCHAR(30) NULL,
      \`remarks\` TEXT NULL,
      \`source\` VARCHAR(80) NOT NULL DEFAULT 'Phone Call Log',
      \`call_log_id\` INT NULL,
      \`entered_by_id\` INT NOT NULL,
      \`entered_by_name\` VARCHAR(150) NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX \`idx_hrc_mobile\` (\`mobile_number\`),
      INDEX \`idx_hrc_status\` (\`candidate_status\`),
      INDEX \`idx_hrc_branch\` (\`walkin_branch\`),
      INDEX \`idx_hrc_dept\` (\`department\`),
      INDEX \`idx_hrc_created\` (\`created_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  try {
    const [cols] = await pool.query("SHOW COLUMNS FROM hr_candidates LIKE 'call_status'");
    if (cols.length === 0) {
      await pool.query("ALTER TABLE hr_candidates ADD COLUMN call_status VARCHAR(80) NOT NULL DEFAULT 'Connected' AFTER resume_name");
    }
  } catch (err) {
    console.warn('ensureCandidatesTable call_status check warning:', err.message);
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`hr_candidate_logs\` (
      \`id\` INT AUTO_INCREMENT PRIMARY KEY,
      \`candidate_id\` INT NOT NULL,
      \`action_type\` VARCHAR(40) NOT NULL DEFAULT 'ENTRY',
      \`call_status\` VARCHAR(80) NULL,
      \`candidate_status\` VARCHAR(80) NULL,
      \`walkin_date\` DATE NULL,
      \`walkin_time\` VARCHAR(30) NULL,
      \`follow_up_date\` DATE NULL,
      \`follow_up_time\` VARCHAR(30) NULL,
      \`remarks\` TEXT NULL,
      \`logged_by_id\` INT NULL,
      \`logged_by_name\` VARCHAR(150) NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_hrcl_cand\` (\`candidate_id\`),
      INDEX \`idx_hrcl_created\` (\`created_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  tableEnsured = true;
}

function parsePermissions(permissions) {
  if (Array.isArray(permissions)) return permissions;
  if (typeof permissions === 'string') {
    try { return JSON.parse(permissions || '[]'); } catch { return []; }
  }
  return [];
}

function isHRAuthorized(staff) {
  if (!staff) return false;
  const roleUpper = (staff.role || '').toUpperCase();
  const perms = parsePermissions(staff.permissions);
  return (
    ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR', 'HUMAN_RESOURCE', 'HR_MANAGER', 'GENERAL_MANAGER'].includes(roleUpper) ||
    perms.includes('*') ||
    perms.includes('leaves_manage') ||
    perms.includes('candidates_manage')
  );
}

function formatDateYmd(val) {
  if (!val) return null;
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return null;
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function formatCandidate(c) {
  if (!c) return null;
  return {
    id: c.id,
    candidateCode: c.candidate_code || `CAND-${c.id}`,
    name: c.name,
    mobileNumber: c.mobile_number,
    altNumber: c.alt_number || '',
    email: c.email || '',
    location: c.location || '',
    gender: c.gender || '',
    walkinBranch: c.walkin_branch || '',
    qualification: c.qualification || '',
    workExperience: c.work_experience || '',
    department: c.department || '',
    resumeUrl: c.resume_url || '',
    resumeName: c.resume_name || '',
    callStatus: c.call_status || 'Connected',
    candidateStatus: c.candidate_status || 'Scheduled for Walk-in',
    walkinDate: formatDateYmd(c.walkin_date),
    walkinTime: c.walkin_time || '',
    followUpDate: formatDateYmd(c.follow_up_date),
    followUpTime: c.follow_up_time || '',
    remarks: c.remarks || '',
    source: c.source || 'Phone Call Log',
    callLogId: c.call_log_id || null,
    enteredById: c.entered_by_id,
    enteredByName: c.entered_by_name || 'HR',
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

/**
 * 1. POST /hr-candidates
 * Create a new HR candidate entry (separate from staff work_reports)
 */
async function createCandidate(req, res, next) {
  try {
    await ensureCandidatesTable();
    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }
    if (!isHRAuthorized(req.staff)) {
      return res.status(403).json({ success: false, message: 'Access denied: Only HR / Management can manage candidate entries.' });
    }

    const {
      name,
      mobileNumber,
      altNumber,
      email,
      location,
      gender,
      walkinBranch,
      qualification,
      workExperience,
      department,
      resumeUrl,
      resumeName,
      callStatus,
      candidateStatus,
      walkinDate,
      walkinTime,
      followUpDate,
      followUpTime,
      remarks,
      source,
      callLogId,
      alsoLogIds,
    } = req.body || {};

    const cleanName = (name || '').trim();
    const cleanPhone = String(mobileNumber || '').replace(/\D/g, '').slice(-10);
    const cleanAlt = altNumber ? String(altNumber).replace(/\D/g, '').slice(-10) : '';

    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Candidate name is required.' });
    }
    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Valid 10-digit mobile number is required.' });
    }

    const [staffRows] = await pool.query('SELECT full_name FROM staff_users WHERE id = ? LIMIT 1', [callerId]);
    const enteredByName = staffRows[0]?.full_name || req.staff?.fullName || req.staff?.name || 'HR';

    const now = new Date();
    const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;

    const [insertRes] = await pool.query(
      `INSERT INTO hr_candidates (
        name, mobile_number, alt_number, email, location, gender,
        walkin_branch, qualification, work_experience, department,
        resume_url, resume_name, call_status, candidate_status,
        walkin_date, walkin_time, follow_up_date, follow_up_time,
        remarks, source, call_log_id, entered_by_id, entered_by_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cleanName,
        cleanPhone,
        cleanAlt || null,
        (email || '').trim() || null,
        (location || '').trim() || null,
        (gender || '').trim() || null,
        (walkinBranch || '').trim() || null,
        (qualification || '').trim() || null,
        (workExperience || '').trim() || null,
        (department || '').trim() || null,
        (resumeUrl || '').trim() || null,
        (resumeName || '').trim() || null,
        (callStatus || 'Connected').trim(),
        (candidateStatus || 'Scheduled for Walk-in').trim(),
        formatDateYmd(walkinDate),
        (walkinTime || '').trim() || null,
        formatDateYmd(followUpDate),
        (followUpTime || '').trim() || null,
        (remarks || '').trim() || null,
        (source || (callLogId ? 'Phone Call Log' : 'Direct Entry')).trim(),
        callLogId || null,
        callerId,
        enteredByName,
      ]
    );

    const newId = insertRes.insertId;
    const candidateCode = `CAND-${ym}-${String(newId).padStart(3, '0')}`;
    await pool.query('UPDATE hr_candidates SET candidate_code = ? WHERE id = ?', [candidateCode, newId]);

    // Record initial journey log
    await pool.query(
      `INSERT INTO hr_candidate_logs (
        candidate_id, action_type, call_status, candidate_status,
        walkin_date, walkin_time, follow_up_date, follow_up_time,
        remarks, logged_by_id, logged_by_name
      ) VALUES (?, 'ENTRY', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId,
        (callStatus || 'Connected').trim(),
        (candidateStatus || 'Scheduled for Walk-in').trim(),
        formatDateYmd(walkinDate),
        (walkinTime || '').trim() || null,
        formatDateYmd(followUpDate),
        (followUpTime || '').trim() || null,
        (remarks || '').trim() || null,
        callerId,
        enteredByName,
      ]
    );

    // If created from phone call log(s), mark them as logged in staff_call_logs without touching work_reports
    const logIds = [
      ...(callLogId ? [callLogId] : []),
      ...(Array.isArray(alsoLogIds) ? alsoLogIds : []),
    ]
      .map((x) => Number(x))
      .filter((x) => Number.isFinite(x) && x > 0);

    if (logIds.length > 0) {
      try {
        const placeholders = logIds.map(() => '?').join(',');
        await pool.query(
          `UPDATE staff_call_logs SET is_added_to_entry = 1, crm_report_id = COALESCE(crm_report_id, ?) WHERE id IN (${placeholders})`,
          [candidateCode, ...logIds]
        );
      } catch (_) {}
    }

    const [rows] = await pool.query('SELECT * FROM hr_candidates WHERE id = ?', [newId]);

    return res.status(201).json({
      success: true,
      message: 'Candidate entry saved successfully.',
      data: formatCandidate(rows[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 2. GET /hr-candidates
 */
async function getCandidates(req, res, next) {
  try {
    await ensureCandidatesTable();
    if (!isHRAuthorized(req.staff)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }

    const { status, department, walkinBranch, gender, q, date, month, phone } = req.query;
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '100', 10)));
    const offset = (page - 1) * limit;

    const where = ['1=1'];
    const params = [];

    if (phone && String(phone).replace(/\D/g, '').length >= 10) {
      const clean10 = String(phone).replace(/\D/g, '').slice(-10);
      where.push('(RIGHT(mobile_number, 10) = ? OR RIGHT(alt_number, 10) = ?)');
      params.push(clean10, clean10);
    }

    if (status && status !== 'ALL') {
      where.push('candidate_status = ?');
      params.push(status);
    }
    if (department && department !== 'ALL') {
      where.push('department = ?');
      params.push(department);
    }
    if (walkinBranch && walkinBranch !== 'ALL') {
      where.push('walkin_branch = ?');
      params.push(walkinBranch);
    }
    if (gender && gender !== 'ALL') {
      where.push('gender = ?');
      params.push(gender);
    }
    if (date) {
      where.push('DATE(created_at) = ?');
      params.push(formatDateYmd(date));
    } else if (month && month !== 'ALL') {
      where.push("DATE_FORMAT(created_at, '%Y-%m') = ?");
      params.push(month);
    }
    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      where.push('(name LIKE ? OR mobile_number LIKE ? OR alt_number LIKE ? OR email LIKE ? OR location LIKE ? OR department LIKE ? OR candidate_code LIKE ?)');
      params.push(term, term, term, term, term, term, term);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;
    const [countRows] = await pool.query(`SELECT COUNT(*) as total FROM hr_candidates ${whereSql}`, params);
    const total = countRows[0]?.total || 0;

    const [rows] = await pool.query(
      `SELECT * FROM hr_candidates ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatCandidate),
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 3. PATCH /hr-candidates/:id
 */
async function updateCandidate(req, res, next) {
  try {
    await ensureCandidatesTable();
    if (!isHRAuthorized(req.staff)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }

    const id = req.params.id;
    const [existing] = await pool.query('SELECT * FROM hr_candidates WHERE id = ?', [id]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Candidate record not found.' });
    }

    const cur = existing[0];
    const b = req.body || {};

    await pool.query(
      `UPDATE hr_candidates SET
        name = ?,
        mobile_number = ?,
        alt_number = ?,
        email = ?,
        location = ?,
        gender = ?,
        walkin_branch = ?,
        qualification = ?,
        work_experience = ?,
        department = ?,
        resume_url = ?,
        resume_name = ?,
        call_status = ?,
        candidate_status = ?,
        walkin_date = ?,
        walkin_time = ?,
        follow_up_date = ?,
        follow_up_time = ?,
        remarks = ?
      WHERE id = ?`,
      [
        b.name !== undefined ? String(b.name).trim() : cur.name,
        b.mobileNumber !== undefined ? String(b.mobileNumber).replace(/\D/g, '').slice(-10) : cur.mobile_number,
        b.altNumber !== undefined ? (String(b.altNumber).replace(/\D/g, '').slice(-10) || null) : cur.alt_number,
        b.email !== undefined ? (String(b.email).trim() || null) : cur.email,
        b.location !== undefined ? (String(b.location).trim() || null) : cur.location,
        b.gender !== undefined ? (String(b.gender).trim() || null) : cur.gender,
        b.walkinBranch !== undefined ? (String(b.walkinBranch).trim() || null) : cur.walkin_branch,
        b.qualification !== undefined ? (String(b.qualification).trim() || null) : cur.qualification,
        b.workExperience !== undefined ? (String(b.workExperience).trim() || null) : cur.work_experience,
        b.department !== undefined ? (String(b.department).trim() || null) : cur.department,
        b.resumeUrl !== undefined ? (String(b.resumeUrl).trim() || null) : cur.resume_url,
        b.resumeName !== undefined ? (String(b.resumeName).trim() || null) : cur.resume_name,
        b.callStatus !== undefined ? String(b.callStatus).trim() : (cur.call_status || 'Connected'),
        b.candidateStatus !== undefined ? String(b.candidateStatus).trim() : cur.candidate_status,
        b.walkinDate !== undefined ? formatDateYmd(b.walkinDate) : cur.walkin_date,
        b.walkinTime !== undefined ? (String(b.walkinTime).trim() || null) : cur.walkin_time,
        b.followUpDate !== undefined ? formatDateYmd(b.followUpDate) : cur.follow_up_date,
        b.followUpTime !== undefined ? (String(b.followUpTime).trim() || null) : cur.follow_up_time,
        b.remarks !== undefined ? (String(b.remarks).trim() || null) : cur.remarks,
        id,
      ]
    );

    const [updated] = await pool.query('SELECT * FROM hr_candidates WHERE id = ?', [id]);
    const u = updated[0];

    // Log update into hr_candidate_logs
    try {
      const [staffRows] = await pool.query('SELECT full_name FROM staff_users WHERE id = ? LIMIT 1', [req.staff?.id]);
      const actorName = staffRows[0]?.full_name || req.staff?.fullName || req.staff?.name || 'HR';
      const actionType = (b.actionType || 'UPDATE').toUpperCase();
      await pool.query(
        `INSERT INTO hr_candidate_logs (
          candidate_id, action_type, call_status, candidate_status,
          walkin_date, walkin_time, follow_up_date, follow_up_time,
          remarks, logged_by_id, logged_by_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          actionType,
          u.call_status || 'Connected',
          u.candidate_status,
          u.walkin_date,
          u.walkin_time,
          u.follow_up_date,
          u.follow_up_time,
          b.actionNotes !== undefined ? (String(b.actionNotes).trim() || null) : u.remarks,
          req.staff?.id || null,
          actorName,
        ]
      );
    } catch (logErr) {
      console.warn('hr_candidate_logs insert warning:', logErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Candidate updated successfully.',
      data: formatCandidate(u),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4. DELETE /hr-candidates/:id
 */
async function deleteCandidate(req, res, next) {
  try {
    await ensureCandidatesTable();
    if (!isHRAuthorized(req.staff)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    const id = req.params.id;
    const [result] = await pool.query('DELETE FROM hr_candidates WHERE id = ?', [id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'Candidate record not found.' });
    }
    return res.status(200).json({ success: true, message: 'Candidate deleted.' });
  } catch (err) {
    next(err);
  }
}

/**
 * 5. GET /hr-candidates/:id/history
 * Returns candidate details and full chronological timeline from entry to joining/rejection.
 */
async function getCandidateHistory(req, res, next) {
  try {
    await ensureCandidatesTable();
    if (!isHRAuthorized(req.staff)) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }
    const id = req.params.id;
    const [candRows] = await pool.query('SELECT * FROM hr_candidates WHERE id = ? LIMIT 1', [id]);
    if (candRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Candidate record not found.' });
    }
    const cand = candRows[0];
    const [logs] = await pool.query(
      'SELECT * FROM hr_candidate_logs WHERE candidate_id = ? ORDER BY id ASC',
      [id]
    );

    const history = logs.length > 0
      ? logs.map((l) => ({
          id: l.id,
          actionType: l.action_type,
          callStatus: l.call_status || 'Connected',
          candidateStatus: l.candidate_status || '',
          walkinDate: formatDateYmd(l.walkin_date),
          walkinTime: l.walkin_time || '',
          followUpDate: formatDateYmd(l.follow_up_date),
          followUpTime: l.follow_up_time || '',
          remarks: l.remarks || '',
          loggedByName: l.logged_by_name || 'HR',
          createdAt: l.created_at,
        }))
      : [
          {
            id: 0,
            actionType: 'ENTRY',
            callStatus: cand.call_status || 'Connected',
            candidateStatus: cand.candidate_status || '',
            walkinDate: formatDateYmd(cand.walkin_date),
            walkinTime: cand.walkin_time || '',
            followUpDate: formatDateYmd(cand.follow_up_date),
            followUpTime: cand.follow_up_time || '',
            remarks: cand.remarks || '',
            loggedByName: cand.entered_by_name || 'HR',
            createdAt: cand.created_at,
          },
        ];

    return res.status(200).json({
      success: true,
      candidate: formatCandidate(cand),
      history,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createCandidate,
  getCandidates,
  updateCandidate,
  deleteCandidate,
  getCandidateHistory,
};
