const jwt = require('jsonwebtoken');
const {
  AccessToken,
  RoomConfiguration,
  RoomAgentDispatch,
} = require('livekit-server-sdk');
const { pool } = require('../config/db');

const DEFAULT_AGENT_NAME = 'Lena AI - CRM Voice Assistant';

function getLiveKitConfig() {
  const url = String(process.env.LIVEKIT_URL || '').trim();
  const apiKey = String(process.env.LIVEKIT_API_KEY || '').trim();
  const apiSecret = String(process.env.LIVEKIT_API_SECRET || '').trim();
  const agentName = String(process.env.LIVEKIT_AGENT_NAME || DEFAULT_AGENT_NAME).trim() || DEFAULT_AGENT_NAME;

  const missing = [];
  if (!url) missing.push('LIVEKIT_URL');
  if (!apiKey) missing.push('LIVEKIT_API_KEY');
  if (!apiSecret) missing.push('LIVEKIT_API_SECRET');

  const invalid = [];
  if (url && !/^wss?:\/\/.+/i.test(url)) {
    invalid.push('LIVEKIT_URL must start with wss:// or ws://');
  }

  return {
    url,
    apiKey,
    apiSecret,
    agentName,
    missing,
    invalid,
    configured: missing.length === 0 && invalid.length === 0,
  };
}

/**
 * GET /api/v1/lena-voice/status
 * Validates LiveKit configuration without ever exposing API secrets.
 */
async function getStatus(req, res) {
  const cfg = getLiveKitConfig();
  return res.status(200).json({
    success: true,
    configured: cfg.configured,
    missing: cfg.missing,
    invalid: cfg.invalid,
    livekitUrl: cfg.url || null,
    agentName: cfg.agentName,
  });
}

/**
 * POST /api/v1/lena-voice/token
 * Generates a short-lived LiveKit room token + agent dispatch for the authenticated CRM employee.
 */
async function createToken(req, res, next) {
  try {
    const cfg = getLiveKitConfig();
    if (!cfg.configured) {
      return res.status(503).json({
        success: false,
        message: `LiveKit is not configured on the server. Missing/invalid: ${[...cfg.missing, ...cfg.invalid].join(', ')}`,
        missing: cfg.missing,
        invalid: cfg.invalid,
      });
    }

    const staff = req.staff;
    if (!staff || !staff.id) {
      return res.status(401).json({ success: false, message: 'Authentication required' });
    }

    // Fetch authoritative staff profile from DB so permissions/role are always current
    let dbStaff = staff;
    if (staff.id !== 'admin-api') {
      const [rows] = await pool.query(
        'SELECT id, employee_id, full_name, role, designation, department, branch_location, permissions, is_active FROM staff_users WHERE id = ? LIMIT 1',
        [staff.id]
      );
      if (rows.length === 0 || rows[0].is_active === 0) {
        return res.status(403).json({ success: false, message: 'Employee account is inactive or not found' });
      }
      const r = rows[0];
      let perms = [];
      try {
        perms = Array.isArray(r.permissions) ? r.permissions : JSON.parse(r.permissions || '[]');
      } catch (_) {}
      dbStaff = {
        id: r.id,
        employeeId: r.employee_id,
        fullName: r.full_name,
        role: r.role,
        designation: r.designation,
        department: r.department,
        branch: r.branch_location,
        permissions: perms,
      };
    }

    // Short-lived CRM JWT passed inside LiveKit dispatch metadata so the agent calls
    // existing CRM endpoints strictly on behalf of the verified employee.
    const jwtSecret = process.env.JWT_SECRET || 'lena_promoters_jwt_secret_key_2026_super_secure';
    const agentStaffToken = jwt.sign(
      {
        id: dbStaff.id,
        employeeId: dbStaff.employeeId,
        fullName: dbStaff.fullName,
        role: dbStaff.role,
        permissions: dbStaff.permissions || [],
        branch: dbStaff.branch || '',
      },
      jwtSecret,
      { expiresIn: '20m' }
    );

    const roomName = `lena-crm-${dbStaff.id}-${Date.now()}`;
    const identity = `staff-${dbStaff.id}`;

    const at = new AccessToken(cfg.apiKey, cfg.apiSecret, {
      identity,
      name: dbStaff.fullName || dbStaff.employeeId || identity,
      ttl: '20m',
      metadata: JSON.stringify({
        staffId: dbStaff.id,
        employeeId: dbStaff.employeeId,
        role: dbStaff.role,
        branch: dbStaff.branch || '',
      }),
    });

    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    at.roomConfig = new RoomConfiguration({
      agents: [
        new RoomAgentDispatch({
          agentName: cfg.agentName,
          metadata: JSON.stringify({
            staffToken: agentStaffToken,
            staffName: dbStaff.fullName || 'Employee',
            employeeId: dbStaff.employeeId || '',
            role: dbStaff.role || 'staff',
            branch: dbStaff.branch || '',
          }),
        }),
      ],
    });

    const token = await at.toJwt();

    return res.status(200).json({
      success: true,
      token,
      url: cfg.url,
      roomName,
      agentName: cfg.agentName,
      identity,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getStatus,
  createToken,
  getLiveKitConfig,
};
