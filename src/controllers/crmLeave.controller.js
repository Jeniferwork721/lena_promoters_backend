const { pool } = require('../config/db');

// Monthly Quotas
const MAX_PAID_LEAVES_PER_MONTH = 4.0;
const MAX_PERMISSIONS_PER_MONTH = 2;
const MAX_HOURS_PER_PERMISSION = 2.0;

function getCurrentMonthString(date = new Date()) {
  const d = new Date(date);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function parsePermissions(permissions) {
  if (Array.isArray(permissions)) return permissions;
  if (typeof permissions === 'string') {
    try {
      return JSON.parse(permissions || '[]');
    } catch (_) {
      return [];
    }
  }
  return [];
}

function formatDateToYmd(d) {
  if (!d) return '';
  if (d instanceof Date) {
    if (isNaN(d.getTime())) return '';
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  const s = String(d).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    return s.slice(0, 10);
  }
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    const month = String(parsed.getMonth() + 1).padStart(2, '0');
    const day = String(parsed.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
  return s;
}

function resolveLeaveTeamType(staff = {}) {
  const explicit = String(staff.leave_team_type || staff.leaveTeamType || '').trim().toUpperCase();
  if (explicit === 'SALES' || explicit === 'NON_SALES') return explicit;
  const roleUp = String(staff.role || '').trim().toUpperCase();
  const desig = String(staff.designation || '').trim().toLowerCase();
  if (roleUp === 'NON_SALES' || roleUp === 'DOC_HEAD' || roleUp === 'DOCUMENTATION_HEAD' || roleUp === 'HR') {
    return 'NON_SALES';
  }
  if (desig.includes('doc head') || desig.includes('documentation') || desig.includes('accountant') || desig.includes('designer') || desig.includes('editor') || desig.includes('developer') || desig.includes('it head')) {
    return 'NON_SALES';
  }
  return 'SALES';
}

let leaveTeamColEnsured = false;
async function ensureLeaveTeamTypeColumn() {
  if (leaveTeamColEnsured) return;
  try {
    const [c1] = await pool.query("SHOW COLUMNS FROM `leave_applications` LIKE 'leave_team_type'");
    if (c1.length === 0) {
      await pool.query("ALTER TABLE `leave_applications` ADD COLUMN `leave_team_type` VARCHAR(20) NULL AFTER `department`");
    }
    const [c2] = await pool.query("SHOW COLUMNS FROM `staff_users` LIKE 'leave_team_type'");
    if (c2.length === 0) {
      await pool.query("ALTER TABLE `staff_users` ADD COLUMN `leave_team_type` VARCHAR(20) NULL");
    }
    leaveTeamColEnsured = true;
  } catch (_) {}
}

/**
 * Normalizes leave application row to guarantee both camelCase and snake_case properties
 */
function formatLeaveRow(la) {
  if (!la) return null;
  const leaveTeamType = resolveLeaveTeamType({
    leave_team_type: la.leave_team_type || la.staff_leave_team_type,
    role: la.staff_role || la.role,
    designation: la.designation,
  });
  const appDate = formatDateToYmd(la.application_date);
  const fromDate = formatDateToYmd(la.period_from);
  const toDate = formatDateToYmd(la.period_to);
  const numDays = la.number_of_days != null ? Number(la.number_of_days) : 1.0;
  const permHours = la.permission_hours != null ? Number(la.permission_hours) : 0;
  const leaveCount = la.live_approved_leave_count != null
    ? Number(la.live_approved_leave_count)
    : (la.already_took_leave_count != null ? Number(la.already_took_leave_count) : 0);
  const permCount = la.live_approved_permission_count != null
    ? Number(la.live_approved_permission_count)
    : (la.already_took_permission_count != null ? Number(la.already_took_permission_count) : 0);

  return {
    ...la,
    id: la.id,
    employeeId: la.employee_id,
    employee_id: la.employee_id,
    employeeCode: la.employee_code,
    employee_code: la.employee_code,
    employeeName: la.employee_name,
    employee_name: la.employee_name,
    designation: la.designation || '',
    department: la.department || '',
    leaveTeamType,
    leave_team_type: leaveTeamType,
    applicationDate: appDate,
    application_date: appDate,
    leaveFor: la.leave_for,
    leave_for: la.leave_for,
    periodFrom: fromDate,
    period_from: fromDate,
    periodTo: toDate,
    period_to: toDate,
    sessionType: la.session_type || 'FULL_DAY',
    session_type: la.session_type || 'FULL_DAY',
    permissionHours: permHours,
    permission_hours: permHours,
    permissionTime: la.permission_time || '',
    permission_time: la.permission_time || '',
    numberOfDays: numDays,
    number_of_days: numDays,
    alreadyTookLeaveCount: leaveCount,
    already_took_leave_count: leaveCount,
    alreadyTookPermissionCount: permCount,
    already_took_permission_count: permCount,
    reason: la.reason || '',
    handoverPersonId: la.handover_person_id || null,
    handover_person_id: la.handover_person_id || null,
    handoverPersonName: la.handover_person_name || '',
    handover_person_name: la.handover_person_name || '',
    handoverWorkDetails: la.handover_work_details || '',
    handover_work_details: la.handover_work_details || '',
    employeeSignature: la.employee_signature || '',
    employee_signature: la.employee_signature || '',
    tlId: la.tl_id || null,
    tl_id: la.tl_id || null,
    tlStatus: la.tl_status || 'PENDING',
    tl_status: la.tl_status || 'PENDING',
    tlApprovedBy: la.tl_approved_by || null,
    tl_approved_by: la.tl_approved_by || null,
    tlApprovedName: la.tl_approved_name || null,
    tl_approved_name: la.tl_approved_name || null,
    tlComments: la.tl_comments || '',
    tl_comments: la.tl_comments || '',
    tlActionAt: la.tl_action_at || null,
    tl_action_at: la.tl_action_at || null,
    salesHeadId: la.sales_head_id || null,
    sales_head_id: la.sales_head_id || null,
    salesHeadStatus: la.sales_head_status || 'PENDING',
    sales_head_status: la.sales_head_status || 'PENDING',
    salesHeadApprovedBy: la.sales_head_approved_by || null,
    sales_head_approved_by: la.sales_head_approved_by || null,
    salesHeadApprovedName: la.sales_head_approved_name || null,
    sales_head_approved_name: la.sales_head_approved_name || null,
    salesHeadComments: la.sales_head_comments || '',
    sales_head_comments: la.sales_head_comments || '',
    salesHeadActionAt: la.sales_head_action_at || null,
    sales_head_action_at: la.sales_head_action_at || null,
    docHeadId: la.doc_head_id || null,
    doc_head_id: la.doc_head_id || null,
    docHeadStatus: la.doc_head_status || 'PENDING',
    doc_head_status: la.doc_head_status || 'PENDING',
    docHeadApprovedBy: la.doc_head_approved_by || null,
    doc_head_approved_by: la.doc_head_approved_by || null,
    docHeadApprovedName: la.doc_head_approved_name || null,
    doc_head_approved_name: la.doc_head_approved_name || null,
    docHeadComments: la.doc_head_comments || '',
    doc_head_comments: la.doc_head_comments || '',
    docHeadActionAt: la.doc_head_action_at || null,
    doc_head_action_at: la.doc_head_action_at || null,
    gmId: la.gm_id || null,
    gm_id: la.gm_id || null,
    gmStatus: la.gm_status || 'PENDING',
    gm_status: la.gm_status || 'PENDING',
    gmApprovedBy: la.gm_approved_by || null,
    gm_approved_by: la.gm_approved_by || null,
    gmApprovedName: la.gm_approved_name || null,
    gm_approved_name: la.gm_approved_name || null,
    gmComments: la.gm_comments || '',
    gm_comments: la.gm_comments || '',
    gmActionAt: la.gm_action_at || null,
    gm_action_at: la.gm_action_at || null,
    hrStatus: la.hr_status || 'PENDING',
    hr_status: la.hr_status || 'PENDING',
    hrApprovedBy: la.hr_approved_by || null,
    hr_approved_by: la.hr_approved_by || null,
    hrApprovedName: la.hr_approved_name || null,
    hr_approved_name: la.hr_approved_name || null,
    hrComments: la.hr_comments || '',
    hr_comments: la.hr_comments || '',
    hrActionAt: la.hr_action_at || null,
    hr_action_at: la.hr_action_at || null,
    status: la.status,
    branch: la.branch || la.branch_location || 'Main Branch',
    isHeadOffice: Boolean((la.branch || la.branch_location || '').toLowerCase().includes('head office')),
    shift: la.shift || la.working_hours || '09:00 AM - 06:00 PM',
    workingHours: la.shift || la.working_hours || '09:00 AM - 06:00 PM',
    createdAt: la.created_at || '',
    created_at: la.created_at || '',
    updatedAt: la.updated_at || '',
    updated_at: la.updated_at || '',
  };
}

/**
 * Helper to compute leave & permission counts for an employee in a given month (YYYY-MM)
 */
async function computeMonthlyLeaveUsage(employeeId, monthStr) {
  // Only finally APPROVED leaves & permissions are calculated as taken.
  // Pending leaves are not taken yet, and rejected/cancelled counts are recycled.
  const [rows] = await pool.query(
    `SELECT 
      leave_for,
      session_type,
      permission_hours,
      number_of_days,
      status
     FROM leave_applications
     WHERE employee_id = ?
       AND DATE_FORMAT(period_from, '%Y-%m') = ?
       AND status = 'APPROVED'`,
    [employeeId, monthStr]
  );

  let paidLeavesTaken = 0;
  let permissionsTaken = 0;

  rows.forEach((r) => {
    if (r.leave_for === 'PERMISSION') {
      permissionsTaken += 1;
    } else {
      paidLeavesTaken += Number(r.number_of_days) || 0;
    }
  });

  const remainingPaid = Number(Math.max(0, MAX_PAID_LEAVES_PER_MONTH - paidLeavesTaken).toFixed(1));
  const remainingPerm = Math.max(0, MAX_PERMISSIONS_PER_MONTH - permissionsTaken);

  return {
    month: monthStr,
    maxPaidLeaves: MAX_PAID_LEAVES_PER_MONTH,
    maxPermissions: MAX_PERMISSIONS_PER_MONTH,
    maxHoursPerPermission: MAX_HOURS_PER_PERMISSION,
    paidLeavesLimit: MAX_PAID_LEAVES_PER_MONTH,
    permissionsLimit: MAX_PERMISSIONS_PER_MONTH,
    paidLeavesTaken: Number(paidLeavesTaken.toFixed(1)),
    paidLeavesRemaining: remainingPaid,
    paidLeavesBalance: remainingPaid,
    permissionsTaken,
    permissionsRemaining: remainingPerm,
    permissionsBalance: remainingPerm,
  };
}

/**
 * Acting delegations removed as per updated company policy:
 * Managers and team leads approve from mobile even while on leave.
 */
async function getActiveDelegations(staffId) {
  return [];
}

async function _legacyGetActiveDelegations(staffId) {
  if (!staffId) return [];
  try {
    const today = new Date().toISOString().slice(0, 10);
    // 1. Delegations from approved leave applications where delegator assigned this representative
    const [leaveRows] = await pool.query(
      `SELECT la.id as leave_id, la.employee_id as delegator_id, la.employee_name as delegator_name,
              s.role as delegator_role, s.designation as delegator_designation,
              s.permissions as delegator_permissions, s.managed_teams as delegator_managed_teams,
              s.team_id as delegator_team_id, la.period_from, la.period_to
       FROM leave_applications la
       JOIN staff_users s ON la.employee_id = s.id
       WHERE la.acting_representative_id = ?
         AND la.status = 'APPROVED'
         AND ? BETWEEN la.period_from AND la.period_to`,
      [staffId, today]
    );

    // 2. Direct delegations assigned in staff profile (e.g. GM assigning Sales Head for 1 day or active)
    const [directRows] = await pool.query(
      `SELECT NULL as leave_id, s.id as delegator_id, s.full_name as delegator_name,
              s.role as delegator_role, s.designation as delegator_designation,
              s.permissions as delegator_permissions, s.managed_teams as delegator_managed_teams,
              s.team_id as delegator_team_id, CURDATE() as period_from, s.acting_delegate_until as period_to
       FROM staff_users s
       WHERE s.acting_delegate_id = ?
         AND (s.acting_delegate_until IS NULL OR s.acting_delegate_until >= CURDATE())`,
      [staffId]
    );

    const combined = [...leaveRows, ...directRows];
    const seen = new Set();
    const result = [];
    for (const r of combined) {
      if (!seen.has(r.delegator_id)) {
        seen.add(r.delegator_id);
        let managedTeams = [];
        try {
          if (r.delegator_managed_teams) {
            managedTeams = typeof r.delegator_managed_teams === 'string'
              ? JSON.parse(r.delegator_managed_teams)
              : r.delegator_managed_teams;
          }
        } catch (_) {}
        result.push({
          leaveId: r.leave_id,
          delegatorId: r.delegator_id,
          delegatorName: r.delegator_name,
          delegatorRole: r.delegator_role,
          delegatorDesignation: r.delegator_designation,
          delegatorPermissions: parsePermissions(r.delegator_permissions),
          delegatorManagedTeams: managedTeams,
          delegatorTeamId: r.delegator_team_id,
          periodFrom: r.period_from ? formatDateToYmd(r.period_from) : null,
          periodTo: r.period_to ? formatDateToYmd(r.period_to) : null,
        });
      }
    }
    return result;
  } catch (_) {
    return [];
  }
}

/**
 * 1. GET /leaves/quota
 * Returns caller's (or queried employeeId's) monthly leave & permission quota balance
 */
async function getLeaveQuota(req, res, next) {
  try {
    const callerId = req.staff?.id;
    const targetId = req.query.employeeId || callerId;
    const month = req.query.month || getCurrentMonthString();

    const usage = await computeMonthlyLeaveUsage(targetId, month);
    const activeDelegations = await getActiveDelegations(callerId);

    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = parsePermissions(req.staff?.permissions);
    const [leadTeamRows] = await pool.query('SELECT id FROM teams WHERE lead_id = ? LIMIT 1', [callerId]);
    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) || perms.includes('*');
    const isHR = isMD || roleUpper === 'HR' || perms.includes('leaves_manage');
    const isGM = isHR || roleUpper === 'GENERAL_MANAGER' || perms.includes('leaves_gm');
    const isLead = !isGM && (
      leadTeamRows.length > 0 ||
      ['LEAD', 'TEAM_LEAD'].includes(roleUpper) ||
      perms.includes('reports_own_team') ||
      perms.includes('leaves_lead')
    );
    const isActingRep = activeDelegations.length > 0;
    const isLeadOrManager = Boolean(isMD || isHR || isGM || isLead || isActingRep);

    return res.status(200).json({
      success: true,
      data: {
        employeeId: targetId,
        isLeadOrManager,
        isActingRepresentative: isActingRep,
        activeDelegations,
        ...usage,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 2. POST /leaves
 * Apply for leave or short permission
 */
async function applyLeave(req, res, next) {
  try {
    await ensureLeaveTeamTypeColumn();
    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    // Get fresh employee details and team info
    const [staffRows] = await pool.query(
      `SELECT s.id, s.employee_id as employeeCode, s.full_name as name, s.role, s.designation, s.department, s.team_id,
              s.leave_team_type, s.branch_location as branch, t.lead_id, t.name as teamName
       FROM staff_users s
       LEFT JOIN teams t ON s.team_id = t.id
       WHERE s.id = ?`,
      [callerId]
    );

    if (staffRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Employee profile not found' });
    }

    const staff = staffRows[0];
    const {
      leaveFor, // 'CASUAL_LEAVE', 'SICK_LEAVE', 'EMERGENCY_LEAVE', 'PAID_LEAVE', 'PERMISSION', 'UNPAID_LEAVE', 'OTHER'
      periodFrom,
      periodTo,
      sessionType = 'FULL_DAY', // 'FULL_DAY', 'FIRST_HALF', 'SECOND_HALF', 'PERMISSION_HOURS'
      permissionHours,
      permissionTime,
      fromTime,
      toTime,
      numberOfDays = 1.0,
      reason,
      handoverPersonId,
      handoverPersonName,
      handoverWorkDetails,
      actingRepresentativeId,
      actingRepresentativeName,
      signature,
    } = req.body;

    if (!leaveFor || !periodFrom || !reason) {
      return res.status(400).json({
        success: false,
        message: 'Leave type (leaveFor), start date (periodFrom), and reason are required.',
      });
    }

    const leaveForUpper = String(leaveFor || '').toUpperCase().trim();
    if (['PAID', 'PAID_LEAVE', 'CASUAL', 'CASUAL_LEAVE'].includes(leaveForUpper)) {
      const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      const minDateObj = new Date(`${todayIst}T00:00:00Z`);
      minDateObj.setUTCDate(minDateObj.getUTCDate() + 2);
      const minAdvanceDate = minDateObj.toISOString().slice(0, 10);
      if (String(periodFrom).trim() < minAdvanceDate) {
        return res.status(400).json({
          success: false,
          message: `Paid / Casual leave must be applied at least 2 days in advance (from ${minAdvanceDate}). Use Emergency or Sick leave for today or tomorrow.`,
        });
      }
    }

    const applicationDate = new Date().toISOString().slice(0, 10);
    const toDate = periodFrom;
    if (periodTo && String(periodTo).trim() !== String(periodFrom).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Leave can only be applied for a single day at a time.',
      });
    }
    const leaveMonth = getCurrentMonthString(periodFrom);

    // Calculate current usage
    const usage = await computeMonthlyLeaveUsage(callerId, leaveMonth);
    const alreadyTookLeaveCount = usage.paidLeavesTaken;
    const alreadyTookPermissionCount = usage.permissionsTaken;

    // Validate permission hours & time window if leaveFor is PERMISSION
    let numDays = 1.0;
    let permHours = null;
    let finalPermTime = permissionTime || null;

    if (leaveFor === 'PERMISSION') {
      const fTime = fromTime || (permissionTime && permissionTime.includes('–') ? permissionTime.split('–')[0].trim() : (permissionTime && permissionTime.includes('-') ? permissionTime.split('-')[0].trim() : null));
      const tTime = toTime || (permissionTime && permissionTime.includes('–') ? permissionTime.split('–')[1].trim() : (permissionTime && permissionTime.includes('-') ? permissionTime.split('-')[1].trim() : null));

      if (fTime && tTime) {
        try {
          const [h1, m1] = String(fTime).split(':').map(Number);
          const [h2, m2] = String(tTime).split(':').map(Number);
          const diffMin = (h2 * 60 + (m2 || 0)) - (h1 * 60 + (m1 || 0));
          if (diffMin <= 0) {
            return res.status(400).json({
              success: false,
              message: 'Permission To Time must be after From Time.',
            });
          }
          if (diffMin > 120) {
            return res.status(400).json({
              success: false,
              message: `Permission cannot exceed 2 hours (selected: ${Math.floor(diffMin / 60)}h ${diffMin % 60}m). Must be 2 hours or below.`,
            });
          }
          permHours = Number((diffMin / 60).toFixed(1));
          finalPermTime = `${fTime} – ${tTime}`;
        } catch (_) {
          permHours = Number(permissionHours) || 2.0;
        }
      } else {
        permHours = Number(permissionHours) || 2.0;
      }

      if (permHours > MAX_HOURS_PER_PERMISSION) {
        return res.status(400).json({
          success: false,
          message: `Permissions are allowed up to a maximum of ${MAX_HOURS_PER_PERMISSION} hours per session (Below 2h or exact 2h).`,
        });
      }
      numDays = 0; // Permission does not count as full/half day leave
    } else if (sessionType === 'FIRST_HALF' || sessionType === 'SECOND_HALF') {
      numDays = 0.5;
    } else {
      try {
        const [y1, m1, d1] = String(periodFrom).slice(0, 10).split('-').map(Number);
        const [y2, m2, d2] = String(toDate).slice(0, 10).split('-').map(Number);
        const dt1 = new Date(y1, m1 - 1, d1);
        const dt2 = new Date(y2, m2 - 1, d2);
        const diff = Math.round((dt2.getTime() - dt1.getTime()) / 86400000) + 1;
        numDays = diff > 0 ? diff : 1.0;
      } catch (_) {
        numDays = Number(numberOfDays) || 1.0;
      }
    }

    const finalSign = signature || req.body.employeeSignature || staff.name || null;

    // Determine approval starting stage based on Sales vs Non-Sales team:
    // Sales Team:     TL -> Sales Head -> Doc Head -> GM -> HR
    // Non-Sales Team: Doc Head -> GM -> HR
    let tlId = staff.lead_id ? Number(staff.lead_id) : null;
    const leaveTeamType = resolveLeaveTeamType({
      leave_team_type: staff.leave_team_type,
      role: staff.role || req.staff?.role,
      designation: staff.designation,
    });
    const isSalesTeam = leaveTeamType === 'SALES';

    let tlStatus = isSalesTeam ? 'PENDING' : 'SKIPPED';
    let salesHeadStatus = isSalesTeam ? 'PENDING' : 'SKIPPED';
    let docHeadStatus = 'PENDING';
    let gmStatus = 'PENDING';
    let hrStatus = 'PENDING';
    let initialStatus = isSalesTeam ? 'PENDING_TL' : 'PENDING_DOC_HEAD';

    const roleUpper = (staff.role || req.staff?.role || '').toUpperCase();
    const desigLower = (staff.designation || '').toLowerCase();
    const perms = parsePermissions(req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) || perms.includes('*');
    const isHR = roleUpper === 'HR' || perms.includes('leaves_manage');
    const isGM = roleUpper === 'GENERAL_MANAGER' || roleUpper === 'GM' || desigLower.includes('general manager') || desigLower.includes('gm') || perms.includes('leaves_gm');
    const isDocHead = roleUpper === 'DOC_HEAD' || roleUpper === 'DOCUMENTATION_HEAD' || desigLower.includes('doc head') || desigLower.includes('documentation head') || perms.includes('leaves_doc_head');
    const isSalesHead = roleUpper === 'SALES_HEAD' || desigLower.includes('sales head') || perms.includes('leaves_sales_head');
    const isTeamLead = staff.lead_id && String(staff.lead_id) === String(callerId);

    if (leaveFor === 'PERMISSION') {
      // Permission requests are approved strictly by HR (or MD) only
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'SKIPPED';
      gmStatus = 'SKIPPED';
      hrStatus = 'PENDING';
      initialStatus = 'PENDING_HR';
    } else if (isMD) {
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'SKIPPED';
      gmStatus = 'SKIPPED';
      hrStatus = 'APPROVED';
      initialStatus = 'APPROVED';
    } else if (isGM || isHR) {
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'SKIPPED';
      gmStatus = 'SKIPPED';
      hrStatus = 'PENDING';
      initialStatus = 'PENDING_HR';
    } else if (isDocHead) {
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'SKIPPED';
      gmStatus = 'PENDING';
      initialStatus = 'PENDING_GM';
    } else if (isSalesHead) {
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'PENDING';
      initialStatus = 'PENDING_DOC_HEAD';
    } else if (!isSalesTeam) {
      // Non-sales team: if employee has a Team Lead (and is not the TL themselves), start at TL -> Doc Head -> GM -> HR
      salesHeadStatus = 'SKIPPED';
      docHeadStatus = 'PENDING';
      if (tlId && String(tlId) !== String(callerId)) {
        tlStatus = 'PENDING';
        initialStatus = 'PENDING_TL';
      } else {
        tlStatus = 'SKIPPED';
        initialStatus = 'PENDING_DOC_HEAD';
      }
    } else if (isTeamLead || !tlId || String(tlId) === String(callerId)) {
      // Sales team member with no TL or is themselves a TL starts at Sales Head -> Doc Head -> GM -> HR
      tlStatus = 'SKIPPED';
      salesHeadStatus = 'PENDING';
      initialStatus = 'PENDING_SALES_HEAD';
    }

    const [result] = await pool.query(
      `INSERT INTO leave_applications (
        employee_id, employee_code, employee_name, designation, department, leave_team_type,
        application_date, leave_for, period_from, period_to, session_type,
        permission_hours, permission_time, number_of_days,
        already_took_leave_count, already_took_permission_count,
        reason, handover_person_id, handover_person_name, handover_work_details,
        employee_signature, tl_id, tl_status, sales_head_status, doc_head_status, gm_status, hr_status, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        callerId,
        staff.employeeCode,
        staff.name,
        staff.designation || 'Staff',
        staff.department || 'General',
        leaveTeamType,
        applicationDate,
        leaveFor,
        periodFrom,
        toDate,
        sessionType,
        permHours,
        finalPermTime || null,
        numDays,
        alreadyTookLeaveCount,
        alreadyTookPermissionCount,
        reason,
        handoverPersonId || null,
        handoverPersonName || null,
        handoverWorkDetails || null,
        finalSign,
        tlId,
        tlStatus,
        salesHeadStatus,
        docHeadStatus,
        gmStatus,
        hrStatus,
        initialStatus,
      ]
    );

    const newId = result.insertId;

    return res.status(201).json({
      success: true,
      message: 'Leave application submitted successfully.',
      data: formatLeaveRow({
        id: newId,
        employee_id: callerId,
        employee_code: staff.employeeCode,
        employee_name: staff.name,
        designation: staff.designation,
        department: staff.department,
        application_date: applicationDate,
        leave_for: leaveFor,
        period_from: periodFrom,
        period_to: toDate,
        session_type: sessionType,
        permission_hours: permHours,
        permission_time: permissionTime,
        number_of_days: numDays,
        status: initialStatus,
        already_took_leave_count: alreadyTookLeaveCount,
        already_took_permission_count: alreadyTookPermissionCount,
        reason,
        handover_person_id: handoverPersonId,
        handover_person_name: handoverPersonName,
        handover_work_details: handoverWorkDetails,
        acting_representative_id: actingRepresentativeId ? Number(actingRepresentativeId) : null,
        acting_representative_name: actingRepresentativeName || null,
        employee_signature: finalSign,
        tl_status: tlStatus,
        gm_status: gmStatus,
        hr_status: hrStatus,
      }),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 3. GET /leaves/my
 * View all leaves applied by logged-in staff
 */
async function getMyLeaves(req, res, next) {
  try {
    const callerId = req.staff?.id;
    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const offset = (page - 1) * limit;

    const { status, month, leaveFor, leaveType, type } = req.query;
    let where = ['employee_id = ?'];
    let params = [callerId];

    if (status && status !== 'ALL') {
      where.push('status = ?');
      params.push(status);
    }
    if (month) {
      where.push("DATE_FORMAT(period_from, '%Y-%m') = ?");
      params.push(month);
    }
    if (leaveType === 'LEAVE' || type === 'leave') {
      where.push("leave_for != 'PERMISSION'");
    } else if (leaveType === 'PERMISSION' || type === 'permission') {
      where.push("leave_for = 'PERMISSION'");
    } else if (leaveFor && leaveFor !== 'ALL') {
      where.push('leave_for = ?');
      params.push(leaveFor);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;

    const [countRows] = await pool.query(
      `SELECT COUNT(*) as total FROM leave_applications ${whereSql}`,
      params
    );
    const total = countRows[0]?.total || 0;

    const [rows] = await pool.query(
      `SELECT la.*,
              (
                SELECT COALESCE(SUM(l2.number_of_days), 0)
                FROM leave_applications l2
                WHERE l2.employee_id = la.employee_id
                  AND DATE_FORMAT(l2.period_from, '%Y-%m') = DATE_FORMAT(la.period_from, '%Y-%m')
                  AND l2.leave_for != 'PERMISSION'
                  AND l2.status = 'APPROVED'
              ) AS live_approved_leave_count,
              (
                SELECT COUNT(*)
                FROM leave_applications l2
                WHERE l2.employee_id = la.employee_id
                  AND DATE_FORMAT(l2.period_from, '%Y-%m') = DATE_FORMAT(la.period_from, '%Y-%m')
                  AND l2.leave_for = 'PERMISSION'
                  AND l2.status = 'APPROVED'
              ) AS live_approved_permission_count
       FROM leave_applications la ${whereSql} ORDER BY la.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // Current month usage & active delegations
    const currentMonthUsage = await computeMonthlyLeaveUsage(callerId, getCurrentMonthString());
    const activeDelegations = await getActiveDelegations(callerId);

    return res.status(200).json({
      success: true,
      data: rows.map(formatLeaveRow),
      quota: currentMonthUsage,
      activeDelegations,
      isActingRepresentative: activeDelegations.length > 0,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4. GET /leaves
 * Approvals inbox and company/team leaves list based on role:
 * - HR / MD / leaves_manage: sees all leaves
 * - GM / leaves_gm: sees all company leaves or managed team leaves
 * - Team Lead: sees team members' leaves
 */
async function getLeaves(req, res, next) {
  try {
    await ensureLeaveTeamTypeColumn();
    const callerId = req.staff?.id;
    const perms = parsePermissions(req.staff?.permissions);
    const roleUpper = (req.staff?.role || '').toUpperCase();

    // Dynamically resolve caller's team lead / management context
    const [callerProfile] = await pool.query(
      `SELECT id, team_id, managed_teams, role, designation, department, branch_location, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};

    const [leadTeamRows] = await pool.query(
      `SELECT id FROM teams WHERE lead_id = ?`,
      [callerId]
    );

    const leadTeamIds = new Set();
    leadTeamRows.forEach((t) => leadTeamIds.add(Number(t.id)));
    if (callerStaff.managed_teams) {
      try {
        const mt = typeof callerStaff.managed_teams === 'string'
          ? JSON.parse(callerStaff.managed_teams)
          : callerStaff.managed_teams;
        if (Array.isArray(mt)) {
          mt.forEach((tid) => leadTeamIds.add(Number(tid)));
        }
      } catch (_) {}
    }

    // Check for active delegations (TL/GM/Sales Head/HR on approved leave designated caller as acting rep)
    const activeDelegations = await getActiveDelegations(callerId);
    const teamIdList = [...leadTeamIds].filter(Boolean);

    const liveRole = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const liveDesig = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const livePerms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'CFO'].includes(liveRole) || livePerms.includes('*');
    const isCFO = liveRole === 'CFO' || liveDesig.includes('cfo') || liveDesig.includes('chief financial officer');
    const canMonitorFlow = isMD || isCFO || livePerms.includes('leaves_flow') || livePerms.includes('leaves_flow_view') || livePerms.includes('leaves_monitor');
    const isHR = isMD || liveRole === 'HR' || livePerms.includes('leaves_manage');
    const isGM = liveRole === 'GENERAL_MANAGER' || liveRole === 'GM' || liveDesig.includes('general manager') || liveDesig.includes('gm') || livePerms.includes('leaves_gm');
    const isDocHead = ['DOC_HEAD', 'DOCUMENTATION_HEAD', 'DOC_MANAGER', 'DOCUMENTATION_MANAGER'].includes(liveRole) ||
                      liveDesig.includes('doc head') ||
                      liveDesig.includes('documentation head') ||
                      liveDesig.includes('doc manager') ||
                      liveDesig.includes('documentation manager') ||
                      livePerms.includes('leaves_doc_head');
    const isSalesHead = ['SALES_HEAD', 'SALES_MANAGER', 'HEAD_MANAGER', 'MANAGER'].includes(liveRole) ||
                        liveDesig.includes('sales head') ||
                        liveDesig.includes('sales manager') ||
                        livePerms.includes('leaves_sales_head');
    const isLead = leadTeamIds.size > 0 || ['LEAD', 'TEAM_LEAD'].includes(liveRole) || livePerms.includes('leaves_lead') || livePerms.includes('reports_own_team');
    const canApprovePermissions = isMD || isHR || livePerms.includes('permissions_approve') || livePerms.includes('leaves_manage');

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '50', 10)));
    const offset = (page - 1) * limit;

    const { status, stage, department, q, month, date, from, to, leaveType, type, leaveFor, employeeId, branch, teamId } = req.query;

    let where = ['1=1'];
    let params = [];

    const isAnyApprover = isHR || isMD || isGM || isSalesHead || isDocHead || isLead;

    // Role-based scope
    if (isHR || isMD) {
      // HR/MD/CFO sees all staff leaves
    } else if (isGM || isSalesHead || isDocHead || (isLead && stage === 'all_pending')) {
      // Everybody in an approval position can see all pending leaves (approve button is still restricted to their own tier)
      where.push("s.role NOT IN ('ADMIN', 'SUPER_ADMIN')");
    } else if (isLead) {
      // Team lead sees own leaves + leaves of teammates in lead teams
      if (teamIdList.length > 0) {
        where.push(`(la.employee_id = ? OR la.tl_id = ? OR s.team_id IN (${teamIdList.join(',')}))`);
        params.push(callerId, callerId);
      } else {
        where.push(`(la.employee_id = ? OR la.tl_id = ?)`);
        params.push(callerId, callerId);
      }
    } else {
      // Individual employee only sees own leaves
      where.push('la.employee_id = ?');
      params.push(callerId);
    }

    if (stage === 'all_pending' && isAnyApprover) {
      where.push("la.status LIKE 'PENDING%'");
    }

    // Filter by stage / pending my approval (Strict Sequential Flow: only show current stage to that approver)
    if (stage === 'pending_my_approval') {
      const myStageClauses = [];

      // 1. Team Lead sees only their team members awaiting TL approval
      if (isLead && teamIdList.length > 0) {
        myStageClauses.push(`(la.status = 'PENDING_TL' AND (la.tl_id = ${callerId} OR s.team_id IN (${teamIdList.join(',')})))`);
      } else if (isLead) {
        myStageClauses.push(`(la.status = 'PENDING_TL' AND la.tl_id = ${callerId})`);
      }

      // 2. Sales Head sees only PENDING_SALES_HEAD (Head Office branch leaves)
      if (isSalesHead) {
        myStageClauses.push("la.status = 'PENDING_SALES_HEAD'");
      }

      // 3. Doc Head sees only PENDING_DOC_HEAD (Head Office branch leaves)
      if (isDocHead) {
        myStageClauses.push("la.status = 'PENDING_DOC_HEAD'");
      }

      // 4. GM sees only PENDING_GM
      if (isGM) {
        myStageClauses.push("la.status = 'PENDING_GM'");
      }

      // 5. HR / MD sees only PENDING_HR (all preceding tiers have approved)
      if (isHR || isMD) {
        myStageClauses.push("(la.status = 'PENDING_HR' AND la.leave_for != 'PERMISSION')");
      }

      // 6. Permissions (strictly HR / MD)
      if (canApprovePermissions) {
        myStageClauses.push("(la.leave_for = 'PERMISSION' AND la.status IN ('PENDING_HR', 'PENDING'))");
      }

      if (myStageClauses.length > 0) {
        where.push(`(${myStageClauses.join(' OR ')})`);
      } else {
        where.push('1=0');
      }
    } else if (stage === 'all_pending' && isAnyApprover) {
      // Already filtered to la.status LIKE 'PENDING%' above so every approver can view all pending leaves
    } else if (status && status !== 'ALL') {
      if (!canMonitorFlow && status !== 'APPROVED') {
        where.push('(la.status = ? AND la.employee_id = ?)');
        params.push(status, callerId);
      } else {
        where.push('la.status = ?');
        params.push(status);
      }
    } else if (!canMonitorFlow) {
      // Non-flow monitors (GM, TL, Doc Head, Sales Head, general staff)
      // can ONLY see approved leaves for roster/register, or their own applied leaves
      where.push('(la.status = ? OR la.employee_id = ?)');
      params.push('APPROVED', callerId);
    }

    if (date) {
      where.push('? BETWEEN la.period_from AND la.period_to');
      params.push(date);
    }

    if (employeeId && employeeId !== 'ALL') {
      where.push('la.employee_id = ?');
      params.push(employeeId);
    }

    if (leaveType === 'LEAVE' || type === 'leave') {
      where.push("la.leave_for != 'PERMISSION'");
    } else if (leaveType === 'PERMISSION' || type === 'permission') {
      where.push("la.leave_for = 'PERMISSION'");
    } else if (leaveFor && leaveFor !== 'ALL') {
      where.push('la.leave_for = ?');
      params.push(leaveFor);
    }

    if (department && department !== 'ALL') {
      where.push('la.department = ?');
      params.push(department);
    }

    if (branch && branch !== 'ALL') {
      where.push('s.branch_location = ?');
      params.push(branch);
    }

    if (teamId && teamId !== 'ALL') {
      where.push('s.team_id = ?');
      params.push(teamId);
    }

    if (month && month !== 'ALL') {
      where.push("(DATE_FORMAT(la.period_from, '%Y-%m') = ? OR DATE_FORMAT(la.period_to, '%Y-%m') = ? OR DATE_FORMAT(la.application_date, '%Y-%m') = ?)");
      params.push(month, month, month);
    }

    if (from) {
      where.push('la.period_from >= ?');
      params.push(from);
    }
    if (to) {
      where.push('la.period_to <= ?');
      params.push(to);
    }

    if (q && q.trim()) {
      const term = `%${q.trim()}%`;
      where.push('(la.employee_name LIKE ? OR la.employee_code LIKE ? OR la.reason LIKE ? OR la.department LIKE ? OR la.designation LIKE ?)');
      params.push(term, term, term, term, term);
    }

    const whereSql = `WHERE ${where.join(' AND ')}`;

    const [countRows] = await pool.query(
      `SELECT COUNT(*) as total 
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       ${whereSql}`,
      params
    );
    const total = countRows[0]?.total || 0;

    const [rows] = await pool.query(
      `SELECT la.*, s.phone_number as employeePhone, s.email as employeeEmail,
              s.branch_location as branch, s.leave_team_type as staff_leave_team_type, s.role as staff_role,
              (
                SELECT COALESCE(SUM(l2.number_of_days), 0)
                FROM leave_applications l2
                WHERE l2.employee_id = la.employee_id
                  AND DATE_FORMAT(l2.period_from, '%Y-%m') = DATE_FORMAT(la.period_from, '%Y-%m')
                  AND l2.leave_for != 'PERMISSION'
                  AND l2.status = 'APPROVED'
              ) AS live_approved_leave_count,
              (
                SELECT COUNT(*)
                FROM leave_applications l2
                WHERE l2.employee_id = la.employee_id
                  AND DATE_FORMAT(l2.period_from, '%Y-%m') = DATE_FORMAT(la.period_from, '%Y-%m')
                  AND l2.leave_for = 'PERMISSION'
                  AND l2.status = 'APPROVED'
              ) AS live_approved_permission_count
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       ${whereSql}
       ORDER BY la.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // Summary counts for quick badges
    const [countsRows] = await pool.query(
      `SELECT 
        SUM(CASE WHEN la.status = 'PENDING_TL' THEN 1 ELSE 0 END) as pendingTL,
        SUM(CASE WHEN la.status = 'PENDING_SALES_HEAD' THEN 1 ELSE 0 END) as pendingSalesHead,
        SUM(CASE WHEN la.status = 'PENDING_GM' THEN 1 ELSE 0 END) as pendingGM,
        SUM(CASE WHEN la.status = 'PENDING_HR' THEN 1 ELSE 0 END) as pendingHR,
        SUM(CASE WHEN la.status = 'APPROVED' THEN 1 ELSE 0 END) as approved,
        SUM(CASE WHEN la.status = 'REJECTED' THEN 1 ELSE 0 END) as rejected
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       ${whereSql}`,
      params
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatLeaveRow),
      summary: countsRows[0] || {},
      activeDelegations,
      isActingRepresentative: activeDelegations.length > 0,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 5. GET /leaves/:id
 * Get single leave application with full timeline details
 */
async function getLeaveById(req, res, next) {
  try {
    const leaveId = req.params.id;
    const callerId = req.staff?.id;

    const [callerProfile] = await pool.query(
      `SELECT id, role, designation, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};
    const liveRole = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const liveDesig = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const livePerms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'CFO'].includes(liveRole) || livePerms.includes('*');
    const isCFO = liveRole === 'CFO' || liveDesig.includes('cfo') || liveDesig.includes('chief financial officer');
    const canMonitorFlow = isMD || isCFO || livePerms.includes('leaves_flow') || livePerms.includes('leaves_flow_view') || livePerms.includes('leaves_monitor');

    const [rows] = await pool.query(
      `SELECT la.*, s.phone_number as employeePhone, s.email as employeeEmail, s.branch_location as branch
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       WHERE la.id = ?`,
      [leaveId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave application not found' });
    }

    const row = rows[0];
    const isAppliedPerson = Number(row.employee_id) === Number(callerId);

    const formatted = formatLeaveRow(row);
    // If not MD/Admin/CFO/flow monitor AND not the applicant themselves:
    // Hide prior/future stage approval audit details so approvers only see applicant & request info
    if (!canMonitorFlow && !isAppliedPerson) {
      delete formatted.tlApprovedName;
      delete formatted.tl_approved_name;
      delete formatted.tlComments;
      delete formatted.tl_comments;
      delete formatted.tlStatus;
      delete formatted.tl_status;
      delete formatted.salesHeadApprovedName;
      delete formatted.sales_head_approved_name;
      delete formatted.salesHeadComments;
      delete formatted.sales_head_comments;
      delete formatted.salesHeadStatus;
      delete formatted.sales_head_status;
      delete formatted.docHeadApprovedName;
      delete formatted.doc_head_approved_name;
      delete formatted.docHeadComments;
      delete formatted.doc_head_comments;
      delete formatted.docHeadStatus;
      delete formatted.doc_head_status;
      delete formatted.gmApprovedName;
      delete formatted.gm_approved_name;
      delete formatted.gmComments;
      delete formatted.gm_comments;
      delete formatted.hrApprovedName;
      delete formatted.hr_approved_name;
      delete formatted.hrComments;
      delete formatted.hr_comments;
    }

    return res.status(200).json({
      success: true,
      data: formatted,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 6. PATCH /leaves/:id/approve
 * Approves leave application at current stage:
 * Head Office: TL -> Sales Head -> Doc Head -> GM -> HR
 * Other Branches: TL -> GM -> HR
 * Permissions: strictly HR/MD
 */
async function approveLeave(req, res, next) {
  try {
    const leaveId = req.params.id;
    const callerId = req.staff?.id;
    const comments = (req.body.comments || '').trim();

    const [callerProfile] = await pool.query(
      `SELECT id, full_name, team_id, managed_teams, role, designation, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};
    const callerName = callerStaff.full_name || req.staff?.fullName || req.staff?.name || 'Authorized Approver';
    const roleUpper = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const desigLower = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const livePerms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'CFO'].includes(roleUpper) || livePerms.includes('*');
    const isHR = isMD || roleUpper === 'HR' || livePerms.includes('leaves_manage');
    const isGM = roleUpper === 'GENERAL_MANAGER' || roleUpper === 'GM' || desigLower.includes('general manager') || desigLower.includes('gm') || livePerms.includes('leaves_gm');
    const isDocHead = ['DOC_HEAD', 'DOCUMENTATION_HEAD', 'DOC_MANAGER', 'DOCUMENTATION_MANAGER'].includes(roleUpper) ||
                      desigLower.includes('doc head') ||
                      desigLower.includes('documentation head') ||
                      desigLower.includes('doc manager') ||
                      desigLower.includes('documentation manager') ||
                      livePerms.includes('leaves_doc_head');
    const isSalesHead = ['SALES_HEAD', 'SALES_MANAGER', 'HEAD_MANAGER', 'MANAGER'].includes(roleUpper) ||
                        desigLower.includes('sales head') ||
                        desigLower.includes('sales manager') ||
                        livePerms.includes('leaves_sales_head');

    const [leadTeamRows] = await pool.query(`SELECT id FROM teams WHERE lead_id = ?`, [callerId]);
    const leadTeamIds = new Set();
    leadTeamRows.forEach((t) => leadTeamIds.add(Number(t.id)));
    if (callerStaff.managed_teams) {
      try {
        const mt = typeof callerStaff.managed_teams === 'string' ? JSON.parse(callerStaff.managed_teams) : callerStaff.managed_teams;
        if (Array.isArray(mt)) mt.forEach((tid) => leadTeamIds.add(Number(tid)));
      } catch (_) {}
    }
    const isLead = leadTeamIds.size > 0 || ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || livePerms.includes('leaves_lead') || livePerms.includes('reports_own_team');

    const [rows] = await pool.query(
      `SELECT la.*, s.branch_location, s.team_id as emp_team_id
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       WHERE la.id = ?`,
      [leaveId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave application not found' });
    }

    const leave = rows[0];

    if (leave.status === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Leave is already fully approved.' });
    }
    if (leave.status === 'REJECTED' || leave.status === 'CANCELLED') {
      return res.status(400).json({ success: false, message: `Cannot approve a leave that is ${leave.status}.` });
    }

    const now = new Date();
    const branchName = leave.branch_location || leave.branch || 'Main Branch';
    const isHeadOffice = branchName.toLowerCase().includes('head office');

    // 0. Permission requests: Exclusively approved by HR / MD
    if (leave.leave_for === 'PERMISSION') {
      if (!isHR && !isMD && !livePerms.includes('permissions_approve')) {
        return res.status(403).json({
          success: false,
          message: 'Permission requests are strictly approved by HR or Managing Director.',
        });
      }
      await pool.query(
        `UPDATE leave_applications 
         SET hr_status = 'APPROVED',
             hr_approved_by = ?,
             hr_approved_name = ?,
             hr_comments = ?,
             hr_action_at = ?,
             status = 'APPROVED'
         WHERE id = ?`,
        [callerId, callerName, comments || 'Approved by HR', now, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: 'Permission officially approved by HR.',
        stage: 'APPROVED',
      });
    }

    // 1. STAGE 1: Team Lead (TL) Approval
    // Sales team -> advances to Stage 2: Sales Head
    // Non-Sales team (sales_head_status = 'SKIPPED') -> advances directly to Stage 3: Doc Head
    if (leave.status === 'PENDING_TL') {
      const isAssignedTL = leave.tl_id && String(leave.tl_id) === String(callerId);
      const isTeamManager = leave.emp_team_id && leadTeamIds.has(Number(leave.emp_team_id));
      if (!isAssignedTL && !isTeamManager && !isLead && !isMD) {
        return res.status(403).json({
          success: false,
          message: 'Only the designated Team Lead can approve at Stage 1.',
        });
      }

      const skipSalesHead = String(leave.leave_team_type || '').toUpperCase() === 'NON_SALES' || leave.sales_head_status === 'SKIPPED';
      const nextStage = skipSalesHead ? 'PENDING_DOC_HEAD' : 'PENDING_SALES_HEAD';
      const nextSalesHeadStatus = skipSalesHead ? 'SKIPPED' : 'PENDING';

      await pool.query(
        `UPDATE leave_applications 
         SET tl_status = 'APPROVED',
             tl_approved_by = ?,
             tl_approved_name = ?,
             tl_comments = ?,
             tl_action_at = ?,
             sales_head_status = ?,
             status = ?
         WHERE id = ?`,
        [callerId, callerName, comments || 'Verified by Team Lead', now, nextSalesHeadStatus, nextStage, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: skipSalesHead
          ? 'Stage 1 verified by Team Lead. Forwarded to Doc Head.'
          : 'Stage 1 verified by Team Lead. Forwarded to Sales Head.',
        stage: nextStage,
      });
    }

    // 2. STAGE 2: Sales Head Approval (Head Office only)
    if (leave.status === 'PENDING_SALES_HEAD') {
      if (!isSalesHead && !isMD) {
        return res.status(403).json({
          success: false,
          message: 'Only the Sales Head can review and approve at Stage 2.',
        });
      }

      await pool.query(
        `UPDATE leave_applications 
         SET sales_head_status = 'APPROVED',
             sales_head_approved_by = ?,
             sales_head_approved_name = ?,
             sales_head_comments = ?,
             sales_head_action_at = ?,
             doc_head_status = 'PENDING',
             status = 'PENDING_DOC_HEAD'
         WHERE id = ?`,
        [callerId, callerName, comments || 'Approved by Sales Head', now, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: 'Stage 2 approved by Sales Head. Forwarded to Doc Head (Stage 3).',
        stage: 'PENDING_DOC_HEAD',
      });
    }

    // 3. STAGE 3: Doc Head Approval (Head Office only)
    if (leave.status === 'PENDING_DOC_HEAD') {
      if (!isDocHead && !isMD) {
        return res.status(403).json({
          success: false,
          message: 'Only the Documentation Head (Doc Head) can review and approve at Stage 3.',
        });
      }

      await pool.query(
        `UPDATE leave_applications 
         SET doc_head_status = 'APPROVED',
             doc_head_approved_by = ?,
             doc_head_approved_name = ?,
             doc_head_comments = ?,
             doc_head_action_at = ?,
             gm_status = 'PENDING',
             status = 'PENDING_GM'
         WHERE id = ?`,
        [callerId, callerName, comments || 'Approved by Doc Head', now, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: 'Stage 3 approved by Doc Head. Forwarded to General Manager (Stage 4).',
        stage: 'PENDING_GM',
      });
    }

    // 4. STAGE 4: General Manager (GM) Approval
    if (leave.status === 'PENDING_GM') {
      if (!isGM && !isMD) {
        return res.status(403).json({
          success: false,
          message: 'Only the General Manager can approve at Stage 4 (GM).',
        });
      }

      await pool.query(
        `UPDATE leave_applications 
         SET gm_status = 'APPROVED',
             gm_approved_by = ?,
             gm_approved_name = ?,
             gm_comments = ?,
             gm_action_at = ?,
             hr_status = 'PENDING',
             status = 'PENDING_HR'
         WHERE id = ?`,
        [callerId, callerName, comments || 'Approved by General Manager', now, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: 'Leave approved by General Manager. Forwarded to HR for final sign-off.',
        stage: 'PENDING_HR',
      });
    }

    // 5. STAGE 5: Final HR Approval (All preceding stages have approved)
    if (leave.status === 'PENDING_HR') {
      if (!isHR && !isMD) {
        return res.status(403).json({
          success: false,
          message: 'Only HR or Managing Director can give final leave approval.',
        });
      }

      await pool.query(
        `UPDATE leave_applications 
         SET hr_status = 'APPROVED',
             hr_approved_by = ?,
             hr_approved_name = ?,
             hr_comments = ?,
             hr_action_at = ?,
             status = 'APPROVED'
         WHERE id = ?`,
        [callerId, callerName, comments || 'Officially approved by HR', now, leaveId]
      );
      return res.status(200).json({
        success: true,
        message: 'Leave officially approved by HR Department.',
        stage: 'APPROVED',
      });
    }

    return res.status(400).json({
      success: false,
      message: `Cannot approve out of sequence. Leave is currently at ${leave.status}. Preceding stages must approve first.`,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 7. PATCH /leaves/:id/reject
 * Rejects leave application at the current active stage
 */
async function rejectLeave(req, res, next) {
  try {
    const leaveId = req.params.id;
    const callerId = req.staff?.id;
    const comments = (req.body.comments || '').trim();

    if (!comments) {
      return res.status(400).json({ success: false, message: 'Rejection reason/comments are required.' });
    }

    const [callerProfile] = await pool.query(
      `SELECT id, full_name, team_id, managed_teams, role, designation, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};
    const callerName = callerStaff.full_name || req.staff?.fullName || req.staff?.name || 'Management';
    const roleUpper = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const desigLower = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const livePerms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD', 'CFO'].includes(roleUpper) || livePerms.includes('*');
    const isHR = isMD || roleUpper === 'HR' || livePerms.includes('leaves_manage');
    const isGM = roleUpper === 'GENERAL_MANAGER' || roleUpper === 'GM' || desigLower.includes('general manager') || desigLower.includes('gm') || livePerms.includes('leaves_gm');
    const isDocHead = ['DOC_HEAD', 'DOCUMENTATION_HEAD', 'DOC_MANAGER', 'DOCUMENTATION_MANAGER'].includes(roleUpper) ||
                      desigLower.includes('doc head') ||
                      desigLower.includes('documentation head') ||
                      desigLower.includes('doc manager') ||
                      desigLower.includes('documentation manager') ||
                      livePerms.includes('leaves_doc_head');
    const isSalesHead = ['SALES_HEAD', 'SALES_MANAGER', 'HEAD_MANAGER', 'MANAGER'].includes(roleUpper) ||
                        desigLower.includes('sales head') ||
                        desigLower.includes('sales manager') ||
                        livePerms.includes('leaves_sales_head');

    const [leadTeamRows] = await pool.query(`SELECT id FROM teams WHERE lead_id = ?`, [callerId]);
    const leadTeamIds = new Set();
    leadTeamRows.forEach((t) => leadTeamIds.add(Number(t.id)));
    if (callerStaff.managed_teams) {
      try {
        const mt = typeof callerStaff.managed_teams === 'string' ? JSON.parse(callerStaff.managed_teams) : callerStaff.managed_teams;
        if (Array.isArray(mt)) mt.forEach((tid) => leadTeamIds.add(Number(tid)));
      } catch (_) {}
    }
    const isLead = leadTeamIds.size > 0 || ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || livePerms.includes('leaves_lead') || livePerms.includes('reports_own_team');

    const [rows] = await pool.query(
      `SELECT la.*, s.team_id as emp_team_id
       FROM leave_applications la
       LEFT JOIN staff_users s ON la.employee_id = s.id
       WHERE la.id = ?`,
      [leaveId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave application not found' });
    }

    const leave = rows[0];
    if (leave.status === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Cannot reject a leave that is already approved.' });
    }
    if (leave.status === 'REJECTED') {
      return res.status(400).json({ success: false, message: 'Leave is already rejected.' });
    }

    const now = new Date();
    let stageCol = 'hr';
    if (leave.status === 'PENDING_TL') {
      const isAssignedTL = leave.tl_id && String(leave.tl_id) === String(callerId);
      const isTeamManager = leave.emp_team_id && leadTeamIds.has(Number(leave.emp_team_id));
      if (!isAssignedTL && !isTeamManager && !isLead && !isMD) {
        return res.status(403).json({ success: false, message: 'You do not have authority to reject this leave at the TL stage.' });
      }
      stageCol = 'tl';
    } else if (leave.status === 'PENDING_SALES_HEAD') {
      if (!isSalesHead && !isMD) {
        return res.status(403).json({ success: false, message: 'Only Sales Head can reject at this stage.' });
      }
      stageCol = 'sales_head';
    } else if (leave.status === 'PENDING_DOC_HEAD') {
      if (!isDocHead && !isMD) {
        return res.status(403).json({ success: false, message: 'Only Doc Head can reject at this stage.' });
      }
      stageCol = 'doc_head';
    } else if (leave.status === 'PENDING_GM') {
      if (!isGM && !isMD) {
        return res.status(403).json({ success: false, message: 'Only General Manager can reject at this stage.' });
      }
      stageCol = 'gm';
    } else if (leave.status === 'PENDING_HR' || leave.leave_for === 'PERMISSION') {
      if (!isHR && !isMD) {
        return res.status(403).json({ success: false, message: 'Only HR or MD can reject at this stage.' });
      }
      stageCol = 'hr';
    } else {
      if (!isMD && !isHR) {
        return res.status(403).json({ success: false, message: 'Unauthorized to reject.' });
      }
    }

    await pool.query(
      `UPDATE leave_applications 
       SET ${stageCol}_status = 'REJECTED',
           ${stageCol}_approved_by = ?,
           ${stageCol}_approved_name = ?,
           ${stageCol}_comments = ?,
           ${stageCol}_action_at = ?,
           status = 'REJECTED'
       WHERE id = ?`,
      [callerId, callerName, comments, now, leaveId]
    );

    return res.status(200).json({
      success: true,
      message: 'Leave application rejected.',
      stage: 'REJECTED',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 8. PATCH /leaves/:id/cancel
 * Allows applicant to cancel their own pending leave request
 */
async function cancelLeave(req, res, next) {
  try {
    const leaveId = req.params.id;
    const callerId = req.staff?.id;

    const [rows] = await pool.query('SELECT * FROM leave_applications WHERE id = ?', [leaveId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave application not found' });
    }

    const leave = rows[0];
    if (String(leave.employee_id) !== String(callerId)) {
      return res.status(403).json({ success: false, message: 'You can only cancel your own leave requests.' });
    }

    if (leave.status === 'APPROVED') {
      return res.status(400).json({ success: false, message: 'Cannot cancel an already approved leave. Please contact HR.' });
    }

    await pool.query(
      "UPDATE leave_applications SET status = 'CANCELLED' WHERE id = ?",
      [leaveId]
    );

    return res.status(200).json({
      success: true,
      message: 'Leave request cancelled successfully.',
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 9. GET /leaves/monthly-summary
 * Returns monthly leave & permission quota usage for every employee in caller's scope
 * - 4 paid leaves per month limit
 * - 2 permissions per month limit (max 2h each)
 * - Computes paid leaves taken, balance, permissions taken, balance, unpaid/excess, gatepasses
 */
async function getMonthlyLeaveSummary(req, res, next) {
  try {
    const callerId = req.staff?.id;
    const perms = parsePermissions(req.staff?.permissions);
    const roleUpper = (req.staff?.role || '').toUpperCase();

    const [callerProfile] = await pool.query(
      `SELECT id, team_id, managed_teams, role, designation, department, branch_location, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};

    const [leadTeamRows] = await pool.query(
      `SELECT id FROM teams WHERE lead_id = ?`,
      [callerId]
    );

    const leadTeamIds = new Set();
    leadTeamRows.forEach((t) => leadTeamIds.add(Number(t.id)));
    if (callerStaff.managed_teams) {
      try {
        const mt = typeof callerStaff.managed_teams === 'string'
          ? JSON.parse(callerStaff.managed_teams)
          : callerStaff.managed_teams;
        if (Array.isArray(mt)) {
          mt.forEach((tid) => leadTeamIds.add(Number(tid)));
        }
      } catch (_) {}
    }

    // Check for active delegations (TL/GM/HR on approved leave designated caller as acting rep)
    const activeDelegations = await getActiveDelegations(callerId);
    let actingHR = false;
    let actingGM = false;
    let actingLead = false;
    const delegatedLeadIds = [];

    activeDelegations.forEach((d) => {
      delegatedLeadIds.push(d.delegatorId);
      const dRole = (d.delegatorRole || '').toUpperCase();
      const dDesig = (d.delegatorDesignation || '').toLowerCase();
      const dPerms = d.delegatorPermissions || [];

      if (['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(dRole) || dPerms.includes('*') || dPerms.includes('leaves_manage')) {
        actingHR = true;
      }
      if (actingHR || dRole === 'GENERAL_MANAGER' || dDesig.includes('general manager') || dDesig.includes('gm') || dPerms.includes('leaves_gm')) {
        actingGM = true;
      }
      if (['LEAD', 'TEAM_LEAD'].includes(dRole) || dPerms.includes('reports_own_team') || dPerms.includes('leaves_lead') || (d.delegatorManagedTeams && d.delegatorManagedTeams.length > 0)) {
        actingLead = true;
      }
      if (Array.isArray(d.delegatorManagedTeams)) {
        d.delegatorManagedTeams.forEach((tid) => leadTeamIds.add(Number(tid)));
      }
      if (d.delegatorTeamId) {
        leadTeamIds.add(Number(d.delegatorTeamId));
      }
    });

    const teamIdList = [...leadTeamIds].filter(Boolean);

    const liveRole = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const liveDesig = (callerStaff.designation || req.staff?.designation || '').toLowerCase();

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) || perms.includes('*');
    const isHR = isMD || roleUpper === 'HR' || perms.includes('leaves_manage') || actingHR;
    const isGM = isHR || roleUpper === 'GENERAL_MANAGER' || perms.includes('leaves_gm') || actingGM;
    const isDocHead = ['DOC_HEAD', 'DOCUMENTATION_HEAD', 'DOC_MANAGER', 'DOCUMENTATION_MANAGER'].includes(liveRole) ||
                      liveDesig.includes('doc head') ||
                      liveDesig.includes('documentation head') ||
                      liveDesig.includes('doc manager') ||
                      liveDesig.includes('documentation manager') ||
                      perms.includes('leaves_doc_head');
    const isSalesHead = ['SALES_HEAD', 'SALES_MANAGER', 'HEAD_MANAGER', 'MANAGER'].includes(liveRole) ||
                        liveDesig.includes('sales head') ||
                        liveDesig.includes('sales manager') ||
                        perms.includes('leaves_sales_head');
    const isLead = !isGM && !isDocHead && !isSalesHead && (
      leadTeamIds.size > 0 ||
      ['LEAD', 'TEAM_LEAD'].includes(roleUpper) ||
      perms.includes('reports_own_team') ||
      perms.includes('leaves_lead') ||
      actingLead
    );

    const targetMonth = req.query.month || getCurrentMonthString();
    const department = req.query.department;
    const branch = req.query.branch;
    const teamId = req.query.teamId;
    const employeeId = req.query.employeeId;
    const q = req.query.q;

    let staffWhere = ["s.is_active = 1 AND s.role NOT IN ('ADMIN', 'SUPER_ADMIN')"];
    let staffParams = [];

    if (isHR || isMD) {
      // HR/MD sees all active staff
    } else if (isGM || isSalesHead || isDocHead) {
      // GM / Sales Head / Doc Head sees company staff
    } else if (isLead) {
      const matchStaffIds = [callerId, ...delegatedLeadIds];
      const matchPlaceholders = matchStaffIds.map(() => '?').join(',');
      if (teamIdList.length > 0) {
        staffWhere.push(`(s.id IN (${matchPlaceholders}) OR s.team_id IN (${teamIdList.join(',')}))`);
        staffParams.push(...matchStaffIds);
      } else {
        staffWhere.push(`s.id IN (${matchPlaceholders})`);
        staffParams.push(...matchStaffIds);
      }
    } else {
      staffWhere.push('s.id = ?');
      staffParams.push(callerId);
    }

    if (department && department !== 'ALL') {
      staffWhere.push('s.department = ?');
      staffParams.push(department);
    }
    if (branch && branch !== 'ALL') {
      staffWhere.push('s.branch_location = ?');
      staffParams.push(branch);
    }
    if (teamId && teamId !== 'ALL') {
      staffWhere.push('s.team_id = ?');
      staffParams.push(teamId);
    }
    if (employeeId && employeeId !== 'ALL') {
      staffWhere.push('s.id = ?');
      staffParams.push(employeeId);
    }
    if (q && q.trim()) {
      staffWhere.push('(s.full_name LIKE ? OR s.employee_id LIKE ? OR s.department LIKE ? OR s.designation LIKE ?)');
      staffParams.push(`%${q.trim()}%`, `%${q.trim()}%`, `%${q.trim()}%`, `%${q.trim()}%`);
    }

    const staffWhereSql = staffWhere.length > 0 ? `WHERE ${staffWhere.join(' AND ')}` : '';
    const [staffList] = await pool.query(
      `SELECT s.id, s.employee_id as employeeCode, s.full_name as name, s.department, s.designation, s.role,
              s.branch_location as branch, s.working_hours as shift
       FROM staff_users s
       ${staffWhereSql}
       ORDER BY s.full_name ASC`,
      staffParams
    );

    if (staffList.length === 0) {
      return res.status(200).json({
        success: true,
        month: targetMonth,
        data: [],
        summary: { totalStaff: 0, totalPaidTaken: 0, totalPermTaken: 0, totalGatePasses: 0 },
      });
    }

    const staffIds = staffList.map((s) => s.id);

    // Query leaves for targetMonth (only finally approved leaves & permissions count as taken)
    const [leaveRows] = await pool.query(
      `SELECT 
         employee_id,
         leave_for,
         number_of_days,
         permission_hours,
         status
       FROM leave_applications
       WHERE employee_id IN (?)
         AND DATE_FORMAT(period_from, '%Y-%m') = ?
         AND status = 'APPROVED'`,
      [staffIds, targetMonth]
    );

    // Query gate passes for targetMonth
    const [gpRows] = await pool.query(
      `SELECT
         employee_id,
         purpose,
         approval_status
       FROM gate_passes
       WHERE employee_id IN (?)
         AND DATE_FORMAT(date, '%Y-%m') = ?
         AND approval_status NOT IN ('REJECTED', 'CANCELLED')`,
      [staffIds, targetMonth]
    );

    const leaveMap = {};
    leaveRows.forEach((r) => {
      const eid = r.employee_id;
      if (!leaveMap[eid]) {
        leaveMap[eid] = {
          paidLeavesTaken: 0,
          permissionsTaken: 0,
          permissionHoursTotal: 0,
          unpaidLeavesTaken: 0,
          leaveRecordsCount: 0,
        };
      }
      leaveMap[eid].leaveRecordsCount += 1;
      if (r.leave_for === 'PERMISSION') {
        leaveMap[eid].permissionsTaken += 1;
        leaveMap[eid].permissionHoursTotal += Number(r.permission_hours || 0);
      } else if (['UNPAID', 'UNPAID_LEAVE', 'LOP'].includes(String(r.leave_for).toUpperCase())) {
        leaveMap[eid].unpaidLeavesTaken += Number(r.number_of_days || 0);
      } else {
        leaveMap[eid].paidLeavesTaken += Number(r.number_of_days || 0);
      }
    });

    const gpMap = {};
    gpRows.forEach((r) => {
      const eid = r.employee_id;
      if (!gpMap[eid]) {
        gpMap[eid] = {
          gatePassesCount: 0,
          officialWorkCount: 0,
          personalWorkCount: 0,
          emergencyCount: 0,
        };
      }
      gpMap[eid].gatePassesCount += 1;
      if (r.purpose === 'OFFICIAL_WORK') gpMap[eid].officialWorkCount += 1;
      else if (r.purpose === 'PERSONAL_WORK') gpMap[eid].personalWorkCount += 1;
      else if (r.purpose === 'EMERGENCY') gpMap[eid].emergencyCount += 1;
    });

    let sumPaidTaken = 0;
    let sumPermTaken = 0;
    let sumGatePasses = 0;

    const data = staffList.map((s) => {
      const lm = leaveMap[s.id] || { paidLeavesTaken: 0, permissionsTaken: 0, permissionHoursTotal: 0, unpaidLeavesTaken: 0, leaveRecordsCount: 0 };
      const gm = gpMap[s.id] || { gatePassesCount: 0, officialWorkCount: 0, personalWorkCount: 0, emergencyCount: 0 };

      const paidTaken = Number(lm.paidLeavesTaken.toFixed(1));
      const paidRemaining = Number(Math.max(0, MAX_PAID_LEAVES_PER_MONTH - paidTaken).toFixed(1));
      const permTaken = lm.permissionsTaken;
      const permRemaining = Math.max(0, MAX_PERMISSIONS_PER_MONTH - permTaken);
      const unpaid = Number((lm.unpaidLeavesTaken + Math.max(0, paidTaken - MAX_PAID_LEAVES_PER_MONTH)).toFixed(1));

      sumPaidTaken += paidTaken;
      sumPermTaken += permTaken;
      sumGatePasses += gm.gatePassesCount;

      const rawName = s.name;
      const finalName = (rawName && rawName !== 'Staff' && rawName !== 'Staff Member') ? rawName : (s.employeeCode || `Employee ${s.id}`);

      return {
        id: s.id,
        employeeId: s.id,
        employeeCode: s.employeeCode || `EMP${s.id}`,
        name: finalName,
        employeeName: finalName,
        full_name: finalName,
        department: s.department || 'General',
        designation: s.designation || 'Staff',
        branch: s.branch || 'Main Branch',
        shift: s.shift || '09:00 AM - 06:00 PM',
        workingHours: s.shift || '09:00 AM - 06:00 PM',
        paidLeavesLimit: MAX_PAID_LEAVES_PER_MONTH,
        paidLeavesTaken: paidTaken,
        paidLeavesRemaining: paidRemaining,
        permissionsLimit: MAX_PERMISSIONS_PER_MONTH,
        permissionsTaken: permTaken,
        permissionsRemaining: permRemaining,
        permissionHoursTotal: Number(lm.permissionHoursTotal.toFixed(1)),
        unpaidLeavesTaken: unpaid,
        gatePassesCount: gm.gatePassesCount,
        officialWorkCount: gm.officialWorkCount,
        personalWorkCount: gm.personalWorkCount,
        emergencyCount: gm.emergencyCount,
        leaveRecordsCount: lm.leaveRecordsCount,
        isOverLimit: paidTaken > MAX_PAID_LEAVES_PER_MONTH || permTaken > MAX_PERMISSIONS_PER_MONTH,
      };
    });

    return res.status(200).json({
      success: true,
      month: targetMonth,
      data,
      summary: {
        totalStaff: staffList.length,
        totalPaidTaken: Number(sumPaidTaken.toFixed(1)),
        totalPermTaken: sumPermTaken,
        totalGatePasses: sumGatePasses,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 10. GET /leaves/flow-hierarchy
 * Returns company-wide leave approver tiers (TL, Sales Head, GM, HR) and staff reporting hierarchy.
 * Allows MD, Admin, HR, GM, and Leads to view the complete approver flow and delegation roster.
 */
async function getFlowHierarchy(req, res, next) {
  try {
    const callerId = req.staff?.id;
    const [callerProfile] = await pool.query(
      `SELECT id, role, designation, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};
    const liveRole = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const liveDesig = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const livePerms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const isMD = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(liveRole) || livePerms.includes('*');
    const canMonitorFlow = isMD || livePerms.includes('leaves_flow') || livePerms.includes('leaves_flow_view') || livePerms.includes('leaves_monitor');

    if (!canMonitorFlow) {
      return res.status(403).json({
        success: false,
        message: 'Access restricted: Only Management with flow permission can view company flow hierarchy.',
      });
    }

    const today = new Date().toISOString().slice(0, 10);

    const [staffRows] = await pool.query(`
      SELECT 
        s.id,
        s.employee_id as employeeCode,
        s.full_name as name,
        s.phone_number as phone,
        s.email,
        s.role,
        s.designation,
        s.department,
        s.branch_location as branch,
        s.working_hours as shift,
        s.team_id as teamId,
        t.name as teamName,
        t.lead_id as leadId,
        lead_user.full_name as leadName,
        s.acting_delegate_id as actingDelegateId,
        s.acting_delegate_name as actingDelegateName,
        s.acting_delegate_until as actingDelegateUntil,
        s.permissions,
        (SELECT COUNT(*) FROM staff_users m WHERE m.team_id = s.team_id AND s.team_id IS NOT NULL) as teamMemberCount
      FROM staff_users s
      LEFT JOIN teams t ON s.team_id = t.id
      LEFT JOIN staff_users lead_user ON t.lead_id = lead_user.id
      WHERE s.is_active = 1
      ORDER BY s.full_name ASC
    `);

    const [teamRows] = await pool.query(`
      SELECT 
        t.id,
        t.name,
        t.lead_id as leadId,
        s.full_name as leadName,
        (SELECT COUNT(*) FROM staff_users m WHERE m.team_id = t.id) as memberCount
      FROM teams t
      LEFT JOIN staff_users s ON t.lead_id = s.id
      ORDER BY t.name ASC
    `);

    const tlApprovers = [];
    const salesHeadApprovers = [];
    const docHeadApprovers = [];
    const gmApprovers = [];
    const hrApprovers = [];

    const enrichedStaff = staffRows.map((s) => {
      const perms = parsePermissions(s.permissions);
      const roleUpper = (s.role || '').toUpperCase();
      const desigLower = (s.designation || '').toLowerCase();

      const isTL = ['LEAD', 'TEAM_LEAD'].includes(roleUpper) || perms.includes('leaves_lead') || perms.includes('reports_own_team');
      const isSalesHead = ['SALES_HEAD', 'SALES_MANAGER', 'HEAD_MANAGER', 'MANAGER'].includes(roleUpper) ||
                          desigLower.includes('sales head') ||
                          desigLower.includes('sales manager') ||
                          perms.includes('leaves_sales_head');
      const isDocHead = ['DOC_HEAD', 'DOCUMENTATION_HEAD', 'DOC_MANAGER', 'DOCUMENTATION_MANAGER'].includes(roleUpper) ||
                        desigLower.includes('doc head') ||
                        desigLower.includes('documentation head') ||
                        desigLower.includes('doc manager') ||
                        desigLower.includes('documentation manager') ||
                        perms.includes('leaves_doc_head');
      const isGM = ['GENERAL_MANAGER', 'GM'].includes(roleUpper) || desigLower.includes('general manager') || desigLower.includes('gm') || perms.includes('leaves_gm');
      const isHR = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR', 'CFO'].includes(roleUpper) || perms.includes('*') || perms.includes('leaves_manage');

      const rawStaffName = s.name;
      const cleanStaffName = (rawStaffName && rawStaffName !== 'Staff' && rawStaffName !== 'Staff Member') ? rawStaffName : (s.employeeCode || `Employee ${s.id}`);

      const staffObj = {
        id: s.id,
        employeeCode: s.employeeCode || `EMP${s.id}`,
        name: cleanStaffName,
        employeeName: cleanStaffName,
        phone: s.phone || '',
        email: s.email || '',
        role: s.role,
        designation: s.designation || 'Staff',
        department: s.department || 'General',
        branch: s.branch || 'Main Branch',
        shift: s.shift || '09:00 AM - 06:00 PM',
        teamId: s.teamId || null,
        teamName: s.teamName || 'Direct / Unassigned',
        leadId: s.leadId || null,
        leadName: s.leadName || '',
        permissions: perms,
        isTL,
        isSalesHead,
        isDocHead,
        isGM,
        isHR,
      };

      if (isTL) tlApprovers.push(staffObj);
      if (isSalesHead) salesHeadApprovers.push(staffObj);
      if (isDocHead) docHeadApprovers.push(staffObj);
      if (isGM) gmApprovers.push(staffObj);
      if (isHR) hrApprovers.push(staffObj);

      return staffObj;
    });

    return res.status(200).json({
      success: true,
      approvers: {
        tl: tlApprovers,
        salesHead: salesHeadApprovers,
        docHead: docHeadApprovers,
        gm: gmApprovers,
        hr: hrApprovers,
        counts: {
          tl: tlApprovers.length,
          salesHead: salesHeadApprovers.length,
          docHead: docHeadApprovers.length,
          gm: gmApprovers.length,
          hr: hrApprovers.length,
          totalStaff: enrichedStaff.length,
        },
      },
      staff: enrichedStaff,
      teams: teamRows,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 11. PATCH /employees/:id/flow-hierarchy
 * Fast inline re-assignment of an employee's Team/TL and Approver Tiers
 * MD, Admin, HR, GM, or Sales Head access.
 */
async function updateFlowHierarchy(req, res, next) {
  try {
    const callerId = req.staff?.id;
    const [callerProfile] = await pool.query(
      `SELECT id, role, designation, permissions FROM staff_users WHERE id = ?`,
      [callerId]
    );
    const callerStaff = callerProfile[0] || {};
    const roleUpper = (callerStaff.role || req.staff?.role || '').toUpperCase();
    const desigLower = (callerStaff.designation || req.staff?.designation || '').toLowerCase();
    const perms = parsePermissions(callerStaff.permissions || req.staff?.permissions);

    const canManage = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) ||
                      perms.includes('*') || perms.includes('leaves_flow') || perms.includes('leaves_flow_edit');

    if (!canManage) {
      return res.status(403).json({ success: false, message: 'Unauthorized. Only Management with flow permission can update approval flow hierarchy.' });
    }

    const employeeId = req.params.id;
    const [empRows] = await pool.query('SELECT * FROM staff_users WHERE id = ? LIMIT 1', [employeeId]);
    if (empRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    const {
      teamId,
      leadId,
      permissions,
      role,
      designation,
      leaveTeamType,
    } = req.body;

    await ensureLeaveTeamTypeColumn();
    const updates = [];
    const updateParams = [];

    if (leaveTeamType !== undefined && ['SALES', 'NON_SALES'].includes(String(leaveTeamType).toUpperCase())) {
      updates.push('leave_team_type = ?');
      updateParams.push(String(leaveTeamType).toUpperCase());
    }

    // 1. Team / TL Reassignment
    if (teamId !== undefined || leadId !== undefined) {
      let finalTeamId = null;
      if (teamId !== undefined && teamId !== 'UNASSIGNED' && teamId !== null && teamId !== '') {
        finalTeamId = Number(teamId);
      } else if (leadId) {
        const [tRows] = await pool.query('SELECT id FROM teams WHERE lead_id = ? LIMIT 1', [leadId]);
        if (tRows.length > 0) {
          finalTeamId = tRows[0].id;
        } else {
          const [leadUserRows] = await pool.query('SELECT full_name FROM staff_users WHERE id = ?', [leadId]);
          const leadName = leadUserRows[0]?.full_name || 'Team';
          const [ins] = await pool.query('INSERT INTO teams (name, lead_id) VALUES (?, ?)', [`${leadName}'s Team`, leadId]);
          finalTeamId = ins.insertId;
        }
      }
      updates.push('team_id = ?');
      updateParams.push(finalTeamId);
    }

    // 2. Clear any legacy acting representative
    updates.push('acting_delegate_id = NULL, acting_delegate_name = NULL, acting_delegate_until = NULL');

    // 3. Permissions (Approval Tiers)
    if (permissions !== undefined) {
      const permString = Array.isArray(permissions) ? JSON.stringify(permissions) : (typeof permissions === 'string' ? permissions : JSON.stringify([]));
      updates.push('permissions = ?');
      updateParams.push(permString);
    }

    // 4. Role / Designation
    if (role !== undefined && role !== '') {
      updates.push('role = ?');
      updateParams.push(role);
    }
    if (designation !== undefined && designation !== '') {
      updates.push('designation = ?');
      updateParams.push(designation);
    }

    if (updates.length > 0) {
      updateParams.push(employeeId);
      await pool.query(`UPDATE staff_users SET ${updates.join(', ')} WHERE id = ?`, updateParams);
    }

    // Fetch updated record
    const [updatedRows] = await pool.query(`
      SELECT 
        s.id, s.employee_id as employeeCode, s.full_name as name, s.phone_number as phone,
        s.email, s.role, s.designation, s.department, s.branch_location as branch,
        s.team_id as teamId, t.name as teamName, t.lead_id as leadId,
        lead_user.full_name as leadName,
        s.acting_delegate_id as actingDelegateId,
        s.acting_delegate_name as actingDelegateName,
        s.acting_delegate_until as actingDelegateUntil,
        s.permissions
      FROM staff_users s
      LEFT JOIN teams t ON s.team_id = t.id
      LEFT JOIN staff_users lead_user ON t.lead_id = lead_user.id
      WHERE s.id = ?
    `, [employeeId]);

    const updated = updatedRows[0] || {};
    return res.status(200).json({
      success: true,
      message: 'Hierarchy and flow assignment updated successfully.',
      data: {
        ...updated,
        permissions: parsePermissions(updated.permissions),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 12. POST /leaves/mark-absent (HR / MD only)
 * Marks an employee as absent on a specific date directly in the Daily Leave Roster
 * (for sudden / unplanned absences where the employee did not apply in advance).
 */
async function markAbsentByHR(req, res, next) {
  try {
    await ensureLeaveTeamTypeColumn();
    const callerId = req.staff?.id;
    if (!callerId) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = parsePermissions(req.staff?.permissions);
    const canMark = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('leaves_manage');

    if (!canMark) {
      return res.status(403).json({ success: false, message: 'Only HR or MD can mark an employee absent.' });
    }

    const {
      employeeId,
      date,
      dateMode = 'SINGLE',
      periodFrom,
      periodTo,
      dates,
      sessionType = 'FULL_DAY',
      leaveFor = 'UNPAID_LEAVE',
      permissionHours,
      permissionTime,
      reason,
    } = req.body || {};

    const ymdRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!employeeId) {
      return res.status(400).json({ success: false, message: 'employeeId is required.' });
    }

    const isPermission = String(leaveFor || '').toUpperCase() === 'PERMISSION';
    const mode = String(dateMode || 'SINGLE').toUpperCase();

    // Build list of date entries to insert:
    // - RANGE for Leave: 1 multi-day record (periodFrom..periodTo)
    // - RANGE for Permission: 1 record per day in range
    // - MULTIPLE: 1 record per selected date
    // - SINGLE: 1 record on date
    let entries = [];
    if (mode === 'MULTIPLE' || (mode !== 'SINGLE' && mode !== 'RANGE' && Array.isArray(dates) && dates.length > 0)) {
      const uniq = [...new Set((dates || []).map((d) => String(d || '').trim()).filter((d) => ymdRe.test(d)))].sort();
      if (uniq.length === 0) {
        return res.status(400).json({ success: false, message: 'Please pick at least one valid date.' });
      }
      entries = uniq.map((d) => ({ from: d, to: d, days: 1 }));
    } else if (mode === 'RANGE' || (!date && periodFrom && periodTo)) {
      const from = String(periodFrom || date || '').trim();
      const to = String(periodTo || from).trim();
      if (!ymdRe.test(from) || !ymdRe.test(to) || to < from) {
        return res.status(400).json({ success: false, message: 'Valid From and To dates are required.' });
      }
      const d1 = new Date(`${from}T00:00:00Z`);
      const d2 = new Date(`${to}T00:00:00Z`);
      const spanDays = Math.round((d2 - d1) / 86400000) + 1;
      if (spanDays > 60) {
        return res.status(400).json({ success: false, message: 'Date range cannot exceed 60 days.' });
      }
      if (isPermission) {
        for (let i = 0; i < spanDays; i++) {
          const cur = new Date(d1.getTime() + i * 86400000).toISOString().slice(0, 10);
          entries.push({ from: cur, to: cur, days: 1 });
        }
      } else {
        entries = [{ from, to, days: spanDays }];
      }
    } else {
      const single = String(date || '').trim();
      if (!ymdRe.test(single)) {
        return res.status(400).json({ success: false, message: 'Valid date (YYYY-MM-DD) is required.' });
      }
      entries = [{ from: single, to: single, days: 1 }];
    }

    const [staffRows] = await pool.query(
      `SELECT s.id, s.employee_id as employeeCode, s.full_name as name, s.role, s.designation, s.department,
              s.leave_team_type, s.team_id, t.lead_id
       FROM staff_users s
       LEFT JOIN teams t ON s.team_id = t.id
       WHERE s.id = ? LIMIT 1`,
      [employeeId]
    );
    if (staffRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }
    const staff = staffRows[0];

    // Check overlap
    for (const ent of entries) {
      const [existing] = await pool.query(
        isPermission
          ? `SELECT id FROM leave_applications
             WHERE employee_id = ? AND status = 'APPROVED' AND leave_for = 'PERMISSION'
               AND period_from <= ? AND period_to >= ?
             LIMIT 1`
          : `SELECT id FROM leave_applications
             WHERE employee_id = ? AND status = 'APPROVED' AND leave_for != 'PERMISSION'
               AND period_from <= ? AND period_to >= ?
             LIMIT 1`,
        [staff.id, ent.to, ent.from]
      );
      if (existing.length > 0) {
        return res.status(409).json({
          success: false,
          message: `${staff.name} already has an approved ${isPermission ? 'permission' : 'leave'} overlapping ${ent.from}${ent.to !== ent.from ? ` to ${ent.to}` : ''}.`,
        });
      }
    }

    const leaveTeamType = resolveLeaveTeamType({
      leave_team_type: staff.leave_team_type,
      role: staff.role,
      designation: staff.designation,
    });
    const validSession = isPermission
      ? 'FULL_DAY'
      : (['FULL_DAY', 'FIRST_HALF', 'SECOND_HALF'].includes(sessionType) ? sessionType : 'FULL_DAY');
    const validLeaveFor = isPermission
      ? 'PERMISSION'
      : (['UNPAID_LEAVE', 'CASUAL_LEAVE', 'SICK_LEAVE', 'EMERGENCY_LEAVE', 'PAID_LEAVE', 'COMPENSATION_LEAVE', 'COMPENSATION', 'OTHER'].includes(leaveFor)
        ? leaveFor
        : 'UNPAID_LEAVE');
    const permHrs = isPermission ? (Number(permissionHours) > 0 ? Number(permissionHours) : 2.0) : null;
    const permTimeStr = isPermission ? (String(permissionTime || '').trim() || null) : null;
    const finalReason = String(reason || '').trim() || (
      isPermission
        ? 'Unannounced Permission (Marked by HR)'
        : 'Sudden / Unplanned Absence (Marked by HR)'
    );

    const createdIds = [];
    for (const ent of entries) {
      const numDays = isPermission ? 0.0 : (validSession === 'FULL_DAY' ? ent.days : ent.days * 0.5);
      const leaveMonth = getCurrentMonthString(ent.from);
      const usage = await computeMonthlyLeaveUsage(staff.id, leaveMonth);

      const [result] = await pool.query(
        `INSERT INTO leave_applications (
          employee_id, employee_code, employee_name, designation, department, leave_team_type,
          application_date, leave_for, period_from, period_to, session_type,
          permission_hours, permission_time, number_of_days,
          already_took_leave_count, already_took_permission_count,
          reason, handover_person_id, handover_person_name, handover_work_details,
          employee_signature, tl_id, tl_status, sales_head_status, doc_head_status, gm_status, hr_status,
          hr_approved_by, hr_action_at, hr_comments, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, 'SKIPPED', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'APPROVED', ?, NOW(), ?, 'APPROVED')`,
        [
          staff.id,
          staff.employeeCode,
          staff.name,
          staff.designation || 'Staff',
          staff.department || 'General',
          leaveTeamType,
          ent.from,
          validLeaveFor,
          ent.from,
          ent.to,
          validSession,
          permHrs,
          permTimeStr,
          numDays,
          usage.paidLeavesTaken,
          usage.permissionsTaken,
          finalReason,
          req.staff?.fullName || req.staff?.name || 'HR',
          staff.lead_id ? Number(staff.lead_id) : null,
          callerId,
          isPermission ? 'Unannounced permission marked by HR' : 'Marked absent by HR in Daily Leave Roster',
        ]
      );
      createdIds.push(result.insertId);
    }

    const [createdRows] = await pool.query('SELECT * FROM leave_applications WHERE id = ?', [createdIds[0]]);
    return res.status(201).json({
      success: true,
      message: isPermission
        ? `${staff.name} permission marked (${entries.length} day${entries.length > 1 ? 's' : ''}).`
        : `${staff.name} marked absent (${entries.length === 1 && entries[0].from === entries[0].to ? entries[0].from : `${entries.length} entry/range`}).`,
      data: createdRows[0] ? formatLeaveRow(createdRows[0]) : { id: createdIds[0] },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 13. DELETE /leaves/:id (HR / MD only)
 * Removes a wrongly marked absent / leave / permission record.
 */
async function deleteLeave(req, res, next) {
  try {
    const leaveId = req.params.id;
    const roleUpper = (req.staff?.role || '').toUpperCase();
    const perms = parsePermissions(req.staff?.permissions);
    const canDelete = ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('leaves_manage');

    if (!canDelete) {
      return res.status(403).json({ success: false, message: 'Only HR or MD can delete leave/absent records.' });
    }

    const [rows] = await pool.query('SELECT id, employee_name FROM leave_applications WHERE id = ? LIMIT 1', [leaveId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Leave / absent record not found.' });
    }

    await pool.query('DELETE FROM leave_applications WHERE id = ?', [leaveId]);
    return res.status(200).json({
      success: true,
      message: `Deleted record for ${rows[0].employee_name || 'employee'}.`,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getLeaveQuota,
  getMonthlyLeaveSummary,
  getFlowHierarchy,
  updateFlowHierarchy,
  applyLeave,
  getMyLeaves,
  getLeaves,
  getLeaveById,
  approveLeave,
  rejectLeave,
  cancelLeave,
  markAbsentByHR,
  deleteLeave,
};
