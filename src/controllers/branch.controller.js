const { pool } = require('../config/db');

/**
 * 1. Get all active branches (Karaikudi Head Office, Coimbatore, Sivagangai, Pudukkottai, Dubai)
 */
async function getBranches(req, res, next) {
  try {
    const [rows] = await pool.query(
      `SELECT 
        id, 
        branch_name AS name, 
        branch_name AS branchName, 
        address, 
        city, 
        pincode, 
        phone, 
        is_head_office AS isHeadOffice, 
        is_active AS isActive 
       FROM branches 
       WHERE is_active = 1 
       ORDER BY is_head_office DESC, id ASC`
    );

    return res.status(200).json({
      success: true,
      count: rows.length,
      branches: rows,
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 2. Get single branch by ID or branch name
 */
async function getBranchById(req, res, next) {
  try {
    const { id } = req.params;
    const [rows] = await pool.query(
      `SELECT 
        id, 
        branch_name AS name, 
        branch_name AS branchName, 
        address, 
        city, 
        pincode, 
        phone, 
        is_head_office AS isHeadOffice, 
        is_active AS isActive 
       FROM branches 
       WHERE (id = ? OR branch_name = ?) AND is_active = 1 
       LIMIT 1`,
      [id, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Branch not found.',
      });
    }

    return res.status(200).json({
      success: true,
      branch: rows[0],
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 3. Create a new branch (MD / Admin only)
 */
async function createBranch(req, res, next) {
  try {
    const rawName = (req.body.branchName || req.body.name || '').trim();
    if (!rawName) {
      return res.status(400).json({ success: false, message: 'Branch name is required.' });
    }

    const [existing] = await pool.query(
      'SELECT id FROM branches WHERE LOWER(branch_name) = LOWER(?) LIMIT 1',
      [rawName]
    );
    if (existing.length > 0) {
      return res.status(409).json({ success: false, message: 'A branch with this name already exists.' });
    }

    const address = (req.body.address || '').trim();
    const city = (req.body.city || '').trim();
    const pincode = (req.body.pincode || '').trim();
    const phone = (req.body.phone || '').trim();
    const isHeadOffice = req.body.isHeadOffice ? 1 : 0;

    const [result] = await pool.query(
      `INSERT INTO branches (branch_name, address, city, pincode, phone, is_head_office, is_active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
      [rawName, address, city, pincode, phone, isHeadOffice]
    );

    return res.status(201).json({
      success: true,
      message: `Branch "${rawName}" created successfully.`,
      branch: {
        id: result.insertId,
        name: rawName,
        branchName: rawName,
        address,
        city,
        pincode,
        phone,
        isHeadOffice: Boolean(isHeadOffice),
        isActive: 1,
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * 4. Update branch details (MD / Admin only)
 * Also cascades branch_name rename to staff_users.branch_location.
 */
async function updateBranch(req, res, next) {
  const connection = await pool.getConnection();
  try {
    const { id } = req.params;
    const [rows] = await connection.query('SELECT * FROM branches WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Branch not found.' });
    }
    const existing = rows[0];

    const newName = req.body.branchName !== undefined || req.body.name !== undefined
      ? (req.body.branchName || req.body.name || '').trim()
      : existing.branch_name;

    if (!newName) {
      return res.status(400).json({ success: false, message: 'Branch name cannot be empty.' });
    }

    if (newName.toLowerCase() !== (existing.branch_name || '').toLowerCase()) {
      const [dup] = await connection.query(
        'SELECT id FROM branches WHERE LOWER(branch_name) = LOWER(?) AND id != ? LIMIT 1',
        [newName, id]
      );
      if (dup.length > 0) {
        return res.status(409).json({ success: false, message: 'Another branch with this name already exists.' });
      }
    }

    const address = req.body.address !== undefined ? String(req.body.address || '').trim() : existing.address;
    const city = req.body.city !== undefined ? String(req.body.city || '').trim() : existing.city;
    const pincode = req.body.pincode !== undefined ? String(req.body.pincode || '').trim() : existing.pincode;
    const phone = req.body.phone !== undefined ? String(req.body.phone || '').trim() : existing.phone;
    const isHeadOffice = req.body.isHeadOffice !== undefined ? (req.body.isHeadOffice ? 1 : 0) : existing.is_head_office;

    await connection.beginTransaction();
    await connection.query(
      `UPDATE branches
       SET branch_name = ?, address = ?, city = ?, pincode = ?, phone = ?, is_head_office = ?
       WHERE id = ?`,
      [newName, address, city, pincode, phone, isHeadOffice, id]
    );

    if (newName !== existing.branch_name) {
      await connection.query(
        'UPDATE staff_users SET branch_location = ? WHERE branch_location = ?',
        [newName, existing.branch_name]
      );
    }
    await connection.commit();

    return res.status(200).json({
      success: true,
      message: `Branch "${newName}" updated successfully.`,
      branch: {
        id: Number(id),
        name: newName,
        branchName: newName,
        address,
        city,
        pincode,
        phone,
        isHeadOffice: Boolean(isHeadOffice),
        isActive: existing.is_active,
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
 * 5. Delete branch (MD / Admin only)
 * Blocked if any active employees are assigned to this branch.
 */
async function deleteBranch(req, res, next) {
  try {
    const { id } = req.params;
    const [rows] = await pool.query('SELECT * FROM branches WHERE id = ? LIMIT 1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Branch not found.' });
    }
    const branch = rows[0];

    const [empCountRows] = await pool.query(
      'SELECT COUNT(*) as cnt FROM staff_users WHERE LOWER(TRIM(branch_location)) = LOWER(TRIM(?)) AND is_active = 1',
      [branch.branch_name]
    );
    const activeCount = Number(empCountRows[0]?.cnt || 0);
    if (activeCount > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete branch "${branch.branch_name}": ${activeCount} active employee(s) are assigned to it. Reassign them first.`,
      });
    }

    await pool.query('DELETE FROM branches WHERE id = ?', [id]);

    return res.status(200).json({
      success: true,
      message: `Branch "${branch.branch_name}" deleted successfully.`,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getBranches,
  getBranchById,
  createBranch,
  updateBranch,
  deleteBranch,
};
