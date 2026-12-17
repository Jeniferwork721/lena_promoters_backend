const { pool } = require('../config/db');
const {
  LANGUAGE_REVIEWERS,
  getMediaPermissions,
  nowLocalDateTime,
  parseLocalMinutesEpoch,
  ensureMediaTables,
} = require('../utils/mediaHelpers');

const TARGET_HOURS = {
  ASSETS: 24,
  EDITING: 48,
  CORRECTIONS: 24,
  LANGUAGE: 24,
  FINAL_REVIEW: 24,
};

async function createEditorTrackerTx(conn, videoRow, actorName = 'System') {
  const receivedAt = videoRow.delivered_at || nowLocalDateTime();
  const [ins] = await conn.query(
    `INSERT IGNORE INTO editor_tracker (video_id, footage_received_at, round, review_status)
     VALUES (?, ?, 1, 'PENDING')`,
    [videoRow.video_id, receivedAt]
  );
  if (ins.affectedRows > 0) {
    await conn.query(
      `INSERT IGNORE INTO editor_corrections (video_id, type, status, assigned_id, assigned_name)
       VALUES (?, 'md', 'NOT_STARTED', NULL, NULL),
              (?, 'cfo', 'NOT_STARTED', NULL, NULL),
              (?, 'employee', 'NOT_STARTED', ?, ?)`,
      [
        videoRow.video_id,
        videoRow.video_id,
        videoRow.video_id,
        videoRow.appearing_employee_id || null,
        videoRow.appearing_employee_name || null,
      ]
    );
    await conn.query(
      `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
       VALUES (?, ?, ?, 'CREATED', 'Editor tracker created on footage delivery', NULL, 1)`,
      [videoRow.video_id, nowLocalDateTime(), actorName]
    );
  }
}

function computeStageAndDelay(tracker, correctionsMap, langList) {
  let stage = 'ASSETS';
  let stageStart = tracker.footage_received_at;

  const corrDone = (c) => c && (c.status === 'DONE' || c.status === 'NOT_REQUIRED');

  if (tracker.review_status === 'APPROVED') {
    stage = 'APPROVED';
    return { stage, lateMins: 0 };
  } else if (!tracker.assets_at) {
    stage = 'ASSETS';
    stageStart = tracker.footage_received_at;
  } else if (!tracker.editing_completed_at) {
    stage = 'EDITING';
    stageStart = tracker.assets_at;
  } else if (!corrDone(correctionsMap.md) || !corrDone(correctionsMap.cfo) || !corrDone(correctionsMap.employee)) {
    stage = 'CORRECTIONS';
    stageStart = tracker.editing_completed_at;
  } else if (langList.length === 0 || langList.some((l) => l.status !== 'DONE')) {
    stage = 'LANGUAGE';
    const doneDates = ['md', 'cfo', 'employee']
      .map((t) => correctionsMap[t]?.completedAt)
      .filter(Boolean)
      .sort();
    stageStart = doneDates[doneDates.length - 1] || tracker.editing_completed_at;
  } else {
    stage = 'FINAL_REVIEW';
    const langDoneDates = langList.map((l) => l.completedAt).filter(Boolean).sort();
    stageStart = langDoneDates[langDoneDates.length - 1] || tracker.editing_completed_at;
  }

  let lateMins = 0;
  const startMin = parseLocalMinutesEpoch(stageStart);
  const nowMin = parseLocalMinutesEpoch(nowLocalDateTime());
  if (startMin !== null && nowMin !== null) {
    const targetMins = (TARGET_HOURS[stage] || 24) * 60;
    lateMins = Math.max(0, Math.floor(nowMin - (startMin + targetMins)));
  }

  return { stage, lateMins };
}

