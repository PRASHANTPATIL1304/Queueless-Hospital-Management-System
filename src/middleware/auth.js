const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db/database');

async function loadUserContext(userId) {
  const user = await db.get(
    `SELECT id, full_name, email, role, phone, is_super_admin, is_active, created_at FROM users WHERE id = ?`,
    [userId]
  );
  if (!user || !user.is_active) return null;
  user.is_super_admin = Boolean(user.is_super_admin);

  if (user.role === 'patient') {
    const pat = await db.get(`SELECT * FROM patients WHERE user_id = ?`, [user.id]);
    user.patientId = pat ? pat.id : null;
    user.profile = pat || null;
  } else if (user.role === 'doctor') {
    const doc = await db.get(
      `SELECT d.*, dep.name AS department_name, dep.code AS department_code
       FROM doctors d
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.user_id = ?`,
      [user.id]
    );
    user.doctorId = doc ? doc.id : null;
    user.profile = doc || null;
  }
  return user;
}

function extractToken(req) {
  if (req.cookies && req.cookies.qhms_token) {
    return req.cookies.qhms_token;
  }
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.query && req.query.token) {
    return String(req.query.token);
  }
  return null;
}

async function requireAuth(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const decoded = jwt.verify(token, config.jwtSecret);
    const user = await loadUserContext(decoded.userId);
    if (!user) {
      return res.status(401).json({ error: 'Session invalid or user inactive' });
    }
    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired authentication token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Access denied. Required role: ${roles.join(' or ')}`
      });
    }
    next();
  };
}

function requireSuperAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  if (req.user.role !== 'admin' || !req.user.is_super_admin) {
    return res.status(403).json({
      error: 'Access denied. Only the Hospital Administrator can manage admin accounts.'
    });
  }
  next();
}

module.exports = {
  loadUserContext,
  requireAuth,
  requireRole,
  requireSuperAdmin
};
