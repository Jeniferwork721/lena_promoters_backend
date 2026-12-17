const { pool } = require('../config/db');

const BRANCH_MAP = {
  KKDI: 'Karaikudi',
  SVGA: 'Sivaganga',
  PDKT: 'Pudukkottai',
  CBE: 'Coimbatore',
};

const LANGUAGE_REVIEWERS = ['Dharani Shree', 'Saro', 'Jenifer'];
const LANGUAGE_REVIEWERS_LOWER = new Set(LANGUAGE_REVIEWERS.map((n) => n.toLowerCase()));

function parsePermissions(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function getMediaPermissions(staff = {}) {
  const roleUpper = String(staff.role || '').toUpperCase();
  const desigLower = String(staff.designation || '').toLowerCase();
  const deptLower = String(staff.department || '').toLowerCase();
  const nameLower = String(staff.fullName || staff.name || '').trim().toLowerCase();
  const perms = parsePermissions(staff.permissions);

  const isMD = ['MD', 'ADMIN', 'SUPER_ADMIN'].includes(roleUpper) || perms.includes('*');
  const isMediaDept = /video|media|creative/.test(desigLower) || /video|media|creative/.test(deptLower);
  const isFullAll = isMD || isMediaDept;

  const isEditorJob = desigLower.includes('editor') || LANGUAGE_REVIEWERS_LOWER.has(nameLower);
  const isVideoEditorOnly = desigLower.includes('editor') && !isMD && !perms.includes('editor_final_approve') && !perms.includes('editor_view');

  return {
    staffId: staff.id ? Number(staff.id) : null,
    staffName: String(staff.fullName || staff.name || 'Staff').trim(),
    isMD,
    isFullAll,
    isVideoEditorOnly,
    canManageVideos: isFullAll || perms.includes('videos_manage'),
    canViewVideos: isFullAll || perms.includes('videos_manage') || perms.includes('videos_view'),
    isVideosViewOnly: !isFullAll && !perms.includes('videos_manage') && perms.includes('videos_view'),

    canManageEditor: isFullAll || isEditorJob || perms.includes('editor_manage'),
    canViewEditor: isFullAll || isEditorJob || perms.includes('editor_manage') || perms.includes('editor_view'),
    // Exception: Final approval is STRICTLY editor_final_approve (never MD role alone)
    canFinalApproveEditor: perms.includes('editor_final_approve'),

    canManageMediaUpload: isFullAll || perms.includes('media_upload_manage'),
    canViewMediaUpload: isFullAll || perms.includes('media_upload_manage') || perms.includes('media_upload_view'),

    canManagePerformance: isFullAll || perms.includes('performance_manage'),
    canViewPerformance: isFullAll || perms.includes('performance_manage') || perms.includes('performance_view'),
    canApproveBoost: isMD || perms.includes('performance_boost_approve'),
  };
}

function nowLocalDateTime() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  const hh = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')}T${hh}:${get('minute')}`;
}

function todayLocalDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDaysYmd(ymd, days) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function diffDaysYmd(fromYmd, toYmd) {
  const m1 = String(fromYmd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  const m2 = String(toYmd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m1 || !m2) return 0;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / 86400000);
}

function parseLocalMinutesEpoch(dtStr) {
  if (!dtStr) return null;
  const m = String(dtStr).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return null;
  return Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] || 0),
    Number(m[5] || 0)
  ) / 60000;
}

