const { pool } = require('../config/db');
const { normalizePhone } = require('../utils/reconnectCycles');

let tableEnsured = false;

async function ensureAskEvaWebhookTable() {
  if (tableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`askeva_webhook_responses\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`message_id\` VARCHAR(150) NULL UNIQUE,
      \`waba_id\` VARCHAR(80) NULL,
      \`display_phone_number\` VARCHAR(30) NULL,
      \`phone_number_id\` VARCHAR(80) NULL,
      \`from_number\` VARCHAR(30) NOT NULL,
      \`phone_normalized\` VARCHAR(15) NULL,
      \`contact_name\` VARCHAR(150) NULL,
      \`message_type\` VARCHAR(40) NOT NULL DEFAULT 'text',
      \`message_text\` TEXT NULL,
      \`flow_response_json\` LONGTEXT NULL,
      \`context_message_id\` VARCHAR(150) NULL,
      \`context_from\` VARCHAR(30) NULL,
      \`raw_payload\` LONGTEXT NULL,
      \`msg_timestamp\` DATETIME NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_awr_phone\` (\`phone_normalized\`),
      INDEX \`idx_awr_created\` (\`created_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  tableEnsured = true;
}

/**
 * GET /api/v1/integrations/askeva/webhook
 * Optional hub verification challenge support.
 */
function verifyWebhook(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.LENA_WEBHOOK_SECRET || process.env.ASKEVA_WEBHOOK_SECRET || '';

  if (mode === 'subscribe' && challenge) {
    if (!expected || token === expected) {
      return res.status(200).send(String(challenge));
    }
    return res.status(403).json({ success: false, message: 'Invalid verify token.' });
  }
  return res.status(200).json({ success: true, message: 'AskEva webhook endpoint is active.' });
}

/**
 * POST /api/v1/integrations/askeva/webhook
 * Receives WhatsApp / AskEva incoming messages & Flow responses.
 * Validates `x-lena-webhook-secret` header when configured in env.
 */
async function receiveWebhook(req, res, next) {
  try {
    const configuredSecret = String(process.env.LENA_WEBHOOK_SECRET || process.env.ASKEVA_WEBHOOK_SECRET || '').trim();
    if (configuredSecret) {
      const provided = String(req.headers['x-lena-webhook-secret'] || '').trim();
      if (!provided || provided !== configuredSecret) {
        return res.status(401).json({ success: false, message: 'Invalid x-lena-webhook-secret.' });
      }
    }

    await ensureAskEvaWebhookTable();
    const body = req.body || {};
    const entries = Array.isArray(body.entry) ? body.entry : [];
    let savedCount = 0;

    for (const entry of entries) {
      const wabaId = entry?.id ? String(entry.id) : null;
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];

      for (const ch of changes) {
        const val = ch?.value || {};
        const meta = val.metadata || {};
        const contacts = Array.isArray(val.contacts) ? val.contacts : [];
        const messages = Array.isArray(val.messages) ? val.messages : [];

        const contactByWa = new Map();
        for (const c of contacts) {
          if (c?.wa_id) {
            contactByWa.set(String(c.wa_id), c?.profile?.name || '');
          }
        }

        for (const msg of messages) {
          const fromNum = String(msg?.from || '').trim();
          if (!fromNum) continue;
          const msgId = msg?.id ? String(msg.id).trim() : null;
          const msgType = String(msg?.type || 'text').trim();
          const contactName = contactByWa.get(fromNum) || contacts[0]?.profile?.name || null;

          let messageText = null;
          let flowJson = null;

          if (msgType === 'text') {
            messageText = msg?.text?.body != null ? String(msg.text.body) : null;
          } else if (msgType === 'interactive') {
            const inter = msg?.interactive || {};
            if (inter.nfm_reply) {
              flowJson = typeof inter.nfm_reply.response_json === 'string'
                ? inter.nfm_reply.response_json
                : JSON.stringify(inter.nfm_reply.response_json || inter.nfm_reply);
              messageText = inter.nfm_reply.body || 'WhatsApp Flow Response';
            } else if (inter.button_reply) {
              messageText = inter.button_reply.title || inter.button_reply.id || null;
            } else if (inter.list_reply) {
              messageText = inter.list_reply.title || inter.list_reply.id || null;
            }
          } else if (msgType === 'button') {
            messageText = msg?.button?.text || msg?.button?.payload || null;
          } else {
            messageText = msg?.[msgType]?.caption || msg?.[msgType]?.body || null;
          }

          let msgTs = null;
          if (msg?.timestamp) {
            const n = Number(msg.timestamp);
            if (Number.isFinite(n) && n > 0) {
              msgTs = new Date(n < 1e12 ? n * 1000 : n);
            }
          }

          await pool.query(
            `INSERT IGNORE INTO askeva_webhook_responses
              (message_id, waba_id, display_phone_number, phone_number_id,
               from_number, phone_normalized, contact_name, message_type,
               message_text, flow_response_json, context_message_id, context_from,
               raw_payload, msg_timestamp)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              msgId,
              wabaId,
              meta.display_phone_number || null,
              meta.phone_number_id || null,
              fromNum,
              normalizePhone(fromNum) || null,
              contactName,
              msgType,
              messageText,
              flowJson,
              msg?.context?.id || null,
              msg?.context?.from || null,
              JSON.stringify(msg),
              msgTs,
            ]
          );
          savedCount++;
        }
      }
    }

    return res.status(200).json({
      success: true,
      received: savedCount,
      message: 'Webhook processed.',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/v1/integrations/askeva/responses
 * Lists captured WhatsApp / AskEva Flow responses for CRM.
 */
async function listWebhookResponses(req, res, next) {
  try {
    await ensureAskEvaWebhookTable();
    const { ensureAskEvaSentTable } = require('../services/askevaAuto.service');
    await ensureAskEvaSentTable();

    const { q, type, mineOnly, limit = '100', page = '1' } = req.query;
    const where = [];
    const params = [];

    const callerId = req.staff?.id;
    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    const canSeeAll = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR', 'GENERAL_MANAGER'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('askeva_responses_all') ||
      perms.includes('reports_all');

    if (String(mineOnly) === 'true' || !canSeeAll) {
      where.push('sc.first_staff_id = ?');
      params.push(callerId || 0);
    }

    if (type && type !== 'ALL') {
      where.push('r.message_type = ?');
      params.push(String(type).trim());
    }
    if (q && String(q).trim()) {
      const like = `%${String(q).trim()}%`;
      where.push('(r.from_number LIKE ? OR r.contact_name LIKE ? OR r.message_text LIKE ? OR r.flow_response_json LIKE ? OR su.full_name LIKE ?)');
      params.push(like, like, like, like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.min(200, Math.max(1, parseInt(String(limit), 10) || 100));
    const pg = Math.max(1, parseInt(String(page), 10) || 1);
    const offset = (pg - 1) * lim;

    const [rows] = await pool.query(
      `SELECT r.id, r.message_id AS messageId, r.waba_id AS wabaId,
              r.display_phone_number AS displayPhoneNumber, r.phone_number_id AS phoneNumberId,
              r.from_number AS fromNumber, r.phone_normalized AS phoneNormalized,
              r.contact_name AS contactName, r.message_type AS messageType,
              r.message_text AS messageText, r.flow_response_json AS flowResponseJson,
              r.context_message_id AS contextMessageId, r.context_from AS contextFrom,
              r.msg_timestamp AS msgTimestamp, r.created_at AS createdAt,
              sc.first_staff_id AS sentByStaffId,
              su.employee_id AS sentByEmployeeId,
              su.full_name AS sentByStaffName,
              sc.sent_at AS templateSentAt
       FROM askeva_webhook_responses r
       LEFT JOIN askeva_sent_customers sc
         ON RIGHT(sc.to_number, 10) = RIGHT(r.from_number, 10)
       LEFT JOIN staff_users su ON su.id = sc.first_staff_id
       ${whereSql}
       ORDER BY COALESCE(r.msg_timestamp, r.created_at) DESC, r.id DESC
       LIMIT ? OFFSET ?`,
      [...params, lim, offset]
    );

    const data = rows.map((r) => {
      let flowData = null;
      if (r.flowResponseJson) {
        try { flowData = JSON.parse(r.flowResponseJson); } catch { flowData = r.flowResponseJson; }
      }
      return {
        ...r,
        flowData,
      };
    });

    return res.status(200).json({ success: true, data, page: pg, limit: lim });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  verifyWebhook,
  receiveWebhook,
  listWebhookResponses,
};