function parseJsonSafe(raw, fallback) {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function isQualityCheckApproved(qc) {
  if (!qc || typeof qc !== 'object') return false;
  return ['video', 'audio', 'resolution', 'lighting', 'background'].every(
    (k) => String(qc[k] || '').toUpperCase() === 'GOOD'
  );
}

function isOwnEditorVideo(item, perms) {
  if (!item || !perms) return false;
  const matchId = perms.staffId != null && item.editorId && String(item.editorId) === String(perms.staffId);
  const matchName = perms.staffName && item.editorName && item.editorName.trim().toLowerCase() === perms.staffName.trim().toLowerCase();
  return Boolean(matchId || matchName);
}

async function fetchHydratedTrackers(whereSql = '', params = []) {
  const [rows] = await pool.query(
    `SELECT et.*, v.topic, v.branch_code, v.shooting_location, v.videographer_name, v.appearing_employee_name,
            v.assigned_employee_id, v.assigned_employee_name
     FROM editor_tracker et
     INNER JOIN videos v ON et.video_id = v.video_id
     ${whereSql}
     ORDER BY COALESCE(et.footage_received_at, '') DESC, et.video_id DESC`,
    params
  );
  if (rows.length === 0) return [];

  const videoIds = rows.map((r) => r.video_id);
  const ph = videoIds.map(() => '?').join(', ');

  const [corrRows] = await pool.query(
    `SELECT * FROM editor_corrections WHERE video_id IN (${ph})`,
    videoIds
  );
  const [langRows] = await pool.query(
    `SELECT * FROM editor_language WHERE video_id IN (${ph}) ORDER BY name ASC`,
    videoIds
  );
  const [histRows] = await pool.query(
    `SELECT * FROM editor_history WHERE video_id IN (${ph}) ORDER BY at DESC, id DESC`,
    videoIds
  );

  const corrByVid = new Map();
  for (const c of corrRows) {
    if (!corrByVid.has(c.video_id)) corrByVid.set(c.video_id, {});
    corrByVid.get(c.video_id)[c.type] = {
      status: c.status,
      assignedId: c.assigned_id != null ? String(c.assigned_id) : '',
      assignedName: c.assigned_name || '',
      receivedAt: c.received_at || '',
      completedAt: c.completed_at || '',
      remarks: c.remarks || '',
    };
  }

  const langByVid = new Map();
  for (const l of langRows) {
    if (!langByVid.has(l.video_id)) langByVid.set(l.video_id, []);
    langByVid.get(l.video_id).push({
      name: l.name,
      status: l.status,
      assignedAt: l.assigned_at || '',
      completedAt: l.completed_at || '',
    });
  }

  const histByVid = new Map();
  for (const h of histRows) {
    if (!histByVid.has(h.video_id)) histByVid.set(h.video_id, []);
    histByVid.get(h.video_id).push({
      at: h.at,
      by: h.by_name,
      action: h.action,
      text: h.text,
      remarks: h.remarks || '',
      round: h.round,
    });
  }

  return rows.map((r) => {
    const emptyCorr = { status: 'NOT_STARTED', assignedId: '', assignedName: '', receivedAt: '', completedAt: '', remarks: '' };
    const rawC = corrByVid.get(r.video_id) || {};
    const corrections = {
      md: rawC.md || { ...emptyCorr },
      cfo: rawC.cfo || { ...emptyCorr },
      employee: rawC.employee || { ...emptyCorr },
    };
    const language = langByVid.get(r.video_id) || [];
    const history = histByVid.get(r.video_id) || [];
    const { stage, lateMins } = computeStageAndDelay(r, corrections, language);

    const statusGroup =
      stage === 'APPROVED'
        ? 'APPROVED'
        : r.review_status === 'REJECTED' && stage !== 'FINAL_REVIEW'
          ? 'REWORK'
          : 'PENDING';

    const assetsUsed = parseJsonSafe(r.assets_used_json, []);
    const qualityCheck = parseJsonSafe(r.quality_check_json, null);
    const resolvedEditorId = r.editor_id != null ? String(r.editor_id) : (r.assigned_employee_id != null ? String(r.assigned_employee_id) : '');
    const resolvedEditorName = r.editor_name || r.assigned_employee_name || '';

    return {
      videoId: r.video_id,
      topic: r.topic || '',
      branchCode: r.branch_code || '',
      shootingLocation: r.shooting_location || '',
      videographerName: r.videographer_name || '',
      appearingEmployeeName: r.appearing_employee_name || '',
      editorId: resolvedEditorId,
      editorName: resolvedEditorName,
      footageReceivedAt: r.footage_received_at || '',
      assetsAt: r.assets_at || '',
      editingCompletedAt: r.editing_completed_at || '',
      assetsUsed: Array.isArray(assetsUsed) ? assetsUsed : [],
      qualityCheck,
      corrections,
      language,
      review: {
        status: r.review_status || 'PENDING',
        byName: r.review_by_name || '',
        reviewAt: r.review_at || '',
        remarks: r.review_remarks || '',
      },
      round: r.round || 1,
      history,
      stage,
      statusGroup,
      lateMins,
      createdAt: r.created_at || '',
      updatedAt: r.updated_at || '',
    };
  });
}

function matchesEditorSearchAndEmp(item, q, employeeId, employeeName, delayed, from, to) {
  if (from) {
    const fDate = String(item.footageReceivedAt || '').slice(0, 10);
    if (!fDate || fDate < String(from).trim()) return false;
  }
  if (to) {
    const fDate = String(item.footageReceivedAt || '').slice(0, 10);
    if (!fDate || fDate > String(to).trim()) return false;
  }
  if (delayed === '1' || delayed === 'true') {
    if (item.lateMins <= 0) return false;
  }
  if (employeeId) {
    const eid = String(employeeId).trim();
    const matchId =
      item.editorId === eid ||
      item.corrections.md.assignedId === eid ||
      item.corrections.cfo.assignedId === eid ||
      item.corrections.employee.assignedId === eid;
    if (!matchId) return false;
  }
  if (employeeName) {
    const en = String(employeeName).trim().toLowerCase();
    const matchName =
      item.editorName.toLowerCase().includes(en) ||
      item.corrections.md.assignedName.toLowerCase().includes(en) ||
      item.corrections.cfo.assignedName.toLowerCase().includes(en) ||
      item.corrections.employee.assignedName.toLowerCase().includes(en) ||
      item.language.some((l) => l.name.toLowerCase().includes(en));
    if (!matchName) return false;
  }
  if (q && q.trim()) {
    const term = q.trim().toLowerCase();
    const hay = [
      item.videoId,
      item.topic,
      item.editorName,
      item.corrections.md.assignedName,
      item.corrections.cfo.assignedName,
      item.corrections.employee.assignedName,
      ...item.language.map((l) => l.name),
    ]
      .join(' ')
      .toLowerCase();
    if (!hay.includes(term)) return false;
  }
  return true;
}

function matchesStageFilter(stage, stageFilter) {
  if (!stageFilter || stageFilter === 'ALL') return true;
  const f = stageFilter.toUpperCase();
  if (f === 'EDITING') return stage === 'ASSETS' || stage === 'EDITING';
  if (f === 'CORRECTION') return stage === 'CORRECTIONS' || stage === 'LANGUAGE';
  if (f === 'REVIEW') return stage === 'FINAL_REVIEW';
  if (f === 'APPROVED') return stage === 'APPROVED';
  return stage === f;
}

async function listEditorTrackers(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Editor Tracker.' });
    }

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '25', 10)));
    const { q, stage, status, employeeId, employeeName, delayed, from, to } = req.query;

    const all = await fetchHydratedTrackers();
    const filtered = all.filter((item) => {
      if (perms.isVideoEditorOnly && !isOwnEditorVideo(item, perms)) return false;
      if (!matchesEditorSearchAndEmp(item, q, employeeId, employeeName, delayed, from, to)) return false;
      if (!matchesStageFilter(item.stage, stage)) return false;
      if (status && status.toUpperCase() !== 'ALL' && item.statusGroup !== status.toUpperCase()) return false;
      return true;
    });

    const total = filtered.length;
    const offset = (page - 1) * limit;
    const paged = filtered.slice(offset, offset + limit).map(({ statusGroup, ...rest }) => rest);

    return res.status(200).json({ success: true, data: paged, total, page, limit });
  } catch (err) {
    next(err);
  }
}

