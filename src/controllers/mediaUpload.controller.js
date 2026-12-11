const { pool } = require('../config/db');
const {
  getMediaPermissions,
  parseLocalMinutesEpoch,
  isValidHttpUrl,
  ensureMediaTables,
} = require('../utils/mediaHelpers');

const ALLOWED_PLATFORMS = ['INSTAGRAM', 'FACEBOOK', 'YOUTUBE'];
const ALLOWED_STATUSES = ['PENDING', 'SCHEDULED', 'UPLOADED', 'FAILED'];

function validatePlatforms(platforms, videoShootAt) {
  if (!Array.isArray(platforms) || platforms.length === 0) {
    return 'At least one platform is required.';
  }
  const seen = new Set();
  const shootMin = parseLocalMinutesEpoch(videoShootAt);

  for (const p of platforms) {
    const plat = String(p.platform || '').trim().toUpperCase();
    if (!ALLOWED_PLATFORMS.includes(plat)) {
      return `Invalid platform "${p.platform}". Allowed: INSTAGRAM, FACEBOOK, YOUTUBE.`;
    }
    if (seen.has(plat)) {
      return `Duplicate platform ${plat}. Each platform can appear only once per video.`;
    }
    seen.add(plat);

    const caption = p.caption != null ? String(p.caption) : '';
    const hashtags = p.hashtags != null ? String(p.hashtags) : '';
    if (caption.length > 2200) {
      return `${plat}: Caption cannot exceed 2200 characters.`;
    }
    if (hashtags.length > 500) {
      return `${plat}: Hashtags cannot exceed 500 characters.`;
    }

    const status = String(p.status || 'PENDING').trim().toUpperCase();
    if (!ALLOWED_STATUSES.includes(status)) {
      return `${plat}: Invalid status "${p.status}".`;
    }
    const pubUrl = p.publishedUrl ? String(p.publishedUrl).trim() : '';
    if (pubUrl && !isValidHttpUrl(pubUrl)) {
      return `${plat}: Published URL must be a valid http/https web address.`;
    }
    if (status === 'SCHEDULED' && !p.scheduledAt) {
      return `${plat}: Scheduled date/time is required when status is SCHEDULED.`;
    }
    if (status === 'UPLOADED') {
      if (!p.uploadedAt) {
        return `${plat}: Uploaded date/time is required when status is UPLOADED.`;
      }
      if (!pubUrl || !isValidHttpUrl(pubUrl)) {
        return `${plat}: A valid published URL (http/https) is required when status is UPLOADED.`;
      }
      const upMin = parseLocalMinutesEpoch(p.uploadedAt);
      if (shootMin !== null && upMin !== null && upMin < shootMin) {
        return `${plat}: Uploaded time cannot be before the video shoot time.`;
      }
    }
  }
  return null;
}

async function hydrateUploads(whereSql = '', params = []) {
  const [uploads] = await pool.query(
    `SELECT mu.*, v.video_id, v.topic, v.branch_code, v.shooting_location, v.shoot_at
     FROM media_uploads mu
     INNER JOIN videos v ON mu.video_ref_id = v.id
     ${whereSql}
     ORDER BY mu.updated_at DESC, mu.id DESC`,
    params
  );
  if (uploads.length === 0) return [];

  const uploadIds = uploads.map((u) => u.id);
  const ph = uploadIds.map(() => '?').join(', ');
  const [platRows] = await pool.query(
    `SELECT mup.*, COALESCE(rc.cnt, 0) AS reviewCount
     FROM media_upload_platforms mup
     LEFT JOIN (
       SELECT upload_platform_id, COUNT(*) AS cnt
       FROM post_reviews
       GROUP BY upload_platform_id
     ) rc ON rc.upload_platform_id = mup.id
     WHERE mup.upload_id IN (${ph})
     ORDER BY mup.id ASC`,
    uploadIds
  );

  const platByUpload = new Map();
  for (const p of platRows) {
    if (!platByUpload.has(p.upload_id)) platByUpload.set(p.upload_id, []);
    platByUpload.get(p.upload_id).push({
      id: p.id,
      platform: p.platform,
      caption: p.caption || '',
      hashtags: p.hashtags || '',
      scheduledAt: p.scheduled_at || null,
      uploadedAt: p.uploaded_at || null,
      publishedUrl: p.published_url || '',
      status: p.status,
      failureReason: p.failure_reason || '',
      reviewCount: Number(p.reviewCount || 0),
    });
  }

  return uploads.map((u) => ({
    id: u.id,
    videoRefId: u.video_ref_id,
    videoId: u.video_id,
    topic: u.topic || '',
    branchCode: u.branch_code || '',
    shootingLocation: u.shooting_location || '',
    shootAt: u.shoot_at || '',
    platforms: platByUpload.get(u.id) || [],
    createdAt: u.created_at,
    updatedAt: u.updated_at,
    createdByName: u.created_by_name || '',
    updatedByName: u.updated_by_name || '',
  }));
}

