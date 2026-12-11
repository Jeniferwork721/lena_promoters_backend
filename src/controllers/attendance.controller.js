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

function formatAttendance(r) {
  if (!r) return null;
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
    workingMinutes: r.working_minutes != null ? Number(r.working_minutes) : null,
    notes: r.notes || '',
    status: r.status || 'PRESENT',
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
      `SELECT a.* FROM staff_attendance a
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

    const [activeStaff] = await pool.query(
      `SELECT id, employee_id AS employeeId, full_name AS name, COALESCE(department, '') AS department,
              COALESCE(branch_location, '') AS branch
       FROM staff_users
       WHERE is_active = 1
       ORDER BY full_name ASC`
    );

    const [attRows] = await pool.query(
      `SELECT staff_id AS staffId, status, check_in_at AS checkInAt, check_out_at AS checkOutAt
       FROM staff_attendance
       WHERE attendance_date = ?`,
      [targetDate]
    );
    const attByStaff = new Map(attRows.map((a) => [Number(a.staffId), a]));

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
    for (const s of activeStaff) {
      const att = attByStaff.get(Number(s.id));
      if (att) {
        presentStaff.push({
          id: s.id,
          employeeId: s.employeeId || '',
          name: s.name || 'Staff',
          department: s.department,
          branch: s.branch,
          status: att.status,
        });
      } else {
        const leaveType = leaveByStaff.get(Number(s.id)) || null;
        absentStaff.push({
          id: s.id,
          employeeId: s.employeeId || '',
          name: s.name || 'Staff',
          department: s.department,
          branch: s.branch,
          onApprovedLeave: Boolean(leaveType),
          leaveType,
        });
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        date: targetDate,
        total: activeStaff.length,
        present: presentStaff.length,
        absent: absentStaff.length,
        presentStaff,
        absentStaff,
      },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getTodayAttendance,
  getAttendanceSummary,
  checkIn,
  checkOut,
  getAttendanceList,
  clearOldAttendance,
  cleanupOldAttendancePhotos,
};
