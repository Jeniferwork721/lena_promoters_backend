const DEFAULT_MIN_TALK_SEC = (() => {
  const raw = Number(process.env.RECONNECT_MIN_TALK_SEC ?? process.env.MIN_TALK_SEC ?? 1);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
})();

/**
 * Normalize a phone number to its last 10 digits (digits only).
 */
function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function toSortMs(ts) {
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  const s = String(ts || '').trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
    const ms = Date.parse(s.replace(' ', 'T') + 'Z');
    if (!Number.isNaN(ms)) return ms;
  }
  const ms = Date.parse(s);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Pure state-machine that computes reconnect cycles for ONE (staffId, phoneNormalized) pair.
 * Cycles are continuous across midnight and only close on answered INCOMING or OUTGOING (>= minTalkSec).
 */
function buildCyclesFromLogs(logs, staffId, phoneNormalized, minTalkSec = DEFAULT_MIN_TALK_SEC) {
  if (!Array.isArray(logs) || logs.length === 0 || !phoneNormalized) {
    return [];
  }

  const sorted = [...logs].sort((a, b) => {
    const ta = toSortMs(a.callTimestamp ?? a.call_timestamp);
    const tb = toSortMs(b.callTimestamp ?? b.call_timestamp);
    if (ta !== tb) return ta - tb;
    const ma = String(a.callType ?? a.call_type ?? '').toUpperCase() === 'MISSED' ? 0 : 1;
    const mb = String(b.callType ?? b.call_type ?? '').toUpperCase() === 'MISSED' ? 0 : 1;
    if (ma !== mb) return ma - mb;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const cycles = [];
  let openCycle = null;

  for (const log of sorted) {
    const type = String(log.callType ?? log.call_type ?? '').toUpperCase();
    const dur = Number(log.durationSeconds ?? log.duration_seconds ?? 0) || 0;
    const ts = log.callTimestamp ?? log.call_timestamp;
    const logId = log.id;

    if (type === 'MISSED') {
      if (!openCycle) {
        openCycle = {
          staffId,
          phoneNormalized,
          status: 'OPEN',
          firstMissedAt: ts,
          lastMissedAt: ts,
          missedCount: 1,
          attemptCount: 0,
          closedAt: null,
          closedByCallLogId: null,
          openKey: `${staffId}|${phoneNormalized}`,
          logIds: [logId],
        };
        cycles.push(openCycle);
      } else {
        openCycle.missedCount += 1;
        openCycle.lastMissedAt = ts;
        openCycle.logIds.push(logId);
      }
      continue;
    }

    if (!openCycle) continue;

    if (type === 'OUTGOING') {
      openCycle.attemptCount += 1;
      openCycle.logIds.push(logId);
      if (dur >= minTalkSec) {
        openCycle.status = 'CLOSED';
        openCycle.closedAt = ts;
        openCycle.closedByCallLogId = logId;
        openCycle.openKey = null;
        openCycle = null;
      }
    } else if (type === 'INCOMING' && dur >= minTalkSec) {
      openCycle.logIds.push(logId);
      openCycle.status = 'CLOSED';
      openCycle.closedAt = ts;
      openCycle.closedByCallLogId = logId;
      openCycle.openKey = null;
      openCycle = null;
    }
  }

  return cycles;
}

/**
 * Rebuild all reconnect_cycles for the given (staffId, phoneNormalized) pairs inside an active transaction.
 */
async function rebuildPairsInTx(conn, pairs, minTalkSec = DEFAULT_MIN_TALK_SEC) {
  const uniquePairs = new Map();
  for (const p of pairs) {
    const sid = Number(p.staffId);
    const phone = normalizePhone(p.phoneNormalized);
    if (!sid || !phone) continue;
    uniquePairs.set(`${sid}|${phone}`, { staffId: sid, phoneNormalized: phone });
  }

  for (const { staffId, phoneNormalized } of uniquePairs.values()) {
    await conn.query(
      'UPDATE staff_call_logs SET reconnect_cycle_id = NULL WHERE staff_id = ? AND phone_normalized = ?',
      [staffId, phoneNormalized]
    );
    await conn.query(
      'DELETE FROM reconnect_cycles WHERE staff_id = ? AND phone_normalized = ?',
      [staffId, phoneNormalized]
    );

    const [logs] = await conn.query(
      `SELECT id, call_type, duration_seconds, call_timestamp
       FROM staff_call_logs
       WHERE staff_id = ? AND phone_normalized = ?
         AND call_type IN ('MISSED', 'OUTGOING', 'INCOMING')
       ORDER BY call_timestamp ASC, (call_type = 'MISSED') DESC, id ASC`,
      [staffId, phoneNormalized]
    );

    const cycles = buildCyclesFromLogs(logs, staffId, phoneNormalized, minTalkSec);
    for (const c of cycles) {
      const [ins] = await conn.query(
        `INSERT INTO reconnect_cycles
          (staff_id, phone_normalized, status, first_missed_at, last_missed_at,
           missed_count, attempt_count, closed_at, closed_by_call_log_id, open_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.staffId,
          c.phoneNormalized,
          c.status,
          c.firstMissedAt,
          c.lastMissedAt,
          c.missedCount,
          c.attemptCount,
          c.closedAt,
          c.closedByCallLogId,
          c.openKey,
        ]
      );
      const cycleId = ins.insertId;
      if (c.logIds.length > 0) {
        const placeholders = c.logIds.map(() => '?').join(', ');
        await conn.query(
          `UPDATE staff_call_logs SET reconnect_cycle_id = ? WHERE id IN (${placeholders})`,
          [cycleId, ...c.logIds]
        );
      }
    }
  }
}

/**
 * Ensure phone_normalized, reconnect_cycle_id, indexes, and reconnect_cycles table exist.
 */
async function ensureReconnectSchema(pool) {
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
}

/**
 * One-time backfill: populate phone_normalized for existing rows and rebuild every pair with a MISSED log.
 */
async function backfillReconnectCycles(pool, minTalkSec = DEFAULT_MIN_TALK_SEC) {
  await ensureReconnectSchema(pool);
  const [nullRows] = await pool.query(
    'SELECT id, phone_number FROM staff_call_logs WHERE phone_normalized IS NULL'
  );

  for (let i = 0; i < nullRows.length; i += 500) {
    const chunk = nullRows.slice(i, i + 500);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const r of chunk) {
        await conn.query(
          'UPDATE staff_call_logs SET phone_normalized = ? WHERE id = ?',
          [normalizePhone(r.phone_number), r.id]
        );
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  const [pairs] = await pool.query(
    `SELECT DISTINCT staff_id AS staffId, phone_normalized AS phoneNormalized
     FROM staff_call_logs
     WHERE call_type = 'MISSED' AND phone_normalized IS NOT NULL AND phone_normalized != ''`
  );

  for (let i = 0; i < pairs.length; i += 50) {
    const chunk = pairs.slice(i, i + 50);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await rebuildPairsInTx(conn, chunk, minTalkSec);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  return { normalizedCount: nullRows.length, pairsRebuilt: pairs.length };
}

module.exports = {
  DEFAULT_MIN_TALK_SEC,
  normalizePhone,
  ensureReconnectSchema,
  buildCyclesFromLogs,
  rebuildPairsInTx,
  backfillReconnectCycles,
};
