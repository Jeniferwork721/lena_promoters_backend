const { pool } = require('../config/db');
const {
  BRANCH_MAP,
  getMediaPermissions,
  nowLocalDateTime,
  parseLocalMinutesEpoch,
  ensureMediaTables,
} = require('../utils/mediaHelpers');
const { createEditorTrackerTx } = require('./mediaEditor.controller');

function formatVideo(r) {
  return {
    id: r.id,
    videoId: r.video_id,
    branchCode: r.branch_code,
    branchName: r.branch_name,
    shootingLocation: r.shooting_location,
    shootAt: r.shoot_at,
    videographerId: r.videographer_id != null ? r.videographer_id : null,
    videographerName: r.videographer_name || '',
    appearingEmployeeId: r.appearing_employee_id != null ? r.appearing_employee_id : null,
    appearingEmployeeName: r.appearing_employee_name || '',
    assignedEmployeeId: r.assigned_employee_id != null ? r.assigned_employee_id : null,
    assignedEmployeeName: r.assigned_employee_name || '',
    topic: r.topic,
    status: r.status,
    deliveredAt: r.delivered_at || null,
    qualityCheck: (() => {
      if (!r.quality_check_json) return null;
      try { return JSON.parse(r.quality_check_json); } catch { return null; }
    })(),
    remarks: r.remarks || null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function buildVideoWhere(query, perms, includeStatus = true) {
  const { q, status, branch, employeeId, from, to } = query;
  const where = [];
  const params = [];

  if (perms.isVideosViewOnly && perms.staffId) {
    where.push('(videographer_id = ? OR appearing_employee_id = ? OR assigned_employee_id = ?)');
    params.push(perms.staffId, perms.staffId, perms.staffId);
  }
  if (branch && branch !== 'ALL') {
    where.push('branch_code = ?');
    params.push(String(branch).trim().toUpperCase());
  }
  if (employeeId) {
    const eid = Number(employeeId);
    if (eid) {
      where.push('(videographer_id = ? OR appearing_employee_id = ? OR assigned_employee_id = ?)');
      params.push(eid, eid, eid);
    }
  }
  if (from) {
    where.push('SUBSTRING(shoot_at, 1, 10) >= ?');
    params.push(String(from).trim().slice(0, 10));
  }
  if (to) {
    where.push('SUBSTRING(shoot_at, 1, 10) <= ?');
    params.push(String(to).trim().slice(0, 10));
  }
  if (q && q.trim()) {
    const term = `%${q.trim()}%`;
    where.push(
      '(video_id LIKE ? OR topic LIKE ? OR shooting_location LIKE ? OR videographer_name LIKE ? OR appearing_employee_name LIKE ? OR assigned_employee_name LIKE ?)'
    );
    params.push(term, term, term, term, term, term);
  }
  if (includeStatus && status && status.toUpperCase() !== 'ALL') {
    const st = status.toUpperCase();
    if (st === 'COMPLETED') {
      where.push("status IN ('SHOT', 'DELIVERED')");
    } else if (['PLANNED', 'SHOT', 'DELIVERED'].includes(st)) {
      where.push('status = ?');
      params.push(st);
    }
  }

  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

async function listVideos(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view videos.' });
    }

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '25', 10)));
    const offset = (page - 1) * limit;

    const { whereSql, params } = buildVideoWhere(req.query, perms, true);
    const [countRows] = await pool.query(`SELECT COUNT(*) AS total FROM videos ${whereSql}`, params);
    const total = Number(countRows[0]?.total || 0);

    const [rows] = await pool.query(
      `SELECT * FROM videos ${whereSql} ORDER BY shoot_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatVideo),
      total,
      page,
      limit,
    });
  } catch (err) {
    next(err);
  }
}

async function getVideoSummary(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view video summary.' });
    }

    const { whereSql, params } = buildVideoWhere(req.query, perms, false);
    const [rows] = await pool.query(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'PLANNED' THEN 1 ELSE 0 END) AS planned,
         SUM(CASE WHEN status IN ('SHOT', 'DELIVERED') THEN 1 ELSE 0 END) AS completed,
         SUM(CASE WHEN status = 'SHOT' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) AS delivered
       FROM videos ${whereSql}`,
      params
    );

    const r = rows[0] || {};
    return res.status(200).json({
      success: true,
      data: {
        total: Number(r.total || 0),
        planned: Number(r.planned || 0),
        completed: Number(r.completed || 0),
        pending: Number(r.pending || 0),
        delivered: Number(r.delivered || 0),
      },
    });
  } catch (err) {
    next(err);
  }
}

