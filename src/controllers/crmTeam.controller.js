const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { sendStaffWelcomeEmail } = require('../services/email.service');

/**
 * Helper to generate sequential, permanently unique Staff ID (e.g. LP-EMP-105)
 * NEVER reuses IDs even if a previous employee was deleted by Admin.
 */
async function generateNextStaffId() {
  // 1. Scan current max employee_id in database
  const [rows] = await pool.query(
    "SELECT employee_id FROM staff_users WHERE employee_id LIKE 'LP-EMP-%'"
  );
  let highestAssigned = 100;
  for (const r of rows) {
    const num = parseInt(String(r.employee_id).replace(/^LP-EMP-/i, ''), 10);
    if (!isNaN(num) && num > highestAssigned) {
      highestAssigned = num;
    }
  }

  // 2. Scan persistent sequence counter (ensures deleted staff IDs are NEVER recycled)
  try {
    const [cfg] = await pool.query(
      "SELECT list_values FROM config_options WHERE list_name = 'highest_staff_id_seq' LIMIT 1"
    );
    if (cfg.length > 0 && cfg[0].list_values) {
      const parsed = typeof cfg[0].list_values === 'number'
        ? cfg[0].list_values
        : parseInt(JSON.parse(cfg[0].list_values || '0'), 10);
      if (!isNaN(parsed) && parsed > highestAssigned) {
        highestAssigned = parsed;
      }
    }
  } catch (_) {}

  const nextStaffNumber = highestAssigned + 1;

  // 3. Persist monotonic counter so this ID is permanently reserved
  try {
    await pool.query(
      `INSERT INTO config_options (list_name, list_values) 
       VALUES ('highest_staff_id_seq', ?) 
       ON DUPLICATE KEY UPDATE list_values = VALUES(list_values)`,
      [JSON.stringify(nextStaffNumber)]
    );
  } catch (_) {}

  return `LP-EMP-${nextStaffNumber}`;
}

/**
 * 12. GET /team-leads (MD only)
 * List all leads with their team, employee count, and hasAccount.
 * Also includes password so Admin can view it.
 */