async function getEditorSummary(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Editor Tracker summary.' });
    }

    const { q, employeeId, employeeName, delayed, from, to } = req.query;
    const all = await fetchHydratedTrackers();
    const base = all.filter((item) => {
      if (perms.isVideoEditorOnly && !isOwnEditorVideo(item, perms)) return false;
      return matchesEditorSearchAndEmp(item, q, employeeId, employeeName, delayed, from, to);
    });

    const summary = {
      total: base.length,
      editing: 0,
      correction: 0,
      review: 0,
      approved: 0,
      rework: 0,
      delayed: 0,
    };
    for (const item of base) {
      if (item.stage === 'ASSETS' || item.stage === 'EDITING') summary.editing++;
      else if (item.stage === 'CORRECTIONS' || item.stage === 'LANGUAGE') summary.correction++;
      else if (item.stage === 'FINAL_REVIEW') summary.review++;
      else if (item.stage === 'APPROVED') summary.approved++;
      if (item.statusGroup === 'REWORK') summary.rework++;
      if (item.lateMins > 0) summary.delayed++;
    }

    return res.status(200).json({ success: true, data: summary });
  } catch (err) {
    next(err);
  }
}

async function getEditorTrackerById(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view this Editor Tracker.' });
    }
    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    if (perms.isVideoEditorOnly && !isOwnEditorVideo(items[0], perms)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view another editor\'s video.' });
    }
    const { statusGroup, ...item } = items[0];
    return res.status(200).json({ success: true, data: item });
  } catch (err) {
    next(err);
  }
}