async function getVideoById(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view this video.' });
    }

    const [rows] = await pool.query('SELECT * FROM videos WHERE id = ? LIMIT 1', [req.params.id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Video not found.' });
    }
    const v = rows[0];
    if (
      perms.isVideosViewOnly &&
      perms.staffId &&
      ![v.videographer_id, v.appearing_employee_id, v.assigned_employee_id].map(Number).includes(perms.staffId)
    ) {
      return res.status(403).json({ success: false, message: 'You can only view videos assigned to you.' });
    }

    return res.status(200).json({ success: true, data: formatVideo(v) });
  } catch (err) {
    next(err);
  }
}

async function createVideo(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to create videos.' });
    }

    const {
      branchCode,
      shootingLocation,
      shootAt,
      videographerId,
      videographerName,
      appearingEmployeeId,
      appearingEmployeeName,
      assignedEmployeeId,
      assignedEmployeeName,
      topic,
      status = 'PLANNED',
      deliveredAt = null,
      remarks = null,
    } = req.body || {};

    const bCode = String(branchCode || '').trim().toUpperCase();
    if (!BRANCH_MAP[bCode]) {
      return res.status(400).json({ success: false, message: 'Branch code must be KKDI, SVGA, PDKT, or CBE.' });
    }
    if (!shootingLocation || !shootAt || !topic || !videographerName) {
      return res.status(400).json({
        success: false,
        message: 'Branch, shooting location, shoot date/time, videographer name, and topic are required.',
      });
    }

    let nextStatus = String(status || 'PLANNED').trim().toUpperCase();
    if (!['PLANNED', 'SHOT', 'DELIVERED'].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Status must be PLANNED, SHOT, or DELIVERED.' });
    }
    let finalDeliveredAt = deliveredAt ? String(deliveredAt).trim() : null;
    if (finalDeliveredAt) {
      nextStatus = 'DELIVERED';
    } else if (nextStatus === 'DELIVERED') {
      finalDeliveredAt = nowLocalDateTime();
    }

    if (finalDeliveredAt) {
      const mShoot = parseLocalMinutesEpoch(shootAt);
      const mDeliv = parseLocalMinutesEpoch(finalDeliveredAt);
      if (mShoot !== null && mDeliv !== null && mDeliv < mShoot) {
        return res.status(400).json({ success: false, message: 'Delivered time cannot be before shoot time.' });
      }
    }

    const conn = await pool.getConnection();
    let createdRow;
    try {
      await conn.beginTransaction();

      await conn.query(
        'INSERT IGNORE INTO video_branch_counters (branch_code, last_seq) VALUES (?, 0)',
        [bCode]
      );
      const [ctrRows] = await conn.query(
        'SELECT last_seq FROM video_branch_counters WHERE branch_code = ? FOR UPDATE',
        [bCode]
      );
      const [maxRows] = await conn.query(
        `SELECT COALESCE(MAX(CAST(SUBSTRING_INDEX(video_id, '-', -1) AS UNSIGNED)), 0) AS maxSeq
         FROM videos WHERE branch_code = ?`,
        [bCode]
      );
      const nextSeq = Math.max(Number(ctrRows[0]?.last_seq || 0), Number(maxRows[0]?.maxSeq || 0)) + 1;
      await conn.query('UPDATE video_branch_counters SET last_seq = ? WHERE branch_code = ?', [nextSeq, bCode]);

      const videoId = `${bCode}-VID-${String(nextSeq).padStart(3, '0')}`;
      const [ins] = await conn.query(
        `INSERT INTO videos (
           video_id, branch_code, branch_name, shooting_location, shoot_at,
           videographer_id, videographer_name, appearing_employee_id, appearing_employee_name,
           assigned_employee_id, assigned_employee_name, topic, status, delivered_at, remarks
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          videoId,
          bCode,
          BRANCH_MAP[bCode],
          String(shootingLocation).trim(),
          String(shootAt).trim(),
          videographerId ? Number(videographerId) : null,
          String(videographerName).trim(),
          appearingEmployeeId ? Number(appearingEmployeeId) : null,
          appearingEmployeeName ? String(appearingEmployeeName).trim() : null,
          assignedEmployeeId ? Number(assignedEmployeeId) : null,
          assignedEmployeeName ? String(assignedEmployeeName).trim() : null,
          String(topic).trim(),
          nextStatus,
          finalDeliveredAt,
          remarks ? String(remarks).trim() : null,
        ]
      );

      const [rows] = await conn.query('SELECT * FROM videos WHERE id = ?', [ins.insertId]);
      createdRow = rows[0];
      if (nextStatus === 'DELIVERED') {
        await createEditorTrackerTx(conn, createdRow, perms.staffName);
      }

      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    return res.status(201).json({ success: true, data: formatVideo(createdRow) });
  } catch (err) {
    next(err);
  }
}

async function updateVideo(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to edit videos.' });
    }

    const id = req.params.id;
    const [existingRows] = await pool.query('SELECT * FROM videos WHERE id = ? LIMIT 1', [id]);
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Video not found.' });
    }
    const cur = existingRows[0];

    const body = req.body || {};
    const nextShootAt = body.shootAt !== undefined ? String(body.shootAt).trim() : cur.shoot_at;
    let nextStatus = body.status !== undefined ? String(body.status).trim().toUpperCase() : cur.status;
    let nextDeliveredAt = body.deliveredAt !== undefined ? (body.deliveredAt ? String(body.deliveredAt).trim() : null) : cur.delivered_at;

    if (!['PLANNED', 'SHOT', 'DELIVERED'].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Status must be PLANNED, SHOT, or DELIVERED.' });
    }
    if (nextDeliveredAt) {
      nextStatus = 'DELIVERED';
    } else if (nextStatus === 'DELIVERED' && !nextDeliveredAt) {
      nextDeliveredAt = nowLocalDateTime();
    }

    if (nextDeliveredAt) {
      const mShoot = parseLocalMinutesEpoch(nextShootAt);
      const mDeliv = parseLocalMinutesEpoch(nextDeliveredAt);
      if (mShoot !== null && mDeliv !== null && mDeliv < mShoot) {
        return res.status(400).json({ success: false, message: 'Delivered time cannot be before shoot time.' });
      }
    }

    const conn = await pool.getConnection();
    let updatedRow;
    try {
      await conn.beginTransaction();
      await conn.query(
        `UPDATE videos
         SET shooting_location = ?, shoot_at = ?, videographer_id = ?, videographer_name = ?,
             appearing_employee_id = ?, appearing_employee_name = ?, assigned_employee_id = ?,
             assigned_employee_name = ?, topic = ?, status = ?, delivered_at = ?, remarks = ?
         WHERE id = ?`,
        [
          body.shootingLocation !== undefined ? String(body.shootingLocation).trim() : cur.shooting_location,
          nextShootAt,
          body.videographerId !== undefined ? (body.videographerId ? Number(body.videographerId) : null) : cur.videographer_id,
          body.videographerName !== undefined ? String(body.videographerName).trim() : cur.videographer_name,
          body.appearingEmployeeId !== undefined ? (body.appearingEmployeeId ? Number(body.appearingEmployeeId) : null) : cur.appearing_employee_id,
          body.appearingEmployeeName !== undefined ? (body.appearingEmployeeName ? String(body.appearingEmployeeName).trim() : null) : cur.appearing_employee_name,
          body.assignedEmployeeId !== undefined ? (body.assignedEmployeeId ? Number(body.assignedEmployeeId) : null) : cur.assigned_employee_id,
          body.assignedEmployeeName !== undefined ? (body.assignedEmployeeName ? String(body.assignedEmployeeName).trim() : null) : cur.assigned_employee_name,
          body.topic !== undefined ? String(body.topic).trim() : cur.topic,
          nextStatus,
          nextDeliveredAt,
          body.remarks !== undefined ? (body.remarks ? String(body.remarks).trim() : null) : cur.remarks,
          id,
        ]
      );
      const [rows] = await conn.query('SELECT * FROM videos WHERE id = ?', [id]);
      updatedRow = rows[0];
      if (nextStatus === 'DELIVERED') {
        await createEditorTrackerTx(conn, updatedRow, perms.staffName);
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    return res.status(200).json({ success: true, data: formatVideo(updatedRow) });
  } catch (err) {
    next(err);
  }
}

async function updateVideoStatus(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update video status.' });
    }

    const id = req.params.id;
    const [existingRows] = await pool.query('SELECT * FROM videos WHERE id = ? LIMIT 1', [id]);
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Video not found.' });
    }
    const cur = existingRows[0];

    const nextStatus = String(req.body?.status || '').trim().toUpperCase();
    if (!['SHOT', 'DELIVERED'].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Status must be SHOT or DELIVERED.' });
    }

    let deliveredAt = cur.delivered_at;
    if (nextStatus === 'DELIVERED') {
      deliveredAt = req.body?.deliveredAt ? String(req.body.deliveredAt).trim() : nowLocalDateTime();
      const mShoot = parseLocalMinutesEpoch(cur.shoot_at);
      const mDeliv = parseLocalMinutesEpoch(deliveredAt);
      if (mShoot !== null && mDeliv !== null && mDeliv < mShoot) {
        return res.status(400).json({ success: false, message: 'Delivered time cannot be before shoot time.' });
      }
    }

    const conn = await pool.getConnection();
    let updatedRow;
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE videos SET status = ?, delivered_at = ? WHERE id = ?', [
        nextStatus,
        nextStatus === 'DELIVERED' ? deliveredAt : cur.delivered_at,
        id,
      ]);
      const [rows] = await conn.query('SELECT * FROM videos WHERE id = ?', [id]);
      updatedRow = rows[0];
      if (nextStatus === 'DELIVERED') {
        await createEditorTrackerTx(conn, updatedRow, perms.staffName);
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    return res.status(200).json({ success: true, data: formatVideo(updatedRow) });
  } catch (err) {
    next(err);
  }
}

async function deleteVideo(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageVideos) {
      return res.status(403).json({ success: false, message: 'You do not have permission to delete videos.' });
    }

    const id = req.params.id;
    const [rows] = await pool.query('SELECT * FROM videos WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Video not found.' });
    }
    const video = rows[0];

    const [muRows] = await pool.query('SELECT id FROM media_uploads WHERE video_ref_id = ? LIMIT 1', [video.id]);
    if (muRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Cannot delete video because it already has a Media Upload record.',
      });
    }

    const [etRows] = await pool.query('SELECT * FROM editor_tracker WHERE video_id = ? LIMIT 1', [video.video_id]);
    if (etRows.length > 0) {
      const et = etRows[0];
      const hasAssetsUsed = (() => {
        if (!et.assets_used_json) return false;
        try { const arr = JSON.parse(et.assets_used_json); return Array.isArray(arr) && arr.length > 0; } catch { return false; }
      })();
      const [corrStarted] = await pool.query(
        "SELECT 1 FROM editor_corrections WHERE video_id = ? AND status != 'NOT_STARTED' LIMIT 1",
        [video.video_id]
      );
      const [langRows] = await pool.query('SELECT 1 FROM editor_language WHERE video_id = ? LIMIT 1', [video.video_id]);
      const hasRealWork = Boolean(
        et.assets_at ||
        et.editing_completed_at ||
        hasAssetsUsed ||
        et.quality_check_json ||
        (et.review_status && et.review_status !== 'PENDING') ||
        corrStarted.length > 0 ||
        langRows.length > 0
      );
      if (hasRealWork) {
        return res.status(409).json({
          success: false,
          message: 'Cannot delete video because editing or review work has already started in Editor Tracker.',
        });
      }
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM editor_corrections WHERE video_id = ?', [video.video_id]);
      await conn.query('DELETE FROM editor_language WHERE video_id = ?', [video.video_id]);
      await conn.query('DELETE FROM editor_history WHERE video_id = ?', [video.video_id]);
      await conn.query('DELETE FROM editor_tracker WHERE video_id = ?', [video.video_id]);
      await conn.query('DELETE FROM videos WHERE id = ?', [id]);
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }
    return res.status(200).json({ success: true, message: `Video ${video.video_id} deleted.` });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listVideos,
  getVideoSummary,
  getVideoById,
  createVideo,
  updateVideo,
  updateVideoStatus,
  deleteVideo,
};