async function getTeamLeads(req, res, next) {
  try {
    const isMD = req.staff && ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR', 'GENERAL_MANAGER', 'OVERALL_MANAGER'].includes((req.staff.role || '').toUpperCase());

    const [rows] = await pool.query(`
      SELECT 
        s.id,
        s.employee_id,
        s.full_name as name,
        s.phone_number as phone,
        s.email,
        s.branch_location as branch,
        s.department,
        s.designation,
        'lead' as role,
        COALESCE(t.id, s.team_id) as teamId,
        COALESCE(t.name, CONCAT(s.full_name, '''s Team')) as teamName,
        s.plain_password,
        (s.password_hash IS NOT NULL AND s.password_hash != '') as hasAccount,
        s.acting_delegate_id as actingDelegateId,
        s.acting_delegate_name as actingDelegateName,
        s.acting_delegate_until as actingDelegateUntil,
        (SELECT COUNT(*) FROM staff_users m WHERE m.team_id = COALESCE(t.id, s.team_id) AND m.id != s.id AND m.is_active = 1) as employeeCount
      FROM staff_users s
      LEFT JOIN teams t ON t.id = (
        SELECT t2.id FROM teams t2 
        WHERE t2.lead_id = s.id OR (s.team_id IS NOT NULL AND t2.id = s.team_id) 
        ORDER BY (t2.lead_id = s.id) DESC 
        LIMIT 1
      )
      WHERE s.is_active = 1
        AND (
          s.role IN ('TEAM_LEAD', 'LEAD')
          OR s.designation LIKE '%Team Lead%'
          OR EXISTS (SELECT 1 FROM teams t3 WHERE t3.lead_id = s.id)
        )
      ORDER BY s.full_name ASC
    `);

    const data = rows.map(r => ({
      id: String(r.id),
      employeeId: r.employee_id,
      name: r.name,
      phone: r.phone,
      email: r.email,
      role: 'lead',
      department: r.department || 'Sales & Marketing',
      designation: r.designation || 'Team Lead',
      branch: r.branch || 'Karaikudi – Head Office',
      teamId: r.teamId ? String(r.teamId) : '',
      teamName: r.teamName || '',
      employeeCount: Number(r.employeeCount) || 0,
      hasAccount: Boolean(r.hasAccount),
      actingDelegateId: r.actingDelegateId ? Number(r.actingDelegateId) : null,
      actingDelegateName: r.actingDelegateName || null,
      actingDelegateUntil: r.actingDelegateUntil || null,
      ...(isMD ? { password: r.plain_password || 'Lena@1234' } : {}),
    }));

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 13. POST /team-leads (MD only)
 * Add a lead, create their team, set temporary password 'Lena@1234', and email credentials.
 * Body: { name, phone, teamName, email, branch }
 */
async function createTeamLead(req, res, next) {
  try {
    const { name, phone, teamName, email, branch } = req.body;

    // 1. Validate required fields
    if (!name || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Name is required.',
        errors: { name: 'Name is required' },
      });
    }

    if (!phone || !phone.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Phone number is required.',
        errors: { phone: 'Phone is required' },
      });
    }

    if (!teamName || !teamName.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Team name is required.',
        errors: { teamName: 'Team name is required' },
      });
    }

    const cleanName = name.trim();
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    const cleanTeamName = teamName.trim();
    const cleanEmail = email ? email.trim() : `${cleanPhone}@lenapromoters.com`;
    const cleanBranch = branch ? branch.trim() : 'Karaikudi – Head Office';

    // Phone format check: 10 digits starting with 6-9
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      return res.status(400).json({
        success: false,
        message: 'Phone number must be a valid 10-digit Indian mobile starting with 6 to 9.',
        errors: { phone: 'Invalid mobile number' },
      });
    }

    // 2. Name uniqueness check (case-insensitive across staff)
    const [nameExists] = await pool.query(
      'SELECT id FROM staff_users WHERE LOWER(full_name) = LOWER(?) LIMIT 1',
      [cleanName]
    );
    if (nameExists.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Someone with this name already exists. Add a surname or initial.',
        errors: { name: 'Duplicate name' },
      });
    }

    // 3. Phone uniqueness check across all staff
    const [phoneExists] = await pool.query(
      'SELECT id FROM staff_users WHERE phone_number = ? LIMIT 1',
      [cleanPhone]
    );
    if (phoneExists.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Phone number is already registered across staff.',
        errors: { phone: 'Already registered' },
      });
    }

    // 4. Team name uniqueness check (case-insensitive)
    const [teamExists] = await pool.query(
      'SELECT id FROM teams WHERE LOWER(name) = LOWER(?) LIMIT 1',
      [cleanTeamName]
    );
    if (teamExists.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Team name already exists. Please choose a different team name.',
        errors: { teamName: 'Already exists' },
      });
    }

    // 5. Generate credentials (Common temporary password 'Lena@1234')
    const employeeId = await generateNextStaffId();
    const tempPassword = 'Lena@1234';
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    // 6. Create Staff User record
    const [staffResult] = await pool.query(
      `INSERT INTO staff_users 
       (employee_id, full_name, email, phone_number, password_hash, plain_password, branch_location, role, must_change_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'MANAGER', 1)`,
      [employeeId, cleanName, cleanEmail, cleanPhone, passwordHash, tempPassword, cleanBranch]
    );
    const newStaffId = staffResult.insertId;

    // 7. Create Team record
    const [teamResult] = await pool.query(
      'INSERT INTO teams (name, lead_id) VALUES (?, ?)',
      [cleanTeamName, newStaffId]
    );
    const newTeamId = teamResult.insertId;

    // 8. Link team_id to the Team Lead
    await pool.query('UPDATE staff_users SET team_id = ? WHERE id = ?', [newTeamId, newStaffId]);

    // 9. Dispatch welcome email with credentials
    await sendStaffWelcomeEmail(cleanEmail, cleanName, tempPassword, 'Team Lead', employeeId);

    return res.status(201).json({
      success: true,
      message: 'Team Lead and team created successfully. Welcome email dispatched.',
      data: {
        id: String(newStaffId),
        employeeId,
        name: cleanName,
        phone: cleanPhone,
        email: cleanEmail,
        role: 'lead',
        branch: cleanBranch,
        teamId: String(newTeamId),
        teamName: cleanTeamName,
        hasAccount: true,
        password: tempPassword,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 14. GET /team-leads/:id (MD or own lead)
 * One lead with team and members list.
 */
async function getTeamLeadById(req, res, next) {
  try {
    const leadId = req.params.id;
    const isMD = req.staff && ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes((req.staff.role || '').toUpperCase());
    const isSelf = req.staff && String(req.staff.id) === String(leadId);

    if (!isMD && !isSelf) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view your own team details.',
      });
    }

    const [leadRows] = await pool.query(`
      SELECT 
        s.id,
        s.employee_id,
        s.full_name as name,
        s.phone_number as phone,
        s.email,
        s.plain_password,
        'lead' as role,
        t.id as teamId,
        t.name as teamName,
        (s.password_hash IS NOT NULL AND s.password_hash != '') as hasAccount
      FROM staff_users s
      LEFT JOIN teams t ON t.lead_id = s.id
      WHERE s.id = ? AND s.is_active = 1 LIMIT 1
    `, [leadId]);

    if (leadRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Team lead not found.',
      });
    }

    const lead = leadRows[0];

    // Query members of this team
    let members = [];
    if (lead.teamId) {
      const [memberRows] = await pool.query(`
        SELECT 
          id,
          employee_id as employeeId,
          full_name as name,
          phone_number as phone,
          email,
          role,
          plain_password,
          (password_hash IS NOT NULL AND password_hash != '') as hasAccount
        FROM staff_users
        WHERE team_id = ? AND id != ? AND is_active = 1
        ORDER BY full_name ASC
      `, [lead.teamId, lead.id]);

      members = memberRows.map(m => ({
        id: String(m.id),
        employeeId: m.employeeId,
        name: m.name,
        phone: m.phone,
        email: m.email,
        role: 'employee',
        hasAccount: Boolean(m.hasAccount),
        ...(isMD ? { password: m.plain_password || 'Lena@1234' } : {}),
      }));
    }

    return res.status(200).json({
      success: true,
      data: {
        id: String(lead.id),
        employeeId: lead.employee_id,
        name: lead.name,
        phone: lead.phone,
        email: lead.email,
        role: 'lead',
        teamId: lead.teamId ? String(lead.teamId) : null,
        teamName: lead.teamName || null,
        hasAccount: Boolean(lead.hasAccount),
        ...(isMD ? { password: lead.plain_password || 'Lena@1234' } : {}),
        members,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 15. GET /teams (MD only)
 * List teams: id, name, leadId, leadName, memberCount
 */
async function getTeams(req, res, next) {
  try {
    const [rows] = await pool.query(`
      SELECT 
        t.id,
        t.name,
        t.lead_id as leadId,
        s.full_name as leadName,
        s.phone_number as leadPhone,
        s.email as leadEmail,
        (SELECT COUNT(*) FROM staff_users m WHERE m.team_id = t.id AND m.is_active = 1 AND m.id != COALESCE(t.lead_id, 0)) as memberCount
      FROM teams t
      LEFT JOIN staff_users s ON t.lead_id = s.id AND s.is_active = 1
      ORDER BY t.name ASC
    `);

    const data = rows.map(r => ({
      id: String(r.id),
      name: r.name,
      leadId: r.leadId ? String(r.leadId) : null,
      leadName: r.leadName || '',
      leadPhone: r.leadPhone || '',
      leadEmail: r.leadEmail || '',
      memberCount: Number(r.memberCount) || 0,
    }));

    return res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 16. POST /teams (MD only)
 * Create a standalone team with an optional Team Lead.
 */
async function createTeam(req, res, next) {
  try {
    const cleanName = (req.body.name || req.body.teamName || '').trim();
    const leadId = req.body.leadId ? Number(req.body.leadId) : null;

    if (!cleanName) {
      return res.status(400).json({ success: false, message: 'Team name is required.' });
    }

    const [dup] = await pool.query('SELECT id FROM teams WHERE LOWER(name) = LOWER(?) LIMIT 1', [cleanName]);
    if (dup.length > 0) {
      return res.status(409).json({ success: false, message: 'A team with this name already exists.' });
    }

    let leadRow = null;
    if (leadId) {
      const [leadRows] = await pool.query('SELECT id, full_name, phone_number, email FROM staff_users WHERE id = ? AND is_active = 1 LIMIT 1', [leadId]);
      if (leadRows.length === 0) {
        return res.status(404).json({ success: false, message: 'Selected Team Lead not found or inactive.' });
      }
      leadRow = leadRows[0];
    }

    const [result] = await pool.query('INSERT INTO teams (name, lead_id) VALUES (?, ?)', [cleanName, leadId]);
    const newTeamId = result.insertId;

    if (leadId) {
      await pool.query('UPDATE staff_users SET team_id = ? WHERE id = ?', [newTeamId, leadId]);
    }

    return res.status(201).json({
      success: true,
      message: `Team "${cleanName}" created successfully.`,
      data: {
        id: String(newTeamId),
        name: cleanName,
        leadId: leadId ? String(leadId) : null,
        leadName: leadRow?.full_name || '',
        leadPhone: leadRow?.phone_number || '',
        leadEmail: leadRow?.email || '',
        memberCount: 0,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 17. PUT / PATCH /teams/:id (MD only)
 * Rename team and/or change Team Lead.
 */
async function updateTeam(req, res, next) {
  const connection = await pool.getConnection();
  try {
    const teamId = req.params.id;
    const [teamRows] = await connection.query('SELECT * FROM teams WHERE id = ? LIMIT 1', [teamId]);
    if (teamRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Team not found.' });
    }
    const existing = teamRows[0];

    const newName = req.body.name !== undefined || req.body.teamName !== undefined
      ? (req.body.name || req.body.teamName || '').trim()
      : existing.name;

    if (!newName) {
      return res.status(400).json({ success: false, message: 'Team name cannot be empty.' });
    }

    if (newName.toLowerCase() !== (existing.name || '').toLowerCase()) {
      const [dup] = await connection.query('SELECT id FROM teams WHERE LOWER(name) = LOWER(?) AND id != ? LIMIT 1', [newName, teamId]);
      if (dup.length > 0) {
        return res.status(409).json({ success: false, message: 'Another team with this name already exists.' });
      }
    }

    let nextLeadId = existing.lead_id;
    const hasLeadField = Object.prototype.hasOwnProperty.call(req.body, 'leadId');
    if (hasLeadField) {
      nextLeadId = req.body.leadId ? Number(req.body.leadId) : null;
      if (nextLeadId) {
        const [leadRows] = await connection.query('SELECT id FROM staff_users WHERE id = ? AND is_active = 1 LIMIT 1', [nextLeadId]);
        if (leadRows.length === 0) {
          return res.status(404).json({ success: false, message: 'Selected Team Lead not found or inactive.' });
        }
      }
    }

    await connection.beginTransaction();
    await connection.query('UPDATE teams SET name = ?, lead_id = ? WHERE id = ?', [newName, nextLeadId, teamId]);

    if (hasLeadField && String(nextLeadId || '') !== String(existing.lead_id || '')) {
      // If old lead is no longer leading this team, clear their team_id if it pointed here
      if (existing.lead_id) {
        await connection.query('UPDATE staff_users SET team_id = NULL WHERE id = ? AND team_id = ?', [existing.lead_id, teamId]);
      }
      // Link new lead to this team
      if (nextLeadId) {
        await connection.query('UPDATE staff_users SET team_id = ? WHERE id = ?', [teamId, nextLeadId]);
      }
    }
    await connection.commit();

    const [updatedRows] = await connection.query(`
      SELECT
        t.id,
        t.name,
        t.lead_id as leadId,
        s.full_name as leadName,
        s.phone_number as leadPhone,
        s.email as leadEmail,
        (SELECT COUNT(*) FROM staff_users m WHERE m.team_id = t.id AND m.is_active = 1 AND m.id != COALESCE(t.lead_id, 0)) as memberCount
      FROM teams t
      LEFT JOIN staff_users s ON t.lead_id = s.id AND s.is_active = 1
      WHERE t.id = ?
      LIMIT 1
    `, [teamId]);

    const r = updatedRows[0];
    return res.status(200).json({
      success: true,
      message: `Team "${newName}" updated successfully.`,
      data: {
        id: String(r.id),
        name: r.name,
        leadId: r.leadId ? String(r.leadId) : null,
        leadName: r.leadName || '',
        leadPhone: r.leadPhone || '',
        leadEmail: r.leadEmail || '',
        memberCount: Number(r.memberCount) || 0,
      },
    });
  } catch (err) {
    try { await connection.rollback(); } catch (_) {}
    next(err);
  } finally {
    connection.release();
  }
}

/**
 * 18. DELETE /teams/:id (MD only)
 * Blocked if any active members are still assigned to this team.
 */
async function deleteTeam(req, res, next) {
  const connection = await pool.getConnection();
  try {
    const teamId = req.params.id;
    const [teamRows] = await connection.query('SELECT * FROM teams WHERE id = ? LIMIT 1', [teamId]);
    if (teamRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Team not found.' });
    }
    const team = teamRows[0];

    const [memRows] = await connection.query(
      'SELECT COUNT(*) as cnt FROM staff_users WHERE team_id = ? AND is_active = 1 AND id != COALESCE(?, 0)',
      [teamId, team.lead_id]
    );
    const memberCount = Number(memRows[0]?.cnt || 0);
    if (memberCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete team "${team.name}": ${memberCount} active member(s) are still in this team. Remove or reassign them first.`,
      });
    }

    await connection.beginTransaction();
    await connection.query('UPDATE staff_users SET team_id = NULL WHERE team_id = ?', [teamId]);
    await connection.query('DELETE FROM teams WHERE id = ?', [teamId]);
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: `Team "${team.name}" deleted successfully.`,
    });
  } catch (err) {
    try { await connection.rollback(); } catch (_) {}
    next(err);
  } finally {
    connection.release();
  }
}

module.exports = {
  getTeamLeads,
  createTeamLead,
  getTeamLeadById,
  getTeams,
  createTeam,
  updateTeam,
  deleteTeam,
  generateNextStaffId,
};
