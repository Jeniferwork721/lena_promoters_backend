const https = require('https');
const { pool } = require('../config/db');
const { normalizePhone } = require('../utils/reconnectCycles');

let tableEnsured = false;

async function ensureAskEvaSentTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`askeva_sent_customers\` (
      \`phone_normalized\` VARCHAR(15) PRIMARY KEY,
      \`to_number\` VARCHAR(20) NOT NULL,
      \`template_name\` VARCHAR(150) NOT NULL,
      \`first_staff_id\` INT NULL,
      \`first_call_type\` VARCHAR(20) NULL,
      \`status\` ENUM('PENDING', 'SENT', 'FAILED') NOT NULL DEFAULT 'PENDING',
      \`response_json\` TEXT NULL,
      \`sent_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableEnsured = true;
}

function postAskEva(token, payload) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload);
    const url = new URL(`https://backend.askeva.io/v1/message/send-message?token=${encodeURIComponent(token)}`);
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch (_) {
            parsed = { raw: data };
          }
          resolve({ status: res.statusCode || 500, data: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('AskEva API request timed out'));
    });
    req.write(bodyStr);
    req.end();
  });
}

function buildAskEvaTemplatePayload({
  to,
  templateName,
  languageCode = 'en',
  videoUrl = '',
  bodyParameters = [],
  flowToken = '',
}) {
  const components = [];
  const cleanVideo = String(videoUrl || '').trim();
  if (cleanVideo) {
    components.push({
      type: 'header',
      parameters: [
        {
          type: 'video',
          video: { link: cleanVideo },
        },
      ],
    });
  }
  const cleanParams = (Array.isArray(bodyParameters) ? bodyParameters : [])
    .map((p) => String(p ?? '').trim())
    .filter((p) => p.length > 0)
    .map((p) => ({ type: 'text', text: p }));
  if (cleanParams.length > 0) {
    components.push({
      type: 'body',
      parameters: cleanParams,
    });
  }
  const cleanFlowToken = String(flowToken || '').trim();
  if (cleanFlowToken) {
    components.push({
      type: 'button',
      sub_type: 'flow',
      index: '0',
      parameters: [
        {
          type: 'action',
          action: {
            flow_token: cleanFlowToken,
          },
        },
      ],
    });
  }

  return {
    to,
    type: 'template',
    template: {
      language: {
        policy: 'deterministic',
        code: languageCode,
      },
      name: templateName,
      components,
    },
  };
}

function formatWhatsAppTarget(rawPhone) {
  let digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (digits.length === 10) {
    return { phoneKey: digits, toNumber: `91${digits}` };
  }
  if (digits.length >= 11 && digits.length <= 15) {
    const phoneKey = digits.startsWith('91') && digits.length === 12 ? digits.slice(2) : digits;
    return { phoneKey, toNumber: digits };
  }
  return null;
}

/**
 * Checks whether a normalized phone key already belongs to:
 * - an already-messaged customer (askeva_sent_customers)
 * - an internal staff member (staff_users)
 * Note: Existing customer_leads / site_visits who haven't been sent AskEva yet WILL receive it.
 */
async function isExistingCustomerOrStaff(phoneKey) {
  if (!phoneKey || phoneKey.length < 10) return true;
  const last10 = phoneKey.slice(-10);

  const [sentRows] = await pool.query(
    'SELECT phone_normalized FROM askeva_sent_customers WHERE phone_normalized = ? OR phone_normalized = ? LIMIT 1',
    [phoneKey, last10]
  );
  if (sentRows.length > 0) return true;

  const [staffRows] = await pool.query(
    `SELECT id FROM staff_users
     WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone_number, ''), '[^0-9]', ''), 10) = ?
        OR RIGHT(REGEXP_REPLACE(COALESCE(personal_phone, ''), '[^0-9]', ''), 10) = ?
     LIMIT 1`,
    [last10, last10]
  );
  if (staffRows.length > 0) return true;

  return false;
}

/**
 * Sends the configured AskEva video template automatically to brand-new customers
 * when an employee syncs INCOMING or OUTGOING call logs.
 * Guarded by ASKEVA_AUTO_ENABLED=true so it stays inactive until approved for live use.
 */