function platformMatchesFilters(p, { platform, status, from, to, dateBy }, includeStatus = true) {
  if (platform && platform.toUpperCase() !== 'ALL' && p.platform !== platform.toUpperCase()) {
    return false;
  }
  if (includeStatus && status && status.toUpperCase() !== 'ALL' && p.status !== status.toUpperCase()) {
    return false;
  }
  if (from || to) {
    const f = from ? String(from).trim().slice(0, 10) : null;
    const t = to ? String(to).trim().slice(0, 10) : null;
    const by = dateBy ? String(dateBy).trim().toLowerCase() : '';
    const schedYmd = p.scheduledAt ? String(p.scheduledAt).slice(0, 10) : '';
    const upYmd = p.uploadedAt ? String(p.uploadedAt).slice(0, 10) : '';

    const inRange = (d) => {
      if (!d) return false;
      if (f && d < f) return false;
      if (t && d > t) return false;
      return true;
    };

    if (by === 'scheduled') {
      if (!inRange(schedYmd)) return false;
    } else if (by === 'uploaded') {
      if (!inRange(upYmd)) return false;
    } else {
      if (!inRange(schedYmd) && !inRange(upYmd)) return false;
    }
  }
  return true;
}

async function listMediaUploads(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Media Upload Tracker.' });
    }

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '25', 10)));
    const { q } = req.query;

    const all = await hydrateUploads();
    const filtered = all.filter((rec) => {
      if (q && q.trim()) {
        const term = q.trim().toLowerCase();
        if (!rec.videoId.toLowerCase().includes(term) && !rec.topic.toLowerCase().includes(term)) {
          return false;
        }
      }
      return rec.platforms.some((p) => platformMatchesFilters(p, req.query, true));
    });

    const total = filtered.length;
    const offset = (page - 1) * limit;
    return res.status(200).json({
      success: true,
      data: filtered.slice(offset, offset + limit),
      total,
      page,
      limit,
    });
  } catch (err) {
    next(err);
  }
}

async function getMediaUploadSummary(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Media Upload summary.' });
    }

    const { q } = req.query;
    const all = await hydrateUploads();

    let videos = 0;
    let total = 0;
    let pending = 0;
    let scheduled = 0;
    let uploaded = 0;
    let failed = 0;

    for (const rec of all) {
      if (q && q.trim()) {
        const term = q.trim().toLowerCase();
        if (!rec.videoId.toLowerCase().includes(term) && !rec.topic.toLowerCase().includes(term)) {
          continue;
        }
      }
      const matchingPlats = rec.platforms.filter((p) => platformMatchesFilters(p, req.query, false));
      if (matchingPlats.length > 0) {
        videos++;
        for (const p of matchingPlats) {
          total++;
          if (p.status === 'PENDING') pending++;
          else if (p.status === 'SCHEDULED') scheduled++;
          else if (p.status === 'UPLOADED') uploaded++;
          else if (p.status === 'FAILED') failed++;
        }
      }
    }

    return res.status(200).json({
      success: true,
      data: { videos, total, pending, scheduled, uploaded, failed },
    });
  } catch (err) {
    next(err);
  }
}

async function getAvailableVideos(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view available videos.' });
    }

    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '100', 10)));
    const q = req.query.q ? String(req.query.q).trim() : '';

    const where = ['mu.id IS NULL'];
    const params = [];
    if (q) {
      const term = `%${q}%`;
      where.push('(v.video_id LIKE ? OR v.topic LIKE ?)');
      params.push(term, term);
    }

    const [rows] = await pool.query(
      `SELECT v.id, v.video_id AS videoId, v.topic, v.branch_code AS branchCode, v.shoot_at AS shootAt, v.status
       FROM videos v
       LEFT JOIN media_uploads mu ON mu.video_ref_id = v.id
       WHERE ${where.join(' AND ')}
       ORDER BY v.shoot_at DESC, v.id DESC
       LIMIT ?`,
      [...params, limit]
    );

    return res.status(200).json({ success: true, data: rows });
  } catch (err) {
    next(err);
  }
}

