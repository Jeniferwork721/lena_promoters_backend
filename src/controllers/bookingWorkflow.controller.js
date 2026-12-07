const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../config/db');
const {
  getBookingCapabilities,
  bookingCalc,
  validateBookingPayload,
  areDocsComplete,
  computeVisitStatus,
} = require('../utils/bookingCalc');
const {
  ensureCrmSiteVisitsTable,
  findCrmVisitByIdOrClientId,
  formatCrmVisitRow,
  getVisitViewerContext,
  canAccessVisit,
} = require('./siteVisit.controller');

const PRIVATE_DOCS_DIR = path.join(__dirname, '..', '..', 'private_uploads', 'booking_docs');

let docTablesEnsured = false;
async function ensureBookingDocTables() {
  if (docTablesEnsured) return;
  if (!fs.existsSync(PRIVATE_DOCS_DIR)) {
    fs.mkdirSync(PRIVATE_DOCS_DIR, { recursive: true });
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS booking_documents (
      id VARCHAR(64) PRIMARY KEY,
      visit_id VARCHAR(64) NOT NULL,
      doc_key VARCHAR(32) NOT NULL,
      file_name VARCHAR(255) NOT NULL,
      mime_type VARCHAR(100) NOT NULL,
      size_bytes INT NOT NULL,
      storage_path VARCHAR(500) NOT NULL,
      uploaded_by VARCHAR(64) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_bd_visit (visit_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS booking_document_access_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      visit_id VARCHAR(64) NOT NULL,
      file_id VARCHAR(64) NOT NULL,
      user_id VARCHAR(64) NOT NULL,
      action VARCHAR(32) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_bdal_file (file_id),
      INDEX idx_bdal_visit (visit_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  docTablesEnsured = true;
}

function genId(prefix) {
  return `${prefix}${crypto.randomBytes(6).toString('hex')}`;
}

function errResp(res, status, message, code = 'ERROR', field = undefined) {
  return res.status(status).json({
    success: false,
    message,
    code,
    ...(field ? { field } : {}),
  });
}

async function getStaffCaps(reqStaff) {
  if (!reqStaff) return { caps: getBookingCapabilities({}), userId: '' };
  if (reqStaff.id === 'admin-api') {
    return {
      caps: getBookingCapabilities({ role: 'ADMIN', permissions: ['*'] }),
      userId: 'admin-api',
    };
  }
  const [rows] = await pool.query(
    'SELECT id, employee_id, role, designation, permissions FROM staff_users WHERE id = ? LIMIT 1',
    [reqStaff.id]
  );
  const db = rows[0] || {};
  const caps = getBookingCapabilities({
    role: db.role || reqStaff.role,
    designation: db.designation || reqStaff.designation,
    responsibility: reqStaff.responsibility,
    permissions: db.permissions || reqStaff.permissions,
  });
  return { caps, userId: String(db.id || reqStaff.id) };
}

async function saveVisitData(row, nextObj) {
  const now = new Date().toISOString();
  const saved = {
    ...nextObj,
    id: String(row.id),
    v: nextObj.v ?? 2,
    status: computeVisitStatus(nextObj),
    updatedAt: now,
  };
  await pool.query(
    `UPDATE crm_site_visits
     SET owner_id = ?, assigned_id = ?, report_id = ?, status = ?, data = ?
     WHERE id = ?`,
    [
      saved.ownerId ? String(saved.ownerId) : null,
      saved.assignedId ? String(saved.assignedId) : null,
      saved.reportId ? String(saved.reportId) : null,
      saved.status,
      JSON.stringify(saved),
      row.id,
    ]
  );
  return saved;
}

async function loadVisitAndCheckAccess(req, res) {
  await ensureCrmSiteVisitsTable();
  const row = await findCrmVisitByIdOrClientId(req.params.id);
  if (!row) {
    errResp(res, 404, 'Site visit not found.', 'NOT_FOUND');
    return null;
  }
  const visit = formatCrmVisitRow(row);
  const ctx = await getVisitViewerContext(req.staff);
  const { caps, userId } = await getStaffCaps(req.staff);
  return { row, visit, ctx, caps, userId };
}

async function patchReportSafe(reportId, updates) {
  if (!reportId) return;
  try {
    const sets = [];
    const params = [];
    if (updates.stage) {
      sets.push('enquiry_status = ?');
      params.push(updates.stage);
    }
    if (updates.followUp) {
      sets.push('follow_up_date = ?');
      params.push(updates.followUp);
    }
    if (updates.nextFollowUpNote) {
      sets.push('remarks = ?');
      params.push(updates.nextFollowUpNote);
    }
    if (sets.length > 0) {
      params.push(reportId);
      await pool.query(`UPDATE work_reports SET ${sets.join(', ')} WHERE id = ?`, params);
    }
  } catch (_) {}
}

function detectFileSignature(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return 'application/pdf';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * 6.1 POST /site-visits/:id/ready-to-book (USED TODAY)
 */
async function readyToBook(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, ctx, caps, userId } = loaded;

    const allowed = caps.isBookingAuthority || caps.isMD || canAccessVisit(visit, ctx);
    if (!allowed) {
      return errResp(res, 403, 'You do not have permission to hand over this visit.', 'FORBIDDEN');
    }

    // Idempotent: if already go_ahead with bookingHandoff.at, return 200 unchanged
    if (visit.decision === 'go_ahead' && visit.bookingHandoff?.at) {
      return res.status(200).json({ success: true, data: visit });
    }

    const now = new Date().toISOString();
    const prevDecision = visit.decision || '';
    const existingLog = Array.isArray(visit.decisionLog) ? visit.decisionLog : [];
    const nextLog = [
      ...existingLog,
      { ...(prevDecision ? { from: prevDecision } : {}), to: 'go_ahead', at: now, by: userId },
    ];

    const body = req.body || {};
    const saved = await saveVisitData(row, {
      ...visit,
      decision: 'go_ahead',
      decidedAt: visit.decidedAt || now,
      decisionLog: nextLog,
      bookingHandoff: { at: now, by: userId },
      closedAt: '',
      bookingStage: 'ready_to_book',
      ...(body.bookingAuthorityId ? { bookingAuthorityId: String(body.bookingAuthorityId) } : {}),
    });

    await patchReportSafe(saved.reportId, { stage: 'Negotiation' });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.1 PUT /site-visits/:id/booking/confirmation
 */
async function saveConfirmation(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps } = loaded;

    if (!caps.isBookingAuthority) {
      return errResp(res, 403, 'Only a booking authority can save plot confirmation.', 'FORBIDDEN');
    }
    if (visit.booking?.bookedAt) {
      return errResp(res, 409, 'This client is already booked.', 'ALREADY_BOOKED');
    }

    const val = validateBookingPayload(req.body, { requireBookingApproval: false });
    if (!val.ok) {
      return errResp(res, 400, val.message, val.code, val.field);
    }

    const now = new Date().toISOString();
    const b = req.body || {};
    const modeMap = { cash: 'Full cash', offer50: '50% offer', loan: 'Bank loan', scheme5k: '5,000 Scheme' };
    const nextBooking = {
      ...(visit.booking || {}),
      plan: val.calc.plan,
      mode: b.mode || modeMap[val.calc.plan] || 'Full cash',
      items: val.calc.items,
      plotNo: val.calc.items.map((i) => i.plotNo).join(', '),
      agreedValue: val.calc.agreedValue,
      advance: val.calc.advance,
      balance: val.calc.balance,
      ...(val.calc.plan === 'scheme5k' ? { downPayment: val.calc.downDue } : {}),
      customerName: String(b.customerName).trim(),
      contact: val.cleanContact,
      signature: b.signature || visit.booking?.signature || '',
      paymentReceived: Boolean(b.paymentReceived),
      approved: Boolean(b.approved),
      approvedBy: String(b.approvedBy || '').trim(),
      notes: String(b.notes || '').trim(),
      confirmedAt: visit.booking?.confirmedAt || now,
    };

    const saved = await saveVisitData(row, { ...visit, booking: nextBooking });
    await patchReportSafe(saved.reportId, {
      stage: 'Negotiation',
      nextFollowUpNote: `Booking pending payment and approval · Plot ${nextBooking.plotNo}`,
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.2 POST /site-visits/:id/booking (Record booking)
 */
async function recordBooking(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.isBookingAuthority) {
      return errResp(res, 403, 'Only a booking authority can record a booking.', 'FORBIDDEN');
    }
    if (visit.booking?.bookedAt) {
      return errResp(res, 409, 'Booking is already recorded for this visit.', 'ALREADY_BOOKED');
    }

    const val = validateBookingPayload(req.body, { requireBookingApproval: true });
    if (!val.ok) {
      return errResp(res, 400, val.message, val.code, val.field);
    }

    const now = new Date().toISOString();
    const b = req.body || {};
    const modeMap = { cash: 'Full cash', offer50: '50% offer', loan: 'Bank loan', scheme5k: '5,000 Scheme' };
    const nextBooking = {
      ...(visit.booking || {}),
      plan: val.calc.plan,
      mode: b.mode || modeMap[val.calc.plan] || 'Full cash',
      items: val.calc.items,
      plotNo: val.calc.items.map((i) => i.plotNo).join(', '),
      agreedValue: val.calc.agreedValue,
      advance: val.calc.advance,
      balance: val.calc.balance,
      ...(val.calc.plan === 'scheme5k' ? { downPayment: val.calc.downDue } : {}),
      customerName: String(b.customerName).trim(),
      contact: val.cleanContact,
      signature: b.signature || visit.booking?.signature || '',
      paymentReceived: true,
      approved: true,
      approvedBy: String(b.approvedBy || '').trim(),
      notes: String(b.notes || '').trim(),
      confirmedAt: visit.booking?.confirmedAt || now,
      bookedAt: now,
      bookedBy: userId,
    };

    const saved = await saveVisitData(row, { ...visit, booking: nextBooking });
    await patchReportSafe(saved.reportId, { stage: 'Booking Confirmed' });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.3 POST /site-visits/:id/booking/payments
 */
async function addPayment(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.isBookingAuthority) {
      return errResp(res, 403, 'Only a booking authority can record payments.', 'FORBIDDEN');
    }
    if (!visit.booking?.bookedAt) {
      return errResp(res, 409, 'Record booking before adding payments.', 'NOT_BOOKED');
    }
    if (visit.registration?.at) {
      return errResp(res, 409, 'Visit is already registered.', 'ALREADY_REGISTERED');
    }

    const amount = Math.round(Number(req.body?.amount || 0));
    const at = String(req.body?.at || '').trim();
    const note = String(req.body?.note || '').trim();

    if (!Number.isFinite(amount) || amount <= 0) {
      return errResp(res, 400, 'Payment amount must be greater than 0.', 'AMOUNT_REQUIRED', 'amount');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(at)) {
      return errResp(res, 400, 'Valid payment date (YYYY-MM-DD) is required.', 'DATE_REQUIRED', 'at');
    }

    const calc = bookingCalc(visit.booking);
    if (calc.paid + amount > calc.agreedValue) {
      const stillDue = Math.max(0, calc.agreedValue - calc.paid);
      return errResp(res, 400, `Still to receive in full: ₹${stillDue}`, 'OVERPAYMENT', 'amount');
    }

    const payments = Array.isArray(visit.booking.payments) ? [...visit.booking.payments] : [];
    payments.push({ id: genId('p_'), at, amount, note, by: userId });

    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...visit.booking, payments },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.4 PUT /site-visits/:id/booking/emi
 */
async function saveEmiPlan(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps } = loaded;

    if (!caps.isLoanOfficer) {
      return errResp(res, 403, 'Only a Loan & EMI Officer can configure EMI plans.', 'FORBIDDEN');
    }
    if (!visit.booking?.bookedAt) {
      return errResp(res, 409, 'Record booking before setting EMI plan.', 'NOT_BOOKED');
    }
    if (visit.registration?.at) {
      return errResp(res, 409, 'Visit is already registered.', 'ALREADY_REGISTERED');
    }

    const calc = bookingCalc(visit.booking);
    if (!['offer50', 'scheme5k'].includes(calc.plan)) {
      return errResp(res, 409, 'EMI plan applies only to offer50 or scheme5k bookings.', 'INVALID_PLAN');
    }

    const start = String(req.body?.start || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
      return errResp(res, 400, 'EMI start date (YYYY-MM-DD) is required.', 'DATE_REQUIRED', 'start');
    }

    let months;
    let amount;
    if (calc.plan === 'scheme5k') {
      months = Math.ceil(calc.financed / 5000);
      if (months > 60) {
        return errResp(res, 400, '5,000 Scheme EMI months cannot exceed 60.', 'SCHEME_OVER_LIMIT', 'months');
      }
      amount = Math.min(5000, calc.financed);
    } else {
      months = Number(req.body?.months || 0);
      if (![3, 6, 9, 12, 18, 24].includes(months)) {
        return errResp(res, 400, 'For 50% offer, months must be 3, 6, 9, 12, 18, or 24.', 'INVALID_MONTHS', 'months');
      }
      amount = Math.ceil(calc.financed / months);
    }

    const prevEmi = visit.booking.emi || {};
    const nextEmi = {
      months,
      start,
      amount,
      paidCount: Number(prevEmi.paidCount || 0),
      log: Array.isArray(prevEmi.log) ? prevEmi.log : [],
    };

    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...visit.booking, emi: nextEmi },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.5 POST /site-visits/:id/booking/emi/received
 */
async function markEmiReceived(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.isLoanOfficer) {
      return errResp(res, 403, 'Only a Loan & EMI Officer can mark EMI received.', 'FORBIDDEN');
    }
    const emi = visit.booking?.emi;
    if (!emi || !emi.months || !emi.start) {
      return errResp(res, 409, 'No EMI plan is saved for this booking.', 'EMI_NOT_SET');
    }
    const paidCount = Number(emi.paidCount || 0);
    if (paidCount >= Number(emi.months)) {
      return errResp(res, 409, 'All EMIs have already been received.', 'ALL_EMI_PAID');
    }

    const nextPaid = paidCount + 1;
    const nextLog = [
      ...(Array.isArray(emi.log) ? emi.log : []),
      { n: nextPaid, at: new Date().toISOString(), by: userId },
    ];

    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...visit.booking, emi: { ...emi, paidCount: nextPaid, log: nextLog } },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.6 PUT /site-visits/:id/booking/loan
 */
async function updateLoanStage(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.isLoanOfficer) {
      return errResp(res, 403, 'Only a Loan & EMI Officer can update bank loan stages.', 'FORBIDDEN');
    }
    if (visit.registration?.at) {
      return errResp(res, 409, 'Loan cannot be edited after registration.', 'ALREADY_REGISTERED');
    }
    if (bookingCalc(visit.booking).plan !== 'loan') {
      return errResp(res, 409, 'Bank loan stages apply only to loan bookings.', 'INVALID_PLAN');
    }

    const { bank = '', stage = '', amount = 0, date = '', notes = '', reason = '' } = req.body || {};
    if (!['docs', 'applied', 'sanctioned', 'disbursed', 'rejected'].includes(stage)) {
      return errResp(res, 400, 'Invalid loan stage.', 'STAGE_REQUIRED', 'stage');
    }
    if (stage === 'rejected' && !String(reason || '').trim()) {
      return errResp(res, 400, 'Rejection reason is required.', 'REASON_REQUIRED', 'reason');
    }
    if (['sanctioned', 'disbursed'].includes(stage) && Number(amount || 0) <= 0) {
      return errResp(res, 400, 'Loan amount must be greater than 0.', 'LOAN_AMOUNT_REQUIRED', 'amount');
    }

    const prevLoan = visit.booking.loan || {};
    const prevLog = Array.isArray(prevLoan.log) ? prevLoan.log : [];
    const nextLog = prevLoan.stage !== stage
      ? [...prevLog, { stage, at: new Date().toISOString(), by: userId }]
      : prevLog;

    const nextLoan = {
      bank: String(bank || '').trim(),
      stage,
      amount: Math.round(Number(amount || 0)),
      date: String(date || '').trim(),
      notes: String(notes || '').trim(),
      reason: String(reason || '').trim(),
      officerId: userId,
      log: nextLog,
    };

    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...visit.booking, loan: nextLoan },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 7.7 POST /site-visits/:id/booking/switch-plan
 */
async function switchPlan(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps } = loaded;

    if (!caps.isBookingAuthority) {
      return errResp(res, 403, 'Only a booking authority can switch payment plan.', 'FORBIDDEN');
    }
    if (visit.registration?.at || visit.booking?.loan?.stage !== 'rejected') {
      return errResp(res, 409, 'Plan switch is allowed only when bank loan is rejected before registration.', 'NOT_ALLOWED');
    }

    const plan = String(req.body?.plan || '').trim();
    if (!['offer50', 'cash'].includes(plan)) {
      return errResp(res, 400, 'Target plan must be offer50 or cash.', 'INVALID_PLAN', 'plan');
    }

    const nextBooking = { ...visit.booking };
    delete nextBooking.loan;
    delete nextBooking.emi;
    nextBooking.plan = plan;
    nextBooking.mode = plan === 'offer50' ? '50% offer' : 'Full cash';

    const saved = await saveVisitData(row, { ...visit, booking: nextBooking });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 8.1 POST /site-visits/:id/documents (USED TODAY)
 */
async function uploadDocument(req, res, next) {
  try {
    await ensureBookingDocTables();
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.canVerifyDocs) {
      return errResp(res, 403, 'You are not allowed to upload registration documents.', 'FORBIDDEN');
    }
    if (visit.registration?.at || visit.booking?.regDocs?.readyAt) {
      return errResp(res, 409, 'Documents are locked after confirmation or registration.', 'DOCS_LOCKED');
    }

    const file = req.file;
    if (!file || !file.buffer) {
      return errResp(res, 400, 'Document file is required.', 'FILE_REQUIRED', 'file');
    }
    if (file.size > 5 * 1024 * 1024) {
      return errResp(res, 400, 'File size must not exceed 5 MB.', 'FILE_TOO_LARGE', 'file');
    }
    const detectedMime = detectFileSignature(file.buffer);
    if (!detectedMime) {
      return errResp(res, 400, 'Only PDF, JPG, JPEG, or PNG files are allowed.', 'INVALID_FILE_TYPE', 'file');
    }

    const docKey = String(req.body?.docKey || 'customer').trim();
    if (!['customer', 'witness'].includes(docKey)) {
      return errResp(res, 400, 'docKey must be customer or witness.', 'INVALID_DOC_KEY', 'docKey');
    }

    const fileId = genId('f_');
    const ext = detectedMime === 'application/pdf' ? '.pdf' : (detectedMime === 'image/png' ? '.png' : '.jpg');
    const storagePath = path.join(PRIVATE_DOCS_DIR, `${fileId}${ext}`);
    fs.writeFileSync(storagePath, file.buffer);

    await pool.query(
      `INSERT INTO booking_documents (id, visit_id, doc_key, file_name, mime_type, size_bytes, storage_path, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [fileId, String(row.id), docKey, file.originalname || `aadhaar${ext}`, detectedMime, file.size, storagePath, userId]
    );

    const now = new Date().toISOString();
    const regDocs = visit.booking?.regDocs || { docs: {}, log: [], access: [] };
    const docs = { ...(regDocs.docs || {}) };
    const docObj = { ...(docs[docKey] || {}) };
    docObj.soft = {
      at: now,
      by: userId,
      fileId,
      fileName: file.originalname || `aadhaar${ext}`,
      size: file.size,
      stored: true,
    };
    docs[docKey] = docObj;

    const label = docKey === 'witness' ? 'Witness Aadhaar Card' : 'Customer Aadhaar Card';
    const log = [...(regDocs.log || []), { at: now, by: userId, text: `${label} · Soft copy uploaded` }];

    await saveVisitData(row, {
      ...visit,
      booking: { ...(visit.booking || {}), regDocs: { ...regDocs, docs, log } },
    });

    return res.status(200).json({
      success: true,
      data: {
        id: fileId,
        fileId,
        fileName: file.originalname || `aadhaar${ext}`,
        size: file.size,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 8.2 GET /site-visits/:id/documents/:fileId (USED TODAY)
 */
async function downloadDocument(req, res, next) {
  try {
    await ensureBookingDocTables();
    const { caps, userId } = await getStaffCaps(req.staff);
    if (!caps.canViewDocFiles) {
      return errResp(res, 403, 'You are not allowed to open this document.', 'FORBIDDEN');
    }

    const { id, fileId } = req.params;
    const [rows] = await pool.query(
      'SELECT * FROM booking_documents WHERE id = ? AND visit_id = ? LIMIT 1',
      [fileId, String(id)]
    );
    if (rows.length === 0 || !fs.existsSync(rows[0].storage_path)) {
      return errResp(res, 404, 'The file is not available.', 'NOT_FOUND');
    }
    const doc = rows[0];

    await pool.query(
      'INSERT INTO booking_document_access_logs (visit_id, file_id, user_id, action) VALUES (?, ?, ?, ?)',
      [String(id), fileId, userId, req.query.download === '1' ? 'download' : 'view']
    );

    res.setHeader('Content-Type', doc.mime_type);
    res.setHeader(
      'Content-Disposition',
      `${req.query.download === '1' ? 'attachment' : 'inline'}; filename="${encodeURIComponent(doc.file_name)}"`
    );
    return fs.createReadStream(doc.storage_path).pipe(res);
  } catch (err) {
    next(err);
  }
}

/**
 * 8.3 POST /site-visits/:id/documents/:fileId/access (USED TODAY)
 */
async function logDocumentAccess(req, res, next) {
  try {
    await ensureBookingDocTables();
    const { caps, userId } = await getStaffCaps(req.staff);
    if (!caps.canViewDocFiles) {
      return errResp(res, 403, 'You are not allowed to access this document.', 'FORBIDDEN');
    }
    const { id, fileId } = req.params;
    const action = req.body?.action === 'download' ? 'download' : 'view';
    await pool.query(
      'INSERT INTO booking_document_access_logs (visit_id, file_id, user_id, action) VALUES (?, ?, ?, ?)',
      [String(id), fileId, userId, action]
    );
    return res.status(200).json({ success: true, data: { logged: true } });
  } catch (err) {
    next(err);
  }
}

/**
 * 8.4 PATCH /site-visits/:id/documents/:docKey
 */
async function updateDocumentCheck(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.canVerifyDocs) {
      return errResp(res, 403, 'Only document verifiers can update document checks.', 'FORBIDDEN');
    }
    const docKey = String(req.params.docKey || '').trim();
    if (!['customer', 'witness'].includes(docKey)) {
      return errResp(res, 400, 'docKey must be customer or witness.', 'INVALID_DOC_KEY');
    }

    const regDocs = visit.booking?.regDocs || { docs: {}, log: [], access: [] };
    if (regDocs.readyAt) {
      return errResp(res, 409, 'Documents are locked. Reopen documents before making changes.', 'DOCS_LOCKED');
    }

    const docs = { ...(regDocs.docs || {}) };
    const doc = { ...(docs[docKey] || {}) };
    const body = req.body || {};
    const now = new Date().toISOString();
    const today = now.slice(0, 10);
    const label = docKey === 'witness' ? 'Witness Aadhaar Card' : 'Customer Aadhaar Card';
    const log = [...(regDocs.log || [])];

    if (body.hard === true) {
      doc.hard = { at: now, by: userId };
      log.push({ at: now, by: userId, text: `${label} · Hard copy received` });
    } else if (body.hard === false) {
      delete doc.hard;
      delete doc.attested;
      log.push({ at: now, by: userId, text: `${label} · Hard copy unchecked` });
    }

    if (body.soft === false) {
      delete doc.soft;
      delete doc.attested;
      log.push({ at: now, by: userId, text: `${label} · Soft copy removed` });
    }

    if (body.attested === true) {
      if (!doc.soft?.at || !doc.hard?.at) {
        return errResp(res, 400, 'Both soft copy and hard copy are required before attestation.', 'COPIES_REQUIRED');
      }
      doc.attested = { at: now, date: today, by: userId };
      log.push({ at: now, by: userId, text: `${label} – Self-Attested` });
    } else if (body.attested === false) {
      delete doc.attested;
      log.push({ at: now, by: userId, text: `${label} · Attestation unchecked` });
    }

    if (body.last4 !== undefined) {
      const l4 = String(body.last4 || '').trim();
      if (l4 !== '' && !/^\d{4}$/.test(l4)) {
        return errResp(res, 400, 'last4 must be exactly 4 digits or empty.', 'LAST4_INVALID', 'last4');
      }
      doc.last4 = l4;
    }

    if (body.remarks !== undefined) {
      doc.remarks = String(body.remarks || '').trim();
    }

    docs[docKey] = doc;
    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...(visit.booking || {}), regDocs: { ...regDocs, docs, log } },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 8.5 POST /site-visits/:id/documents/ready
 */
async function markDocsReady(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.canVerifyDocs) {
      return errResp(res, 403, 'Only document verifiers can confirm documents ready.', 'FORBIDDEN');
    }
    const regDocs = visit.booking?.regDocs || { docs: {}, log: [], access: [] };
    if (!areDocsComplete(regDocs)) {
      const missing = [];
      const c = regDocs.docs?.customer || {};
      const w = regDocs.docs?.witness || {};
      if (!c.soft?.at || !c.hard?.at || !c.attested?.at) missing.push('Customer Aadhaar Card – Soft, Hard & Self-Attested');
      if (!w.soft?.at || !w.hard?.at || !w.attested?.at) missing.push('Witness Aadhaar Card – Soft, Hard & Self-Attested');
      return res.status(409).json({
        success: false,
        code: 'DOCS_INCOMPLETE',
        message: `Documents incomplete: ${missing.join('; ')}`,
        missing,
      });
    }

    const now = new Date().toISOString();
    const log = [...(regDocs.log || []), { at: now, by: userId, text: 'Documents confirmed · Ready for Registration' }];
    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...(visit.booking || {}), regDocs: { ...regDocs, readyAt: now, readyBy: userId, log } },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 8.6 DELETE /site-visits/:id/documents/ready
 */
async function reopenDocs(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.canVerifyDocs) {
      return errResp(res, 403, 'Only document verifiers can reopen documents.', 'FORBIDDEN');
    }
    if (visit.registration?.startedAt || visit.registration?.at) {
      return errResp(res, 409, 'Cannot reopen documents after registration has started.', 'REGISTRATION_STARTED');
    }

    const now = new Date().toISOString();
    const regDocs = { ...(visit.booking?.regDocs || { docs: {}, log: [], access: [] }) };
    delete regDocs.readyAt;
    delete regDocs.readyBy;
    regDocs.log = [...(regDocs.log || []), { at: now, by: userId, text: 'Documents reopened · Registration hold' }];

    const saved = await saveVisitData(row, {
      ...visit,
      booking: { ...(visit.booking || {}), regDocs },
    });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 9.1 POST /site-visits/:id/follow-ups
 */
async function addFollowUp(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, ctx, caps, userId } = loaded;

    if (visit.registration?.at) {
      return errResp(res, 409, 'Follow-ups are locked after registration.', 'ALREADY_REGISTERED');
    }
    if (visit.booking?.bookedAt && !caps.isBookingAuthority) {
      return errResp(res, 403, 'Only booking authority can add follow-ups on a booked client.', 'FORBIDDEN');
    }
    if (!caps.isBookingAuthority && !canAccessVisit(visit, ctx)) {
      return errResp(res, 403, 'You do not have permission to add follow-ups to this visit.', 'FORBIDDEN');
    }

    const date = String(req.body?.date || '').trim();
    const note = String(req.body?.note || '').trim();
    const nextDate = String(req.body?.nextDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return errResp(res, 400, 'Follow-up date (YYYY-MM-DD) is required.', 'DATE_REQUIRED', 'date');
    }

    const followUps = Array.isArray(visit.followUps) ? [...visit.followUps] : [];
    followUps.push({
      id: genId('f'),
      at: new Date().toISOString(),
      date,
      note,
      nextDate,
      by: userId,
      phase: visit.decision || 'decision',
    });

    const saved = await saveVisitData(row, { ...visit, followUps });
    if (nextDate || note) {
      await patchReportSafe(saved.reportId, {
        ...(nextDate ? { followUp: nextDate } : {}),
        ...(note ? { nextFollowUpNote: note } : {}),
      });
    }
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

function assertRegReady(visit, res) {
  const calc = bookingCalc(visit.booking);
  if (!calc.regReady) {
    errResp(res, 409, computeVisitStatus(visit), 'REGISTRATION_BLOCKED');
    return false;
  }
  return true;
}

/**
 * 10.1 POST /site-visits/:id/registration/start
 */
async function startRegistration(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.regStart) return errResp(res, 403, 'Permission denied to start registration.', 'FORBIDDEN');
    if (!assertRegReady(visit, res)) return;

    const now = new Date().toISOString();
    const reg = visit.registration || {};
    const nextReg = {
      ...reg,
      status: 'started',
      startedAt: reg.startedAt || now,
      startedBy: reg.startedBy || userId,
      log: [...(Array.isArray(reg.log) ? reg.log : []), { at: now, by: userId, text: 'Registration started' }],
    };

    const saved = await saveVisitData(row, { ...visit, registration: nextReg });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 10.2 PATCH /site-visits/:id/registration
 */
async function updateRegistration(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.regEdit) return errResp(res, 403, 'Permission denied to edit registration details.', 'FORBIDDEN');
    if (!assertRegReady(visit, res)) return;

    const date = String(req.body?.date || '').trim();
    const no = String(req.body?.no || '').trim();
    const notes = String(req.body?.notes || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return errResp(res, 400, 'Registration date (YYYY-MM-DD) is required.', 'DATE_REQUIRED', 'date');
    }
    if (notes.length > 300) {
      return errResp(res, 400, 'Notes must be at most 300 characters.', 'NOTES_TOO_LONG', 'notes');
    }

    const now = new Date().toISOString();
    const reg = visit.registration || {};
    const nextReg = {
      ...reg,
      date,
      no,
      notes,
      log: [...(Array.isArray(reg.log) ? reg.log : []), { at: now, by: userId, text: 'Details saved' }],
    };

    const saved = await saveVisitData(row, { ...visit, registration: nextReg });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 10.3 PATCH /site-visits/:id/registration/status
 */
async function updateRegistrationStatus(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.regStatus) return errResp(res, 403, 'Permission denied to update registration status.', 'FORBIDDEN');
    if (!assertRegReady(visit, res)) return;

    const status = String(req.body?.status || '').trim();
    const note = String(req.body?.note || '').trim();
    if (!['started', 'in_progress', 'on_hold'].includes(status)) {
      return errResp(res, 400, 'Status must be started, in_progress, or on_hold.', 'INVALID_STATUS', 'status');
    }

    const now = new Date().toISOString();
    const reg = visit.registration || {};
    const titles = { started: 'Started', in_progress: 'In Progress', on_hold: 'On Hold' };
    const text = note ? `Status: ${titles[status]} · ${note}` : `Status: ${titles[status]}`;
    const nextReg = {
      ...reg,
      status,
      log: [...(Array.isArray(reg.log) ? reg.log : []), { at: now, by: userId, text }],
    };

    const saved = await saveVisitData(row, { ...visit, registration: nextReg });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

/**
 * 10.4 POST /site-visits/:id/registration/complete
 */
async function completeRegistration(req, res, next) {
  try {
    const loaded = await loadVisitAndCheckAccess(req, res);
    if (!loaded) return;
    const { row, visit, caps, userId } = loaded;

    if (!caps.regComplete) return errResp(res, 403, 'Permission denied to complete registration.', 'FORBIDDEN');
    if (!assertRegReady(visit, res)) return;

    const date = String(req.body?.date || visit.registration?.date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return errResp(res, 400, 'Registration date (YYYY-MM-DD) is required.', 'DATE_REQUIRED', 'date');
    }

    const now = new Date().toISOString();
    const reg = visit.registration || {};
    const nextReg = {
      ...reg,
      status: 'completed',
      date,
      at: date,
      no: req.body?.no !== undefined ? String(req.body.no).trim() : (reg.no || ''),
      notes: req.body?.notes !== undefined ? String(req.body.notes).trim() : (reg.notes || ''),
      by: userId,
      doneAt: now,
      log: [...(Array.isArray(reg.log) ? reg.log : []), { at: now, by: userId, text: 'Registration completed' }],
    };

    const saved = await saveVisitData(row, { ...visit, registration: nextReg });
    await patchReportSafe(saved.reportId, { stage: 'Registration Completed' });
    return res.status(200).json({ success: true, data: saved });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  readyToBook,
  saveConfirmation,
  recordBooking,
  addPayment,
  saveEmiPlan,
  markEmiReceived,
  updateLoanStage,
  switchPlan,
  uploadDocument,
  downloadDocument,
  logDocumentAccess,
  updateDocumentCheck,
  markDocsReady,
  reopenDocs,
  addFollowUp,
  startRegistration,
  updateRegistration,
  updateRegistrationStatus,
  completeRegistration,
};
