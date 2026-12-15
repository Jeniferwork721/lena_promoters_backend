const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const { getManagedTeamIds } = require('../utils/teamScope');

const ATTENDANCE_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'attendance');

/**
 * Deletes check-in / check-out image files older than 2 days to save server disk space,
 * while preserving all attendance records, timestamps, addresses, and GPS coordinates.
 */
async function cleanupOldAttendancePhotos() {
  try {
    await ensureAttendanceTable();
    const [rows] = await pool.query(
      `SELECT id, check_in_photo_url, check_out_photo_url
       FROM staff_attendance
       WHERE attendance_date < DATE_SUB(CURDATE(), INTERVAL 2 DAY)
         AND (
           (check_in_photo_url IS NOT NULL AND check_in_photo_url != '')
           OR (check_out_photo_url IS NOT NULL AND check_out_photo_url != '')
         )`
    );
    if (rows.length === 0) return { cleanedRecords: 0, deletedFiles: 0 };

    let deletedFiles = 0;
    const ids = [];
    for (const r of rows) {
      ids.push(r.id);
      for (const url of [r.check_in_photo_url, r.check_out_photo_url]) {
        if (!url) continue;
        const fname = String(url).split('/').pop()?.split('?')[0];
        if (!fname) continue;
        const fullPath = path.join(ATTENDANCE_UPLOAD_DIR, path.basename(fname));
        try {
          if (fs.existsSync(fullPath)) {
            fs.unlinkSync(fullPath);
            deletedFiles++;
          }
        } catch (_) {}
      }
    }

    if (ids.length > 0) {
      const ph = ids.map(() => '?').join(', ');
      await pool.query(
        `UPDATE staff_attendance SET check_in_photo_url = NULL, check_out_photo_url = NULL WHERE id IN (${ph})`,
        ids
      );
    }
    if (deletedFiles > 0) {
      console.log(`🧹 [Attendance Cleanup] Removed ${deletedFiles} photo(s) older than 2 days across ${ids.length} record(s).`);
    }
    return { cleanedRecords: ids.length, deletedFiles };
  } catch (err) {
    console.warn('Attendance photo cleanup warning:', err.message);
    return { cleanedRecords: 0, deletedFiles: 0 };
  }
}

// Schedule automatic 2-day photo cleanup (15s after boot, then every 6 hours)
setTimeout(() => { cleanupOldAttendancePhotos(); }, 15000).unref();
setInterval(() => { cleanupOldAttendancePhotos(); }, 6 * 60 * 60 * 1000).unref();

let tableEnsured = false;

async function ensureAttendanceTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS staff_attendance (
      id INT AUTO_INCREMENT PRIMARY KEY,
      staff_id INT NOT NULL,
      employee_id VARCHAR(64) NULL,
      staff_name VARCHAR(150) NOT NULL,
      branch_location VARCHAR(120) NULL,
      attendance_date DATE NOT NULL,
      check_in_at DATETIME NULL,
      check_in_photo_url TEXT NULL,
      check_in_lat DECIMAL(10, 7) NULL,
      check_in_lng DECIMAL(10, 7) NULL,
      check_in_address VARCHAR(255) NULL,
      check_out_at DATETIME NULL,
      check_out_photo_url TEXT NULL,
      check_out_lat DECIMAL(10, 7) NULL,
      check_out_lng DECIMAL(10, 7) NULL,
      check_out_address VARCHAR(255) NULL,
      lunch_out_at DATETIME NULL,
      lunch_out_lat DECIMAL(10, 7) NULL,
      lunch_out_lng DECIMAL(10, 7) NULL,
      lunch_out_address VARCHAR(255) NULL,
      lunch_in_at DATETIME NULL,
      lunch_in_lat DECIMAL(10, 7) NULL,
      lunch_in_lng DECIMAL(10, 7) NULL,
      lunch_in_address VARCHAR(255) NULL,
      working_minutes INT NULL,
      notes VARCHAR(300) NULL,
      status ENUM('PRESENT', 'CHECKED_OUT') NOT NULL DEFAULT 'PRESENT',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_staff_att_date (staff_id, attendance_date),
      INDEX idx_att_date (attendance_date),
      INDEX idx_att_branch (branch_location)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  const lunchCols = [
    ['lunch_out_at', 'DATETIME NULL AFTER check_out_address'],
    ['lunch_out_lat', 'DECIMAL(10, 7) NULL AFTER lunch_out_at'],
    ['lunch_out_lng', 'DECIMAL(10, 7) NULL AFTER lunch_out_lat'],
    ['lunch_out_address', 'VARCHAR(255) NULL AFTER lunch_out_lng'],
    ['lunch_in_at', 'DATETIME NULL AFTER lunch_out_address'],
    ['lunch_in_lat', 'DECIMAL(10, 7) NULL AFTER lunch_in_at'],
    ['lunch_in_lng', 'DECIMAL(10, 7) NULL AFTER lunch_in_lat'],
    ['lunch_in_address', 'VARCHAR(255) NULL AFTER lunch_in_lng'],
  ];
  for (const [col, def] of lunchCols) {
    try {
      const [cols] = await pool.query(`SHOW COLUMNS FROM staff_attendance LIKE ?`, [col]);
      if (cols.length === 0) {
        await pool.query(`ALTER TABLE staff_attendance ADD COLUMN \`${col}\` ${def}`);
      }
    } catch (_) {}
  }
  tableEnsured = true;
}

