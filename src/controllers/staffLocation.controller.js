const { pool } = require('../config/db');

let tableEnsured = false;

async function ensureStaffLocationTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`staff_live_locations\` (
      \`staff_id\` INT PRIMARY KEY,
      \`lat\` DOUBLE NULL,
      \`lng\` DOUBLE NULL,
      \`accuracy\` DOUBLE NULL,
      \`address\` VARCHAR(500) NULL,
      \`battery_pct\` INT NULL,
      \`gps_enabled\` TINYINT(1) NOT NULL DEFAULT 1,
      \`source\` VARCHAR(30) NULL,
      \`locate_requested_at\` TIMESTAMP NULL,
      \`updated_at\` TIMESTAMP NULL,
      KEY \`ix_sll_updated\` (\`updated_at\`)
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
      return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function canViewStaffLocations(staff) {
  if (!staff) return false;
  const roleUpper = String(staff.role || '').toUpperCase();
  const perms = parsePerms(staff.permissions);
  return ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) ||
    perms.includes('*') ||
    perms.includes('staff_location_view');
}

/**
 * POST /api/v1/staff-location/ping
 * Staff app reports current GPS coordinates, address, battery %, and GPS status.
 */
async function pingLocation(req, res, next) {
  try {
    await ensureStaffLocationTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const b = req.body || {};
    const gpsEnabled = b.gpsEnabled === false || b.gpsEnabled === 0 || b.gpsEnabled === 'false' ? 0 : 1;
    const lat = b.lat != null && Number.isFinite(Number(b.lat)) ? Number(b.lat) : null;
    const lng = b.lng != null && Number.isFinite(Number(b.lng)) ? Number(b.lng) : null;
    const accuracy = b.accuracy != null && Number.isFinite(Number(b.accuracy)) ? Number(b.accuracy) : null;
    const batteryPct = b.batteryPct != null && Number.isFinite(Number(b.batteryPct))
      ? Math.max(0, Math.min(100, Math.round(Number(b.batteryPct))))
      : null;
    const address = String(b.address || '').trim().slice(0, 500) || null;
    const source = String(b.source || 'foreground_service').trim().slice(0, 30);

    if (gpsEnabled && (lat == null || lng == null)) {
      return res.status(400).json({ success: false, message: 'lat and lng are required when GPS is enabled.' });
    }

    await pool.query(
      `INSERT INTO staff_live_locations
        (staff_id, lat, lng, accuracy, address, battery_pct, gps_enabled, source, locate_requested_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NOW())
       ON DUPLICATE KEY UPDATE
         lat = COALESCE(VALUES(lat), lat),
         lng = COALESCE(VALUES(lng), lng),
         accuracy = COALESCE(VALUES(accuracy), accuracy),
         address = COALESCE(VALUES(address), address),
         battery_pct = COALESCE(VALUES(battery_pct), battery_pct),
         gps_enabled = VALUES(gps_enabled),
         source = VALUES(source),
         locate_requested_at = NULL,
         updated_at = NOW()`,
      [staffId, lat, lng, accuracy, address, batteryPct, gpsEnabled, source]
    );

    return res.status(200).json({ success: true, message: 'Location updated.' });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/staff-location/pending-request
 * Lightweight poll for the Staff App background service to check if MD requested a live location.
 */
async function getPendingRequest(req, res, next) {
  try {
    await ensureStaffLocationTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    const [[row]] = await pool.query(
      `SELECT locate_requested_at
       FROM staff_live_locations
       WHERE staff_id = ?
         AND locate_requested_at IS NOT NULL
         AND locate_requested_at >= DATE_SUB(NOW(), INTERVAL 5 MINUTE)
       LIMIT 1`,
      [staffId]
    );

    return res.status(200).json({
      success: true,
      requested: Boolean(row),
      requestedAt: row?.locate_requested_at ? new Date(row.locate_requested_at).toISOString() : null,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/v1/staff-location/:staffId/request
 * MD requests a fresh live location from a specific employee's CUG phone.
 */
async function requestLiveLocation(req, res, next) {
  try {
    if (!canViewStaffLocations(req.staff)) {
      return res.status(403).json({ success: false, message: 'MD access required.' });
    }
    await ensureStaffLocationTable();

    const targetId = parseInt(req.params.staffId, 10);
    if (!targetId) {
      return res.status(400).json({ success: false, message: 'Invalid staff id.' });
    }

    await pool.query(
      `INSERT INTO staff_live_locations (staff_id, locate_requested_at)
       VALUES (?, NOW())
       ON DUPLICATE KEY UPDATE locate_requested_at = NOW()`,
      [targetId]
    );

    return res.status(200).json({
      success: true,
      message: 'Live location request sent to device.',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/staff-location
 * MD views all active employees' CUG numbers and latest/last-known locations.
 */
async function listStaffLocations(req, res, next) {
  try {
    if (!canViewStaffLocations(req.staff)) {
      return res.status(403).json({ success: false, message: 'MD access required.' });
    }
    await ensureStaffLocationTable();

    const [rows] = await pool.query(`
      SELECT
        s.id,
        s.employee_id AS employeeId,
        s.full_name AS name,
        s.phone_number AS cugNumber,
        s.designation,
        s.department,
        s.branch_location AS branch,
        s.role,
        l.lat,
        l.lng,
        l.accuracy,
        l.address,
        l.battery_pct AS batteryPct,
        l.gps_enabled AS gpsEnabled,
        l.source,
        l.locate_requested_at AS locateRequestedAt,
        l.updated_at AS updatedAt
      FROM staff_users s
      LEFT JOIN staff_live_locations l ON l.staff_id = s.id
      WHERE s.is_active = 1
        AND UPPER(COALESCE(s.role, '')) NOT IN ('MD', 'ADMIN', 'SUPER_ADMIN')
      ORDER BY (l.updated_at IS NULL) ASC, l.updated_at DESC, s.full_name ASC
    `);

    const data = rows.map((r) => ({
      staffId: String(r.id),
      employeeId: r.employeeId || '',
      name: r.name || '',
      cugNumber: r.cugNumber || '',
      designation: r.designation || '',
      department: r.department || '',
      branch: r.branch || '',
      lat: r.lat != null ? Number(r.lat) : null,
      lng: r.lng != null ? Number(r.lng) : null,
      accuracy: r.accuracy != null ? Number(r.accuracy) : null,
      address: r.address || '',
      batteryPct: r.batteryPct != null ? Number(r.batteryPct) : null,
      gpsEnabled: r.gpsEnabled == null ? null : Boolean(r.gpsEnabled),
      source: r.source || '',
      locatePending: Boolean(
        r.locateRequestedAt &&
        Date.now() - new Date(r.locateRequestedAt).getTime() < 5 * 60 * 1000
      ),
      updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null,
    }));

    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  pingLocation,
  getPendingRequest,
  requestLiveLocation,
  listStaffLocations,
};
