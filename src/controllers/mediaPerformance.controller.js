const { pool } = require('../config/db');
const {
  getMediaPermissions,
  nowLocalDateTime,
  todayLocalDate,
  addDaysYmd,
  diffDaysYmd,
  ensureMediaTables,
} = require('../utils/mediaHelpers');

function computeGrowth(cur, prev) {
  if (!prev) return null;
  const calc = (c, p) => {
    const diff = Number(c || 0) - Number(p || 0);
    const pct = p > 0 ? Number(((diff / p) * 100).toFixed(1)) : (diff > 0 ? 100 : 0);
    return { diff, pct };
  };
  return {
    views: calc(cur.views, prev.views),
    likes: calc(cur.likes, prev.likes),
    shares: calc(cur.shares, prev.shares),
    comments: calc(cur.comments, prev.comments),
  };
}

function buildSlotsForPlatform(platRow, reviews, todayYmd) {
  const uploadDate = String(platRow.uploaded_at || '').slice(0, 10);
  if (!uploadDate) return [];

  const findReview = (day, parentId = null) =>
    reviews.find((r) => Number(r.review_day) === day && (parentId == null ? r.parent_review_id == null : Number(r.parent_review_id) === Number(parentId)));

  const makeSlot = (reviewDay, parentReviewId, dueDate) => {
    const rev = findReview(reviewDay, parentReviewId);
    let state = 'UPCOMING';
    let daysLate = 0;
    if (rev) {
      state = 'DONE';
      daysLate = Math.max(0, diffDaysYmd(dueDate, rev.review_date));
    } else if (dueDate <= todayYmd) {
      state = 'DUE';
      daysLate = Math.max(0, diffDaysYmd(dueDate, todayYmd));
    }
    return {
      uploadPlatformId: platRow.id,
      videoRefId: platRow.video_ref_id,
      videoId: platRow.video_id,
      topic: platRow.topic || '',
      branchCode: platRow.branch_code || '',
      platform: platRow.platform,
      publishedUrl: platRow.published_url || '',
      uploadedAt: platRow.uploaded_at || '',
      uploadDate,
      reviewDay,
      parentReviewId,
      dueDate,
      state,
      daysLate,
      review: rev || null,
    };
  };

  const slots = [
    makeSlot(5, null, addDaysYmd(uploadDate, 5)),
    makeSlot(10, null, addDaysYmd(uploadDate, 10)),
  ];

  for (const rev of reviews) {
    if (rev.decision === 'LATER' && rev.next_review_on) {
      slots.push(makeSlot(0, rev.id, rev.next_review_on));
    }
  }

  return slots;
}

async function fetchUploadedPlatformsWithReviews() {
  const [platRows] = await pool.query(
    `SELECT mup.*, mu.video_ref_id, v.video_id, v.topic, v.branch_code, v.shooting_location
     FROM media_upload_platforms mup
     INNER JOIN media_uploads mu ON mup.upload_id = mu.id
     INNER JOIN videos v ON mu.video_ref_id = v.id
     WHERE mup.status = 'UPLOADED'
     ORDER BY mup.uploaded_at DESC, mup.id DESC`
  );
  if (platRows.length === 0) return { platRows: [], reviewsByPlat: new Map(), boostsByRev: new Map(), editsByRev: new Map() };

  const platIds = platRows.map((p) => p.id);
  const ph = platIds.map(() => '?').join(', ');
  const [revRows] = await pool.query(
    `SELECT * FROM post_reviews WHERE upload_platform_id IN (${ph}) ORDER BY review_date ASC, id ASC`,
    platIds
  );

  const revIds = revRows.map((r) => r.id);
  const boostsByRev = new Map();
  const editsByRev = new Map();
  if (revIds.length > 0) {
    const rph = revIds.map(() => '?').join(', ');
    const [bRows] = await pool.query(`SELECT * FROM post_boosts WHERE review_id IN (${rph})`, revIds);
    for (const b of bRows) boostsByRev.set(b.review_id, b);

    const [eRows] = await pool.query(`SELECT * FROM post_review_edits WHERE review_id IN (${rph}) ORDER BY at DESC, id DESC`, revIds);
    for (const e of eRows) {
      if (!editsByRev.has(e.review_id)) editsByRev.set(e.review_id, []);
      editsByRev.get(e.review_id).push({
        at: e.at,
        by: e.by_name,
        before: typeof e.before_json === 'string' ? JSON.parse(e.before_json) : e.before_json,
      });
    }
  }

  const reviewsByPlat = new Map();
  for (const r of revRows) {
    if (!reviewsByPlat.has(r.upload_platform_id)) reviewsByPlat.set(r.upload_platform_id, []);
    reviewsByPlat.get(r.upload_platform_id).push(r);
  }

  return { platRows, reviewsByPlat, boostsByRev, editsByRev };
}

