const crypto = require('crypto');
const { pool } = require('../config/db');

let taskSchemaEnsured = false;

async function ensureTaskSchema() {
  if (taskSchemaEnsured) return;

  const [cols] = await pool.query(
    `SELECT COLUMN_NAME
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tasks'`
  );
  const existing = new Set(cols.map((c) => String(c.COLUMN_NAME).toLowerCase()));

  const additions = [
    ['source', "ALTER TABLE tasks ADD COLUMN source VARCHAR(20) NOT NULL DEFAULT 'system'"],
    ['assigned_by', 'ALTER TABLE tasks ADD COLUMN assigned_by INT NULL'],
    ['assigned_by_name', 'ALTER TABLE tasks ADD COLUMN assigned_by_name VARCHAR(150) NULL'],
    ['assigned_via', 'ALTER TABLE tasks ADD COLUMN assigned_via VARCHAR(20) NULL'],
    ['batch_id', 'ALTER TABLE tasks ADD COLUMN batch_id VARCHAR(40) NULL'],
    ['team_id', 'ALTER TABLE tasks ADD COLUMN team_id INT NULL'],
    ['team_name', 'ALTER TABLE tasks ADD COLUMN team_name VARCHAR(150) NULL'],
    ['completed_by', 'ALTER TABLE tasks ADD COLUMN completed_by INT NULL'],
  ];

  for (const [colName, ddl] of additions) {
    if (!existing.has(colName)) {
      await pool.query(ddl);
    }
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`task_status_history\` (
      \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
      \`task_id\` INT NOT NULL,
      \`old_status\` VARCHAR(30) NULL,
      \`new_status\` VARCHAR(30) NOT NULL,
      \`changed_by\` INT NULL,
      \`changed_at\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      KEY \`ix_tsh_task\` (\`task_id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  taskSchemaEnsured = true;
}

function parsePerms(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return raw.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

const normName = (s) => String(s || '').toLowerCase().replace(/[\s._-]+/g, '');

function isTaskAssigner(staff) {
  if (!staff) return false;
  const perms = parsePerms(staff.permissions);
  if (perms.includes('tasks_assign')) return true;
  const email = String(staff.email || '');
  const candidates = [
    staff.fullName,
    staff.full_name,
    staff.name,
    staff.username,
    email,
    email.split('@')[0],
  ].map(normName).filter(Boolean);
  return candidates.includes('vcreator');
}

function isManagementUser(staff) {
  if (!staff) return false;
  const roleUpper = String(staff.role || '').toUpperCase();
  const perms = parsePerms(staff.permissions);
  return ['ADMIN', 'SUPER_ADMIN', 'MD', 'HR'].includes(roleUpper) || perms.includes('*') || isTaskAssigner(staff);
}

function formatTask(r) {
  return {
    id: String(r.id),
    title: r.title,
    desc: r.desc || '',
    employeeId: r.employeeId != null ? String(r.employeeId) : '',
    employeeName: r.employeeName || '',
    leadId: r.leadId != null ? String(r.leadId) : '',
    leadName: r.leadName || '',
    priority: r.priority || 'Medium',
    status: r.status || 'Pending',
    due: r.due || '',
    createdAt: r.createdAt || '',
    completedAt: r.completedAt || '',
    source: r.source || 'system',
    assignedBy: r.assignedBy != null ? String(r.assignedBy) : '',
    assignedByName: r.assignedByName || '',
    assignedVia: r.assignedVia || '',
    batchId: r.batchId || '',
    teamId: r.teamId != null ? String(r.teamId) : '',
    teamName: r.teamName || '',
    completedBy: r.completedBy != null ? String(r.completedBy) : '',
  };
}

const TASK_SELECT_SQL = `
  SELECT
    tk.id,
    tk.title,
    tk.description as \`desc\`,
    tk.employee_id as employeeId,
    emp.full_name as employeeName,
    tk.lead_id as leadId,
    lead_user.full_name as leadName,
    tk.priority,
    tk.status,
    DATE_FORMAT(tk.due_date, '%Y-%m-%d') as due,
    DATE_FORMAT(tk.created_at, '%Y-%m-%d') as createdAt,
    DATE_FORMAT(tk.completed_at, '%Y-%m-%d') as completedAt,
    tk.source,
    tk.assigned_by as assignedBy,
    tk.assigned_by_name as assignedByName,
    tk.assigned_via as assignedVia,
    tk.batch_id as batchId,
    tk.team_id as teamId,
    tk.team_name as teamName,
    tk.completed_by as completedBy
  FROM tasks tk
  LEFT JOIN staff_users emp ON tk.employee_id = emp.id
  LEFT JOIN staff_users lead_user ON tk.lead_id = lead_user.id
`;

/**
 * 26. GET /tasks
 * Query: employeeId, leadId, source, assignedBy, status, priority, from/dueFrom, to/dueTo, page, limit (default 200).
 */
async function getTasks(req, res, next) {
  try {
    await ensureTaskSchema();

    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const isMgmt = isManagementUser(req.staff);
    const isLead = !isMgmt && ['LEAD', 'TEAM_LEAD'].includes(roleUpper);
    const callerId = req.staff?.id;

    const page = Math.max(1, parseInt(req.query.page || '1', 10));
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit || '200', 10)));
    const offset = (page - 1) * limit;

    const { employeeId, leadId, source, assignedBy, status, priority, from, to, dueFrom, dueTo } = req.query;
    const dateFrom = from || dueFrom;
    const dateTo = to || dueTo;

    const whereConditions = ['1=1'];
    const params = [];

    if (isMgmt) {
      if (employeeId) {
        whereConditions.push('tk.employee_id = ?');
        params.push(employeeId);
      }
      if (leadId) {
        whereConditions.push('tk.lead_id = ?');
        params.push(leadId);
      }
    } else if (isLead) {
      whereConditions.push('(tk.lead_id = ? OR tk.employee_id = ?)');
      params.push(callerId, callerId);
      if (employeeId) {
        whereConditions.push('tk.employee_id = ?');
        params.push(employeeId);
      }
    } else {
      // Employee always gets only their own tasks (employeeId query ignored)
      whereConditions.push('tk.employee_id = ?');
      params.push(callerId);
    }

    if (source && ['management', 'system'].includes(String(source).trim().toLowerCase())) {
      whereConditions.push('tk.source = ?');
      params.push(String(source).trim().toLowerCase());
    }

    if (assignedBy && String(assignedBy).trim()) {
      whereConditions.push('tk.assigned_by = ?');
      params.push(String(assignedBy).trim());
    }

    if (status && String(status).trim()) {
      whereConditions.push('tk.status = ?');
      params.push(String(status).trim());
    }

    if (priority && String(priority).trim()) {
      whereConditions.push('tk.priority = ?');
      params.push(String(priority).trim());
    }

    if (dateFrom) {
      whereConditions.push('tk.due_date >= ?');
      params.push(dateFrom);
    }

    if (dateTo) {
      whereConditions.push('tk.due_date <= ?');
      params.push(dateTo);
    }

    const whereClause = `WHERE ${whereConditions.join(' AND ')}`;

    const [countResult] = await pool.query(
      `SELECT COUNT(*) as total FROM tasks tk ${whereClause}`,
      params
    );
    const total = countResult[0].total;

    const [rows] = await pool.query(
      `${TASK_SELECT_SQL} ${whereClause} ORDER BY tk.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    return res.status(200).json({
      success: true,
      data: rows.map(formatTask),
      meta: { page, limit, total },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 27. POST /tasks
 * Server decides source: "management" for allowed management accounts (V_Creator), else "system".
 */
async function createTask(req, res, next) {
  try {
    await ensureTaskSchema();

    const callerId = req.staff?.id;
    const callerName = String(req.staff?.fullName || req.staff?.name || '').trim();
    const isMgmtAssigner = isTaskAssigner(req.staff);
    const isMgmt = isManagementUser(req.staff);
    const { title, desc, employeeId, priority = 'Medium', due, assignedVia } = req.body || {};

    if (!title || !String(title).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Task title is required.',
        errors: { title: 'Title is required' },
      });
    }

    if (!employeeId) {
      return res.status(400).json({
        success: false,
        message: 'Employee is required.',
        errors: { employeeId: 'Employee is required' },
      });
    }

    if (!due) {
      return res.status(400).json({
        success: false,
        message: 'Due date is required.',
        errors: { due: 'Due date is required' },
      });
    }

    const cleanPriority = ['Low', 'Medium', 'High'].includes(priority) ? priority : 'Medium';

    const [empRows] = await pool.query(
      `SELECT s.id, s.full_name, s.team_id, t.lead_id
       FROM staff_users s
       LEFT JOIN teams t ON s.team_id = t.id
       WHERE s.id = ? AND s.is_active = 1 LIMIT 1`,
      [employeeId]
    );

    if (empRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Employee not found.' });
    }

    const employee = empRows[0];
    if (!isMgmt && String(employee.lead_id) !== String(callerId) && String(employee.id) !== String(callerId)) {
      return res.status(403).json({
        success: false,
        message: 'You can only create tasks for yourself or your own team.',
      });
    }

    const source = isMgmtAssigner ? 'management' : 'system';
    const assignedByVal = source === 'management' ? callerId : null;
    const assignedByNameVal = source === 'management' ? (callerName || null) : null;
    const assignedViaVal = source === 'management' ? (assignedVia === 'team' ? 'team' : 'person') : null;
    const leadId = isMgmt ? (employee.lead_id || callerId) : (employee.lead_id || callerId);

    const [insertResult] = await pool.query(
      `INSERT INTO tasks
        (title, description, employee_id, lead_id, priority, status, due_date, source, assigned_by, assigned_by_name, assigned_via)
       VALUES (?, ?, ?, ?, ?, 'Pending', ?, ?, ?, ?, ?)`,
      [
        String(title).trim(),
        String(desc || '').trim(),
        employeeId,
        leadId,
        cleanPriority,
        due,
        source,
        assignedByVal,
        assignedByNameVal,
        assignedViaVal,
      ]
    );

    const [[created]] = await pool.query(
      `${TASK_SELECT_SQL} WHERE tk.id = ? LIMIT 1`,
      [insertResult.insertId]
    );

    return res.status(201).json({
      success: true,
      message: 'Task created successfully.',
      data: formatTask(created),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 27b. POST /tasks/bulk (Management accounts only)
 * Team-wise assignment: creates one task for every non-MD/non-admin active member of a team in a transaction.
 */
async function createBulkTasks(req, res, next) {
  try {
    await ensureTaskSchema();

    if (!isTaskAssigner(req.staff)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to assign team tasks.',
      });
    }

    const callerId = req.staff?.id;
    const callerName = String(req.staff?.fullName || req.staff?.name || '').trim() || null;
    const { title, desc, priority = 'Medium', due, teamId } = req.body || {};

    if (!title || !String(title).trim()) {
      return res.status(400).json({ success: false, message: 'Task title is required.' });
    }
    if (!teamId) {
      return res.status(400).json({ success: false, message: 'Team is required.' });
    }
    if (!due) {
      return res.status(400).json({ success: false, message: 'Due date is required.' });
    }

    const cleanPriority = ['Low', 'Medium', 'High'].includes(priority) ? priority : 'Medium';

    const [[teamRow]] = await pool.query(
      'SELECT id, name, lead_id FROM teams WHERE id = ? LIMIT 1',
      [teamId]
    );
    if (!teamRow) {
      return res.status(404).json({ success: false, message: 'Team not found.' });
    }

    const [members] = await pool.query(
      `SELECT id, full_name
       FROM staff_users
       WHERE team_id = ?
         AND is_active = 1
         AND UPPER(COALESCE(role, '')) NOT IN ('MD', 'ADMIN', 'SUPER_ADMIN')`,
      [teamId]
    );

    if (members.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'This team has no members yet',
      });
    }

    const batchId = `b_${crypto.randomBytes(2).toString('hex')}`;
    const conn = await pool.getConnection();
    const insertedIds = [];

    try {
      await conn.beginTransaction();
      for (const m of members) {
        const [ins] = await conn.query(
          `INSERT INTO tasks
            (title, description, employee_id, lead_id, priority, status, due_date,
             source, assigned_by, assigned_by_name, assigned_via, batch_id, team_id, team_name)
           VALUES (?, ?, ?, ?, ?, 'Pending', ?, 'management', ?, ?, 'team', ?, ?, ?)`,
          [
            String(title).trim(),
            String(desc || '').trim(),
            m.id,
            teamRow.lead_id || callerId,
            cleanPriority,
            due,
            callerId,
            callerName,
            batchId,
            teamRow.id,
            teamRow.name,
          ]
        );
        insertedIds.push(ins.insertId);
      }
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const [createdRows] = await pool.query(
      `${TASK_SELECT_SQL} WHERE tk.id IN (?) ORDER BY tk.id ASC`,
      [insertedIds]
    );

    return res.status(201).json({
      success: true,
      message: `Assigned task to ${createdRows.length} team members.`,
      data: {
        batchId,
        teamName: teamRow.name,
        count: createdRows.length,
        tasks: createdRows.map(formatTask),
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 28. PATCH /tasks/:id/status
 * Body: { status: "Pending" | "Ongoing" | "Completed" }
 * Writes task_status_history and sets/clears completedAt & completedBy.
 */
async function updateTaskStatus(req, res, next) {
  try {
    await ensureTaskSchema();

    const taskId = req.params.id;
    const { status } = req.body || {};
    const callerId = req.staff?.id;
    const isMgmt = isManagementUser(req.staff);

    if (!status || !['Pending', 'Ongoing', 'Completed'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Status must be one of: Pending, Ongoing, Completed.',
      });
    }

    const [taskRows] = await pool.query('SELECT * FROM tasks WHERE id = ? LIMIT 1', [taskId]);
    if (taskRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Task not found.' });
    }

    const task = taskRows[0];
    const isOwnerEmployee = String(task.employee_id) === String(callerId);
    const isOwnerLead = String(task.lead_id) === String(callerId);

    if (!isMgmt && !isOwnerEmployee && !isOwnerLead) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You do not have permission to update this task status.',
      });
    }

    const oldStatus = task.status || null;
    const completedAt = status === 'Completed' ? new Date() : null;
    const completedBy = status === 'Completed' ? callerId : null;

    await pool.query(
      'UPDATE tasks SET status = ?, completed_at = ?, completed_by = ? WHERE id = ?',
      [status, completedAt, completedBy, taskId]
    );

    if (oldStatus !== status) {
      await pool.query(
        'INSERT INTO task_status_history (task_id, old_status, new_status, changed_by) VALUES (?, ?, ?, ?)',
        [taskId, oldStatus, status, callerId || null]
      );
    }

    const [[updated]] = await pool.query(
      `${TASK_SELECT_SQL} WHERE tk.id = ? LIMIT 1`,
      [taskId]
    );

    return res.status(200).json({
      success: true,
      message: `Task status updated to ${status}.`,
      data: formatTask(updated),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getTasks,
  createTask,
  createBulkTasks,
  updateTaskStatus,
};