function todayIstYmd() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function formatYmd(val) {
  if (!val) return '';
  if (val instanceof Date) {
    const y = val.getFullYear();
    const m = String(val.getMonth() + 1).padStart(2, '0');
    const d = String(val.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : s;
}

function parseTimeToMinutes(str) {
  const m = String(str || '').trim().match(/(\d{1,2}):(\d{2})(?:\s*(AM|PM))?/i);
  if (!m) return null;
  let hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && hh < 12) hh += 12;
  if (ap === 'AM' && hh === 12) hh = 0;
  return hh * 60 + mm;
}

function parseWorkingHours(workingHoursStr) {
  const parts = String(workingHoursStr || '').split(/\s*(?:-|to)\s*/i);
  const startMin = parseTimeToMinutes(parts[0]);
  const endMin = parseTimeToMinutes(parts[1]);
  return {
    startMin: startMin != null ? startMin : 9 * 60,
    endMin: endMin != null ? endMin : 18 * 60,
  };
}

function istMinutesOfDay(dt) {
  if (!dt) return null;
  const d = new Date(dt);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const hh = parseInt(parts.find((p) => p.type === 'hour')?.value || '0', 10) % 24;
  const mm = parseInt(parts.find((p) => p.type === 'minute')?.value || '0', 10);
  return hh * 60 + mm;
}

function evaluateWorkHours(workingHoursStr, checkInAt, checkOutAt) {
  const { startMin, endMin } = parseWorkingHours(workingHoursStr);
  const inMin = istMinutesOfDay(checkInAt);
  const outMin = istMinutesOfDay(checkOutAt);
  const lateMinutes = inMin != null ? Math.max(0, inMin - startMin) : 0;
  const earlyOutMinutes = outMin != null ? Math.max(0, endMin - outMin) : 0;
  const isLate = lateMinutes > 0;
  return {
    workingHours: workingHoursStr || '09:00 AM - 06:00 PM',
    isLate,
    lateMinutes,
    earlyOutMinutes,
    checkInStatus: inMin == null ? null : (isLate ? 'LATE' : 'ON_TIME'),
    checkOutStatus: inMin == null ? null : (outMin == null ? 'WORKING' : (earlyOutMinutes > 0 ? 'EARLY_OUT' : 'COMPLETED')),
  };
}

function formatAttendance(r) {
  if (!r) return null;
  const evalHours = evaluateWorkHours(r.working_hours || r.workingHours, r.check_in_at, r.check_out_at);
  return {
    id: r.id,
    staffId: r.staff_id,
    employeeId: r.employee_id || '',
    staffName: r.staff_name || '',
    branch: r.branch_location || '',
    date: formatYmd(r.attendance_date),
    checkInAt: r.check_in_at ? new Date(r.check_in_at).toISOString() : null,
    checkInPhotoUrl: r.check_in_photo_url || '',
    checkInLat: r.check_in_lat != null ? Number(r.check_in_lat) : null,
    checkInLng: r.check_in_lng != null ? Number(r.check_in_lng) : null,
    checkInAddress: r.check_in_address || '',
    checkOutAt: r.check_out_at ? new Date(r.check_out_at).toISOString() : null,
    checkOutPhotoUrl: r.check_out_photo_url || '',
    checkOutLat: r.check_out_lat != null ? Number(r.check_out_lat) : null,
    checkOutLng: r.check_out_lng != null ? Number(r.check_out_lng) : null,
    checkOutAddress: r.check_out_address || '',
    lunchOutAt: r.lunch_out_at ? new Date(r.lunch_out_at).toISOString() : null,
    lunchOutLat: r.lunch_out_lat != null ? Number(r.lunch_out_lat) : null,
    lunchOutLng: r.lunch_out_lng != null ? Number(r.lunch_out_lng) : null,
    lunchOutAddress: r.lunch_out_address || '',
    lunchInAt: r.lunch_in_at ? new Date(r.lunch_in_at).toISOString() : null,
    lunchInLat: r.lunch_in_lat != null ? Number(r.lunch_in_lat) : null,
    lunchInLng: r.lunch_in_lng != null ? Number(r.lunch_in_lng) : null,
    lunchInAddress: r.lunch_in_address || '',
    lunchMinutes: (r.lunch_out_at && r.lunch_in_at)
      ? Math.max(0, Math.round((new Date(r.lunch_in_at) - new Date(r.lunch_out_at)) / 60000))
      : null,
    workingMinutes: r.working_minutes != null ? Number(r.working_minutes) : null,
    notes: r.notes || '',
    status: r.status || 'PRESENT',
    ...evalHours,
  };
}

function parsePerms(p) {
  if (Array.isArray(p)) return p;
  if (typeof p === 'string') {
    try { return JSON.parse(p || '[]'); } catch (_) { return []; }
  }
  return [];
}

/**
 * GET /api/v1/attendance/today
 */
async function getTodayAttendance(req, res, next) {
  try {
    await ensureAttendanceTable();
    const staffId = req.staff?.id;
    const today = todayIstYmd();
    const [rows] = await pool.query(
      'SELECT * FROM staff_attendance WHERE staff_id = ? AND attendance_date = ? LIMIT 1',
      [staffId, today]
    );
    return res.status(200).json({
      success: true,
      date: today,
      data: rows.length > 0 ? formatAttendance(rows[0]) : null,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/attendance/check-in
 */
async function checkIn(req, res, next) {
  try {
    await ensureAttendanceTable();
    const staffId = req.staff?.id;
    if (!staffId || staffId === 'admin-api') {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const { latitude, longitude, address = '', notes = '', isMocked } = req.body || {};
    if (isMocked === true || isMocked === 'true') {
      return res.status(400).json({
        success: false,
        message: 'Mock/Fake GPS location is not allowed for attendance.',
      });
    }

    const lat = Number(latitude);
    const lng = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ success: false, message: 'Valid GPS latitude and longitude are required.' });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: 'Blink-captured selfie photo is required.' });
    }

    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const photoUrl = `${baseUrl}/uploads/attendance/${file.filename}`;
    const today = todayIstYmd();

    const [existing] = await pool.query(
      'SELECT * FROM staff_attendance WHERE staff_id = ? AND attendance_date = ? LIMIT 1',
      [staffId, today]
    );
    if (existing.length > 0 && existing[0].check_in_at) {
      return res.status(409).json({
        success: false,
        message: 'You have already checked in today.',
        data: formatAttendance(existing[0]),
      });
    }

    const [staffRows] = await pool.query(
      'SELECT id, employee_id, full_name, branch_location FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const staff = staffRows[0] || {};
    const staffName = staff.full_name || req.staff.fullName || 'Staff';
    const employeeId = staff.employee_id || req.staff.employeeId || '';
    const branch = staff.branch_location || req.staff.branch || '';

    const [ins] = await pool.query(
      `INSERT INTO staff_attendance (
        staff_id, employee_id, staff_name, branch_location, attendance_date,
        check_in_at, check_in_photo_url, check_in_lat, check_in_lng, check_in_address,
        notes, status
      ) VALUES (?, ?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, 'PRESENT')`,
      [
        staffId,
        employeeId,
        staffName,
        branch,
        today,
        photoUrl,
        lat,
        lng,
        String(address || '').trim().slice(0, 255) || null,
        String(notes || '').trim().slice(0, 300) || null,
      ]
    );

    const [created] = await pool.query('SELECT * FROM staff_attendance WHERE id = ? LIMIT 1', [ins.insertId]);
    return res.status(201).json({
      success: true,
      message: 'Check-in marked successfully!',
      data: formatAttendance(created[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/attendance/check-out
 */
async function checkOut(req, res, next) {
  try {
    await ensureAttendanceTable();
    const staffId = req.staff?.id;
    if (!staffId || staffId === 'admin-api') {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const { latitude, longitude, address = '', notes = '', isMocked } = req.body || {};
    if (isMocked === true || isMocked === 'true') {
      return res.status(400).json({
        success: false,
        message: 'Mock/Fake GPS location is not allowed for attendance.',
      });
    }

    const lat = Number(latitude);
    const lng = Number(longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.status(400).json({ success: false, message: 'Valid GPS latitude and longitude are required.' });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: 'Blink-captured selfie photo is required.' });
    }

    const today = todayIstYmd();
    const [existing] = await pool.query(
      'SELECT * FROM staff_attendance WHERE staff_id = ? AND attendance_date = ? LIMIT 1',
      [staffId, today]
    );
    if (existing.length === 0 || !existing[0].check_in_at) {
      return res.status(400).json({ success: false, message: 'Please check in first before checking out.' });
    }
    if (existing[0].check_out_at) {
      return res.status(409).json({
        success: false,
        message: 'You have already checked out today.',
        data: formatAttendance(existing[0]),
      });
    }

    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const photoUrl = `${baseUrl}/uploads/attendance/${file.filename}`;

    await pool.query(
      `UPDATE staff_attendance
       SET check_out_at = NOW(),
           check_out_photo_url = ?,
           check_out_lat = ?,
           check_out_lng = ?,
           check_out_address = ?,
           working_minutes = TIMESTAMPDIFF(MINUTE, check_in_at, NOW()),
           notes = COALESCE(NULLIF(?, ''), notes),
           status = 'CHECKED_OUT'
       WHERE id = ?`,
      [
        photoUrl,
        lat,
        lng,
        String(address || '').trim().slice(0, 255) || null,
        String(notes || '').trim().slice(0, 300),
        existing[0].id,
      ]
    );

    const [updated] = await pool.query('SELECT * FROM staff_attendance WHERE id = ? LIMIT 1', [existing[0].id]);
    return res.status(200).json({
      success: true,
      message: 'Check-out marked successfully!',
      data: formatAttendance(updated[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/attendance
 * Staff sees own; Lead sees team; MD/HR/GM see all.
 */
async function getAttendanceList(req, res, next) {
  try {
    await ensureAttendanceTable();
    const callerId = req.staff?.id;
    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = parsePerms(req.staff?.permissions);

    const isAllViewer =
      callerId === 'admin-api' ||
      ['MD', 'ADMIN', 'SUPER_ADMIN', 'HR', 'GENERAL_MANAGER', 'IT_HEAD', 'SALES_HEAD'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('reports_all') ||
      perms.includes('attendance_manage') ||
      perms.includes('attendance');

    const { date, from, to, branch, staffId, mineOnly, limit = '100' } = req.query;
    const where = [];
    const params = [];

    if (mineOnly === 'true' || !isAllViewer) {
      if (!isAllViewer && callerId) {
        const managedTeamIds = await getManagedTeamIds(callerId);
        const isLead = ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || perms.includes('reports_own_team') || managedTeamIds.length > 0;
        if (isLead && mineOnly !== 'true') {
          if (managedTeamIds.length > 0) {
            where.push('(a.staff_id = ? OR s.team_id IN (?))');
            params.push(callerId, managedTeamIds);
          } else {
            where.push('(a.staff_id = ? OR s.team_id IN (SELECT id FROM teams WHERE lead_id = ?))');
            params.push(callerId, callerId);
          }
        } else {
          where.push('a.staff_id = ?');
          params.push(callerId);
        }
      } else {
        where.push('a.staff_id = ?');
        params.push(callerId);
      }
    }

    if (staffId && isAllViewer) {
      where.push('a.staff_id = ?');
      params.push(staffId);
    }
    if (branch && branch !== 'ALL') {
      where.push('a.branch_location = ?');
      params.push(branch);
    }
    if (date) {
      where.push('a.attendance_date = ?');
      params.push(date);
    } else if (from && to) {
      where.push('a.attendance_date BETWEEN ? AND ?');
      params.push(from, to);
    } else if (from) {
      where.push('a.attendance_date >= ?');
      params.push(from);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const maxRows = Math.min(500, Math.max(1, parseInt(limit, 10) || 100));

    const [rows] = await pool.query(
      `SELECT a.*, COALESCE(s.working_hours, '09:00 AM - 06:00 PM') AS working_hours
       FROM staff_attendance a
       LEFT JOIN staff_users s ON a.staff_id = s.id
       ${whereSql}
       ORDER BY a.attendance_date DESC, a.check_in_at DESC
       LIMIT ?`,
      [...params, maxRows]
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatAttendance),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /api/v1/attendance/clear-old (MD / Admin / HR only)
 * Removes test/old attendance records (optionally filtered by date or staffId).
 */
async function clearOldAttendance(req, res, next) {
  try {
    await ensureAttendanceTable();
    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);

    const isAllowed = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('leaves_manage');

    if (!isAllowed) {
      return res.status(403).json({ success: false, message: 'Only MD or HR can clear test attendance records.' });
    }

    const { date, staffId } = req.query;
    const where = [];
    const params = [];
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
      where.push('attendance_date = ?');
      params.push(String(date).trim());
    }
    if (staffId && staffId !== 'ALL') {
      where.push('staff_id = ?');
      params.push(staffId);
    }

    const sql = where.length > 0
      ? `DELETE FROM staff_attendance WHERE ${where.join(' AND ')}`
      : 'DELETE FROM staff_attendance';
    const [del] = await pool.query(sql, params);

    return res.status(200).json({
      success: true,
      deletedCount: del.affectedRows || 0,
      message: `Cleared ${del.affectedRows || 0} attendance record(s).`,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/attendance/summary?date=YYYY-MM-DD
 * Returns Present / Absent / Total counts for active staff.
 * Anyone who has not marked attendance on that date is counted as Absent.
 */
async function getAttendanceSummary(req, res, next) {
  try {
    await ensureAttendanceTable();
    const targetDate = (req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date).trim()))
      ? String(req.query.date).trim()
      : todayIstYmd();
    const branchFilter = req.query.branch && req.query.branch !== 'ALL' ? String(req.query.branch).trim() : null;

    const staffWhere = ['is_active = 1'];
    const staffParams = [];
    if (branchFilter) {
      staffWhere.push('branch_location = ?');
      staffParams.push(branchFilter);
    }

    const [activeStaff] = await pool.query(
      `SELECT id, employee_id AS employeeId, full_name AS name, COALESCE(department, '') AS department,
              COALESCE(designation, '') AS designation,
              COALESCE(branch_location, '') AS branch,
              COALESCE(working_hours, '09:00 AM - 06:00 PM') AS workingHours
       FROM staff_users
       WHERE ${staffWhere.join(' AND ')}
       ORDER BY full_name ASC`,
      staffParams
    );

    const [attRows] = await pool.query(
      `SELECT * FROM staff_attendance WHERE attendance_date = ?`,
      [targetDate]
    );
    const attByStaff = new Map(attRows.map((a) => [Number(a.staff_id), a]));

    const [leaveRows] = await pool.query(
      `SELECT employee_id AS employeeId, leave_for AS leaveFor
       FROM leave_applications
       WHERE status = 'APPROVED' AND leave_for != 'PERMISSION'
         AND period_from <= ? AND period_to >= ?`,
      [targetDate, targetDate]
    );
    const leaveByStaff = new Map(leaveRows.map((l) => [Number(l.employeeId), l.leaveFor]));

    const presentStaff = [];
    const absentStaff = [];
    const roster = [];
    let leaveCount = 0;
    let notMarkedCount = 0;
    let lateCount = 0;

    for (const s of activeStaff) {
      const att = attByStaff.get(Number(s.id));
      if (att) {
        const evalHours = evaluateWorkHours(s.workingHours, att.check_in_at, att.check_out_at);
        if (evalHours.isLate) lateCount++;
        const item = {
          id: att.id,
          staffId: s.id,
          employeeId: s.employeeId || '',
          staffName: s.name || 'Staff',
          name: s.name || 'Staff',
          department: s.department,
          designation: s.designation,
          branch: s.branch,
          date: targetDate,
          attendanceStatus: 'PRESENT',
          status: att.status || 'PRESENT',
          leaveType: null,
          onApprovedLeave: false,
          checkInAt: att.check_in_at ? new Date(att.check_in_at).toISOString() : null,
          checkInPhotoUrl: att.check_in_photo_url || '',
          lunchOutAt: att.lunch_out_at ? new Date(att.lunch_out_at).toISOString() : null,
          lunchOutLat: att.lunch_out_lat != null ? Number(att.lunch_out_lat) : null,
          lunchOutLng: att.lunch_out_lng != null ? Number(att.lunch_out_lng) : null,
          lunchOutAddress: att.lunch_out_address || '',
          lunchInAt: att.lunch_in_at ? new Date(att.lunch_in_at).toISOString() : null,
          lunchInLat: att.lunch_in_lat != null ? Number(att.lunch_in_lat) : null,
          lunchInLng: att.lunch_in_lng != null ? Number(att.lunch_in_lng) : null,
          lunchInAddress: att.lunch_in_address || '',
          lunchMinutes: (att.lunch_out_at && att.lunch_in_at)
            ? Math.max(0, Math.round((new Date(att.lunch_in_at) - new Date(att.lunch_out_at)) / 60000))
            : null,
          checkInLat: att.check_in_lat != null ? Number(att.check_in_lat) : null,
          checkInLng: att.check_in_lng != null ? Number(att.check_in_lng) : null,
          checkInAddress: att.check_in_address || '',
          checkOutAt: att.check_out_at ? new Date(att.check_out_at).toISOString() : null,
          checkOutPhotoUrl: att.check_out_photo_url || '',
          checkOutLat: att.check_out_lat != null ? Number(att.check_out_lat) : null,
          checkOutLng: att.check_out_lng != null ? Number(att.check_out_lng) : null,
          checkOutAddress: att.check_out_address || '',
          workingMinutes: att.working_minutes != null ? Number(att.working_minutes) : null,
          notes: att.notes || '',
          ...evalHours,
        };
        presentStaff.push(item);
        roster.push(item);
      } else {
        const leaveType = leaveByStaff.get(Number(s.id)) || null;
        const onApprovedLeave = Boolean(leaveType);
        if (onApprovedLeave) leaveCount++;
        else notMarkedCount++;
        const item = {
          id: `staff-${s.id}`,
          staffId: s.id,
          employeeId: s.employeeId || '',
          staffName: s.name || 'Staff',
          name: s.name || 'Staff',
          department: s.department,
          designation: s.designation,
          branch: s.branch,
          workingHours: s.workingHours || '09:00 AM - 06:00 PM',
          date: targetDate,
          attendanceStatus: onApprovedLeave ? 'ON_LEAVE' : 'NOT_MARKED',
          status: onApprovedLeave ? 'ON_LEAVE' : 'NOT_MARKED',
          onApprovedLeave,
          leaveType,
          checkInAt: null,
          checkInPhotoUrl: '',
          checkInLat: null,
          checkInLng: null,
          checkInAddress: '',
          checkOutAt: null,
          checkOutPhotoUrl: '',
          checkOutLat: null,
          checkOutLng: null,
          checkOutAddress: '',
          workingMinutes: null,
          isLate: false,
          lateMinutes: 0,
          earlyOutMinutes: 0,
          checkInStatus: null,
          checkOutStatus: null,
        };
        absentStaff.push(item);
        roster.push(item);
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        date: targetDate,
        total: activeStaff.length,
        present: presentStaff.length,
        absent: absentStaff.length,
        leaveCount,
        notMarkedCount,
        lateCount,
        presentStaff,
        absentStaff,
        roster,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/attendance/monthly?month=YYYY-MM&branch=ALL
 * Returns day-wise Present (P), Absent (A), Leave (L), Permission (PR), Sunday (S)
 * and monthly totals per active employee.
 */
async function getMonthlyAttendance(req, res, next) {
  try {
    await ensureAttendanceTable();
    const today = todayIstYmd();
    const monthStr = (req.query.month && /^\d{4}-\d{2}$/.test(String(req.query.month).trim()))
      ? String(req.query.month).trim()
      : today.slice(0, 7);
    const branchFilter = req.query.branch && req.query.branch !== 'ALL' ? String(req.query.branch).trim() : null;

    const [yearStr, monStr] = monthStr.split('-');
    const year = parseInt(yearStr, 10);
    const monthNum = parseInt(monStr, 10);
    const daysInMonth = new Date(year, monthNum, 0).getDate();
    const monthStart = `${monthStr}-01`;
    const monthEnd = `${monthStr}-${String(daysInMonth).padStart(2, '0')}`;

    const callerId = req.staff?.id;
    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = parsePerms(req.staff?.permissions);
    const isAllViewer =
      callerId === 'admin-api' ||
      ['MD', 'ADMIN', 'SUPER_ADMIN', 'HR', 'GENERAL_MANAGER', 'IT_HEAD', 'SALES_HEAD'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('reports_all') ||
      perms.includes('attendance_manage') ||
      perms.includes('attendance');

    const staffWhere = ['is_active = 1'];
    const staffParams = [];
    if (branchFilter) {
      staffWhere.push('branch_location = ?');
      staffParams.push(branchFilter);
    }

    if (!isAllViewer && callerId) {
      const managedTeamIds = await getManagedTeamIds(callerId);
      const isLead = ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || perms.includes('reports_own_team') || managedTeamIds.length > 0;
      if (isLead && managedTeamIds.length > 0) {
        const ph = managedTeamIds.map(() => '?').join(', ');
        staffWhere.push(`(id = ? OR team_id IN (${ph}))`);
        staffParams.push(callerId, ...managedTeamIds);
      } else {
        staffWhere.push('id = ?');
        staffParams.push(callerId);
      }
    }

    const [activeStaff] = await pool.query(
      `SELECT id, employee_id AS employeeId, full_name AS name, COALESCE(department, '') AS department,
              COALESCE(designation, '') AS designation,
              COALESCE(branch_location, '') AS branch,
              COALESCE(working_hours, '09:00 AM - 06:00 PM') AS workingHours
       FROM staff_users
       WHERE ${staffWhere.join(' AND ')}
       ORDER BY full_name ASC`,
      staffParams
    );

    const [attRows] = await pool.query(
      `SELECT * FROM staff_attendance WHERE attendance_date BETWEEN ? AND ?`,
      [monthStart, monthEnd]
    );
    const attMap = new Map();
    for (const a of attRows) {
      const ymd = formatYmd(a.attendance_date);
      attMap.set(`${Number(a.staff_id)}|${ymd}`, a);
    }

    const [leaveRows] = await pool.query(
      `SELECT employee_id AS employeeId, leave_for AS leaveFor, period_from AS periodFrom,
              period_to AS periodTo, permission_hours AS permissionHours, permission_time AS permissionTime
       FROM leave_applications
       WHERE status = 'APPROVED' AND period_to >= ? AND period_from <= ?`,
      [monthStart, monthEnd]
    );

    const leaveByStaffDay = new Map();
    const permByStaffDay = new Map();
    for (const l of leaveRows) {
      const empId = Number(l.employeeId);
      const pFrom = formatYmd(l.periodFrom);
      const pTo = formatYmd(l.periodTo) || pFrom;
      for (let d = 1; d <= daysInMonth; d++) {
        const ymd = `${monthStr}-${String(d).padStart(2, '0')}`;
        if (ymd >= pFrom && ymd <= pTo) {
          if (String(l.leaveFor || '').toUpperCase() === 'PERMISSION') {
            permByStaffDay.set(`${empId}|${ymd}`, {
              hours: l.permissionHours != null ? Number(l.permissionHours) : null,
              time: l.permissionTime || '',
            });
          } else {
            leaveByStaffDay.set(`${empId}|${ymd}`, l.leaveFor || 'LEAVE');
          }
        }
      }
    }

    const employees = activeStaff.map((s) => {
      const days = {};
      let presentDays = 0;
      let lateDays = 0;
      let absentDays = 0;
      let notMarkedDays = 0;
      let leaveDays = 0;
      let permissionDays = 0;

      for (let d = 1; d <= daysInMonth; d++) {
        const ymd = `${monthStr}-${String(d).padStart(2, '0')}`;
        const key = `${Number(s.id)}|${ymd}`;
        const att = attMap.get(key);
        const leaveType = leaveByStaffDay.get(key);
        const perm = permByStaffDay.get(key);
        const isFuture = ymd > today;
        const isSunday = new Date(year, monthNum - 1, d).getDay() === 0;

        if (att) {
          const evalHours = evaluateWorkHours(s.workingHours, att.check_in_at, att.check_out_at);
          presentDays++;
          if (evalHours.isLate) lateDays++;
          if (perm) permissionDays++;
          days[d] = {
            code: 'P',
            isLate: evalHours.isLate,
            lateMinutes: evalHours.lateMinutes,
            earlyOutMinutes: evalHours.earlyOutMinutes,
            checkInAt: att.check_in_at ? new Date(att.check_in_at).toISOString() : null,
            checkOutAt: att.check_out_at ? new Date(att.check_out_at).toISOString() : null,
            workingMinutes: att.working_minutes != null ? Number(att.working_minutes) : null,
            hasPermission: Boolean(perm),
            permissionHours: perm?.hours ?? null,
            permissionTime: perm?.time ?? '',
          };
        } else if (leaveType) {
          leaveDays++;
          absentDays++;
          days[d] = { code: 'L', leaveType };
        } else if (perm) {
          permissionDays++;
          days[d] = {
            code: 'PR',
            hasPermission: true,
            permissionHours: perm.hours,
            permissionTime: perm.time,
          };
        } else if (isFuture) {
          days[d] = { code: '-' };
        } else if (isSunday) {
          days[d] = { code: 'S' };
        } else {
          notMarkedDays++;
          absentDays++;
          days[d] = { code: 'A' };
        }
      }

      return {
        staffId: s.id,
        employeeId: s.employeeId || '',
        staffName: s.name || 'Staff',
        department: s.department,
        designation: s.designation,
        branch: s.branch,
        workingHours: s.workingHours || '09:00 AM - 06:00 PM',
        presentDays,
        lateDays,
        absentDays,
        notMarkedDays,
        leaveDays,
        permissionDays,
        days,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        month: monthStr,
        daysInMonth,
        today,
        employees,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/attendance/lunch-out
 * Optional: marks lunch out with GPS location & server timestamp (no photo/blink required).
 */
async function lunchOut(req, res, next) {
  try {
    await ensureAttendanceTable();
    const staffId = req.staff?.id;
    if (!staffId) return res.status(401).json({ success: false, message: 'Authentication required' });

    const lat = req.body?.lat != null ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null ? Number(req.body.lng) : null;
    const address = String(req.body?.address || '').trim().slice(0, 255) || null;

    if (lat == null || lng == null || Number.isNaN(lat) || Number.isNaN(lng)) {
      return res.status(400).json({ success: false, message: 'Valid GPS location (lat, lng) is required.' });
    }

    const today = todayIstYmd();
    const [existing] = await pool.query(
      'SELECT * FROM staff_attendance WHERE staff_id = ? AND attendance_date = ? LIMIT 1',
      [staffId, today]
    );
    if (existing.length === 0 || !existing[0].check_in_at) {
      return res.status(400).json({ success: false, message: 'Please check in first before marking lunch out.' });
    }
    if (existing[0].check_out_at) {
      return res.status(400).json({ success: false, message: 'You have already checked out today.' });
    }
    if (existing[0].lunch_out_at) {
      return res.status(409).json({
        success: false,
        message: 'Lunch out is already marked today.',
        data: formatAttendance(existing[0]),
      });
    }

    await pool.query(
      `UPDATE staff_attendance
       SET lunch_out_at = NOW(), lunch_out_lat = ?, lunch_out_lng = ?, lunch_out_address = ?
       WHERE id = ?`,
      [lat, lng, address, existing[0].id]
    );

    const [updated] = await pool.query('SELECT * FROM staff_attendance WHERE id = ? LIMIT 1', [existing[0].id]);
    return res.status(200).json({
      success: true,
      message: 'Lunch out marked!',
      data: formatAttendance(updated[0]),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/attendance/lunch-in
 * Optional: marks lunch in with GPS location & server timestamp (no photo/blink required).
 */
async function lunchIn(req, res, next) {
  try {
    await ensureAttendanceTable();
    const staffId = req.staff?.id;
    if (!staffId) return res.status(401).json({ success: false, message: 'Authentication required' });

    const lat = req.body?.lat != null ? Number(req.body.lat) : null;
    const lng = req.body?.lng != null ? Number(req.body.lng) : null;
    const address = String(req.body?.address || '').trim().slice(0, 255) || null;

    if (lat == null || lng == null || Number.isNaN(lat) || Number.isNaN(lng)) {
      return res.status(400).json({ success: false, message: 'Valid GPS location (lat, lng) is required.' });
    }

    const today = todayIstYmd();
    const [existing] = await pool.query(
      'SELECT * FROM staff_attendance WHERE staff_id = ? AND attendance_date = ? LIMIT 1',
      [staffId, today]
    );
    if (existing.length === 0 || !existing[0].lunch_out_at) {
      return res.status(400).json({ success: false, message: 'Please mark lunch out first.' });
    }
    if (existing[0].check_out_at) {
      return res.status(400).json({ success: false, message: 'You have already checked out today.' });
    }
    if (existing[0].lunch_in_at) {
      return res.status(409).json({
        success: false,
        message: 'Lunch in is already marked today.',
        data: formatAttendance(existing[0]),
      });
    }

    await pool.query(
      `UPDATE staff_attendance
       SET lunch_in_at = NOW(), lunch_in_lat = ?, lunch_in_lng = ?, lunch_in_address = ?
       WHERE id = ?`,
      [lat, lng, address, existing[0].id]
    );

    const [updated] = await pool.query('SELECT * FROM staff_attendance WHERE id = ? LIMIT 1', [existing[0].id]);
    return res.status(200).json({
      success: true,
      message: 'Lunch in marked!',
      data: formatAttendance(updated[0]),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getTodayAttendance,
  getAttendanceSummary,
  getMonthlyAttendance,
  checkIn,
  checkOut,
  lunchOut,
  lunchIn,
  getAttendanceList,
  clearOldAttendance,
  cleanupOldAttendancePhotos,
};
