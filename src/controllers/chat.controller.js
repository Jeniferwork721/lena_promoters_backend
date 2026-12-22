const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pool } = require('../config/db');
const { broadcastToStaffIds } = require('../services/chatWs.service');

let sharp = null;
try { sharp = require('sharp'); } catch (_) {}

const CHAT_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'chat');
const MAX_IMAGE_BYTES = Number(process.env.CHAT_MAX_IMAGE_BYTES || 10 * 1024 * 1024);
const MAX_DOC_BYTES = Number(process.env.CHAT_MAX_DOC_BYTES || 10 * 1024 * 1024);
const CHAT_MEDIA_RETENTION_DAYS = Number(process.env.CHAT_MEDIA_RETENTION_DAYS || 7);
const RATE_LIMIT_PER_MIN = 30;

// In-memory sliding window rate limiter: staffId -> [timestamps]
const sendRateMap = new Map();

let tablesEnsured = false;

async function ensureChatTables() {
  if (tablesEnsured) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_conversations\` (
      \`id\` VARCHAR(40) PRIMARY KEY,
      \`type\` ENUM('direct', 'group') NOT NULL,
      \`name\` VARCHAR(60) NULL,
      \`direct_key\` VARCHAR(80) NULL,
      \`created_by\` INT NOT NULL,
      \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`last_message_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY \`ux_chat_direct_key\` (\`direct_key\`),
      KEY \`ix_chat_conv_last\` (\`last_message_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_members\` (
      \`conversation_id\` VARCHAR(40) NOT NULL,
      \`person_id\` INT NOT NULL,
      \`role\` ENUM('admin', 'member') NOT NULL DEFAULT 'member',
      \`joined_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`left_at\` DATETIME(3) NULL,
      \`last_read_at\` DATETIME(3) NULL,
      PRIMARY KEY (\`conversation_id\`, \`person_id\`),
      KEY \`ix_chat_mem_person\` (\`person_id\`, \`left_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_messages\` (
      \`id\` VARCHAR(40) PRIMARY KEY,
      \`seq\` BIGINT AUTO_INCREMENT UNIQUE KEY,
      \`conversation_id\` VARCHAR(40) NOT NULL,
      \`sender_id\` INT NULL,
      \`type\` VARCHAR(20) NOT NULL,
      \`text\` TEXT NULL,
      \`file_id\` VARCHAR(40) NULL,
      \`lat\` DECIMAL(10, 7) NULL,
      \`lng\` DECIMAL(10, 7) NULL,
      \`location_label\` VARCHAR(160) NULL,
      \`poll_question\` VARCHAR(160) NULL,
      \`poll_multi\` TINYINT(1) NOT NULL DEFAULT 0,
      \`poll_closed\` TINYINT(1) NOT NULL DEFAULT 0,
      \`client_id\` VARCHAR(80) NULL,
      \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      \`deleted_at\` DATETIME(3) NULL,
      KEY \`ix_chat_msg_conv_seq\` (\`conversation_id\`, \`seq\`),
      KEY \`ix_chat_msg_updated\` (\`updated_at\`),
      KEY \`ix_chat_msg_file\` (\`file_id\`),
      UNIQUE KEY \`ux_chat_client\` (\`conversation_id\`, \`sender_id\`, \`client_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_poll_options\` (
      \`id\` VARCHAR(40) PRIMARY KEY,
      \`message_id\` VARCHAR(40) NOT NULL,
      \`text\` VARCHAR(80) NOT NULL,
      \`position\` INT NOT NULL DEFAULT 0,
      KEY \`ix_chat_po_msg\` (\`message_id\`, \`position\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_poll_votes\` (
      \`message_id\` VARCHAR(40) NOT NULL,
      \`option_id\` VARCHAR(40) NOT NULL,
      \`person_id\` INT NOT NULL,
      \`voted_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (\`message_id\`, \`option_id\`, \`person_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`chat_files\` (
      \`id\` VARCHAR(40) PRIMARY KEY,
      \`uploaded_by\` INT NOT NULL,
      \`name\` VARCHAR(255) NOT NULL,
      \`mime\` VARCHAR(120) NOT NULL,
      \`size\` INT NOT NULL,
      \`width\` INT NULL,
      \`height\` INT NULL,
      \`storage_key\` VARCHAR(255) NOT NULL,
      \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  const [legacyDirects] = await pool.query(
    `SELECT id, direct_key FROM chat_conversations WHERE type = 'direct' AND id NOT LIKE 'd:%' AND direct_key IS NOT NULL`
  );
  for (const ld of legacyDirects) {
    const parts = String(ld.direct_key).split('|').filter(Boolean);
    if (parts.length === 2) {
      const newId = 'd:' + [String(parts[0]), String(parts[1])].sort().join('|');
      await pool.query('UPDATE IGNORE chat_conversations SET id = ? WHERE id = ?', [newId, ld.id]);
      await pool.query('UPDATE IGNORE chat_members SET conversation_id = ? WHERE conversation_id = ?', [newId, ld.id]);
      await pool.query('UPDATE IGNORE chat_messages SET conversation_id = ? WHERE conversation_id = ?', [newId, ld.id]);
    }
  }

  tablesEnsured = true;
}

const uid = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const toIso = (d) => (d ? new Date(d).toISOString() : null);

function checkRateLimit(staffId) {
  const key = String(staffId);
  const now = Date.now();
  const cutoff = now - 60_000;
  const arr = (sendRateMap.get(key) || []).filter((t) => t > cutoff);
  if (arr.length >= RATE_LIMIT_PER_MIN) {
    sendRateMap.set(key, arr);
    return false;
  }
  arr.push(now);
  sendRateMap.set(key, arr);
  return true;
}

async function resolveStaffId(rawId) {
  if (rawId == null) return null;
  const s = String(rawId).trim();
  if (!s) return null;
  const stripped = s.replace(/^emp_/i, '');
  if (/^\d+$/.test(stripped)) return Number(stripped);
  const [[row]] = await pool.query(
    'SELECT id FROM staff_users WHERE employee_id = ? AND is_active = 1 LIMIT 1',
    [s]
  );
  return row ? Number(row.id) : null;
}

async function getConvMemberIds(convId) {
  const [rows] = await pool.query(
    'SELECT person_id FROM chat_members WHERE conversation_id = ? AND left_at IS NULL',
    [convId]
  );
  return rows.map((r) => String(r.person_id));
}

async function ensureDirectConversationByConvId(convId, callerId) {
  const m = /^d:(\d+)\|(\d+)$/.exec(String(convId || ''));
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!a || !b || a === b) return null;
  if (Number(callerId) !== a && Number(callerId) !== b) return null;

  const pair = [a, b].sort((x, y) => x - y);
  const directKey = `${pair[0]}|${pair[1]}`;

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[existingByKey]] = await conn.query(
      'SELECT id FROM chat_conversations WHERE direct_key = ? LIMIT 1',
      [directKey]
    );
    if (existingByKey && existingByKey.id !== convId) {
      await conn.query('UPDATE IGNORE chat_conversations SET id = ? WHERE id = ?', [convId, existingByKey.id]);
      await conn.query('UPDATE IGNORE chat_members SET conversation_id = ? WHERE conversation_id = ?', [convId, existingByKey.id]);
      await conn.query('UPDATE IGNORE chat_messages SET conversation_id = ? WHERE conversation_id = ?', [convId, existingByKey.id]);
    }
    await conn.query(
      `INSERT IGNORE INTO chat_conversations (id, type, name, direct_key, created_by)
       VALUES (?, 'direct', NULL, ?, ?)`,
      [convId, directKey, callerId]
    );
    await conn.query(
      `INSERT IGNORE INTO chat_members (conversation_id, person_id, role, last_read_at)
       VALUES (?, ?, 'member', NOW(3)), (?, ?, 'member', NULL)`,
      [convId, callerId, convId, callerId === a ? b : a]
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  const [[row]] = await pool.query(
    'SELECT conversation_id, person_id, role, left_at, last_read_at FROM chat_members WHERE conversation_id = ? AND person_id = ? LIMIT 1',
    [convId, callerId]
  );
  return row && row.left_at == null ? row : null;
}

async function getMembership(convId, staffId) {
  const [[row]] = await pool.query(
    'SELECT conversation_id, person_id, role, left_at, last_read_at FROM chat_members WHERE conversation_id = ? AND person_id = ? LIMIT 1',
    [convId, staffId]
  );
  if (row && row.left_at == null) return row;
  if (!row) {
    return ensureDirectConversationByConvId(convId, staffId);
  }
  return null;
}

async function hydrateMessages(rawMsgs) {
  if (!rawMsgs || rawMsgs.length === 0) return [];

  const fileIds = [...new Set(rawMsgs.map((m) => m.file_id).filter(Boolean))];
  const pollMsgIds = [...new Set(rawMsgs.filter((m) => m.type === 'poll').map((m) => m.id))];
  const senderIds = [...new Set(rawMsgs.map((m) => m.sender_id).filter((id) => id != null))];

  const senderNameMap = new Map();
  if (senderIds.length > 0) {
    const [staffRows] = await pool.query(
      'SELECT id, full_name FROM staff_users WHERE id IN (?)',
      [senderIds]
    );
    for (const s of staffRows) {
      senderNameMap.set(String(s.id), s.full_name || '');
    }
  }

  const fileMap = new Map();
  if (fileIds.length > 0) {
    const [files] = await pool.query(
      'SELECT id, name, mime, size, width, height FROM chat_files WHERE id IN (?)',
      [fileIds]
    );
    for (const f of files) {
      fileMap.set(f.id, {
        id: f.id,
        name: f.name,
        mime: f.mime,
        size: Number(f.size),
        ...(f.width != null ? { w: Number(f.width), width: Number(f.width) } : {}),
        ...(f.height != null ? { h: Number(f.height), height: Number(f.height) } : {}),
        url: `/chat/files/${f.id}`,
      });
    }
  }

  const pollOptionsMap = new Map();
  const pollVotesMap = new Map();
  if (pollMsgIds.length > 0) {
    const [opts] = await pool.query(
      'SELECT id, message_id, text, position FROM chat_poll_options WHERE message_id IN (?) ORDER BY position ASC',
      [pollMsgIds]
    );
    for (const o of opts) {
      if (!pollOptionsMap.has(o.message_id)) pollOptionsMap.set(o.message_id, []);
      pollOptionsMap.get(o.message_id).push(o);
    }

    const [votes] = await pool.query(
      'SELECT message_id, option_id, person_id FROM chat_poll_votes WHERE message_id IN (?)',
      [pollMsgIds]
    );
    for (const v of votes) {
      const k = `${v.message_id}|${v.option_id}`;
      if (!pollVotesMap.has(k)) pollVotesMap.set(k, []);
      pollVotesMap.get(k).push(String(v.person_id));
    }
  }

  return rawMsgs.map((m) => {
    const atMs = m.created_at ? new Date(m.created_at).getTime() : Date.now();
    const out = {
      id: m.id,
      conversationId: m.conversation_id,
      type: m.type,
      senderId: m.sender_id != null ? String(m.sender_id) : null,
      from: m.sender_id != null ? String(m.sender_id) : 'system',
      fromName: m.sender_id != null ? (senderNameMap.get(String(m.sender_id)) || '') : 'System',
      createdAt: toIso(m.created_at),
      at: atMs,
    };
    if (m.type === 'deleted') {
      out.deletedAt = toIso(m.deleted_at);
      return out;
    }
    if (m.text != null && m.text !== '') {
      out.text = m.text;
    }
    if ((m.type === 'image' || m.type === 'file') && m.file_id && fileMap.has(m.file_id)) {
      out.file = fileMap.get(m.file_id);
    }
    if (m.type === 'location' && m.lat != null && m.lng != null) {
      const locObj = {
        lat: Number(m.lat),
        lng: Number(m.lng),
        label: m.location_label || '',
      };
      out.location = locObj;
      out.loc = locObj;
    }
    if (m.type === 'poll') {
      const opts = (pollOptionsMap.get(m.id) || []).map((o) => ({
        id: o.id,
        t: o.text,
        text: o.text,
        votes: pollVotesMap.get(`${m.id}|${o.id}`) || [],
      }));
      out.poll = {
        q: m.poll_question || '',
        question: m.poll_question || '',
        multi: Boolean(m.poll_multi),
        closed: Boolean(m.poll_closed),
        options: opts,
      };
    }
    return out;
  });
}

async function buildConversationPayload(convRows, callerId) {
  if (!convRows || convRows.length === 0) return [];
  const convIds = convRows.map((c) => c.id);

  const [memberRows] = await pool.query(
    'SELECT conversation_id, person_id, role, left_at, last_read_at FROM chat_members WHERE conversation_id IN (?) AND left_at IS NULL',
    [convIds]
  );
  const membersMap = new Map();
  const myReadMap = new Map();
  for (const r of memberRows) {
    if (!membersMap.has(r.conversation_id)) membersMap.set(r.conversation_id, []);
    membersMap.get(r.conversation_id).push({
      personId: String(r.person_id),
      role: r.role,
    });
    if (String(r.person_id) === String(callerId)) {
      myReadMap.set(r.conversation_id, r.last_read_at);
    }
  }

  const [lastMsgRows] = await pool.query(
    `SELECT m.*
     FROM chat_messages m
     INNER JOIN (
       SELECT conversation_id, MAX(seq) AS max_seq
       FROM chat_messages
       WHERE conversation_id IN (?)
       GROUP BY conversation_id
     ) lm ON lm.conversation_id = m.conversation_id AND lm.max_seq = m.seq`,
    [convIds]
  );
  const hydratedLast = await hydrateMessages(lastMsgRows);
  const lastMsgMap = new Map(hydratedLast.map((m) => [m.conversationId, m]));

  // Unread counts per conversation
  const [unreadRows] = await pool.query(
    `SELECT cm.conversation_id, COUNT(m.id) AS cnt
     FROM chat_members cm
     JOIN chat_messages m ON m.conversation_id = cm.conversation_id
     WHERE cm.person_id = ?
       AND cm.left_at IS NULL
       AND cm.conversation_id IN (?)
       AND (m.sender_id IS NULL OR m.sender_id <> ?)
       AND m.type <> 'deleted'
       AND (cm.last_read_at IS NULL OR m.created_at > cm.last_read_at)
     GROUP BY cm.conversation_id`,
    [callerId, convIds, callerId]
  );
  const unreadMap = new Map(unreadRows.map((u) => [u.conversation_id, Number(u.cnt)]));

  return convRows.map((c) => {
    const details = membersMap.get(c.id) || [];
    const lastMsg = lastMsgMap.get(c.id) || null;
    const unreadCnt = unreadMap.get(c.id) || 0;
    return {
      id: c.id,
      type: c.type,
      name: c.type === 'group' ? (c.name || '') : '',
      createdBy: String(c.created_by),
      createdAt: c.created_at ? new Date(c.created_at).getTime() : Date.now(),
      lastMessageAt: toIso(c.last_message_at),
      members: details.map((m) => m.personId),
      memberDetails: details,
      last: lastMsg,
      lastMessage: lastMsg,
      unread: unreadCnt,
      unreadCount: unreadCnt,
    };
  });
}

/**
 * 4.1 GET /chat/people
 */
async function getPeople(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT s.id, s.full_name AS name, t.name AS team, s.designation
       FROM staff_users s
       LEFT JOIN teams t ON t.id = s.team_id
       WHERE s.is_active = 1
       ORDER BY s.full_name ASC`
    );
    return res.status(200).json({
      success: true,
      data: rows.map((r) => ({
        id: String(r.id),
        name: r.name || '',
        team: r.team || '',
        designation: r.designation || '',
      })),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.2 GET /chat/conversations
 */
async function listConversations(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = req.staff.id;
    const limit = Math.min(300, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
    const before = String(req.query.before || '').trim();

    let beforeTs = null;
    if (before) {
      const [[bRow]] = await pool.query(
        'SELECT last_message_at FROM chat_conversations WHERE id = ? LIMIT 1',
        [before]
      );
      if (bRow) beforeTs = bRow.last_message_at;
    }

    const params = [callerId];
    let beforeSql = '';
    if (beforeTs) {
      beforeSql = ' AND c.last_message_at < ?';
      params.push(beforeTs);
    }
    params.push(limit + 1);

    const [rows] = await pool.query(
      `SELECT c.*
       FROM chat_conversations c
       JOIN chat_members cm ON cm.conversation_id = c.id
       WHERE cm.person_id = ? AND cm.left_at IS NULL${beforeSql}
       ORDER BY c.last_message_at DESC, c.id DESC
       LIMIT ?`,
      params
    );

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const data = await buildConversationPayload(slice, callerId);

    return res.status(200).json({
      success: true,
      data,
      nextCursor: hasMore ? slice[slice.length - 1].id : null,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.2 POST /chat/conversations
 */
async function createConversation(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const { type, personId, name, memberIds } = req.body || {};

    if (type === 'direct') {
      const rawTarget = personId ?? (Array.isArray(memberIds) ? memberIds[0] : null);
      const targetId = await resolveStaffId(rawTarget);
      if (!targetId || targetId === callerId) {
        return res.status(400).json({ success: false, message: 'Valid recipient personId is required.' });
      }
      const [[target]] = await pool.query('SELECT id FROM staff_users WHERE id = ? AND is_active = 1 LIMIT 1', [targetId]);
      if (!target) {
        return res.status(404).json({ success: false, message: 'Recipient not found.' });
      }

      const pair = [callerId, targetId].sort((a, b) => a - b);
      const directKey = `${pair[0]}|${pair[1]}`;

      const [[existing]] = await pool.query(
        'SELECT * FROM chat_conversations WHERE direct_key = ? LIMIT 1',
        [directKey]
      );
      if (existing) {
        const [payload] = await buildConversationPayload([existing], callerId);
        return res.status(200).json({ success: true, data: payload, conversation: payload });
      }

      const convId = 'd:' + [String(callerId), String(targetId)].sort().join('|');
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          `INSERT INTO chat_conversations (id, type, name, direct_key, created_by)
           VALUES (?, 'direct', NULL, ?, ?)`,
          [convId, directKey, callerId]
        );
        await conn.query(
          `INSERT INTO chat_members (conversation_id, person_id, role, last_read_at)
           VALUES (?, ?, 'member', NOW(3)), (?, ?, 'member', NULL)`,
          [convId, callerId, convId, targetId]
        );
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        if (txErr.code === 'ER_DUP_ENTRY') {
          const [[dup]] = await pool.query('SELECT * FROM chat_conversations WHERE direct_key = ? LIMIT 1', [directKey]);
          if (dup) {
            const [payload] = await buildConversationPayload([dup], callerId);
            return res.status(200).json({ success: true, data: payload, conversation: payload });
          }
        }
        throw txErr;
      } finally {
        conn.release();
      }

      const [[created]] = await pool.query('SELECT * FROM chat_conversations WHERE id = ? LIMIT 1', [convId]);
      const [payload] = await buildConversationPayload([created], callerId);
      broadcastToStaffIds([callerId, targetId], 'conversation.updated', { conversation: payload });
      return res.status(201).json({ success: true, data: payload, conversation: payload });
    }

    if (type === 'group') {
      const cleanName = String(name || '').trim();
      if (!cleanName || cleanName.length > 60) {
        return res.status(400).json({ success: false, message: 'Group name must be 1 to 60 characters.' });
      }
      const resolvedIds = await Promise.all(
        (Array.isArray(memberIds) ? memberIds : []).map((x) => resolveStaffId(x))
      );
      const uniqueOthers = [...new Set(resolvedIds.filter((n) => n > 0 && n !== callerId))];
      if (uniqueOthers.length < 1) {
        return res.status(400).json({ success: false, message: 'A group must have at least 2 people including the creator.' });
      }
      if (uniqueOthers.length + 1 > 200) {
        return res.status(400).json({ success: false, message: 'A group can have at most 200 people.' });
      }

      const rawGroupId = String(req.body?.id || '').trim().replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 40);
      const convId = rawGroupId || uid('c');
      const sysMsgId = uid('m');
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          `INSERT INTO chat_conversations (id, type, name, direct_key, created_by)
           VALUES (?, 'group', ?, NULL, ?)`,
          [convId, cleanName, callerId]
        );
        await conn.query(
          `INSERT INTO chat_members (conversation_id, person_id, role, last_read_at)
           VALUES (?, ?, 'admin', NOW(3))`,
          [convId, callerId]
        );
        for (const mId of uniqueOthers) {
          await conn.query(
            `INSERT INTO chat_members (conversation_id, person_id, role)
             VALUES (?, ?, 'member')`,
            [convId, mId]
          );
        }
        await conn.query(
          `INSERT INTO chat_messages (id, conversation_id, sender_id, type, text)
           VALUES (?, ?, NULL, 'system', 'Group created')`,
          [sysMsgId, convId]
        );
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        throw txErr;
      } finally {
        conn.release();
      }

      const [[created]] = await pool.query('SELECT * FROM chat_conversations WHERE id = ? LIMIT 1', [convId]);
      const [payload] = await buildConversationPayload([created], callerId);
      return res.status(201).json({ success: true, data: payload, conversation: payload });
    }

    return res.status(400).json({ success: false, message: 'Invalid conversation type.' });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.2 GET /chat/conversations/:id
 */
async function getConversation(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;
    const [[conv]] = await pool.query('SELECT * FROM chat_conversations WHERE id = ? LIMIT 1', [convId]);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversation not found.' });

    const mem = await getMembership(convId, callerId);
    if (!mem) return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });

    const [payload] = await buildConversationPayload([conv], callerId);
    return res.status(200).json({ success: true, data: payload, conversation: payload });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.2 POST /chat/conversations/:id/members
 */
async function addMembers(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;
    const [[conv]] = await pool.query('SELECT * FROM chat_conversations WHERE id = ? LIMIT 1', [convId]);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversation not found.' });
    if (conv.type !== 'group') {
      return res.status(400).json({ success: false, message: 'Members can only be added to group chats.' });
    }

    const mem = await getMembership(convId, callerId);
    if (!mem || mem.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only a group admin can add members.' });
    }

    const ids = Array.isArray(req.body?.memberIds) ? [...new Set(req.body.memberIds.map(Number).filter((n) => n > 0))] : [];
    if (ids.length === 0) {
      return res.status(400).json({ success: false, message: 'memberIds is required.' });
    }

    for (const pId of ids) {
      await pool.query(
        `INSERT INTO chat_members (conversation_id, person_id, role, joined_at, left_at)
         VALUES (?, ?, 'member', NOW(3), NULL)
         ON DUPLICATE KEY UPDATE left_at = NULL, joined_at = IF(left_at IS NOT NULL, NOW(3), joined_at)`,
        [convId, pId]
      );
    }

    const [payload] = await buildConversationPayload([conv], callerId);
    return res.status(200).json({ success: true, data: payload, conversation: payload });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.2 DELETE /chat/conversations/:id/members/:personId
 */
async function removeMember(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;
    const targetId = Number(req.params.personId);

    const [[conv]] = await pool.query('SELECT * FROM chat_conversations WHERE id = ? LIMIT 1', [convId]);
    if (!conv) return res.status(404).json({ success: false, message: 'Conversation not found.' });
    if (conv.type !== 'group') {
      return res.status(400).json({ success: false, message: 'Cannot remove members from a direct chat.' });
    }

    const callerMem = await getMembership(convId, callerId);
    if (!callerMem) {
      return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });
    }
    if (callerId !== targetId && callerMem.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'Only a group admin can remove other members.' });
    }

    await pool.query(
      'UPDATE chat_members SET left_at = NOW(3) WHERE conversation_id = ? AND person_id = ?',
      [convId, targetId]
    );

    const [payload] = await buildConversationPayload([conv], callerId);
    const remainingIds = await getConvMemberIds(convId);
    broadcastToStaffIds([targetId], 'conversation.updated', { id: convId, conversation: null, removed: String(targetId) });
    if (remainingIds.length > 0) {
      broadcastToStaffIds(remainingIds, 'conversation.updated', { conversation: payload });
    }
    return res.status(200).json({ success: true, ok: true, data: payload, conversation: payload });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.3 GET /chat/conversations/:id/messages
 */