function formatReview(r, growth = null, boost = null, edits = []) {
  return {
    id: r.id,
    uploadPlatformId: r.upload_platform_id,
    reviewDay: r.review_day,
    parentReviewId: r.parent_review_id || null,
    reviewDate: r.review_date,
    views: Number(r.views || 0),
    likes: Number(r.likes || 0),
    shares: Number(r.shares || 0),
    comments: Number(r.comments || 0),
    decision: r.decision,
    reason: r.reason || '',
    remarks: r.remarks || '',
    nextReviewOn: r.next_review_on || null,
    reviewedByName: r.reviewed_by_name || '',
    updatedByName: r.updated_by_name || '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    growth,
    boost: boost
      ? {
          id: boost.id,
          status: boost.status,
          budget: Number(boost.budget || 0),
          remarks: boost.remarks || '',
          requestedByName: boost.requested_by_name || '',
          approvedByName: boost.approved_by_name || '',
          approvedAt: boost.approved_at || null,
          completedAt: boost.completed_at || null,
        }
      : null,
    edits,
  };
}

function slotMatchesFilters(slot, { q, platform, reviewDay, from, to }) {
  if (platform && platform.toUpperCase() !== 'ALL' && slot.platform !== platform.toUpperCase()) {
    return false;
  }
  if (reviewDay !== undefined && reviewDay !== '' && String(reviewDay).toUpperCase() !== 'ALL') {
    if (Number(slot.reviewDay) !== Number(reviewDay)) return false;
  }
  if (from && slot.uploadDate < String(from).trim().slice(0, 10)) return false;
  if (to && slot.uploadDate > String(to).trim().slice(0, 10)) return false;
  if (q && q.trim()) {
    const term = q.trim().toLowerCase();
    if (!slot.videoId.toLowerCase().includes(term) && !slot.topic.toLowerCase().includes(term)) {
      return false;
    }
  }
  return true;
}

async function listPostReviews(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewPerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Post Performance.' });
    }

    const tab = String(req.query.tab || 'due').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '25', 10)));
    const todayYmd = todayLocalDate();

    const { platRows, reviewsByPlat, boostsByRev } = await fetchUploadedPlatformsWithReviews();
    const slots = [];
    for (const p of platRows) {
      const revs = reviewsByPlat.get(p.id) || [];
      const pSlots = buildSlotsForPlatform(p, revs, todayYmd);
      for (const s of pSlots) {
        if (!slotMatchesFilters(s, req.query)) continue;
        if (tab === 'due' && s.state !== 'DUE') continue;
        if (tab === 'upcoming' && s.state !== 'UPCOMING') continue;
        if (tab === 'completed' && s.state !== 'DONE') continue;

        let formattedRev = null;
        if (s.review) {
          const idx = revs.findIndex((r) => r.id === s.review.id);
          const prev = idx > 0 ? revs[idx - 1] : null;
          formattedRev = formatReview(s.review, computeGrowth(s.review, prev), boostsByRev.get(s.review.id) || null);
        }
        slots.push({ ...s, review: formattedRev });
      }
    }

    slots.sort((a, b) => {
      if (tab === 'due') return b.daysLate - a.daysLate || a.dueDate.localeCompare(b.dueDate);
      if (tab === 'upcoming') return a.dueDate.localeCompare(b.dueDate);
      return (b.review?.reviewDate || '').localeCompare(a.review?.reviewDate || '');
    });

    const total = slots.length;
    const offset = (page - 1) * limit;
    return res.status(200).json({
      success: true,
      data: slots.slice(offset, offset + limit),
      total,
      page,
      limit,
    });
  } catch (err) {
    next(err);
  }
}