async function processNewCustomerAutoMessages(syncedLogs = [], staffId = null) {
  try {
    if (String(process.env.ASKEVA_AUTO_ENABLED || '').toLowerCase() !== 'true') {
      return;
    }
    const token = String(process.env.ASKEVA_TOKEN || '').trim();
    const templateName = String(process.env.ASKEVA_NEW_CUSTOMER_TEMPLATE || 'customer_enquiry').trim();
    if (!token || !templateName) {
      console.warn('[AskEvaAuto] Missing ASKEVA_TOKEN or ASKEVA_NEW_CUSTOMER_TEMPLATE');
      return;
    }

    // Allowed if ASKEVA_ALLOW_ALL_STAFF=true, employee has 'askeva_auto_send' permission, or matches allowlist (default LP-EMP-112)
    if (String(process.env.ASKEVA_ALLOW_ALL_STAFF || '').toLowerCase() !== 'true') {
      if (!staffId) return;
      const [staffRows] = await pool.query(
        'SELECT id, employee_id, full_name, permissions FROM staff_users WHERE id = ? LIMIT 1',
        [staffId]
      );
      const staffRow = staffRows[0];
      if (!staffRow) return;

      let perms = [];
      if (Array.isArray(staffRow.permissions)) {
        perms = staffRow.permissions;
      } else if (typeof staffRow.permissions === 'string' && staffRow.permissions.trim()) {
        try {
          const parsed = JSON.parse(staffRow.permissions);
          if (Array.isArray(parsed)) perms = parsed;
        } catch {
          perms = staffRow.permissions.split(',').map((s) => s.trim()).filter(Boolean);
        }
      }
      const hasPerm = perms.includes('askeva_auto_send');

      const allowedStaffIds = String(process.env.ASKEVA_ALLOWED_STAFF_IDS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const allowedEmpIds = String(process.env.ASKEVA_ALLOWED_EMPLOYEE_IDS || 'LP-EMP-112')
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const idMatch = allowedStaffIds.includes(String(staffRow.id));
      const empMatch = allowedEmpIds.includes(String(staffRow.employee_id || '').toUpperCase());
      if (!hasPerm && !idMatch && !empMatch) {
        return;
      }
    }

    await ensureAskEvaSentTable();

    const languageCode = String(process.env.ASKEVA_NEW_CUSTOMER_LANG || 'en').trim() || 'en';
    const videoUrl = String(
      process.env.ASKEVA_NEW_CUSTOMER_VIDEO_URL ||
      'https://api.lenapromoterspvtltd.com/uploads/customer_enquiry.mp4'
    ).trim();
    const bodyParam = String(process.env.ASKEVA_NEW_CUSTOMER_BODY_PARAM || '').trim();
    const flowId = String(process.env.ASKEVA_NEW_CUSTOMER_FLOW_ID || '1181002477725326').trim();
    const flowToken = flowId && flowId.toLowerCase() !== 'none' ? `${flowId}:auto` : '';

    const maxAgeMins = Math.max(1, parseInt(process.env.ASKEVA_MAX_AGE_MINUTES || '60', 10) || 60);
    const cutoffMs = Date.now() - maxAgeMins * 60 * 1000;

    const seenPhones = new Set();
    for (const log of syncedLogs) {
      const cType = String(Array.isArray(log) ? log[7] : (log?.callType || '')).toUpperCase();
      if (cType !== 'INCOMING' && cType !== 'OUTGOING') continue;

      // Connected calls only (duration > 0 seconds)
      const durationSec = Number(Array.isArray(log) ? log[8] : (log?.durationSeconds ?? 0)) || 0;
      if (durationSec <= 0) continue;

      if (log?.callTimestamp) {
        const tsStr = String(log.callTimestamp).replace(' ', 'T') + (String(log.callTimestamp).includes('Z') ? '' : 'Z');
        const tsMs = Date.parse(tsStr);
        if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
      }

      const rawPhone = Array.isArray(log) ? log[4] : log?.phoneNumber;
      const target = formatWhatsAppTarget(rawPhone) || (
        (Array.isArray(log) ? log[5] : log?.phoneNormalized)
          ? formatWhatsAppTarget(Array.isArray(log) ? log[5] : log?.phoneNormalized)
          : null
      );
      if (!target) continue;
      const { phoneKey, toNumber } = target;
      if (seenPhones.has(phoneKey)) continue;
      seenPhones.add(phoneKey);

      // Skip only if already sent or internal staff
      const exists = await isExistingCustomerOrStaff(phoneKey);
      if (exists) continue;

      const [ins] = await pool.query(
        `INSERT IGNORE INTO askeva_sent_customers
          (phone_normalized, to_number, template_name, first_staff_id, first_call_type, status)
         VALUES (?, ?, ?, ?, ?, 'PENDING')`,
        [phoneKey, toNumber, templateName, staffId, cType]
      );
      if (!ins.affectedRows) continue;

      const payload = buildAskEvaTemplatePayload({
        to: toNumber,
        templateName,
        languageCode,
        videoUrl,
        bodyParameters: bodyParam ? [bodyParam] : [],
        flowToken,
      });

      try {
        const res = await postAskEva(token, payload);
        const ok = res.status >= 200 && res.status < 300;
        console.log(
          `[AskEvaAuto] ${ok ? 'SENT' : 'FAILED'} (${res.status}) to ${toNumber} via ${staffId} (${cType})` +
          (ok ? '' : ` -> ${JSON.stringify(res.data || {})}`)
        );
        await pool.query(
          'UPDATE askeva_sent_customers SET status = ?, response_json = ? WHERE phone_normalized = ?',
          [ok ? 'SENT' : 'FAILED', JSON.stringify(res.data || {}).slice(0, 2000), phoneKey]
        );
      } catch (sendErr) {
        console.warn(`[AskEvaAuto] ERROR sending to ${toNumber}:`, sendErr?.message || sendErr);
        await pool.query(
          'UPDATE askeva_sent_customers SET status = ?, response_json = ? WHERE phone_normalized = ?',
          ['FAILED', String(sendErr?.message || 'Send error').slice(0, 500), phoneKey]
        );
      }
    }
  } catch (err) {
    console.warn('AskEva auto-message error:', err?.message || err);
  }
}

module.exports = {
  postAskEva,
  buildAskEvaTemplatePayload,
  processNewCustomerAutoMessages,
  ensureAskEvaSentTable,
};
