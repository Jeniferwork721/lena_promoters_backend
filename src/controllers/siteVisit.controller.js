const { pool } = require('../config/db');
const { verifyStaffToken } = require('../middlewares/auth.middleware');

let crmTableEnsured = false;
async function ensureCrmSiteVisitsTable() {
  if (crmTableEnsured) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`crm_site_visits\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`client_id\` VARCHAR(80) NULL,
      \`owner_id\` VARCHAR(64) NULL,
      \`assigned_id\` VARCHAR(64) NULL,
      \`report_id\` VARCHAR(64) NULL,
      \`visit_date\` DATE NULL,
      \`status\` VARCHAR(100) NULL,
      \`data\` JSON NOT NULL,
      \`created_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX \`idx_csv_client\` (\`client_id\`),
      INDEX \`idx_csv_owner\` (\`owner_id\`),
      INDEX \`idx_csv_assigned\` (\`assigned_id\`),
      INDEX \`idx_csv_report\` (\`report_id\`),
      INDEX \`idx_csv_date\` (\`visit_date\`),
      INDEX \`idx_csv_status\` (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
  crmTableEnsured = true;
}

function parseJsonSafe(val, fallback = {}) {
  if (!val) return fallback;
  if (typeof val === 'object') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizeYmd(val) {
  if (!val) return null;
  const s = String(val).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function parsePermissions(perms) {
  if (Array.isArray(perms)) return perms;
  if (typeof perms === 'string') {
    try { return JSON.parse(perms || '[]'); } catch { return []; }
  }
  return [];
}

function isBookingAuthority({ role, designation, permissions }) {
  const roleLower = String(role || '').trim().toLowerCase();
  const desigLower = String(designation || '').trim().toLowerCase();
  const perms = parsePermissions(permissions);

  if (['md', 'admin', 'super_admin', 'sales_head', 'general_manager'].includes(roleLower)) {
    return true;
  }
  if (perms.includes('*') || perms.includes('booking_manage')) {
    return true;
  }
  const execPrefixes = [
    'sales head',
    'general manager',
    'overall manager',
    'cfo',
    'creator',
    'managing director',
    'executive manager',
    'chief financial officer',
  ];
  if (execPrefixes.some((prefix) => desigLower.startsWith(prefix) || desigLower.includes(prefix))) {
    return true;
  }
  return false;
}

function isLoanAuthority({ role, permissions }) {
  const roleLower = String(role || '').trim().toLowerCase();
  const perms = parsePermissions(permissions);
  return (
    ['md', 'admin', 'super_admin'].includes(roleLower) ||
    perms.includes('*') ||
    perms.includes('loan_manage')
  );
}

function hasBookingOrRegistrationChange(existing, incoming, isFullReplace = false) {
  const keys = ['booking', 'bookingHandoff', 'registration'];
  for (const k of keys) {
    if (!isFullReplace && !Object.prototype.hasOwnProperty.call(incoming, k)) {
      continue;
    }
    const prevVal = existing?.[k] ?? null;
    const nextVal = incoming?.[k] ?? null;
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      return true;
    }
  }
  return false;
}

function hasOnlyLoanOrEmiChange(existing, incoming, isFullReplace = false) {
  for (const k of ['bookingHandoff', 'registration']) {
    if (isFullReplace || Object.prototype.hasOwnProperty.call(incoming, k)) {
      if (JSON.stringify(existing?.[k] ?? null) !== JSON.stringify(incoming?.[k] ?? null)) {
        return false;
      }
    }
  }
  if (!isFullReplace && !Object.prototype.hasOwnProperty.call(incoming, 'booking')) {
    return true;
  }
  const prevBooking = (existing?.booking && typeof existing.booking === 'object') ? existing.booking : {};
  const nextBooking = (incoming?.booking && typeof incoming.booking === 'object') ? incoming.booking : {};
  const allKeys = new Set([...Object.keys(prevBooking), ...Object.keys(nextBooking)]);
  for (const k of allKeys) {
    if (k === 'loan' || k === 'emi') continue;
    if (!isFullReplace && !Object.prototype.hasOwnProperty.call(nextBooking, k)) continue;
    if (JSON.stringify(prevBooking[k] ?? null) !== JSON.stringify(nextBooking[k] ?? null)) {
      return false;
    }
  }
  return true;
}

function canWriteBookingOrRegistration(existing, incoming, ctx, isFullReplace = false) {
  if (!hasBookingOrRegistrationChange(existing, incoming, isFullReplace)) {
    return true;
  }
  if (ctx.isBookingAuthority) {
    return true;
  }
  if (ctx.isLoanAuthority && hasOnlyLoanOrEmiChange(existing, incoming, isFullReplace)) {
    return true;
  }
  return false;
}

async function getVisitViewerContext(reqStaff) {
  if (!reqStaff) return null;
  const staffId = reqStaff.id;
  if (staffId === 'admin-api') {
    return { scope: 'ALL', ids: new Set(), isBookingAuthority: true, isLoanAuthority: true };
  }

  const [rows] = await pool.query(
    'SELECT id, employee_id, role, designation, permissions, team_id, managed_teams FROM staff_users WHERE id = ? LIMIT 1',
    [staffId]
  );
  const dbUser = rows[0] || {};
  const role = dbUser.role || reqStaff.role || '';
  const designation = dbUser.designation || reqStaff.designation || '';
  const perms = parsePermissions(dbUser.permissions || reqStaff.permissions);

  const bookingAuth = isBookingAuthority({ role, designation, permissions: perms });
  const loanAuth = isLoanAuthority({ role, permissions: perms });
  const roleUpper = String(role).toUpperCase();
  const desigLower = String(designation).toLowerCase();

  const isRegViewer =
    roleUpper === 'REGISTRATION_OFFICER' ||
    desigLower.startsWith('document writer') ||
    perms.includes('registration_manage') ||
    perms.includes('registration_view') ||
    perms.includes('registration_start') ||
    perms.includes('registration_edit') ||
    perms.includes('registration_status') ||
    perms.includes('registration_complete');

  const isAllViewer =
    bookingAuth ||
    loanAuth ||
    isRegViewer ||
    ['HR', 'HR_MANAGER'].includes(roleUpper) ||
    perms.includes('reports_all') ||
    perms.includes('all_branches') ||
    desigLower.includes('it head') ||
    desigLower.includes('hr');

  if (isAllViewer) {
    return { scope: 'ALL', ids: new Set(), isBookingAuthority: bookingAuth, isLoanAuthority: loanAuth };
  }

  const selfIds = new Set(
    [staffId, dbUser.employee_id, reqStaff.employeeId]
      .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
      .map((x) => String(x).trim().toLowerCase())
  );

  // Check if team lead / manager of teams
  const managedTeams = parsePermissions(dbUser.managed_teams);
  const [ledTeams] = await pool.query('SELECT id FROM teams WHERE lead_id = ?', [staffId]);
  const teamIds = new Set([
    ...ledTeams.map((t) => Number(t.id)),
    ...managedTeams.map((t) => Number(t)).filter((n) => Number.isFinite(n) && n > 0),
  ]);

  const isLead =
    teamIds.size > 0 ||
    ['LEAD', 'TEAM_LEAD', 'MANAGER'].includes(roleUpper) ||
    desigLower.includes('team lead') ||
    perms.includes('reports_own_team');

  if (isLead) {
    if (dbUser.team_id) teamIds.add(Number(dbUser.team_id));
    if (teamIds.size > 0) {
      const idList = Array.from(teamIds);
      const [members] = await pool.query(
        `SELECT id, employee_id FROM staff_users WHERE team_id IN (${idList.map(() => '?').join(',')})`,
        idList
      );
      members.forEach((m) => {
        if (m.id) selfIds.add(String(m.id).trim().toLowerCase());
        if (m.employee_id) selfIds.add(String(m.employee_id).trim().toLowerCase());
      });
    }
    return { scope: 'TEAM', ids: selfIds, isBookingAuthority: false, isLoanAuthority: loanAuth };
  }

  return { scope: 'SELF', ids: selfIds, isBookingAuthority: false, isLoanAuthority: loanAuth };
}

function canAccessVisit(record, ctx) {
  if (!ctx) return false;
  if (ctx.scope === 'ALL') return true;
  const candidates = [
    record.ownerId,
    record.assignedId,
    record?.steps?.cab?.supportId,
    record?.steps?.arrive?.meetWithId,
  ]
    .filter((x) => x !== null && x !== undefined && String(x).trim() !== '')
    .map((x) => String(x).trim().toLowerCase());

  return candidates.some((idStr) => ctx.ids.has(idStr));
}

function formatCrmVisitRow(row) {
  const parsed = parseJsonSafe(row.data, {});
  return {
    ...parsed,
    id: String(row.id),
    v: parsed.v ?? 2,
    createdAt: parsed.createdAt || (row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()),
    updatedAt: parsed.updatedAt || (row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()),
  };
}

async function findCrmVisitByIdOrClientId(idParam) {
  const raw = String(idParam || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const [rows] = await pool.query('SELECT * FROM crm_site_visits WHERE id = ? LIMIT 1', [Number(raw)]);
    if (rows.length > 0) return rows[0];
  }
  const [byClient] = await pool.query('SELECT * FROM crm_site_visits WHERE client_id = ? LIMIT 1', [raw]);
  return byClient[0] || null;
}

/**
 * CRM v2: POST /site-visits
 * Stores the full visit JSON unchanged and returns { data: { ...record, id: String(id) } }.
 */
async function createCrmSiteVisit(req, res, next) {
  try {
    await ensureCrmSiteVisitsTable();
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(422).json({ success: false, message: 'Invalid site visit payload.' });
    }

    const now = new Date().toISOString();
    const clientId = body.id ? String(body.id) : null;

    // Idempotency guard if client retries POST with same client_id
    if (clientId) {
      const [dup] = await pool.query('SELECT * FROM crm_site_visits WHERE client_id = ? LIMIT 1', [clientId]);
      if (dup.length > 0) {
        return res.status(200).json({
          success: true,
          data: formatCrmVisitRow(dup[0]),
        });
      }
    }

    const payload = {
      ...body,
      v: body.v ?? 2,
      createdAt: body.createdAt || now,
      updatedAt: now,
    };

    const ownerId = payload.ownerId ? String(payload.ownerId) : (req.staff?.id ? String(req.staff.id) : null);
    const assignedId = payload.assignedId ? String(payload.assignedId) : ownerId;
    const reportId = payload.reportId ? String(payload.reportId) : null;
    const visitDate = normalizeYmd(payload.date);
    const status = payload.status ? String(payload.status).trim() : 'Scheduled';

    const [result] = await pool.query(
      `INSERT INTO crm_site_visits (client_id, owner_id, assigned_id, report_id, visit_date, status, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [clientId, ownerId, assignedId, reportId, visitDate, status, JSON.stringify(payload)]
    );

    const newId = String(result.insertId);
    const savedRecord = { ...payload, id: newId };
    await pool.query('UPDATE crm_site_visits SET data = ? WHERE id = ?', [JSON.stringify(savedRecord), result.insertId]);

    return res.status(201).json({
      success: true,
      data: savedRecord,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * Combined POST /site-visits handler:
 * - CRM v2 visits (req.body.v === 2 or staff Bearer token without public customer `address`) -> verifyStaffToken + createCrmSiteVisit
 * - Public customer booking -> bookSiteVisit
 */
async function postSiteVisitEntry(req, res, next) {
  const isPublicBooking = Boolean(
    !req.headers.authorization &&
    req.body?.v !== 2 &&
    (req.body?.address || req.body?.pickupAddress || req.body?.pickup_address)
  );
  if (isPublicBooking) {
    return bookSiteVisit(req, res, next);
  }
  return verifyStaffToken(req, res, () => createCrmSiteVisit(req, res, next));
}

/**
 * 1. Book Free Site Visit (Public Customer)
 */
async function bookSiteVisit(req, res, next) {
  try {
    const propertyId = req.body.propertyId || req.body.property_id || null;
    const propertyTitle = req.body.propertyTitle || req.body.property_title || 'Plotted Development';
    const customerName = req.body.customerName || req.body.customer_name || req.body.name;
    const phoneNumber = req.body.phoneNumber || req.body.phone_number || req.body.phone || req.body.contact;
    const address = req.body.address || req.body.pickupAddress || req.body.pickup_address;
    const visitDateRaw = req.body.visitDate || req.body.visit_date || req.body.date;
    const timeSlot = req.body.timeSlot || req.body.time_slot || req.body.slot || 'Morning (10:00 AM - 1:00 PM)';
    const pickupRequired = req.body.pickupRequired !== undefined
      ? (req.body.pickupRequired === true || req.body.pickupRequired === 'true' || req.body.pickupRequired === 1 || req.body.pickupRequired === '1')
      : true;

    const referredByRaw = req.body.referredBy || req.body.referred_by || req.body.staffName || req.body.staff_name;
    const referredBy = (referredByRaw && referredByRaw.trim().length > 0)
      ? referredByRaw.trim()
      : 'Direct Company Referral';

    if (!customerName || !customerName.trim()) {
      return res.status(400).json({ success: false, message: 'Please provide customer name.' });
    }
    if (!phoneNumber || !phoneNumber.trim()) {
      return res.status(400).json({ success: false, message: 'Please provide contact phone number.' });
    }
    if (!address || !address.trim()) {
      return res.status(400).json({ success: false, message: 'Please provide customer address for site visit registration.' });
    }
    if (!visitDateRaw) {
      return res.status(400).json({ success: false, message: 'Please select a visit date.' });
    }

    const visitDate = normalizeYmd(visitDateRaw) || (() => {
      const d = new Date(visitDateRaw);
      return !isNaN(d.getTime()) ? d.toISOString().split('T')[0] : null;
    })();

    if (!visitDate) {
      return res.status(400).json({ success: false, message: 'Invalid visit date format. Please provide YYYY-MM-DD.' });
    }

    const [result] = await pool.query(
      `INSERT INTO site_visits
        (property_id, property_title, customer_name, phone_number, visit_date, time_slot, pickup_required, pickup_address, referred_by, driver_name, vehicle_no, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'SCHEDULED')`,
      [propertyId, propertyTitle, customerName.trim(), phoneNumber.trim(), visitDate, timeSlot, pickupRequired ? 1 : 0, address.trim(), referredBy]
    );

    return res.status(201).json({
      success: true,
      message: 'Site visit booked! Our staff will contact you shortly.',
      siteVisit: {
        id: result.insertId,
        propertyId,
        propertyTitle,
        customerName: customerName.trim(),
        phoneNumber: phoneNumber.trim(),
        address: address.trim(),
        pickupAddress: address.trim(),
        visitDate,
        timeSlot,
        pickupRequired: Boolean(pickupRequired),
        referredBy,
        driverName: null,
        vehicleNo: null,
        status: 'SCHEDULED',
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 2. GET /site-visits (Staff CRM v2)
 */
async function getAllSiteVisits(req, res, next) {
  try {
    await ensureCrmSiteVisitsTable();
    const { status, date } = req.query;
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '200', 10)));
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const offset = (page - 1) * limit;

    const where = ['1=1'];
    const params = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (date) {
      where.push('visit_date = ?');
      params.push(normalizeYmd(date) || date);
    }

    const [rows] = await pool.query(
      `SELECT * FROM crm_site_visits WHERE ${where.join(' AND ')} ORDER BY id DESC`,
      params
    );

    const ctx = await getVisitViewerContext(req.staff);
    const allVisits = rows.map(formatCrmVisitRow).filter((v) => canAccessVisit(v, ctx));
    const paged = allVisits.slice(offset, offset + limit);

    return res.status(200).json({
      success: true,
      count: paged.length,
      data: paged,
      pagination: {
        page,
        limit,
        total: allVisits.length,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 3. GET /site-visits/:id (Staff CRM v2)
 */
async function getSiteVisitById(req, res, next) {
  try {
    await ensureCrmSiteVisitsTable();
    const row = await findCrmVisitByIdOrClientId(req.params.id);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Site visit not found.' });
    }
    const record = formatCrmVisitRow(row);
    const ctx = await getVisitViewerContext(req.staff);
    if (!canAccessVisit(record, ctx)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to view this site visit.' });
    }
    return res.status(200).json({
      success: true,
      data: record,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4. PUT /site-visits/:id (Idempotent full replacement)
 */
async function replaceSiteVisit(req, res, next) {
  try {
    await ensureCrmSiteVisitsTable();
    const row = await findCrmVisitByIdOrClientId(req.params.id);
    if (!row) {
      return res.status(404).json({ success: false, message: 'Site visit not found.' });
    }

    const existing = formatCrmVisitRow(row);
    const ctx = await getVisitViewerContext(req.staff);
    if (!canAccessVisit(existing, ctx)) {
      return res.status(403).json({ success: false, message: 'You do not have permission to update this site visit.' });
    }

    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(422).json({ success: false, message: 'Invalid site visit payload.' });
    }

    if (!canWriteBookingOrRegistration(existing, body, ctx, true)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only a booking authority (or Loan & EMI Officer for loan/emi fields) can write booking or registration fields.',
      });
    }

    const now = new Date().toISOString();
    const savedRecord = {
      ...body,
      id: String(row.id),
      v: body.v ?? 2,
      createdAt: body.createdAt || existing.createdAt || now,
      updatedAt: now,
    };

    await pool.query(
      `UPDATE crm_site_visits
       SET owner_id = ?, assigned_id = ?, report_id = ?, visit_date = ?, status = ?, data = ?
       WHERE id = ?`,
      [
        savedRecord.ownerId ? String(savedRecord.ownerId) : null,
        savedRecord.assignedId ? String(savedRecord.assignedId) : null,
        savedRecord.reportId ? String(savedRecord.reportId) : null,
        normalizeYmd(savedRecord.date),
        savedRecord.status ? String(savedRecord.status).trim() : null,
        JSON.stringify(savedRecord),
        row.id,
      ]
    );

    return res.status(200).json({
      success: true,
      data: savedRecord,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 5. PATCH /site-visits/:id/status (Partial merge + legacy fallback)
 */
async function updateSiteVisit(req, res, next) {
  try {
    await ensureCrmSiteVisitsTable();
    const row = await findCrmVisitByIdOrClientId(req.params.id);
    if (row) {
      const existing = formatCrmVisitRow(row);
      const ctx = await getVisitViewerContext(req.staff);
      if (!canAccessVisit(existing, ctx)) {
        return res.status(403).json({ success: false, message: 'You do not have permission to update this site visit.' });
      }

      const patch = req.body || {};
      if (!canWriteBookingOrRegistration(existing, patch, ctx, false)) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Only a booking authority (or Loan & EMI Officer for loan/emi fields) can write booking or registration fields.',
        });
      }
      const now = new Date().toISOString();
      const mergedBooking = (patch.booking && typeof patch.booking === 'object' && existing.booking && typeof existing.booking === 'object')
        ? {
            ...existing.booking,
            ...patch.booking,
            ...(patch.booking.emi && existing.booking.emi
              ? { emi: { ...existing.booking.emi, ...patch.booking.emi } }
              : {}),
            ...(patch.booking.loan && existing.booking.loan
              ? { loan: { ...existing.booking.loan, ...patch.booking.loan } }
              : {}),
          }
        : (patch.booking !== undefined ? patch.booking : existing.booking);
      const merged = {
        ...existing,
        ...patch,
        ...(mergedBooking !== undefined ? { booking: mergedBooking } : {}),
        id: String(row.id),
        v: patch.v ?? existing.v ?? 2,
        createdAt: existing.createdAt || now,
        updatedAt: now,
      };

      await pool.query(
        `UPDATE crm_site_visits
         SET owner_id = ?, assigned_id = ?, report_id = ?, visit_date = ?, status = ?, data = ?
         WHERE id = ?`,
        [
          merged.ownerId ? String(merged.ownerId) : null,
          merged.assignedId ? String(merged.assignedId) : null,
          merged.reportId ? String(merged.reportId) : null,
          normalizeYmd(merged.date),
          merged.status ? String(merged.status).trim() : null,
          JSON.stringify(merged),
          row.id,
        ]
      );

      return res.status(200).json({
        success: true,
        data: merged,
      });
    }

    // Legacy fallback for public site_visits table
    const { id } = req.params;
    const { driverName, vehicleNo, status } = req.body;
    const [existingLegacy] = await pool.query('SELECT * FROM site_visits WHERE id = ?', [id]);
    if (existingLegacy.length === 0) {
      return res.status(404).json({ success: false, message: 'Site visit record not found' });
    }
    const current = existingLegacy[0];
    await pool.query(
      'UPDATE site_visits SET driver_name = ?, vehicle_no = ?, status = ? WHERE id = ?',
      [driverName ?? current.driver_name, vehicleNo ?? current.vehicle_no, status ?? current.status, id]
    );
    return res.status(200).json({
      success: true,
      message: 'Site visit record updated successfully',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 6. Get Site Visits for a Customer Phone Number (Public)
 */
async function getVisitsByPhone(req, res, next) {
  try {
    const { phone } = req.params;
    const cleanPhone = phone.trim();

    const [rows] = await pool.query(
      'SELECT * FROM site_visits WHERE phone_number LIKE ? ORDER BY visit_date DESC',
      [`%${cleanPhone}%`]
    );

    const visits = rows.map(v => ({
      id: v.id,
      propertyId: v.property_id,
      propertyTitle: v.property_title,
      customerName: v.customer_name,
      phoneNumber: v.phone_number,
      visitDate: v.visit_date,
      timeSlot: v.time_slot,
      pickupRequired: Boolean(v.pickup_required),
      pickupAddress: v.pickup_address,
      referredBy: v.referred_by || 'Direct Company Referral',
      driverName: v.driver_name,
      vehicleNo: v.vehicle_no,
      status: v.status,
      createdAt: v.created_at,
    }));

    return res.status(200).json({
      success: true,
      count: visits.length,
      data: visits,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  postSiteVisitEntry,
  bookSiteVisit,
  getAllSiteVisits,
  getSiteVisitById,
  replaceSiteVisit,
  getVisitsByPhone,
  updateSiteVisit,
  ensureCrmSiteVisitsTable,
  findCrmVisitByIdOrClientId,
  formatCrmVisitRow,
  getVisitViewerContext,
  canAccessVisit,
};