function isValidHttpUrl(val) {
  if (!val) return false;
  try {
    const u = new URL(String(val).trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

let mediaTablesEnsured = false;

async function ensureMediaTables() {
  if (mediaTablesEnsured) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS video_branch_counters (
      branch_code VARCHAR(16) PRIMARY KEY,
      last_seq INT NOT NULL DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS videos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      video_id VARCHAR(32) NOT NULL UNIQUE,
      branch_code VARCHAR(16) NOT NULL,
      branch_name VARCHAR(80) NOT NULL,
      shooting_location VARCHAR(255) NOT NULL,
      shoot_at VARCHAR(24) NOT NULL,
      videographer_id INT NULL,
      videographer_name VARCHAR(150) NOT NULL,
      appearing_employee_id INT NULL,
      appearing_employee_name VARCHAR(150) NULL,
      assigned_employee_id INT NULL,
      assigned_employee_name VARCHAR(150) NULL,
      topic VARCHAR(255) NOT NULL,
      status ENUM('PLANNED', 'SHOT', 'DELIVERED') NOT NULL DEFAULT 'PLANNED',
      delivered_at VARCHAR(24) NULL,
      remarks TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_videos_status (status),
      INDEX idx_videos_branch (branch_code),
      INDEX idx_videos_shoot (shoot_at),
      INDEX idx_videos_vg (videographer_id),
      INDEX idx_videos_app (appearing_employee_id),
      INDEX idx_videos_asg (assigned_employee_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS editor_tracker (
      video_id VARCHAR(32) PRIMARY KEY,
      editor_id INT NULL,
      editor_name VARCHAR(150) NULL,
      footage_received_at VARCHAR(24) NULL,
      assets_at VARCHAR(24) NULL,
      editing_completed_at VARCHAR(24) NULL,
      assets_used_json TEXT NULL,
      quality_check_json TEXT NULL,
      round INT NOT NULL DEFAULT 1,
      review_status ENUM('PENDING', 'APPROVED', 'REJECTED') NOT NULL DEFAULT 'PENDING',
      review_by_id INT NULL,
      review_by_name VARCHAR(150) NULL,
      review_at VARCHAR(24) NULL,
      review_remarks TEXT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_et_editor (editor_id),
      INDEX idx_et_review (review_status),
      CONSTRAINT fk_et_video FOREIGN KEY (video_id) REFERENCES videos(video_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS editor_corrections (
      video_id VARCHAR(32) NOT NULL,
      type ENUM('md', 'cfo', 'employee') NOT NULL,
      status ENUM('NOT_STARTED', 'PENDING', 'DONE', 'NOT_REQUIRED') NOT NULL DEFAULT 'NOT_STARTED',
      assigned_id INT NULL,
      assigned_name VARCHAR(150) NULL,
      received_at VARCHAR(24) NULL,
      completed_at VARCHAR(24) NULL,
      remarks TEXT NULL,
      PRIMARY KEY (video_id, type),
      INDEX idx_ec_assigned (assigned_id),
      CONSTRAINT fk_ec_tracker FOREIGN KEY (video_id) REFERENCES editor_tracker(video_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS editor_language (
      video_id VARCHAR(32) NOT NULL,
      name VARCHAR(100) NOT NULL,
      status ENUM('ASSIGNED', 'IN_PROGRESS', 'DONE') NOT NULL DEFAULT 'ASSIGNED',
      assigned_at VARCHAR(24) NULL,
      completed_at VARCHAR(24) NULL,
      PRIMARY KEY (video_id, name),
      CONSTRAINT fk_el_tracker FOREIGN KEY (video_id) REFERENCES editor_tracker(video_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS editor_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      video_id VARCHAR(32) NOT NULL,
      at VARCHAR(24) NOT NULL,
      by_name VARCHAR(150) NOT NULL,
      action VARCHAR(80) NOT NULL,
      text VARCHAR(255) NOT NULL,
      remarks TEXT NULL,
      round INT NOT NULL DEFAULT 1,
      INDEX idx_eh_video_at (video_id, at),
      CONSTRAINT fk_eh_tracker FOREIGN KEY (video_id) REFERENCES editor_tracker(video_id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS media_uploads (
      id INT AUTO_INCREMENT PRIMARY KEY,
      video_ref_id INT NOT NULL UNIQUE,
      created_by_name VARCHAR(150) NULL,
      updated_by_name VARCHAR(150) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_mu_updated (updated_at),
      CONSTRAINT fk_mu_video FOREIGN KEY (video_ref_id) REFERENCES videos(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS media_upload_platforms (
      id INT AUTO_INCREMENT PRIMARY KEY,
      upload_id INT NOT NULL,
      platform ENUM('INSTAGRAM', 'FACEBOOK', 'YOUTUBE') NOT NULL,
      caption TEXT NULL,
      hashtags VARCHAR(500) NULL,
      scheduled_at VARCHAR(24) NULL,
      uploaded_at VARCHAR(24) NULL,
      published_url VARCHAR(500) NULL,
      status ENUM('PENDING', 'SCHEDULED', 'UPLOADED', 'FAILED') NOT NULL DEFAULT 'PENDING',
      failure_reason TEXT NULL,
      UNIQUE KEY uq_mup_upload_platform (upload_id, platform),
      INDEX idx_mup_status (status),
      INDEX idx_mup_platform (platform),
      CONSTRAINT fk_mup_upload FOREIGN KEY (upload_id) REFERENCES media_uploads(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS post_reviews (
      id INT AUTO_INCREMENT PRIMARY KEY,
      upload_platform_id INT NOT NULL,
      review_day INT NOT NULL,
      parent_review_id INT NULL,
      review_date VARCHAR(16) NOT NULL,
      views INT NOT NULL DEFAULT 0,
      likes INT NOT NULL DEFAULT 0,
      shares INT NOT NULL DEFAULT 0,
      comments INT NOT NULL DEFAULT 0,
      decision ENUM('BOOST', 'NO_BOOST', 'LATER') NOT NULL,
      reason TEXT NULL,
      remarks TEXT NULL,
      next_review_on VARCHAR(16) NULL,
      reviewed_by_name VARCHAR(150) NULL,
      updated_by_name VARCHAR(150) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_pr_plat (upload_platform_id),
      INDEX idx_pr_day (review_day),
      CONSTRAINT fk_pr_platform FOREIGN KEY (upload_platform_id) REFERENCES media_upload_platforms(id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS post_review_edits (
      id INT AUTO_INCREMENT PRIMARY KEY,
      review_id INT NOT NULL,
      at VARCHAR(24) NOT NULL,
      by_name VARCHAR(150) NOT NULL,
      before_json JSON NOT NULL,
      INDEX idx_pre_review (review_id),
      CONSTRAINT fk_pre_review FOREIGN KEY (review_id) REFERENCES post_reviews(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS post_boosts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      review_id INT NOT NULL UNIQUE,
      status ENUM('PENDING', 'APPROVED', 'REJECTED', 'COMPLETED') NOT NULL DEFAULT 'PENDING',
      budget DECIMAL(12, 2) NOT NULL DEFAULT 0,
      remarks TEXT NULL,
      requested_by_name VARCHAR(150) NULL,
      approved_by_name VARCHAR(150) NULL,
      approved_at VARCHAR(24) NULL,
      completed_at VARCHAR(24) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_pb_status (status),
      CONSTRAINT fk_pb_review FOREIGN KEY (review_id) REFERENCES post_reviews(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  // Ensure newer columns exist on existing tables
  const migrations = [
    ['videos', 'quality_check_json', 'TEXT NULL'],
    ['editor_tracker', 'assets_used_json', 'TEXT NULL'],
    ['editor_tracker', 'quality_check_json', 'TEXT NULL'],
  ];
  for (const [tbl, col, def] of migrations) {
    try {
      const [cols] = await pool.query(`SHOW COLUMNS FROM \`${tbl}\` LIKE ?`, [col]);
      if (cols.length === 0) {
        await pool.query(`ALTER TABLE \`${tbl}\` ADD COLUMN \`${col}\` ${def}`);
      }
    } catch (_) {}
  }

  // Backfill editor_tracker for any existing DELIVERED videos
  const [missingDelivered] = await pool.query(`
    SELECT v.* FROM videos v
    LEFT JOIN editor_tracker et ON v.video_id = et.video_id
    WHERE v.status = 'DELIVERED' AND et.video_id IS NULL
  `);
  for (const v of missingDelivered) {
    const receivedAt = v.delivered_at || nowLocalDateTime();
    await pool.query(
      `INSERT IGNORE INTO editor_tracker (video_id, footage_received_at, round, review_status)
       VALUES (?, ?, 1, 'PENDING')`,
      [v.video_id, receivedAt]
    );
    await pool.query(
      `INSERT IGNORE INTO editor_corrections (video_id, type, status, assigned_id, assigned_name)
       VALUES (?, 'md', 'NOT_STARTED', NULL, NULL),
              (?, 'cfo', 'NOT_STARTED', NULL, NULL),
              (?, 'employee', 'NOT_STARTED', ?, ?)`,
      [v.video_id, v.video_id, v.video_id, v.appearing_employee_id || null, v.appearing_employee_name || null]
    );
  }

  mediaTablesEnsured = true;
}

module.exports = {
  BRANCH_MAP,
  LANGUAGE_REVIEWERS,
  LANGUAGE_REVIEWERS_LOWER,
  getMediaPermissions,
  nowLocalDateTime,
  todayLocalDate,
  addDaysYmd,
  diffDaysYmd,
  parseLocalMinutesEpoch,
  isValidHttpUrl,
  ensureMediaTables,
};