async function updateQualityCheck(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update quality check.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    const current = items[0];
    if (perms.isVideoEditorOnly && !isOwnEditorVideo(current, perms)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update another editor\'s video.' });
    }
    if (current.stage === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved videos cannot be edited.' });
    }

    const { video, audio, resolution, lighting, background, remarks = '', checkedByName, checkedAt } = req.body || {};
    const fields = { video, audio, resolution, lighting, background };
    for (const [k, v] of Object.entries(fields)) {
      const val = String(v || '').toUpperCase().trim();
      if (!['GOOD', 'FIX'].includes(val)) {
        return res.status(400).json({ success: false, message: `Quality check field "${k}" must be GOOD or FIX.` });
      }
      fields[k] = val;
    }

    const qcPayload = {
      ...fields,
      remarks: String(remarks || '').trim(),
      checkedByName: String(checkedByName || perms.staffName || '').trim(),
      checkedAt: checkedAt || new Date().toISOString(),
    };
    const qcJson = JSON.stringify(qcPayload);
    const qcStatusText = isQualityCheckApproved(qcPayload) ? 'APPROVED (All GOOD)' : 'NEEDS FIX';

    await pool.query('UPDATE editor_tracker SET quality_check_json = ? WHERE video_id = ?', [qcJson, videoId]);
    await pool.query('UPDATE videos SET quality_check_json = ? WHERE video_id = ?', [qcJson, videoId]);
    await pool.query(
      `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
       VALUES (?, ?, ?, 'QUALITY_CHECK', ?, ?, ?)`,
      [videoId, nowLocalDateTime(), perms.staffName, `Quality check: ${qcStatusText}`, qcPayload.remarks || null, current.round]
    );

    const [updated] = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    const { statusGroup, ...data } = updated;
    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function updateStages(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update Editor stages.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    const current = items[0];
    if (perms.isVideoEditorOnly && !isOwnEditorVideo(current, perms)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update another editor\'s video.' });
    }
    if (current.stage === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved videos cannot be edited.' });
    }

    const { editorId, editorName, footageReceivedAt, assetsAt, editingCompletedAt, assetsUsed } = req.body || {};
    const nextFootage = footageReceivedAt !== undefined ? (footageReceivedAt || null) : (current.footageReceivedAt || null);
    const nextAssets = assetsAt !== undefined ? (assetsAt || null) : (current.assetsAt || null);
    const nextEditing = editingCompletedAt !== undefined ? (editingCompletedAt || null) : (current.editingCompletedAt || null);
    const nextAssetsUsed = Array.isArray(assetsUsed) ? assetsUsed.map((x) => String(x || '').trim()).filter(Boolean) : current.assetsUsed;

    if (!nextFootage) {
      return res.status(400).json({ success: false, message: 'footageReceivedAt is required.' });
    }

    // Quality check must be APPROVED before setting editing fields, unless editing had already started
    const editingAlreadyStarted = Boolean(current.assetsAt || current.editingCompletedAt);
    const settingEditingFields = Boolean(
      (assetsAt !== undefined && assetsAt) ||
      (editingCompletedAt !== undefined && editingCompletedAt) ||
      (Array.isArray(assetsUsed) && assetsUsed.length > 0)
    );
    if (settingEditingFields && !editingAlreadyStarted && !isQualityCheckApproved(current.qualityCheck)) {
      return res.status(400).json({
        success: false,
        message: 'Complete Quality Check (all 5 checks GOOD) before starting editing.',
      });
    }

    const mFoot = parseLocalMinutesEpoch(nextFootage);
    const mAssets = parseLocalMinutesEpoch(nextAssets);
    const mEdit = parseLocalMinutesEpoch(nextEditing);

    if (mFoot !== null && mAssets !== null && mAssets < mFoot) {
      return res.status(400).json({ success: false, message: 'Assets time cannot be before footage received time.' });
    }
    if (mAssets !== null && mEdit !== null && mEdit < mAssets) {
      return res.status(400).json({ success: false, message: 'Editing completed time cannot be before assets time.' });
    }
    if (mFoot !== null && mEdit !== null && mEdit < mFoot) {
      return res.status(400).json({ success: false, message: 'Editing completed time cannot be before footage received time.' });
    }
    if (nextEditing && !nextAssets) {
      return res.status(400).json({ success: false, message: 'Set assets received time before marking editing completed.' });
    }

    const nextEditorId = editorId !== undefined ? (editorId ? Number(editorId) : null) : (current.editorId ? Number(current.editorId) : null);
    const nextEditorName = editorName !== undefined ? (editorName || null) : (current.editorName || null);

    await pool.query(
      `UPDATE editor_tracker
       SET editor_id = ?, editor_name = ?, footage_received_at = ?, assets_at = ?, editing_completed_at = ?, assets_used_json = ?
       WHERE video_id = ?`,
      [
        nextEditorId,
        nextEditorName,
        nextFootage,
        nextAssets,
        nextEditing,
        JSON.stringify(nextAssetsUsed || []),
        videoId,
      ]
    );

    const changes = [];
    if (String(nextEditorName || '') !== String(current.editorName || '')) changes.push(`Editor: ${nextEditorName || 'Unassigned'}`);
    if (String(nextFootage || '') !== String(current.footageReceivedAt || '')) changes.push(`Footage received: ${nextFootage}`);
    if (String(nextAssets || '') !== String(current.assetsAt || '')) changes.push(`Assets: ${nextAssets || 'cleared'}`);
    if (String(nextEditing || '') !== String(current.editingCompletedAt || '')) changes.push(`Editing completed: ${nextEditing || 'cleared'}`);

    for (const ch of (changes.length ? changes : ['Updated stage details'])) {
      await pool.query(
        `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
         VALUES (?, ?, ?, 'STAGE', ?, NULL, ?)`,
        [videoId, nowLocalDateTime(), perms.staffName, ch, current.round]
      );
    }

    const [updated] = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    const { statusGroup, ...data } = updated;
    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function updateCorrection(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update corrections.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const type = String(req.params.type || '').trim().toLowerCase();
    if (!['md', 'cfo', 'employee'].includes(type)) {
      return res.status(400).json({ success: false, message: 'Correction type must be md, cfo, or employee.' });
    }

    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    const current = items[0];
    if (perms.isVideoEditorOnly && !isOwnEditorVideo(current, perms)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update another editor\'s video.' });
    }
    if (current.stage === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved videos cannot be edited.' });
    }
    if (!current.editingCompletedAt) {
      return res.status(400).json({ success: false, message: 'Corrections open only after editing is completed.' });
    }

    const { status, assignedId, assignedName, receivedAt, completedAt, remarks } = req.body || {};
    const validStatuses = ['NOT_STARTED', 'PENDING', 'DONE', 'NOT_REQUIRED'];
    const nextStatus = status ? String(status).toUpperCase() : current.corrections[type].status;
    if (!validStatuses.includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Invalid correction status.' });
    }

    const nextRec = receivedAt !== undefined ? (receivedAt || null) : (current.corrections[type].receivedAt || null);
    const nextComp = completedAt !== undefined ? (completedAt || null) : (current.corrections[type].completedAt || null);

    const mRec = parseLocalMinutesEpoch(nextRec);
    const mComp = parseLocalMinutesEpoch(nextComp);
    if (mRec !== null && mComp !== null && mComp < mRec) {
      return res.status(400).json({ success: false, message: 'Correction completed time cannot be before received time.' });
    }

    await pool.query(
      `INSERT INTO editor_corrections (video_id, type, status, assigned_id, assigned_name, received_at, completed_at, remarks)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         status = VALUES(status),
         assigned_id = VALUES(assigned_id),
         assigned_name = VALUES(assigned_name),
         received_at = VALUES(received_at),
         completed_at = VALUES(completed_at),
         remarks = VALUES(remarks)`,
      [
        videoId,
        type,
        nextStatus,
        assignedId !== undefined ? (assignedId ? Number(assignedId) : null) : (current.corrections[type].assignedId ? Number(current.corrections[type].assignedId) : null),
        assignedName !== undefined ? (assignedName || null) : (current.corrections[type].assignedName || null),
        nextRec,
        nextComp,
        remarks !== undefined ? (remarks || null) : (current.corrections[type].remarks || null),
      ]
    );

    await pool.query(
      `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
       VALUES (?, ?, ?, 'CORRECTION_UPDATE', ?, ?, ?)`,
      [
        videoId,
        nowLocalDateTime(),
        perms.staffName,
        `${type.toUpperCase()} correction set to ${nextStatus}`,
        remarks || null,
        current.round,
      ]
    );

    const [updated] = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    const { statusGroup, ...data } = updated;
    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function updateLanguage(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageEditor) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update language corrections.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    const current = items[0];
    if (perms.isVideoEditorOnly && !isOwnEditorVideo(current, perms)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update another editor\'s video.' });
    }
    if (current.stage === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Approved videos cannot be edited.' });
    }

    const corrDone = (c) => c && (c.status === 'DONE' || c.status === 'NOT_REQUIRED');
    if (!current.editingCompletedAt || !corrDone(current.corrections.md) || !corrDone(current.corrections.cfo) || !corrDone(current.corrections.employee)) {
      return res.status(400).json({ success: false, message: 'Language correction opens only after all three corrections are done.' });
    }

    const { name, status } = req.body || {};
    const matchedReviewer = LANGUAGE_REVIEWERS.find((r) => r.toLowerCase() === String(name || '').trim().toLowerCase());
    if (!matchedReviewer) {
      return res.status(400).json({ success: false, message: `Language reviewer must be one of: ${LANGUAGE_REVIEWERS.join(', ')}.` });
    }

    const nextStatus = String(status || '').trim().toUpperCase();
    if (!['ASSIGNED', 'IN_PROGRESS', 'DONE', 'NONE'].includes(nextStatus)) {
      return res.status(400).json({ success: false, message: 'Language status must be ASSIGNED, IN_PROGRESS, DONE, or NONE.' });
    }

    const nowStr = nowLocalDateTime();
    if (nextStatus === 'NONE') {
      await pool.query('DELETE FROM editor_language WHERE video_id = ? AND name = ?', [videoId, matchedReviewer]);
    } else {
      const existing = current.language.find((l) => l.name === matchedReviewer);
      const assignedAt = existing?.assignedAt || nowStr;
      const completedAt = nextStatus === 'DONE' ? (existing?.completedAt || nowStr) : null;
      await pool.query(
        `INSERT INTO editor_language (video_id, name, status, assigned_at, completed_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE status = VALUES(status), assigned_at = VALUES(assigned_at), completed_at = VALUES(completed_at)`,
        [videoId, matchedReviewer, nextStatus, assignedAt, completedAt]
      );
    }

    await pool.query(
      `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
       VALUES (?, ?, ?, 'LANGUAGE_UPDATE', ?, NULL, ?)`,
      [videoId, nowStr, perms.staffName, `Language (${matchedReviewer}) set to ${nextStatus}`, current.round]
    );

    const [updated] = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    const { statusGroup, ...data } = updated;
    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function reviewEditorTracker(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    // Strict: ONLY editor_final_approve permission (MD role alone must NOT pass)
    if (!perms.canFinalApproveEditor) {
      return res.status(403).json({ success: false, message: 'Only authorized final reviewer (editor_final_approve) can approve or reject.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const items = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    if (items.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }
    const current = items[0];
    if (current.stage !== 'FINAL_REVIEW') {
      return res.status(400).json({ success: false, message: 'Final review is allowed only when the video is at FINAL_REVIEW stage.' });
    }

    const decision = String(req.body?.decision || '').trim().toUpperCase();
    const remarks = String(req.body?.remarks || '').trim();
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      return res.status(400).json({ success: false, message: 'Decision must be APPROVED or REJECTED.' });
    }
    if (decision === 'REJECTED' && !remarks) {
      return res.status(400).json({ success: false, message: 'Remarks are required when rejecting a video.' });
    }

    const nowStr = nowLocalDateTime();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      if (decision === 'APPROVED') {
        await conn.query(
          `UPDATE editor_tracker
           SET review_status = 'APPROVED', review_by_id = ?, review_by_name = ?, review_at = ?, review_remarks = ?
           WHERE video_id = ?`,
          [perms.staffId, perms.staffName, nowStr, remarks || null, videoId]
        );
        await conn.query(
          `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
           VALUES (?, ?, ?, 'APPROVED', 'Final review approved', ?, ?)`,
          [videoId, nowStr, perms.staffName, remarks || null, current.round]
        );
      } else {
        const nextRound = (current.round || 1) + 1;
        await conn.query(
          `UPDATE editor_tracker
           SET round = ?, editing_completed_at = NULL, review_status = 'REJECTED',
               review_by_id = ?, review_by_name = ?, review_at = ?, review_remarks = ?
           WHERE video_id = ?`,
          [nextRound, perms.staffId, perms.staffName, nowStr, remarks, videoId]
        );
        // Reset 3 corrections to NOT_STARTED (keep employee assignee)
        await conn.query(
          `UPDATE editor_corrections
           SET status = 'NOT_STARTED', received_at = NULL, completed_at = NULL, remarks = NULL
           WHERE video_id = ?`,
          [videoId]
        );
        await conn.query(
          `UPDATE editor_corrections
           SET assigned_id = NULL, assigned_name = NULL
           WHERE video_id = ? AND type IN ('md', 'cfo')`,
          [videoId]
        );
        await conn.query('DELETE FROM editor_language WHERE video_id = ?', [videoId]);
        await conn.query(
          `INSERT INTO editor_history (video_id, at, by_name, action, text, remarks, round)
           VALUES (?, ?, ?, 'REJECTED', ?, ?, ?)`,
          [videoId, nowStr, perms.staffName, `Rejected in round ${current.round}, sent to rework (round ${nextRound})`, remarks, nextRound]
        );
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [updated] = await fetchHydratedTrackers('WHERE et.video_id = ?', [videoId]);
    const { statusGroup, ...data } = updated;
    return res.status(200).json({ success: true, data });
  } catch (err) {
    next(err);
  }
}

async function deleteEditorTracker(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.isMD) {
      return res.status(403).json({ success: false, message: 'Only MD or Admin can delete an Editor Tracker record.' });
    }

    const videoId = decodeURIComponent(req.params.videoId || '').trim();
    const [existing] = await pool.query('SELECT video_id FROM editor_tracker WHERE video_id = ? LIMIT 1', [videoId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: `Editor tracker not found for ${videoId}.` });
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM editor_corrections WHERE video_id = ?', [videoId]);
      await conn.query('DELETE FROM editor_language WHERE video_id = ?', [videoId]);
      await conn.query('DELETE FROM editor_history WHERE video_id = ?', [videoId]);
      await conn.query('DELETE FROM editor_tracker WHERE video_id = ?', [videoId]);
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    return res.status(200).json({ success: true, message: `Deleted Editor Tracker for ${videoId}.` });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  createEditorTrackerTx,
  computeStageAndDelay,
  listEditorTrackers,
  getEditorSummary,
  getEditorTrackerById,
  updateQualityCheck,
  updateStages,
  updateCorrection,
  updateLanguage,
  reviewEditorTracker,
  deleteEditorTracker,
};