async function getPostReviewsSummary(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewPerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view Performance summary.' });
    }

    const todayYmd = todayLocalDate();
    const { platRows, reviewsByPlat, boostsByRev } = await fetchUploadedPlatformsWithReviews();

    const uploadedVideoIds = new Set();
    let due = 0;
    let upcoming = 0;
    let completed = 0;
    let boostRequired = 0;
    let boostPending = 0;

    const platAgg = new Map([
      ['INSTAGRAM', { platform: 'INSTAGRAM', posts: 0, views: 0, likes: 0, shares: 0 }],
      ['FACEBOOK', { platform: 'FACEBOOK', posts: 0, views: 0, likes: 0, shares: 0 }],
      ['YOUTUBE', { platform: 'YOUTUBE', posts: 0, views: 0, likes: 0, shares: 0 }],
    ]);

    for (const p of platRows) {
      const revs = reviewsByPlat.get(p.id) || [];
      const pSlots = buildSlotsForPlatform(p, revs, todayYmd);
      const matchingSlots = pSlots.filter((s) => slotMatchesFilters(s, req.query));
      if (matchingSlots.length === 0) continue;

      uploadedVideoIds.add(p.video_id);
      for (const s of matchingSlots) {
        if (s.state === 'DUE') due++;
        else if (s.state === 'UPCOMING') upcoming++;
        else if (s.state === 'DONE') completed++;
      }

      if (revs.length > 0) {
        const latest = revs[revs.length - 1];
        const pa = platAgg.get(p.platform);
        if (pa) {
          pa.posts++;
          pa.views += Number(latest.views || 0);
          pa.likes += Number(latest.likes || 0);
          pa.shares += Number(latest.shares || 0);
        }
        for (const r of revs) {
          if (r.decision === 'BOOST') {
            boostRequired++;
            const b = boostsByRev.get(r.id);
            if (!b || b.status === 'PENDING') boostPending++;
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      data: {
        uploadedVideos: uploadedVideoIds.size,
        due,
        upcoming,
        completed,
        boostRequired,
        boostPending,
        platforms: Array.from(platAgg.values()),
      },
    });
  } catch (err) {
    next(err);
  }
}