async function createMediaUpload(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to create upload records.' });
    }

    const { videoRefId, platforms } = req.body || {};
    if (!videoRefId) {
      return res.status(400).json({ success: false, message: 'videoRefId is required.' });
    }

    const [vRows] = await pool.query('SELECT * FROM videos WHERE id = ? LIMIT 1', [videoRefId]);
    if (vRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Video not found.' });
    }
    const video = vRows[0];

    const [dupRows] = await pool.query('SELECT id FROM media_uploads WHERE video_ref_id = ? LIMIT 1', [video.id]);
    if (dupRows.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'This video already has an upload record. Edit it instead.',
      });
    }

    const errMsg = validatePlatforms(platforms, video.shoot_at);
    if (errMsg) {
      return res.status(400).json({ success: false, message: errMsg });
    }

    const conn = await pool.getConnection();
    let newUploadId;
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        `INSERT INTO media_uploads (video_ref_id, created_by_name, updated_by_name) VALUES (?, ?, ?)`,
        [video.id, perms.staffName, perms.staffName]
      );
      newUploadId = ins.insertId;

      for (const p of platforms) {
        await conn.query(
          `INSERT INTO media_upload_platforms
            (upload_id, platform, caption, hashtags, scheduled_at, uploaded_at, published_url, status, failure_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            newUploadId,
            String(p.platform).trim().toUpperCase(),
            p.caption || '',
            p.hashtags || '',
            p.scheduledAt || null,
            p.uploadedAt || null,
            p.publishedUrl ? String(p.publishedUrl).trim() : '',
            String(p.status || 'PENDING').trim().toUpperCase(),
            p.failureReason || '',
          ]
        );
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [created] = await hydrateUploads('WHERE mu.id = ?', [newUploadId]);
    return res.status(201).json({ success: true, data: created });
  } catch (err) {
    next(err);
  }
}

async function updateMediaUpload(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to edit upload records.' });
    }

    const id = req.params.id;
    const [existingList] = await hydrateUploads('WHERE mu.id = ?', [id]);
    if (!existingList) {
      return res.status(404).json({ success: false, message: 'Upload record not found.' });
    }

    const { platforms } = req.body || {};
    const errMsg = validatePlatforms(platforms, existingList.shootAt);
    if (errMsg) {
      return res.status(400).json({ success: false, message: errMsg });
    }

    const incomingNames = new Set(platforms.map((p) => String(p.platform).trim().toUpperCase()));
    for (const oldP of existingList.platforms) {
      if (!incomingNames.has(oldP.platform) && oldP.reviewCount > 0) {
        return res.status(409).json({
          success: false,
          message: `Cannot remove ${oldP.platform} because it already has performance reviews.`,
        });
      }
    }

    const oldByPlat = new Map(existingList.platforms.map((p) => [p.platform, p]));
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('UPDATE media_uploads SET updated_by_name = ? WHERE id = ?', [perms.staffName, id]);

      for (const oldP of existingList.platforms) {
        if (!incomingNames.has(oldP.platform)) {
          await conn.query('DELETE FROM media_upload_platforms WHERE id = ?', [oldP.id]);
        }
      }

      for (const p of platforms) {
        const plat = String(p.platform).trim().toUpperCase();
        const oldP = oldByPlat.get(plat);
        if (oldP) {
          await conn.query(
            `UPDATE media_upload_platforms
             SET caption = ?, hashtags = ?, scheduled_at = ?, uploaded_at = ?, published_url = ?, status = ?, failure_reason = ?
             WHERE id = ?`,
            [
              p.caption || '',
              p.hashtags || '',
              p.scheduledAt || null,
              p.uploadedAt || null,
              p.publishedUrl ? String(p.publishedUrl).trim() : '',
              String(p.status || 'PENDING').trim().toUpperCase(),
              p.failureReason || '',
              oldP.id,
            ]
          );
        } else {
          await conn.query(
            `INSERT INTO media_upload_platforms
              (upload_id, platform, caption, hashtags, scheduled_at, uploaded_at, published_url, status, failure_reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id,
              plat,
              p.caption || '',
              p.hashtags || '',
              p.scheduledAt || null,
              p.uploadedAt || null,
              p.publishedUrl ? String(p.publishedUrl).trim() : '',
              String(p.status || 'PENDING').trim().toUpperCase(),
              p.failureReason || '',
            ]
          );
        }
      }

      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [updated] = await hydrateUploads('WHERE mu.id = ?', [id]);
    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

async function retryPlatformUpload(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to retry uploads.' });
    }

    const platformId = req.params.platformId;
    const [rows] = await pool.query('SELECT * FROM media_upload_platforms WHERE id = ? LIMIT 1', [platformId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Platform upload entry not found.' });
    }
    const p = rows[0];
    if (p.status !== 'FAILED') {
      return res.status(400).json({ success: false, message: 'Only FAILED uploads can be retried.' });
    }

    await pool.query(
      `UPDATE media_upload_platforms SET status = 'PENDING', failure_reason = '', uploaded_at = NULL WHERE id = ?`,
      [platformId]
    );
    await pool.query('UPDATE media_uploads SET updated_by_name = ? WHERE id = ?', [perms.staffName, p.upload_id]);

    const [updated] = await hydrateUploads('WHERE mu.id = ?', [p.upload_id]);
    return res.status(200).json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

async function deleteMediaUpload(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManageMediaUpload) {
      return res.status(403).json({ success: false, message: 'You do not have permission to delete upload records.' });
    }

    const id = req.params.id;
    const [existing] = await hydrateUploads('WHERE mu.id = ?', [id]);
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Upload record not found.' });
    }
    if (existing.platforms.some((p) => p.reviewCount > 0)) {
      return res.status(409).json({
        success: false,
        message: 'Cannot delete upload record because one or more platforms already have performance reviews.',
      });
    }

    await pool.query('DELETE FROM media_uploads WHERE id = ?', [id]);
    return res.status(200).json({ success: true, message: 'Upload record deleted.' });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listMediaUploads,
  getMediaUploadSummary,
  getAvailableVideos,
  createMediaUpload,
  updateMediaUpload,
  retryPlatformUpload,
  deleteMediaUpload,
};
