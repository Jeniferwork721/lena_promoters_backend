const { pool } = require('../config/db');
const { getManagedTeamIds } = require('../utils/teamScope');
const {
  normalizePhone,
  rebuildPairsInTx,
  backfillReconnectCycles,
} = require('../utils/reconnectCycles');
const { processNewCustomerAutoMessages } = require('../services/askevaAuto.service');

let tableEnsured = false;
let backfillStarted = false;

async function ensureCallLogsTable() {
  if (tableEnsured) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`staff_call_logs\` (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`staff_id\` INT NOT NULL,
        \`employee_id\` VARCHAR(50) NULL,
        \`staff_name\` VARCHAR(150) NULL,
        \`branch_location\` VARCHAR(150) NULL,
        \`phone_number\` VARCHAR(30) NOT NULL,
        \`contact_name\` VARCHAR(150) NULL,
        \`call_type\` VARCHAR(20) NOT NULL DEFAULT 'UNKNOWN',
        \`duration_seconds\` INT NOT NULL DEFAULT 0,
        \`call_timestamp\` DATETIME NOT NULL,
        \`device_call_key\` VARCHAR(160) NOT NULL,
        \`is_added_to_entry\` TINYINT(1) NOT NULL DEFAULT 0,
        \`crm_report_id\` VARCHAR(64) NULL,
        \`synced_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY \`uq_staff_device_call\` (\`staff_id\`, \`device_call_key\`),
        INDEX \`idx_call_staff_time\` (\`staff_id\`, \`call_timestamp\`),
        INDEX \`idx_call_time\` (\`call_timestamp\`, \`id\`),
        INDEX \`idx_call_logs_ts_staff\` (\`call_timestamp\`, \`staff_id\`),
        INDEX \`idx_call_phone_time\` (\`phone_number\`, \`call_timestamp\`),
        INDEX \`idx_call_type_time\` (\`call_type\`, \`call_timestamp\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    try {
      const [idx] = await pool.query("SHOW INDEX FROM `staff_call_logs` WHERE Key_name = 'idx_call_time'");
      if (idx.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD INDEX `idx_call_time` (`call_timestamp`, `id`)');
      }
      const [idxTsStaff] = await pool.query("SHOW INDEX FROM `staff_call_logs` WHERE Key_name = 'idx_call_logs_ts_staff'");
      if (idxTsStaff.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD INDEX `idx_call_logs_ts_staff` (`call_timestamp`, `staff_id`)');
      }
    } catch (_) {}
    try {
      const [col] = await pool.query("SHOW COLUMNS FROM `staff_users` LIKE 'call_log_tracking_since'");
      if (col.length === 0) {
        await pool.query('ALTER TABLE `staff_users` ADD COLUMN `call_log_tracking_since` DATETIME NULL');
      }
    } catch (_) {}
    try {
      const [colPhoneNorm] = await pool.query("SHOW COLUMNS FROM `staff_call_logs` LIKE 'phone_normalized'");
      if (colPhoneNorm.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD COLUMN `phone_normalized` VARCHAR(15) NULL AFTER `phone_number`');
      }
      const [colCycleId] = await pool.query("SHOW COLUMNS FROM `staff_call_logs` LIKE 'reconnect_cycle_id'");
      if (colCycleId.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD COLUMN `reconnect_cycle_id` BIGINT NULL AFTER `crm_report_id`');
      }
      const [idxStaffPhoneTs] = await pool.query("SHOW INDEX FROM `staff_call_logs` WHERE Key_name = 'ix_call_logs_staff_phone_ts'");
      if (idxStaffPhoneTs.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD INDEX `ix_call_logs_staff_phone_ts` (`staff_id`, `phone_normalized`, `call_timestamp`)');
      }
      const [idxCycle] = await pool.query("SHOW INDEX FROM `staff_call_logs` WHERE Key_name = 'ix_call_logs_reconnect_cycle'");
      if (idxCycle.length === 0) {
        await pool.query('ALTER TABLE `staff_call_logs` ADD INDEX `ix_call_logs_reconnect_cycle` (`reconnect_cycle_id`)');
      }
    } catch (_) {}
    await pool.query(`
      CREATE TABLE IF NOT EXISTS \`reconnect_cycles\` (
        \`id\` BIGINT PRIMARY KEY AUTO_INCREMENT,
        \`staff_id\` BIGINT NOT NULL,
        \`phone_normalized\` VARCHAR(15) NOT NULL,
        \`status\` VARCHAR(10) NOT NULL,
        \`first_missed_at\` DATETIME NOT NULL,
        \`last_missed_at\` DATETIME NOT NULL,
        \`missed_count\` INT NOT NULL DEFAULT 0,
        \`attempt_count\` INT NOT NULL DEFAULT 0,
        \`closed_at\` DATETIME NULL,
        \`closed_by_call_log_id\` BIGINT NULL,
        \`open_key\` VARCHAR(40) NULL,
        UNIQUE KEY \`ux_one_open_cycle\` (\`open_key\`),
        INDEX \`ix_cycles_staff_status\` (\`staff_id\`, \`status\`, \`closed_at\`),
        INDEX \`ix_cycles_staff_phone\` (\`staff_id\`, \`phone_normalized\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    tableEnsured = true;
    if (!backfillStarted) {
      backfillStarted = true;
      pool.query('SELECT 1 FROM `staff_call_logs` WHERE `phone_normalized` IS NULL LIMIT 1')
        .then(([rows]) => {
          if (rows.length > 0) {
            return backfillReconnectCycles(pool).then((r) => {
              console.log('🔁 Reconnect cycles backfill completed:', r);
            });
          }
        })
        .catch((err) => console.error('Reconnect backfill warning:', err.message));
    }
  } catch (err) {
    console.error('ensureCallLogsTable warning:', err.message);
  }
}

const ALLOWED_TYPES = new Set(['INCOMING', 'OUTGOING', 'MISSED', 'REJECTED', 'BLOCKED', 'UNKNOWN']);

function normalizeCallType(raw) {
  const up = String(raw || 'UNKNOWN').trim().toUpperCase();
  if (ALLOWED_TYPES.has(up)) return up;
  if (up.includes('IN')) return 'INCOMING';
  if (up.includes('OUT')) return 'OUTGOING';
  if (up.includes('MISS')) return 'MISSED';
  if (up.includes('REJ')) return 'REJECTED';
  if (up.includes('BLOCK')) return 'BLOCKED';
  return 'UNKNOWN';
}

function toEpochMs(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return input;
  if (typeof input === 'string' && /^\d+$/.test(input.trim())) {
    return parseInt(input.trim(), 10);
  }
  if (input instanceof Date && !Number.isNaN(input.getTime())) {
    return input.getTime();
  }
  if (input) {
    const str = String(input).trim();
    // Handle MySQL 'YYYY-MM-DD HH:mm:ss' stored in UTC
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
      const parsed = Date.parse(str.replace(' ', 'T') + 'Z');
      if (!Number.isNaN(parsed)) return parsed;
    }
    const parsed = Date.parse(str);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function toMySqlDateTime(input) {
  const ms = toEpochMs(input);
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * GET /call-logs/tracking-status (Authenticated Staff)
 * Returns the staff member's upcoming-only tracking anchor timestamp.
 */
async function getTrackingStatus(req, res, next) {
  try {
    await ensureCallLogsTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const [rows] = await pool.query(
      'SELECT call_log_tracking_since as trackingSince FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const raw = rows[0]?.trackingSince || null;
    const ms = raw ? toEpochMs(raw) : null;

    return res.status(200).json({
      success: true,
      trackingSince: ms,
      trackingSinceIso: ms ? new Date(ms).toISOString() : null,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /call-logs/enable-tracking (Authenticated Staff)
 * Anchors upcoming-only call log tracking from NOW() when employee grants permission.
 * Automatically removes any older pre-tracking call logs for this employee.
 */
async function enableTracking(req, res, next) {
  try {
    await ensureCallLogsTable();
    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const forceReset = Boolean(req.body?.forceReset);

    const [rows] = await pool.query(
      'SELECT call_log_tracking_since as trackingSince FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const existingRaw = rows[0]?.trackingSince || null;

    if (existingRaw && !forceReset) {
      const existingMs = toEpochMs(existingRaw);
      return res.status(200).json({
        success: true,
        newlyEnabled: false,
        trackingSince: existingMs,
        trackingSinceIso: new Date(existingMs).toISOString(),
        message: 'Upcoming-only call log tracking is already active.',
      });
    }

    const nowMs = Date.now();
    const nowSql = toMySqlDateTime(nowMs);

    await pool.query(
      'UPDATE staff_users SET call_log_tracking_since = ? WHERE id = ?',
      [nowSql, staffId]
    );

    // Clean out any old pre-tracking logs for this employee so only upcoming calls are kept
    await pool.query(
      'DELETE FROM staff_call_logs WHERE staff_id = ? AND call_timestamp < ?',
      [staffId, nowSql]
    );

    return res.status(200).json({
      success: true,
      newlyEnabled: true,
      trackingSince: nowMs,
      trackingSinceIso: new Date(nowMs).toISOString(),
      message: 'Call log tracking enabled. Only upcoming calls from now will be stored.',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /call-logs/sync (Authenticated Staff)
 * Strictly stores ONLY upcoming calls with callTimestamp >= call_log_tracking_since.
 */
async function syncCallLogs(req, res, next) {
  try {
    await ensureCallLogsTable();

    const staffId = req.staff?.id;
    if (!staffId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const incomingLogs = Array.isArray(req.body?.logs) ? req.body.logs : [];

    // Fetch latest staff details + call_log_tracking_since anchor
    const [staffRows] = await pool.query(
      'SELECT id, employee_id, full_name, branch_location, call_log_tracking_since FROM staff_users WHERE id = ? LIMIT 1',
      [staffId]
    );
    const staffInfo = staffRows[0] || {
      id: staffId,
      employee_id: req.staff.employeeId || null,
      full_name: req.staff.fullName || req.staff.name || 'Staff',
      branch_location: req.staff.branch || '',
      call_log_tracking_since: null,
    };

    // If tracking anchor was never set yet, initialize it to NOW() and purge old pre-tracking logs
    let trackingSinceMs;
    if (!staffInfo.call_log_tracking_since) {
      trackingSinceMs = Date.now();
      const nowSql = toMySqlDateTime(trackingSinceMs);
      await pool.query(
        'UPDATE staff_users SET call_log_tracking_since = ? WHERE id = ?',
        [nowSql, staffId]
      );
      await pool.query(
        'DELETE FROM staff_call_logs WHERE staff_id = ? AND call_timestamp < ?',
        [staffId, nowSql]
      );
      return res.status(200).json({
        success: true,
        message: 'Upcoming-only call tracking initialized. Only new calls from now will be saved.',
        syncedCount: 0,
        skippedOldCount: incomingLogs.length,
        totalReceived: incomingLogs.length,
        trackingSince: trackingSinceMs,
      });
    } else {
      trackingSinceMs = toEpochMs(staffInfo.call_log_tracking_since);
    }

    if (incomingLogs.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No call logs to sync.',
        syncedCount: 0,
        skippedOldCount: 0,
        totalReceived: 0,
        trackingSince: trackingSinceMs,
      });
    }

    // Cap batch size at 500 per sync request and strictly ignore calls older than trackingSinceMs
    const batch = incomingLogs.slice(0, 500);
    const values = [];
    let skippedOldCount = 0;

    for (const item of batch) {
      const rawPhone = String(item.phoneNumber || item.number || '').trim();
      if (!rawPhone) continue;

      const rawTs = item.callTimestamp ?? item.timestamp ?? Date.now();
      const callMs = toEpochMs(rawTs);

      // Strictly skip any old call from before tracking was enabled!
      if (callMs < trackingSinceMs) {
        skippedOldCount++;
        continue;
      }

      const phone = rawPhone.slice(0, 30);
      const phoneNormalized = normalizePhone(rawPhone);
      const contactName = String(item.contactName || item.name || '').trim().slice(0, 150) || null;
      const callType = normalizeCallType(item.callType || item.type);
      const durationSeconds = Math.max(0, parseInt(item.durationSeconds ?? item.duration ?? 0, 10) || 0);
      const mysqlTs = toMySqlDateTime(callMs);
      const keySource = item.deviceCallKey || `${phone}_${callMs}_${callType}`;
      const deviceCallKey = String(keySource).trim().slice(0, 160);

      values.push([
        staffInfo.id,
        staffInfo.employee_id || null,
        staffInfo.full_name || null,
        staffInfo.branch_location || null,
        phone,
        phoneNormalized || null,
        contactName,
        callType,
        durationSeconds,
        mysqlTs,
        deviceCallKey,
      ]);
    }

    if (values.length === 0) {
      return res.status(200).json({
        success: true,
        message: skippedOldCount > 0
          ? `Skipped ${skippedOldCount} older calls before tracking started.`
          : 'No valid upcoming call logs in batch.',
        syncedCount: 0,
        skippedOldCount,
        totalReceived: incomingLogs.length,
        trackingSince: trackingSinceMs,
      });
    }

    const placeholders = values.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const flatParams = values.flat();

    const touchedPairs = [];
    const seenPairKeys = new Set();
    for (const v of values) {
      const pNorm = v[5];
      const cType = v[7];
      if (pNorm && (cType === 'MISSED' || cType === 'OUTGOING' || cType === 'INCOMING')) {
        const key = `${v[0]}|${pNorm}`;
        if (!seenPairKeys.has(key)) {
          seenPairKeys.add(key);
          touchedPairs.push({ staffId: v[0], phoneNormalized: pNorm });
        }
      }
    }

    const conn = await pool.getConnection();
    let newlyInsertedLogs = [];
    try {
      await conn.beginTransaction();
      const batchKeys = values.map((v) => v[10]);
      const [existingKeyRows] = await conn.query(
        'SELECT device_call_key FROM staff_call_logs WHERE staff_id = ? AND device_call_key IN (?)',
        [staffId, batchKeys]
      );
      const existingKeySet = new Set(existingKeyRows.map((r) => r.device_call_key));
      newlyInsertedLogs = values
        .filter((v) => !existingKeySet.has(v[10]))
        .map((v) => ({
          phoneNumber: v[4],
          phoneNormalized: v[5],
          callType: v[7],
          durationSeconds: v[8],
          callTimestamp: v[9],
        }));

      await conn.query(
        `INSERT INTO staff_call_logs
          (staff_id, employee_id, staff_name, branch_location, phone_number, phone_normalized, contact_name, call_type, duration_seconds, call_timestamp, device_call_key)
         VALUES ${placeholders}
         ON DUPLICATE KEY UPDATE
          phone_normalized = COALESCE(VALUES(phone_normalized), phone_normalized),
          contact_name = COALESCE(NULLIF(VALUES(contact_name), ''), contact_name),
          duration_seconds = GREATEST(duration_seconds, VALUES(duration_seconds)),
          staff_name = COALESCE(VALUES(staff_name), staff_name),
          branch_location = COALESCE(VALUES(branch_location), branch_location)`,
        flatParams
      );
      if (touchedPairs.length > 0) {
        await rebuildPairsInTx(conn, touchedPairs);
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
    empSummaryCache.clear();

    // Trigger automated AskEva welcome template only for genuinely new call logs (guarded by ASKEVA_AUTO_ENABLED=true)
    if (newlyInsertedLogs.length > 0) {
      setImmediate(() => {
        processNewCustomerAutoMessages(newlyInsertedLogs, staffId);
      });
    }

    return res.status(200).json({
      success: true,
      message: `Synced ${values.length} upcoming call logs successfully.`,
      syncedCount: values.length,
      skippedOldCount,
      totalReceived: incomingLogs.length,
      trackingSince: trackingSinceMs,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /call-logs (MD sees all, Lead sees own team + self, Employee sees own)
 */
async function getCallLogs(req, res, next) {
  try {
    await ensureCallLogsTable();

    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    // Company-wide Call Logs oversight: strictly MD, HR, General Manager with call_logs, or explicit all-staff oversight permissions
    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('call_logs_all') ||
      perms.includes('reports_all') ||
      perms.includes('reports_employee') ||
      (roleUpper === 'GENERAL_MANAGER' && perms.includes('call_logs'));

    const managedTeamIds = await getManagedTeamIds(callerId, req.staff);
    const hasManagedTeams = managedTeamIds.length > 0;

    // Team lead (sees own team members + self)
    const isLead = !isMD && ['TEAM_LEAD', 'LEAD'].includes(roleUpper);

    // Single individual employee (ONLY ever sees their own call logs)
    const isSingleEmployee = !isMD && !isLead && !hasManagedTeams;

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '100', 10)));
    const offset = (page - 1) * limit;

    const { staffId, type, status, q, from, to, mineOnly } = req.query;

    const baseWhere = [];
    const baseParams = [];

    // Role scoping
    if (staffId === 'MINE' || mineOnly === 'true' || mineOnly === true) {
      // Any user (MD, Manager, Lead, Employee) can track their own call logs exclusively
      baseWhere.push('cl.staff_id = ?');
      baseParams.push(callerId);
    } else if (isSingleEmployee) {
      // Single employee ALWAYS only sees their own call logs
      baseWhere.push('cl.staff_id = ?');
      baseParams.push(callerId);
    } else if (!isMD && (isLead || hasManagedTeams)) {
      if (staffId && staffId !== 'ALL') {
        baseWhere.push('cl.staff_id = ?');
        baseParams.push(staffId);
      } else if (hasManagedTeams) {
        // Multi-team manager: view all members across all their managed teams + caller's own logs
        baseWhere.push('(cl.staff_id = ? OR s.team_id IN (?))');
        baseParams.push(callerId, managedTeamIds);
      } else {
        const [teamRows] = await pool.query('SELECT id FROM teams WHERE lead_id = ?', [callerId]);
        const teamIds = teamRows.map((t) => t.id);
        if (teamIds.length > 0) {
          baseWhere.push(`(cl.staff_id = ? OR s.team_id IN (${teamIds.map(() => '?').join(',')}))`);
          baseParams.push(callerId, ...teamIds);
        } else {
          baseWhere.push('cl.staff_id = ?');
          baseParams.push(callerId);
        }
      }
    } else if (isMD) {
      if (staffId && staffId !== 'ALL') {
        baseWhere.push('cl.staff_id = ?');
        baseParams.push(staffId);
      }
    }

    const fUtc = from ? istDayStartUtcSql(from, 0) : null;
    const tUtc = to ? istDayStartUtcSql(to, 1) : null;

    if (from) {
      baseWhere.push('cl.call_timestamp >= ?');
      baseParams.push(fUtc || `${String(from).trim()} 00:00:00`);
    }
    if (to) {
      baseWhere.push(tUtc ? 'cl.call_timestamp < ?' : 'cl.call_timestamp <= ?');
      baseParams.push(tUtc || `${String(to).trim()} 23:59:59`);
    }
    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      baseWhere.push('(cl.phone_number LIKE ? OR cl.contact_name LIKE ? OR cl.staff_name LIKE ? OR s.full_name LIKE ?)');
      baseParams.push(term, term, term, term);
    }

    const baseWhereSql = baseWhere.length > 0 ? `WHERE ${baseWhere.join(' AND ')}` : '';

    const [summaryRows] = await pool.query(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN cl.call_type = 'INCOMING' THEN 1 ELSE 0 END) as incoming,
         SUM(CASE WHEN cl.call_type = 'OUTGOING' THEN 1 ELSE 0 END) as outgoing,
         SUM(CASE WHEN cl.call_type = 'MISSED' THEN 1 ELSE 0 END) as missed,
         SUM(CASE WHEN cl.call_type = 'REJECTED' THEN 1 ELSE 0 END) as rejected,
         SUM(CASE WHEN cl.is_added_to_entry = 1 THEN 1 ELSE 0 END) as logged,
         SUM(CASE WHEN cl.is_added_to_entry = 0 THEN 1 ELSE 0 END) as pending
       FROM staff_call_logs cl
       LEFT JOIN staff_users s ON cl.staff_id = s.id
       ${baseWhereSql}`,
      baseParams
    );

    // Reconnect cycle counts from reconnect_cycles (scoped like call list; pending ignores date filter)
    const rcWhere = [];
    const rcParams = [];
    if (staffId === 'MINE' || mineOnly === 'true' || mineOnly === true || isSingleEmployee) {
      rcWhere.push('rc.staff_id = ?');
      rcParams.push(callerId);
    } else if (!isMD && (isLead || hasManagedTeams)) {
      if (staffId && staffId !== 'ALL') {
        rcWhere.push('rc.staff_id = ?');
        rcParams.push(staffId);
      } else if (hasManagedTeams) {
        rcWhere.push('(rc.staff_id = ? OR s.team_id IN (?))');
        rcParams.push(callerId, managedTeamIds);
      } else {
        const [tRows] = await pool.query('SELECT id FROM teams WHERE lead_id = ?', [callerId]);
        const tIds = tRows.map((t) => t.id);
        if (tIds.length > 0) {
          rcWhere.push(`(rc.staff_id = ? OR s.team_id IN (${tIds.map(() => '?').join(',')}))`);
          rcParams.push(callerId, ...tIds);
        } else {
          rcWhere.push('rc.staff_id = ?');
          rcParams.push(callerId);
        }
      }
    } else if (isMD && staffId && staffId !== 'ALL') {
      rcWhere.push('rc.staff_id = ?');
      rcParams.push(staffId);
    }

    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      rcWhere.push('(rc.phone_normalized LIKE ? OR s.full_name LIKE ?)');
      rcParams.push(term, term);
    }

    const closedConds = ["rc.status = 'CLOSED'"];
    const closedParams = [];
    if (from) {
      closedConds.push('rc.closed_at >= ?');
      closedParams.push(fUtc || `${String(from).trim()} 00:00:00`);
    }
    if (to) {
      closedConds.push(tUtc ? 'rc.closed_at < ?' : 'rc.closed_at <= ?');
      closedParams.push(tUtc || `${String(to).trim()} 23:59:59`);
    }
    const closedExpr = closedConds.join(' AND ');
    rcWhere.push(`(rc.status = 'OPEN' OR (${closedExpr}))`);

    const needRcStaffJoin = Boolean(q && q.trim()) || (!isMD && (isLead || hasManagedTeams) && !(staffId && staffId !== 'ALL'));
    const [rcRows] = await pool.query(
      `SELECT
         SUM(CASE WHEN rc.status = 'OPEN' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN ${closedExpr} THEN 1 ELSE 0 END) AS successful
       FROM reconnect_cycles rc
       ${needRcStaffJoin ? 'LEFT JOIN staff_users s ON rc.staff_id = s.id' : ''}
       WHERE ${rcWhere.join(' AND ')}`,
      [...closedParams, ...rcParams, ...closedParams]
    );

    const rcPending = Number(rcRows[0]?.pending || 0);
    const rcSuccessful = Number(rcRows[0]?.successful || 0);

    const summary = {
      total: Number(summaryRows[0]?.total || 0),
      incoming: Number(summaryRows[0]?.incoming || 0),
      outgoing: Number(summaryRows[0]?.outgoing || 0),
      missed: Number(summaryRows[0]?.missed || 0),
      rejected: Number(summaryRows[0]?.rejected || 0),
      logged: Number(summaryRows[0]?.logged || 0),
      pending: Number(summaryRows[0]?.pending || 0),
      reconnect: {
        uniqueCustomers: rcSuccessful + rcPending,
        successful: rcSuccessful,
        pending: rcPending,
      },
    };

    const listWhere = [...baseWhere];
    const listParams = [...baseParams];

    if (type && type.toUpperCase() !== 'ALL') {
      listWhere.push('cl.call_type = ?');
      listParams.push(type.toUpperCase());
    }
    if (status && status.toUpperCase() === 'LOGGED') {
      listWhere.push('cl.is_added_to_entry = 1');
    } else if (status && status.toUpperCase() === 'PENDING') {
      listWhere.push('cl.is_added_to_entry = 0');
    }

    const listWhereSql = listWhere.length > 0 ? `WHERE ${listWhere.join(' AND ')}` : '';
    const hasSubFilter = (type && type.toUpperCase() !== 'ALL') || (status && ['LOGGED', 'PENDING'].includes(status.toUpperCase()));

    let filteredTotal = summary.total;
    if (hasSubFilter) {
      const [countRows] = await pool.query(
        `SELECT COUNT(*) as total
         FROM staff_call_logs cl
         LEFT JOIN staff_users s ON cl.staff_id = s.id
         ${listWhereSql}`,
        listParams
      );
      filteredTotal = Number(countRows[0]?.total || 0);
    }

    const [rows] = await pool.query(
      `SELECT
         cl.id,
         cl.staff_id as staffId,
         COALESCE(s.employee_id, cl.employee_id) as employeeId,
         COALESCE(s.full_name, cl.staff_name) as staffName,
         COALESCE(s.branch_location, cl.branch_location) as branch,
         s.department as department,
         s.designation as designation,
         cl.phone_number as phoneNumber,
         cl.contact_name as contactName,
         cl.call_type as callType,
         cl.duration_seconds as durationSeconds,
         cl.call_timestamp as callTimestamp,
         cl.is_added_to_entry as isAddedToEntry,
         cl.crm_report_id as crmReportId,
         cl.synced_at as syncedAt
       FROM staff_call_logs cl
       LEFT JOIN staff_users s ON cl.staff_id = s.id
       ${listWhereSql}
       ORDER BY cl.call_timestamp DESC, cl.id DESC
       LIMIT ? OFFSET ?`,
      [...listParams, limit, offset]
    );

    let staffList = [];
    if (isMD || isLead || hasManagedTeams) {
      let sRows = [];
      if (isMD) {
        [sRows] = await pool.query(
          `SELECT s.id, s.full_name as name, s.employee_id as employeeId
           FROM staff_users s
           WHERE s.is_active = 1
             AND EXISTS (SELECT 1 FROM staff_call_logs cl WHERE cl.staff_id = s.id)
           ORDER BY s.full_name ASC`
        );
      } else {
        let staffFilterWhere = '';
        let staffFilterParams = [];
        if (hasManagedTeams) {
          staffFilterWhere = 'WHERE cl.staff_id = ? OR s.team_id IN (?)';
          staffFilterParams = [callerId, managedTeamIds];
        } else {
          staffFilterWhere = `WHERE cl.staff_id = ${pool.escape(callerId)} OR s.team_id IN (SELECT id FROM teams WHERE lead_id = ${pool.escape(callerId)})`;
        }
        [sRows] = await pool.query(
          `SELECT DISTINCT cl.staff_id as id, s.full_name as name, s.employee_id as employeeId
           FROM staff_call_logs cl
           INNER JOIN staff_users s ON cl.staff_id = s.id AND s.is_active = 1
           ${staffFilterWhere}
           ORDER BY name ASC`,
          staffFilterParams
        );
      }
      staffList = sRows.map((r) => ({
        id: String(r.id),
        staffId: r.employeeId || String(r.id),
        employeeId: r.employeeId || '',
        name: r.name || 'Staff',
        staffName: r.name || 'Staff',
      }));

      // Ensure caller is present in staffList and labeled as Me
      const callerItem = {
        id: String(callerId),
        staffId: req.staff.employeeId || String(callerId),
        employeeId: req.staff.employeeId || '',
        name: `${req.staff.fullName || req.staff.name || 'Me'} (Me)`,
        staffName: `${req.staff.fullName || req.staff.name || 'Me'} (Me)`,
        isMe: true,
      };
      const meIdx = staffList.findIndex((s) => String(s.id) === String(callerId));
      if (meIdx >= 0) {
        staffList[meIdx] = callerItem;
      } else {
        staffList.unshift(callerItem);
      }
    }

    return res.status(200).json({
      success: true,
      summary,
      staffList,
      pagination: {
        total: filteredTotal,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      },
      data: rows.map((r) => ({
        id: String(r.id),
        staffId: String(r.staffId),
        employeeId: r.employeeId || '',
        staffName: r.staffName || 'Staff',
        branch: r.branch || '',
        department: r.department || '',
        designation: r.designation || '',
        phone: r.phoneNumber,
        phoneNumber: r.phoneNumber,
        contactName: r.contactName || '',
        type: String(r.callType || 'unknown').toLowerCase(),
        callType: r.callType || 'UNKNOWN',
        duration: Number(r.durationSeconds || 0),
        durationSeconds: Number(r.durationSeconds || 0),
        calledAt: r.callTimestamp,
        callTimestamp: r.callTimestamp,
        logged: Boolean(r.isAddedToEntry),
        isAddedToEntry: Boolean(r.isAddedToEntry),
        reportId: r.crmReportId || null,
        crmReportId: r.crmReportId || null,
        syncedAt: r.syncedAt,
      })),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /call-logs/:id/mark-logged
 */
async function markCallLogLogged(req, res, next) {
  try {
    await ensureCallLogsTable();

    const id = req.params.id;
    const reportId = req.body?.reportId ? String(req.body.reportId).slice(0, 64) : null;
    const callerId = req.staff?.id;
    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) || perms.includes('*');

    let updateSql = 'UPDATE staff_call_logs SET is_added_to_entry = 1, crm_report_id = COALESCE(?, crm_report_id) WHERE id = ?';
    let updateParams = [reportId, id];
    if (!isMD && callerId) {
      updateSql += ' AND staff_id = ?';
      updateParams.push(callerId);
    }

    const [result] = await pool.query(updateSql, updateParams);

    if (result.affectedRows === 0) {
      const [existing] = await pool.query('SELECT staff_id FROM staff_call_logs WHERE id = ? LIMIT 1', [id]);
      if (existing.length > 0 && String(existing[0].staff_id) !== String(callerId)) {
        return res.status(403).json({
          success: false,
          message: 'Only the employee who received or made this call can add it to call entry.',
        });
      }
      return res.status(404).json({ success: false, message: 'Call log not found.' });
    }

    return res.status(200).json({
      success: true,
      message: 'Call log marked as added to CRM Call Entry.',
      data: { id: String(id), isAddedToEntry: true, crmReportId: reportId },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /call-logs/clear-old (MD/Admin only)
 * Clears previously synced test/old call logs and sets tracking anchor to NOW()
 * so only upcoming calls are recorded going forward.
 */
async function clearOldCallLogs(req, res, next) {
  try {
    await ensureCallLogsTable();
    const targetStaffId = req.query.staffId || req.body?.staffId || null;
    const nowSql = toMySqlDateTime(Date.now());

    if (targetStaffId && targetStaffId !== 'ALL') {
      const [del] = await pool.query(
        'DELETE FROM staff_call_logs WHERE staff_id = ? AND reconnect_cycle_id IS NULL',
        [targetStaffId]
      );
      await pool.query('UPDATE staff_users SET call_log_tracking_since = ? WHERE id = ?', [nowSql, targetStaffId]);
      empSummaryCache.clear();
      return res.status(200).json({
        success: true,
        deletedCount: del.affectedRows || 0,
        message: `Cleared ${del.affectedRows || 0} old call logs for employee (reconnect cycle logs preserved) and anchored upcoming-only tracking from now.`,
      });
    }

    const [del] = await pool.query('DELETE FROM staff_call_logs WHERE reconnect_cycle_id IS NULL');
    await pool.query('UPDATE staff_users SET call_log_tracking_since = ? WHERE call_log_tracking_since IS NOT NULL', [nowSql]);
    empSummaryCache.clear();
    return res.status(200).json({
      success: true,
      deletedCount: del.affectedRows || 0,
      message: `Cleared ${del.affectedRows || 0} old call logs (reconnect cycle logs preserved). Only upcoming calls will be recorded going forward.`,
    });
  } catch (err) {
    next(err);
  }
}

const empSummaryCache = new Map();

function istDayStartUtcSql(ymd, addDays = 0) {
  const baseMs = Date.parse(`${String(ymd).trim()}T00:00:00+05:30`);
  if (Number.isNaN(baseMs)) return null;
  return toMySqlDateTime(baseMs + addDays * 86400000);
}

function todayIstYmd() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

/**
 * GET /call-logs/employee-summary (MD / GM / Sales Head / Company-wide call logs oversight)
 * Aggregates per-employee call log metrics and reconnect numbers directly on the server.
 */
async function getCallLogsEmployeeSummary(req, res, next) {
  try {
    await ensureCallLogsTable();
    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    const isAllowed = [
      'ADMIN', 'SUPER_ADMIN', 'MD', 'HR',
      'GENERAL_MANAGER', 'SALES_HEAD', 'HEAD_MANAGER', 'SALES_MANAGER',
    ].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('call_logs_all') ||
      perms.includes('reports_all') ||
      perms.includes('reports_employee');

    if (!isAllowed) {
      return res.status(403).json({ success: false, message: 'Forbidden. Company-wide call log access required.' });
    }

    const todayIst = todayIstYmd();
    const fromYmd = (req.query.from && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from).trim()))
      ? String(req.query.from).trim()
      : todayIst;
    const toYmd = (req.query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to).trim()))
      ? String(req.query.to).trim()
      : fromYmd;

    const rawStaffId = req.query.staffId ? String(req.query.staffId).trim() : '';
    const filterStaffId = rawStaffId && rawStaffId !== 'ALL'
      ? (rawStaffId === 'MINE' ? String(callerId) : rawStaffId)
      : '';
    const q = req.query.q ? String(req.query.q).trim() : '';

    const cacheKey = `${fromYmd}|${toYmd}|${filterStaffId}|${q}`;
    const cached = empSummaryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return res.status(200).json(cached.payload);
    }

    const fromTs = istDayStartUtcSql(fromYmd, 0);
    const toTsExclusive = istDayStartUtcSql(toYmd, 1);

    const where = [];
    const params = [];
    if (fromTs) {
      where.push('cl.call_timestamp >= ?');
      params.push(fromTs);
    }
    if (toTsExclusive) {
      where.push('cl.call_timestamp < ?');
      params.push(toTsExclusive);
    }
    if (filterStaffId) {
      where.push('cl.staff_id = ?');
      params.push(filterStaffId);
    }
    if (q) {
      const term = `%${q}%`;
      where.push('(cl.phone_number LIKE ? OR cl.contact_name LIKE ? OR cl.staff_name LIKE ? OR s.full_name LIKE ?)');
      params.push(term, term, term, term);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const needStaffJoin = Boolean(q);

    const [countRows] = await pool.query(
      `SELECT
         cl.staff_id as staffId,
         COUNT(*) as total,
         SUM(CASE WHEN cl.call_type = 'INCOMING' THEN 1 ELSE 0 END) as incoming,
         SUM(CASE WHEN cl.call_type = 'OUTGOING' THEN 1 ELSE 0 END) as outgoing,
         SUM(CASE WHEN cl.call_type = 'MISSED' THEN 1 ELSE 0 END) as missed,
         SUM(CASE WHEN cl.call_type = 'REJECTED' THEN 1 ELSE 0 END) as rejected,
         SUM(CASE WHEN cl.duration_seconds > 30 THEN 1 ELSE 0 END) as over30,
         SUM(CASE WHEN cl.duration_seconds > 30 AND cl.is_added_to_entry = 0 THEN 1 ELSE 0 END) as over30NoEntry,
         SUM(CASE WHEN cl.call_type IN ('INCOMING', 'OUTGOING') AND cl.duration_seconds = 0 THEN 1 ELSE 0 END) as zero,
         COALESCE(SUM(CASE WHEN cl.call_type NOT IN ('MISSED', 'REJECTED') THEN cl.duration_seconds ELSE 0 END), 0) as talkSec,
         SUM(CASE WHEN cl.is_added_to_entry = 1 THEN 1 ELSE 0 END) as logged,
         SUM(CASE WHEN cl.is_added_to_entry = 0 THEN 1 ELSE 0 END) as pending
       FROM staff_call_logs cl
       ${needStaffJoin ? 'LEFT JOIN staff_users s ON cl.staff_id = s.id' : ''}
       ${whereSql}
       GROUP BY cl.staff_id`,
      params
    );

    const rcWhere = [];
    const rcSelectParams = [];
    const rcWhereParams = [];

    let closedExpr = "rc.status = 'CLOSED'";
    const closedRangeParams = [];
    if (fromTs && toTsExclusive) {
      closedExpr = "rc.status = 'CLOSED' AND rc.closed_at >= ? AND rc.closed_at < ?";
      closedRangeParams.push(fromTs, toTsExclusive);
    }

    rcWhere.push(`(rc.status = 'OPEN' OR (${closedExpr}))`);
    rcWhereParams.push(...closedRangeParams);

    if (filterStaffId) {
      rcWhere.push('rc.staff_id = ?');
      rcWhereParams.push(filterStaffId);
    }
    if (q) {
      const term = `%${q}%`;
      rcWhere.push('(rc.phone_normalized LIKE ? OR s.full_name LIKE ?)');
      rcWhereParams.push(term, term);
    }

    rcSelectParams.push(...closedRangeParams, ...closedRangeParams);

    const [cycleRows] = await pool.query(
      `SELECT
         rc.staff_id AS staffId,
         SUM(CASE WHEN rc.status = 'OPEN' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN ${closedExpr} THEN 1 ELSE 0 END) AS successful,
         COALESCE(SUM(CASE WHEN rc.status = 'OPEN' OR (${closedExpr}) THEN rc.attempt_count ELSE 0 END), 0) AS attempts
       FROM reconnect_cycles rc
       ${needStaffJoin ? 'LEFT JOIN staff_users s ON rc.staff_id = s.id' : ''}
       WHERE ${rcWhere.join(' AND ')}
       GROUP BY rc.staff_id`,
      [...rcSelectParams, ...rcWhereParams]
    );

    const byStaff = new Map(
      cycleRows.map((r) => {
        const pending = Number(r.pending || 0);
        const successful = Number(r.successful || 0);
        return [
          String(r.staffId),
          {
            uniqueCustomers: successful + pending,
            attempts: Number(r.attempts || 0),
            successful,
            pending,
          },
        ];
      })
    );

    const [activeStaffRows] = await pool.query(
      `SELECT id, employee_id as employeeId, full_name as name, COALESCE(designation, '') as designation, COALESCE(role, '') as role
       FROM staff_users
       WHERE is_active = 1
       ORDER BY full_name ASC`
    );

    const staffList = activeStaffRows.map((s) => ({
      id: String(s.id),
      name: s.name || 'Staff',
      employeeId: s.employeeId || '',
      designation: s.designation || '',
      role: s.role || '',
    }));

    const countsByStaff = new Map(countRows.map((r) => [String(r.staffId), r]));
    const summary = { total: 0, incoming: 0, outgoing: 0, missed: 0, rejected: 0, logged: 0, pending: 0 };

    const targetStaff = filterStaffId
      ? staffList.filter((s) => s.id === filterStaffId)
      : staffList;

    // Include any staff_id present in call logs even if inactive/missing from activeStaffRows
    const includedIds = new Set(targetStaff.map((s) => s.id));
    if (!filterStaffId) {
      for (const r of countRows) {
        const sid = String(r.staffId);
        if (!includedIds.has(sid)) {
          targetStaff.push({ id: sid, name: 'Staff', employeeId: '', designation: '', role: '' });
          includedIds.add(sid);
        }
      }
    }

    const data = targetStaff.map((s) => {
      const c = countsByStaff.get(s.id);
      const rc = (byStaff instanceof Map ? byStaff.get(s.id) : byStaff?.[s.id]) || {
        uniqueCustomers: 0, attempts: 0, successful: 0, pending: 0,
      };
      const total = Number(c?.total || 0);
      const incoming = Number(c?.incoming || 0);
      const outgoing = Number(c?.outgoing || 0);
      const missed = Number(c?.missed || 0);
      const rejected = Number(c?.rejected || 0);
      const logged = Number(c?.logged || 0);
      const pendingLog = Number(c?.pending || 0);

      summary.total += total;
      summary.incoming += incoming;
      summary.outgoing += outgoing;
      summary.missed += missed;
      summary.rejected += rejected;
      summary.logged += logged;
      summary.pending += pendingLog;

      return {
        id: s.id,
        name: s.name,
        employeeId: s.employeeId,
        designation: s.designation,
        role: s.role,
        total,
        incoming,
        outgoing,
        missed,
        rejected,
        uniqueCustomers: Number(rc.uniqueCustomers || 0),
        attempts: Number(rc.attempts || 0),
        successful: Number(rc.successful || 0),
        pending: Number(rc.pending || 0),
        reconnected: Number(rc.successful || 0),
        over30: Number(c?.over30 || 0),
        over30NoEntry: Number(c?.over30NoEntry || 0),
        zero: Number(c?.zero || 0),
        pendingEntry: pendingLog,
        talkSec: Number(c?.talkSec || 0),
      };
    });

    const payload = { success: true, staffList, summary, data };
    const ttlMs = toYmd < todayIst ? 45000 : 15000;
    empSummaryCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, payload });
    if (empSummaryCache.size > 100) {
      const firstKey = empSummaryCache.keys().next().value;
      if (firstKey) empSummaryCache.delete(firstKey);
    }

    return res.status(200).json(payload);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /call-logs/reconnect-cycles (MD sees all, Lead sees own team + self, Employee sees own)
 */
async function getReconnectCycles(req, res, next) {
  try {
    await ensureCallLogsTable();

    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Staff authentication required.' });
    }

    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('call_logs_all') ||
      perms.includes('reports_all') ||
      perms.includes('reports_employee') ||
      (roleUpper === 'GENERAL_MANAGER' && perms.includes('call_logs'));

    const managedTeamIds = await getManagedTeamIds(callerId, req.staff);
    const hasManagedTeams = managedTeamIds.length > 0;
    const isLead = !isMD && ['TEAM_LEAD', 'LEAD'].includes(roleUpper);
    const isSingleEmployee = !isMD && !isLead && !hasManagedTeams;

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const offset = (page - 1) * limit;

    const { status, staffId, from, to } = req.query;
    const where = [];
    const params = [];

    if (staffId === 'MINE' || isSingleEmployee) {
      where.push('rc.staff_id = ?');
      params.push(callerId);
    } else if (!isMD && (isLead || hasManagedTeams)) {
      if (staffId && staffId !== 'ALL') {
        where.push('rc.staff_id = ?');
        params.push(staffId);
      } else if (hasManagedTeams) {
        where.push('(rc.staff_id = ? OR s.team_id IN (?))');
        params.push(callerId, managedTeamIds);
      } else {
        const [teamRows] = await pool.query('SELECT id FROM teams WHERE lead_id = ?', [callerId]);
        const teamIds = teamRows.map((t) => t.id);
        if (teamIds.length > 0) {
          where.push(`(rc.staff_id = ? OR s.team_id IN (${teamIds.map(() => '?').join(',')}))`);
          params.push(callerId, ...teamIds);
        } else {
          where.push('rc.staff_id = ?');
          params.push(callerId);
        }
      }
    } else if (isMD && staffId && staffId !== 'ALL') {
      where.push('rc.staff_id = ?');
      params.push(staffId);
    }

    const statusUpper = status ? String(status).trim().toUpperCase() : '';
    if (statusUpper === 'OPEN' || statusUpper === 'CLOSED') {
      where.push('rc.status = ?');
      params.push(statusUpper);
    }

    const fUtc = from ? istDayStartUtcSql(from, 0) : null;
    const tUtc = to ? istDayStartUtcSql(to, 1) : null;
    if (statusUpper !== 'OPEN' && (from || to)) {
      const closedConds = [];
      if (from) {
        closedConds.push('rc.closed_at >= ?');
        params.push(fUtc || `${String(from).trim()} 00:00:00`);
      }
      if (to) {
        closedConds.push(tUtc ? 'rc.closed_at < ?' : 'rc.closed_at <= ?');
        params.push(tUtc || `${String(to).trim()} 23:59:59`);
      }
      if (statusUpper === 'CLOSED') {
        where.push(closedConds.join(' AND '));
      } else {
        where.push(`(rc.status = 'OPEN' OR (${closedConds.join(' AND ')}))`);
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const needStaffJoin = !isMD && (isLead || hasManagedTeams) && !(staffId && staffId !== 'ALL');

    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM reconnect_cycles rc
       ${needStaffJoin ? 'LEFT JOIN staff_users s ON rc.staff_id = s.id' : ''}
       ${whereSql}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);

    const [rows] = await pool.query(
      `SELECT
         rc.id,
         rc.staff_id AS staffId,
         rc.phone_normalized AS phoneNumber,
         rc.status,
         rc.missed_count AS missedCount,
         rc.attempt_count AS attemptCount,
         rc.first_missed_at AS firstMissedAt,
         rc.last_missed_at AS lastMissedAt,
         rc.closed_at AS closedAt,
         rc.closed_by_call_log_id AS closedByCallLogId
       FROM reconnect_cycles rc
       ${needStaffJoin ? 'LEFT JOIN staff_users s ON rc.staff_id = s.id' : ''}
       ${whereSql}
       ORDER BY rc.status ASC, rc.last_missed_at DESC, rc.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const cycleIds = rows.map((r) => r.id);
    const missedByCycle = new Map();
    if (cycleIds.length > 0) {
      const ph = cycleIds.map(() => '?').join(', ');
      const [missedRows] = await pool.query(
        `SELECT id, reconnect_cycle_id AS cycleId
         FROM staff_call_logs
         WHERE reconnect_cycle_id IN (${ph}) AND call_type = 'MISSED'
         ORDER BY call_timestamp ASC, id ASC`,
        cycleIds
      );
      for (const mr of missedRows) {
        if (!missedByCycle.has(mr.cycleId)) missedByCycle.set(mr.cycleId, []);
        missedByCycle.get(mr.cycleId).push(mr.id);
      }
    }

    const data = rows.map((r) => ({
      ...r,
      missedCallLogIds: missedByCycle.get(r.id) || [],
    }));

    return res.status(200).json({
      success: true,
      data,
      pagination: { page, limit, total },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getTrackingStatus,
  enableTracking,
  syncCallLogs,
  getCallLogs,
  getCallLogsEmployeeSummary,
  getReconnectCycles,
  markCallLogLogged,
  clearOldCallLogs,
};