async function getPostReviewDetail(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewPerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view post reviews.' });
    }

    const uploadPlatformId = Number(req.params.uploadPlatformId);
    const { platRows, reviewsByPlat, boostsByRev, editsByRev } = await fetchUploadedPlatformsWithReviews();
    const plat = platRows.find((p) => Number(p.id) === uploadPlatformId);
    if (!plat) {
      return res.status(404).json({ success: false, message: 'Uploaded platform post not found.' });
    }

    const revs = reviewsByPlat.get(plat.id) || [];
    const formattedRevs = revs.map((r, i) =>
      formatReview(r, computeGrowth(r, i > 0 ? revs[i - 1] : null), boostsByRev.get(r.id) || null, editsByRev.get(r.id) || [])
    );
    const slots = buildSlotsForPlatform(plat, revs, todayLocalDate()).map((s) => ({
      ...s,
      review: s.review ? formattedRevs.find((fr) => fr.id === s.review.id) || null : null,
    }));

    return res.status(200).json({
      success: true,
      data: {
        post: {
          uploadPlatformId: plat.id,
          videoRefId: plat.video_ref_id,
          videoId: plat.video_id,
          topic: plat.topic || '',
          branchCode: plat.branch_code || '',
          platform: plat.platform,
          uploadedAt: plat.uploaded_at,
          publishedUrl: plat.published_url || '',
        },
        reviews: formattedRevs,
        slots,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function createPostReview(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManagePerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to save reviews.' });
    }

    const {
      uploadPlatformId,
      reviewDay,
      parentReviewId = null,
      reviewDate,
      views,
      likes,
      shares,
      comments = 0,
      decision,
      reason = '',
      remarks = '',
      nextReviewOn = null,
      budget = 0,
    } = req.body || {};

    if (!uploadPlatformId || reviewDay === undefined || !reviewDate || !decision) {
      return res.status(400).json({ success: false, message: 'uploadPlatformId, reviewDay, reviewDate, and decision are required.' });
    }

    const { platRows, reviewsByPlat } = await fetchUploadedPlatformsWithReviews();
    const plat = platRows.find((p) => Number(p.id) === Number(uploadPlatformId));
    if (!plat) {
      return res.status(404).json({ success: false, message: 'Uploaded platform post not found (must be UPLOADED).' });
    }

    const rDay = Number(reviewDay);
    const revs = reviewsByPlat.get(plat.id) || [];
    const todayYmd = todayLocalDate();
    const slots = buildSlotsForPlatform(plat, revs, todayYmd);
    const matchingSlot = slots.find(
      (s) => s.reviewDay === rDay && (rDay === 0 ? Number(s.parentReviewId) === Number(parentReviewId) : true)
    );
    if (!matchingSlot) {
      return res.status(400).json({ success: false, message: 'No matching review slot found for this post.' });
    }
    if (matchingSlot.state === 'DONE') {
      return res.status(409).json({ success: false, message: 'This review slot already has a saved review.' });
    }

    const rDate = String(reviewDate).trim().slice(0, 10);
    if (rDate > todayYmd) {
      return res.status(400).json({ success: false, message: 'Review date cannot be in the future.' });
    }
    if (rDate < matchingSlot.dueDate) {
      return res.status(400).json({ success: false, message: `Review date cannot be before slot due date (${matchingSlot.dueDate}).` });
    }

    const nViews = Number(views);
    const nLikes = Number(likes);
    const nShares = Number(shares);
    const nComments = Number(comments || 0);
    if ([nViews, nLikes, nShares, nComments].some((n) => !Number.isInteger(n) || n < 0)) {
      return res.status(400).json({ success: false, message: 'Views, likes, shares, and comments must be whole numbers >= 0.' });
    }

    const dec = String(decision).trim().toUpperCase();
    if (!['BOOST', 'NO_BOOST', 'LATER'].includes(dec)) {
      return res.status(400).json({ success: false, message: 'Decision must be BOOST, NO_BOOST, or LATER.' });
    }
    if (dec === 'BOOST' && !String(reason || '').trim()) {
      return res.status(400).json({ success: false, message: 'Reason is required when recommending a boost.' });
    }
    const nextOn = nextReviewOn ? String(nextReviewOn).trim().slice(0, 10) : null;
    if (dec === 'LATER' && (!nextOn || nextOn <= rDate)) {
      return res.status(400).json({ success: false, message: 'Next review date must be after review date when decision is LATER.' });
    }
    const nBudget = Number(budget || 0);
    if (!Number.isFinite(nBudget) || nBudget < 0) {
      return res.status(400).json({ success: false, message: 'Budget must be 0 or more.' });
    }

    const conn = await pool.getConnection();
    let newRevId;
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        `INSERT INTO post_reviews
          (upload_platform_id, review_day, parent_review_id, review_date, views, likes, shares, comments,
           decision, reason, remarks, next_review_on, reviewed_by_name, updated_by_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          plat.id,
          rDay,
          rDay === 0 ? Number(parentReviewId) : null,
          rDate,
          nViews,
          nLikes,
          nShares,
          nComments,
          dec,
          reason ? String(reason).trim() : null,
          remarks ? String(remarks).trim() : null,
          dec === 'LATER' ? nextOn : null,
          perms.staffName,
          perms.staffName,
        ]
      );
      newRevId = ins.insertId;

      if (dec === 'BOOST') {
        await conn.query(
          `INSERT INTO post_boosts (review_id, status, budget, remarks, requested_by_name)
           VALUES (?, 'PENDING', ?, ?, ?)`,
          [newRevId, nBudget, remarks ? String(remarks).trim() : null, perms.staffName]
        );
      }

      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [createdRows] = await pool.query('SELECT * FROM post_reviews WHERE id = ?', [newRevId]);
    const [bRows] = await pool.query('SELECT * FROM post_boosts WHERE review_id = ?', [newRevId]);
    const prev = revs.length > 0 ? revs[revs.length - 1] : null;
    return res.status(201).json({
      success: true,
      data: formatReview(createdRows[0], computeGrowth(createdRows[0], prev), bRows[0] || null),
    });
  } catch (err) {
    next(err);
  }
}

async function updatePostReview(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canManagePerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to edit reviews.' });
    }

    const reviewId = Number(req.params.reviewId);
    const [revRows] = await pool.query('SELECT * FROM post_reviews WHERE id = ? LIMIT 1', [reviewId]);
    if (revRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Review not found.' });
    }
    const oldRev = revRows[0];

    const body = req.body || {};
    const todayYmd = todayLocalDate();
    const rDate = body.reviewDate ? String(body.reviewDate).trim().slice(0, 10) : oldRev.review_date;
    if (rDate > todayYmd) {
      return res.status(400).json({ success: false, message: 'Review date cannot be in the future.' });
    }

    const nViews = body.views !== undefined ? Number(body.views) : oldRev.views;
    const nLikes = body.likes !== undefined ? Number(body.likes) : oldRev.likes;
    const nShares = body.shares !== undefined ? Number(body.shares) : oldRev.shares;
    const nComments = body.comments !== undefined ? Number(body.comments) : oldRev.comments;
    if ([nViews, nLikes, nShares, nComments].some((n) => !Number.isInteger(n) || n < 0)) {
      return res.status(400).json({ success: false, message: 'Views, likes, shares, and comments must be whole numbers >= 0.' });
    }

    const dec = body.decision ? String(body.decision).trim().toUpperCase() : oldRev.decision;
    if (!['BOOST', 'NO_BOOST', 'LATER'].includes(dec)) {
      return res.status(400).json({ success: false, message: 'Decision must be BOOST, NO_BOOST, or LATER.' });
    }
    const reason = body.reason !== undefined ? String(body.reason || '').trim() : (oldRev.reason || '');
    const remarks = body.remarks !== undefined ? String(body.remarks || '').trim() : (oldRev.remarks || '');
    if (dec === 'BOOST' && !reason) {
      return res.status(400).json({ success: false, message: 'Reason is required when recommending a boost.' });
    }
    const nextOn = body.nextReviewOn !== undefined ? (body.nextReviewOn ? String(body.nextReviewOn).trim().slice(0, 10) : null) : oldRev.next_review_on;
    if (dec === 'LATER' && (!nextOn || nextOn <= rDate)) {
      return res.status(400).json({ success: false, message: 'Next review date must be after review date when decision is LATER.' });
    }
    const nBudget = body.budget !== undefined ? Number(body.budget || 0) : null;
    if (nBudget !== null && (!Number.isFinite(nBudget) || nBudget < 0)) {
      return res.status(400).json({ success: false, message: 'Budget must be 0 or more.' });
    }

    const [boostRows] = await pool.query('SELECT * FROM post_boosts WHERE review_id = ? LIMIT 1', [reviewId]);
    const existingBoost = boostRows[0] || null;
    if (oldRev.decision === 'BOOST' && dec !== 'BOOST' && existingBoost && ['APPROVED', 'COMPLETED'].includes(existingBoost.status)) {
      return res.status(409).json({
        success: false,
        message: 'Cannot change decision away from BOOST because the boost is already APPROVED or COMPLETED.',
      });
    }

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query(
        `INSERT INTO post_review_edits (review_id, at, by_name, before_json) VALUES (?, ?, ?, ?)`,
        [
          reviewId,
          nowLocalDateTime(),
          perms.staffName,
          JSON.stringify({
            reviewDate: oldRev.review_date,
            views: oldRev.views,
            likes: oldRev.likes,
            shares: oldRev.shares,
            comments: oldRev.comments,
            decision: oldRev.decision,
            reason: oldRev.reason || '',
            remarks: oldRev.remarks || '',
            nextReviewOn: oldRev.next_review_on || null,
          }),
        ]
      );

      await conn.query(
        `UPDATE post_reviews
         SET review_date = ?, views = ?, likes = ?, shares = ?, comments = ?,
             decision = ?, reason = ?, remarks = ?, next_review_on = ?, updated_by_name = ?
         WHERE id = ?`,
        [rDate, nViews, nLikes, nShares, nComments, dec, reason || null, remarks || null, dec === 'LATER' ? nextOn : null, perms.staffName, reviewId]
      );

      if (dec !== 'BOOST' && existingBoost) {
        await conn.query('DELETE FROM post_boosts WHERE review_id = ?', [reviewId]);
      } else if (dec === 'BOOST') {
        if (existingBoost) {
          const resetToPending = existingBoost.status === 'REJECTED' ? 'PENDING' : existingBoost.status;
          await conn.query(
            `UPDATE post_boosts SET status = ?, budget = ? WHERE review_id = ?`,
            [resetToPending, nBudget !== null ? nBudget : existingBoost.budget, reviewId]
          );
        } else {
          await conn.query(
            `INSERT INTO post_boosts (review_id, status, budget, remarks, requested_by_name)
             VALUES (?, 'PENDING', ?, ?, ?)`,
            [reviewId, nBudget !== null ? nBudget : 0, remarks || null, perms.staffName]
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

    const [updatedRows] = await pool.query('SELECT * FROM post_reviews WHERE id = ?', [reviewId]);
    const [bRows] = await pool.query('SELECT * FROM post_boosts WHERE review_id = ?', [reviewId]);
    return res.status(200).json({ success: true, data: formatReview(updatedRows[0], null, bRows[0] || null) });
  } catch (err) {
    next(err);
  }
}

async function listPostBoosts(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canViewPerformance) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view boost requests.' });
    }

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || '25', 10)));
    const { boostStatus, q, platform, reviewDay, from, to } = req.query;

    const where = [];
    const params = [];
    if (boostStatus && boostStatus.toUpperCase() !== 'ALL') {
      where.push('pb.status = ?');
      params.push(boostStatus.toUpperCase());
    }
    if (platform && platform.toUpperCase() !== 'ALL') {
      where.push('mup.platform = ?');
      params.push(platform.toUpperCase());
    }
    if (reviewDay !== undefined && reviewDay !== '' && String(reviewDay).toUpperCase() !== 'ALL') {
      where.push('pr.review_day = ?');
      params.push(Number(reviewDay));
    }
    if (from) {
      where.push('SUBSTRING(mup.uploaded_at, 1, 10) >= ?');
      params.push(String(from).trim().slice(0, 10));
    }
    if (to) {
      where.push('SUBSTRING(mup.uploaded_at, 1, 10) <= ?');
      params.push(String(to).trim().slice(0, 10));
    }
    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      where.push('(v.video_id LIKE ? OR v.topic LIKE ?)');
      params.push(term, term);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS total
       FROM post_boosts pb
       INNER JOIN post_reviews pr ON pb.review_id = pr.id
       INNER JOIN media_upload_platforms mup ON pr.upload_platform_id = mup.id
       INNER JOIN media_uploads mu ON mup.upload_id = mu.id
       INNER JOIN videos v ON mu.video_ref_id = v.id
       ${whereSql}`,
      params
    );
    const total = Number(countRows[0]?.total || 0);
    const offset = (page - 1) * limit;

    const [rows] = await pool.query(
      `SELECT pb.*, pr.upload_platform_id, pr.review_day, pr.review_date, pr.views, pr.likes, pr.shares, pr.comments, pr.reason,
              mup.platform, mup.uploaded_at, mup.published_url, v.video_id, v.topic, v.branch_code
       FROM post_boosts pb
       INNER JOIN post_reviews pr ON pb.review_id = pr.id
       INNER JOIN media_upload_platforms mup ON pr.upload_platform_id = mup.id
       INNER JOIN media_uploads mu ON mup.upload_id = mu.id
       INNER JOIN videos v ON mu.video_ref_id = v.id
       ${whereSql}
       ORDER BY pb.created_at DESC, pb.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    const data = rows.map((r) => ({
      id: r.id,
      reviewId: r.review_id,
      uploadPlatformId: r.upload_platform_id,
      status: r.status,
      budget: Number(r.budget || 0),
      remarks: r.remarks || '',
      requestedByName: r.requested_by_name || '',
      approvedByName: r.approved_by_name || '',
      approvedAt: r.approved_at || null,
      completedAt: r.completed_at || null,
      createdAt: r.created_at,
      reviewDay: r.review_day,
      reviewDate: r.review_date,
      views: Number(r.views || 0),
      likes: Number(r.likes || 0),
      shares: Number(r.shares || 0),
      comments: Number(r.comments || 0),
      reason: r.reason || '',
      platform: r.platform,
      uploadedAt: r.uploaded_at,
      publishedUrl: r.published_url || '',
      videoId: r.video_id,
      topic: r.topic || '',
      branchCode: r.branch_code || '',
    }));

    return res.status(200).json({ success: true, data, total, page, limit });
  } catch (err) {
    next(err);
  }
}

async function updatePostBoost(req, res, next) {
  try {
    await ensureMediaTables();
    const perms = getMediaPermissions(req.staff);
    if (!perms.canApproveBoost) {
      return res.status(403).json({ success: false, message: 'Only MD or users with performance_boost_approve can update boosts.' });
    }

    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM post_boosts WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Boost request not found.' });
    }
    const cur = rows[0];

    const nextStatus = String(req.body?.status || '').trim().toUpperCase();
    const validTransitions = {
      PENDING: ['APPROVED', 'REJECTED'],
      APPROVED: ['COMPLETED', 'REJECTED'],
    };
    if (!validTransitions[cur.status]?.includes(nextStatus)) {
      return res.status(400).json({
        success: false,
        message: `Cannot change boost status from ${cur.status} to ${nextStatus || 'empty'}.`,
      });
    }

    const nextBudget = req.body?.budget !== undefined ? Number(req.body.budget) : Number(cur.budget || 0);
    if (nextStatus === 'APPROVED' && (!Number.isFinite(nextBudget) || nextBudget <= 0)) {
      return res.status(400).json({ success: false, message: 'Budget greater than 0 is required to approve a boost.' });
    }

    const nextRemarks = req.body?.remarks !== undefined ? String(req.body.remarks || '').trim() : (cur.remarks || '');
    const nowStr = nowLocalDateTime();
    let approvedBy = cur.approved_by_name;
    let approvedAt = cur.approved_at;
    let completedAt = cur.completed_at;

    if (nextStatus === 'APPROVED' || (cur.status === 'PENDING' && nextStatus === 'REJECTED')) {
      approvedBy = perms.staffName;
      approvedAt = nowStr;
    } else if (nextStatus === 'COMPLETED') {
      completedAt = nowStr;
    } else if (nextStatus === 'REJECTED') {
      approvedBy = perms.staffName;
      approvedAt = nowStr;
    }

    await pool.query(
      `UPDATE post_boosts
       SET status = ?, budget = ?, remarks = ?, approved_by_name = ?, approved_at = ?, completed_at = ?
       WHERE id = ?`,
      [nextStatus, nextBudget, nextRemarks || null, approvedBy, approvedAt, completedAt, id]
    );

    const [updated] = await pool.query('SELECT * FROM post_boosts WHERE id = ?', [id]);
    const b = updated[0];
    return res.status(200).json({
      success: true,
      data: {
        id: b.id,
        reviewId: b.review_id,
        status: b.status,
        budget: Number(b.budget || 0),
        remarks: b.remarks || '',
        requestedByName: b.requested_by_name || '',
        approvedByName: b.approved_by_name || '',
        approvedAt: b.approved_at || null,
        completedAt: b.completed_at || null,
      },
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listPostReviews,
  getPostReviewsSummary,
  getPostReviewDetail,
  createPostReview,
  updatePostReview,
  listPostBoosts,
  updatePostBoost,
};