async function listMessages(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;

    const mem = await getMembership(convId, callerId);
    if (!mem) {
      return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });
    }

    const limit = Math.min(300, Math.max(1, parseInt(String(req.query.limit || '50'), 10) || 50));
    const before = String(req.query.before || '').trim();

    let beforeSeq = null;
    if (before) {
      const [[bRow]] = await pool.query(
        'SELECT seq FROM chat_messages WHERE id = ? AND conversation_id = ? LIMIT 1',
        [before, convId]
      );
      if (bRow) beforeSeq = bRow.seq;
    }

    const params = [convId];
    let beforeSql = '';
    if (beforeSeq != null) {
      beforeSql = ' AND seq < ?';
      params.push(beforeSeq);
    }
    params.push(limit + 1);

    const [rows] = await pool.query(
      `SELECT * FROM chat_messages
       WHERE conversation_id = ?${beforeSql}
       ORDER BY seq DESC
       LIMIT ?`,
      params
    );

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? slice[slice.length - 1].id : null;
    const ordered = [...slice].reverse();
    const data = await hydrateMessages(ordered);

    return res.status(200).json({
      success: true,
      data,
      hasMore,
      nextCursor,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.3 POST /chat/conversations/:id/messages
 */
async function sendMessage(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;

    const mem = await getMembership(convId, callerId);
    if (!mem) {
      return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });
    }

    if (!checkRateLimit(callerId)) {
      return res.status(429).json({ success: false, message: 'Too many messages. Please slow down.' });
    }

    const b = req.body || {};
    const clientId = String(req.headers['idempotency-key'] || b.clientId || b.id || '').trim().slice(0, 80) || null;
    if (clientId) {
      const [[existing]] = await pool.query(
        'SELECT * FROM chat_messages WHERE conversation_id = ? AND sender_id = ? AND client_id = ? LIMIT 1',
        [convId, callerId, clientId]
      );
      if (existing) {
        const [hydrated] = await hydrateMessages([existing]);
        return res.status(200).json({ success: true, data: hydrated, message: hydrated });
      }
    }

    const type = String(b.type || '').trim();
    const rawMsgId = String(b.id || '').trim();
    const msgId = /^[a-zA-Z0-9_-]{4,40}$/.test(rawMsgId) ? rawMsgId : uid('m');

    if (type === 'text') {
      const text = String(b.text || '').trim();
      if (!text || text.length > 4000) {
        return res.status(400).json({ success: false, message: 'Message text must be 1 to 4000 characters.' });
      }
      await pool.query(
        `INSERT INTO chat_messages (id, conversation_id, sender_id, type, text, client_id)
         VALUES (?, ?, ?, 'text', ?, ?)`,
        [msgId, convId, callerId, text, clientId]
      );
    } else if (type === 'image' || type === 'file') {
      const fileId = String(b.fileId || '').trim();
      if (!fileId) {
        return res.status(400).json({ success: false, message: 'fileId is required.' });
      }
      const [[fRow]] = await pool.query('SELECT * FROM chat_files WHERE id = ? LIMIT 1', [fileId]);
      if (!fRow) {
        return res.status(404).json({ success: false, message: 'Uploaded file not found.' });
      }
      if (type === 'image' && !String(fRow.mime).startsWith('image/')) {
        return res.status(415).json({ success: false, message: 'File is not an image.' });
      }
      const caption = b.text != null ? String(b.text).trim().slice(0, 4000) : null;
      await pool.query(
        `INSERT INTO chat_messages (id, conversation_id, sender_id, type, text, file_id, client_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [msgId, convId, callerId, type, caption || null, fileId, clientId]
      );
    } else if (type === 'location') {
      const loc = b.loc || b.location || {};
      const lat = Number(loc.lat);
      const lng = Number(loc.lng);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
        return res.status(400).json({ success: false, message: 'Valid latitude and longitude are required.' });
      }
      const label = String(loc.label || '').trim().slice(0, 160) || null;
      await pool.query(
        `INSERT INTO chat_messages (id, conversation_id, sender_id, type, lat, lng, location_label, client_id)
         VALUES (?, ?, ?, 'location', ?, ?, ?, ?)`,
        [msgId, convId, callerId, lat, lng, label, clientId]
      );
    } else if (type === 'poll') {
      const poll = b.poll || {};
      const question = String(poll.q ?? poll.question ?? '').trim();
      if (!question || question.length > 160) {
        return res.status(400).json({ success: false, message: 'Poll question must be 1 to 160 characters.' });
      }
      const rawOpts = Array.isArray(poll.options)
        ? poll.options
            .map((o) => String((typeof o === 'object' && o !== null ? (o.t ?? o.text ?? '') : o) || '').trim())
            .filter(Boolean)
        : [];
      if (rawOpts.length < 2 || rawOpts.length > 6) {
        return res.status(400).json({ success: false, message: 'Poll must have 2 to 6 options.' });
      }
      if (rawOpts.some((o) => o.length > 80)) {
        return res.status(400).json({ success: false, message: 'Each poll option can be at most 80 characters.' });
      }
      const multi = poll.multi ? 1 : 0;

      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        await conn.query(
          `INSERT INTO chat_messages (id, conversation_id, sender_id, type, poll_question, poll_multi, poll_closed, client_id)
           VALUES (?, ?, ?, 'poll', ?, ?, 0, ?)`,
          [msgId, convId, callerId, question, multi, clientId]
        );
        for (let i = 0; i < rawOpts.length; i++) {
          await conn.query(
            `INSERT INTO chat_poll_options (id, message_id, text, position)
             VALUES (?, ?, ?, ?)`,
            [`o_${i + 1}_${crypto.randomBytes(2).toString('hex')}`, msgId, rawOpts[i], i]
          );
        }
        await conn.commit();
      } catch (txErr) {
        await conn.rollback();
        throw txErr;
      } finally {
        conn.release();
      }
    } else {
      return res.status(400).json({ success: false, message: 'Invalid message type.' });
    }

    await pool.query(
      'UPDATE chat_conversations SET last_message_at = NOW(3) WHERE id = ?',
      [convId]
    );
    await pool.query(
      'UPDATE chat_members SET last_read_at = NOW(3) WHERE conversation_id = ? AND person_id = ?',
      [convId, callerId]
    );

    const [[saved]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    const [hydrated] = await hydrateMessages([saved]);
    const memberIds = await getConvMemberIds(convId);
    broadcastToStaffIds(memberIds, 'message.new', { conversationId: convId, message: hydrated });
    return res.status(201).json({ success: true, data: hydrated, message: hydrated });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.3 DELETE /chat/messages/:id
 */
async function deleteMessage(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const msgId = req.params.id;

    const [[msg]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    if (!msg) return res.status(404).json({ success: false, message: 'Message not found.' });
    if (Number(msg.sender_id) !== callerId) {
      return res.status(403).json({ success: false, message: 'Only the sender can delete their own message.' });
    }

    await pool.query(
      `UPDATE chat_messages
       SET type = 'deleted', text = NULL, file_id = NULL, lat = NULL, lng = NULL, location_label = NULL,
           poll_question = NULL, deleted_at = NOW(3)
       WHERE id = ?`,
      [msgId]
    );

    const [[updated]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    const [hydrated] = await hydrateMessages([updated]);
    const memberIds = await getConvMemberIds(msg.conversation_id);
    broadcastToStaffIds(memberIds, 'message.deleted', { conversationId: msg.conversation_id, messageId: msgId });
    return res.status(200).json({ success: true, ok: true, data: hydrated });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.4 PUT /chat/messages/:id/vote
 */
async function votePoll(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const msgId = req.params.id;

    const [[msg]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    if (!msg || msg.type !== 'poll') {
      return res.status(404).json({ success: false, message: 'Poll not found.' });
    }
    const mem = await getMembership(msg.conversation_id, callerId);
    if (!mem) {
      return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });
    }
    if (msg.poll_closed) {
      return res.status(409).json({ success: false, message: 'This poll is closed.' });
    }

    const optionIds = Array.isArray(req.body?.optionIds)
      ? [...new Set(req.body.optionIds.map((x) => String(x).trim()).filter(Boolean))]
      : [];
    if (!msg.poll_multi && optionIds.length > 1) {
      return res.status(400).json({ success: false, message: 'This poll allows only one option.' });
    }

    if (optionIds.length > 0) {
      const [validOpts] = await pool.query(
        'SELECT id FROM chat_poll_options WHERE message_id = ? AND id IN (?)',
        [msgId, optionIds]
      );
      if (validOpts.length !== optionIds.length) {
        return res.status(400).json({ success: false, message: 'Invalid poll option.' });
      }
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        'DELETE FROM chat_poll_votes WHERE message_id = ? AND person_id = ?',
        [msgId, callerId]
      );
      for (const optId of optionIds) {
        await conn.query(
          'INSERT INTO chat_poll_votes (message_id, option_id, person_id) VALUES (?, ?, ?)',
          [msgId, optId, callerId]
        );
      }
      await conn.query('UPDATE chat_messages SET updated_at = NOW(3) WHERE id = ?', [msgId]);
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [[updated]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    const [hydrated] = await hydrateMessages([updated]);
    const memberIds = await getConvMemberIds(msg.conversation_id);
    broadcastToStaffIds(memberIds, 'poll.updated', { conversationId: msg.conversation_id, messageId: msgId, poll: hydrated.poll });
    return res.status(200).json({ success: true, data: hydrated.poll, poll: hydrated.poll });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.4 POST /chat/messages/:id/close
 */
async function closePoll(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const msgId = req.params.id;

    const [[msg]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    if (!msg || msg.type !== 'poll') {
      return res.status(404).json({ success: false, message: 'Poll not found.' });
    }
    if (Number(msg.sender_id) !== callerId) {
      return res.status(403).json({ success: false, message: 'Only the poll creator can close this poll.' });
    }

    await pool.query('UPDATE chat_messages SET poll_closed = 1, updated_at = NOW(3) WHERE id = ?', [msgId]);
    const [[updated]] = await pool.query('SELECT * FROM chat_messages WHERE id = ? LIMIT 1', [msgId]);
    const [hydrated] = await hydrateMessages([updated]);
    const memberIds = await getConvMemberIds(msg.conversation_id);
    broadcastToStaffIds(memberIds, 'poll.updated', { conversationId: msg.conversation_id, messageId: msgId, poll: hydrated.poll });
    return res.status(200).json({ success: true, data: hydrated.poll, poll: hydrated.poll });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.5 POST /chat/conversations/:id/read
 */
async function markRead(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const convId = req.params.id;

    const mem = await getMembership(convId, callerId);
    if (!mem) {
      return res.status(403).json({ success: false, message: 'You are not a member of this conversation.' });
    }

    let readTs = new Date();
    const upToId = String(req.body?.upToMessageId || '').trim();
    if (upToId) {
      const [[mRow]] = await pool.query(
        'SELECT created_at FROM chat_messages WHERE id = ? AND conversation_id = ? LIMIT 1',
        [upToId, convId]
      );
      if (mRow && mRow.created_at) readTs = new Date(mRow.created_at);
    }

    await pool.query(
      'UPDATE chat_members SET last_read_at = ? WHERE conversation_id = ? AND person_id = ?',
      [readTs, convId, callerId]
    );

    const readAtIso = toIso(readTs);
    broadcastToStaffIds([callerId], 'read.updated', { conversationId: convId, personId: String(callerId), readAt: readAtIso });
    return res.status(200).json({ success: true, ok: true, data: { conversationId: convId, readAt: readAtIso } });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.5 GET /chat/unread
 */
async function getUnread(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);

    const [rows] = await pool.query(
      `SELECT cm.conversation_id, COUNT(m.id) AS cnt
       FROM chat_members cm
       JOIN chat_messages m ON m.conversation_id = cm.conversation_id
       WHERE cm.person_id = ?
         AND cm.left_at IS NULL
         AND (m.sender_id IS NULL OR m.sender_id <> ?)
         AND m.type <> 'deleted'
         AND (cm.last_read_at IS NULL OR m.created_at > cm.last_read_at)
       GROUP BY cm.conversation_id`,
      [callerId, callerId]
    );

    const byConversation = {};
    let total = 0;
    for (const r of rows) {
      const c = Number(r.cnt);
      if (c > 0) {
        byConversation[r.conversation_id] = c;
        total += c;
      }
    }

    return res.status(200).json({ success: true, data: { total, byConversation }, total, byConversation });
  } catch (err) {
    next(err);
  }
}

function sniffMimeFromBuffer(buf, originalName, declaredMime) {
  if (!buf || buf.length < 4) return null;
  // Refuse executables (PE/MZ, ELF, Mach-O, shell shebang)
  if (buf[0] === 0x4d && buf[1] === 0x5a) return 'BLOCKED_EXE';
  if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return 'BLOCKED_EXE';
  if (buf[0] === 0x23 && buf[1] === 0x21) return 'BLOCKED_EXE';

  const ext = path.extname(originalName || '').toLowerCase();
  const decl = String(declaredMime || '').toLowerCase().split(';')[0].trim();

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  if (buf.length >= 5 && buf.toString('ascii', 0, 5) === '{\\rtf') return 'application/rtf';

  // Audio / Voice: Ogg (OggS), WebM (EBML 1A 45 DF A3), M4A/MP4 (ftyp at offset 4)
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'audio/ogg';
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'audio/webm';
  if (buf.length >= 8 && buf.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4';

  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (ext === '.pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (ext === '.odt') return 'application/vnd.oasis.opendocument.text';
    if (ext === '.ods') return 'application/vnd.oasis.opendocument.spreadsheet';
    return 'application/zip';
  }
  if (buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0) {
    if (ext === '.xls') return 'application/vnd.ms-excel';
    if (ext === '.ppt') return 'application/vnd.ms-powerpoint';
    return 'application/msword';
  }
  if (ext === '.csv') return 'text/csv';
  if (ext === '.txt') return 'text/plain';
  if (ext === '.rtf') return 'application/rtf';
  if (ext === '.webm' || decl === 'audio/webm') return 'audio/webm';
  if (ext === '.ogg' || decl === 'audio/ogg') return 'audio/ogg';
  if (ext === '.m4a' || decl === 'audio/mp4') return 'audio/mp4';
  return null;
}

/**
 * 4.6 POST /chat/files
 */
async function uploadChatFile(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    let buffer = req.file ? req.file.buffer : null;
    let originalName = req.file ? req.file.originalname : null;
    let width = req.body?.w != null ? Number(req.body.w) : null;
    let height = req.body?.h != null ? Number(req.body.h) : null;

    if (!buffer && req.body && typeof req.body.data === 'string' && req.body.data.length > 0) {
      const rawData = req.body.data;
      const commaIdx = rawData.indexOf(',');
      const b64 = rawData.startsWith('data:') && commaIdx !== -1 ? rawData.slice(commaIdx + 1) : rawData;
      buffer = Buffer.from(b64, 'base64');
      originalName = String(req.body.name || 'file');
    }

    if (!buffer || buffer.length === 0) {
      return res.status(400).json({ success: false, message: 'File is required (multipart field "file" or JSON base64 "data").' });
    }

    const cleanName = String(originalName || 'file').slice(0, 255);
    const fileSize = buffer.length;
    const detectedMime = sniffMimeFromBuffer(buffer, cleanName, req.body?.mime || req.file?.mimetype);
    if (!detectedMime || detectedMime === 'BLOCKED_EXE') {
      return res.status(415).json({ success: false, message: 'File type not allowed.' });
    }

    const isImg = detectedMime.startsWith('image/');
    const maxBytes = isImg ? MAX_IMAGE_BYTES : MAX_DOC_BYTES;
    if (fileSize > maxBytes) {
      return res.status(413).json({
        success: false,
        message: `File too large. Maximum allowed is ${Math.round(maxBytes / (1024 * 1024))} MB.`,
      });
    }

    fs.mkdirSync(CHAT_UPLOAD_DIR, { recursive: true });
    const fileId = uid('f');
    const safeExt = path.extname(cleanName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 12);
    let storageKey = `${fileId}${safeExt}`;
    let saveBuf = buffer;

    if (sharp && (detectedMime === 'image/jpeg' || detectedMime === 'image/png' || detectedMime === 'image/webp')) {
      try {
        let pipeline = sharp(buffer).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true });
        if (detectedMime === 'image/jpeg') pipeline = pipeline.jpeg({ quality: 80, mozjpeg: true });
        else if (detectedMime === 'image/webp') pipeline = pipeline.webp({ quality: 80 });
        else if (detectedMime === 'image/png') pipeline = pipeline.png({ compressionLevel: 9 });
        const compressedImg = await pipeline.toBuffer();
        if (compressedImg.length < saveBuf.length) {
          saveBuf = compressedImg;
        }
      } catch (_) {}
    }

    let finalMime = detectedMime;
    if (!finalMime.startsWith('image/') && !finalMime.startsWith('audio/')) {
      try {
        const gz = zlib.gzipSync(saveBuf, { level: 6 });
        if (gz.length < saveBuf.length * 0.95) {
          saveBuf = gz;
          storageKey = `${storageKey}.gz`;
        }
      } catch (_) {}
    }

    fs.writeFileSync(path.join(CHAT_UPLOAD_DIR, storageKey), saveBuf);
    const savedSize = saveBuf.length;

    const safeW = Number.isFinite(width) && width > 0 ? Math.round(width) : null;
    const safeH = Number.isFinite(height) && height > 0 ? Math.round(height) : null;

    await pool.query(
      `INSERT INTO chat_files (id, uploaded_by, name, mime, size, width, height, storage_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [fileId, callerId, cleanName, finalMime, savedSize, safeW, safeH, storageKey]
    );

    const payload = {
      id: fileId,
      name: cleanName,
      mime: finalMime,
      size: savedSize,
      ...(safeW != null ? { w: safeW, width: safeW } : {}),
      ...(safeH != null ? { h: safeH, height: safeH } : {}),
      url: `/chat/files/${fileId}`,
    };

    return res.status(201).json({ success: true, file: payload, data: payload, ...payload });
  } catch (err) {
    next(err);
  }
}

/**
 * 4.6 GET /chat/files/:id
 */
async function getChatFile(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const fileId = req.params.id;

    const [[fRow]] = await pool.query('SELECT * FROM chat_files WHERE id = ? LIMIT 1', [fileId]);
    if (!fRow) {
      return res.status(404).json({ success: false, message: 'File not found.' });
    }

    // Check caller is active member of a conversation containing this file, or uploader if not yet sent
    const [[memberHit]] = await pool.query(
      `SELECT 1 AS ok
       FROM chat_messages m
       JOIN chat_members cm ON cm.conversation_id = m.conversation_id
       WHERE m.file_id = ? AND cm.person_id = ? AND cm.left_at IS NULL
       LIMIT 1`,
      [fileId, callerId]
    );

    if (!memberHit && Number(fRow.uploaded_by) !== callerId) {
      return res.status(403).json({ success: false, message: 'You do not have access to this file.' });
    }

    const fullPath = path.join(CHAT_UPLOAD_DIR, fRow.storage_key);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({ success: false, message: 'File missing on storage.' });
    }

    const mimeStr = String(fRow.mime || '');
    const isInline = mimeStr.startsWith('image/') || mimeStr.startsWith('audio/');
    res.setHeader('Content-Type', fRow.mime);
    res.setHeader(
      'Content-Disposition',
      `${isInline ? 'inline' : 'attachment'}; filename="${String(fRow.name).replace(/"/g, '')}"`
    );
    if (String(fRow.storage_key || '').endsWith('.gz')) {
      const gzBuf = fs.readFileSync(fullPath);
      return res.send(zlib.gunzipSync(gzBuf));
    }
    return res.sendFile(fullPath);
  } catch (err) {
    next(err);
  }
}

/**
 * 5. GET /chat/sync?since=<ISO time>
 * Polling endpoint returning new/changed conversations and messages since `since`.
 */
async function syncChat(req, res, next) {
  try {
    await ensureChatTables();
    const callerId = Number(req.staff.id);
    const sinceRaw = String(req.query.since || '').trim();
    const sinceDate = sinceRaw ? new Date(sinceRaw) : new Date(Date.now() - 60_000);
    if (Number.isNaN(sinceDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid since timestamp.' });
    }

    const [convRows] = await pool.query(
      `SELECT c.*
       FROM chat_conversations c
       JOIN chat_members cm ON cm.conversation_id = c.id
       WHERE cm.person_id = ? AND cm.left_at IS NULL
         AND c.last_message_at >= ?
       ORDER BY c.last_message_at DESC`,
      [callerId, sinceDate]
    );
    const conversations = await buildConversationPayload(convRows, callerId);

    const [msgRows] = await pool.query(
      `SELECT m.*
       FROM chat_messages m
       JOIN chat_members cm ON cm.conversation_id = m.conversation_id
       WHERE cm.person_id = ? AND cm.left_at IS NULL
         AND (m.created_at >= ? OR m.updated_at >= ? OR (m.deleted_at IS NOT NULL AND m.deleted_at >= ?))
       ORDER BY m.seq ASC
       LIMIT 200`,
      [callerId, sinceDate, sinceDate, sinceDate]
    );
    const messages = await hydrateMessages(msgRows);

    return res.status(200).json({
      success: true,
      data: {
        serverTime: new Date().toISOString(),
        conversations,
        messages,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function cleanupExpiredChatMedia() {
  try {
    await ensureChatTables();
    const [expired] = await pool.query(
      `SELECT id, storage_key FROM chat_files
       WHERE created_at < DATE_SUB(NOW(), INTERVAL ? DAY)`,
      [CHAT_MEDIA_RETENTION_DAYS]
    );
    if (!expired || expired.length === 0) return;

    for (const f of expired) {
      try {
        const fullPath = path.join(CHAT_UPLOAD_DIR, f.storage_key);
        if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
      } catch (_) {}
    }

    const ids = expired.map((f) => f.id);
    await pool.query(
      `UPDATE chat_messages
       SET type = IF(type IN ('image', 'file'), 'text', type),
           file_id = NULL,
           text = CASE
             WHEN text IS NULL OR text = '' THEN '[Media expired after 7 days]'
             ELSE CONCAT(text, ' (Media expired)')
           END
       WHERE file_id IN (?)`,
      [ids]
    );
    await pool.query('DELETE FROM chat_files WHERE id IN (?)', [ids]);
    console.log(`🧹 [Chat Cleanup] Deleted ${expired.length} expired chat media file(s) (> ${CHAT_MEDIA_RETENTION_DAYS} days)`);
  } catch (err) {
    console.error('⚠️ [Chat Cleanup] Error:', err.message);
  }
}

function initChatMediaCleanupScheduler() {
  setTimeout(() => { cleanupExpiredChatMedia(); }, 30 * 1000);
  setInterval(() => { cleanupExpiredChatMedia(); }, 6 * 60 * 60 * 1000);
}

module.exports = {
  getPeople,
  listConversations,
  createConversation,
  getConversation,
  addMembers,
  removeMember,
  listMessages,
  sendMessage,
  deleteMessage,
  votePoll,
  closePoll,
  markRead,
  getUnread,
  uploadChatFile,
  getChatFile,
  syncChat,
  initChatMediaCleanupScheduler,
};
