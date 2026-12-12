const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const admin = require('firebase-admin');
const config = require('../config');
const db = require('../db/database');
const firebaseService = require('../services/firebaseService');
const { loadUserContext, requireAuth } = require('../middleware/auth');
const { generateBase32Secret, verifyTotpCode, buildOtpAuthUri } = require('../utils/totp');

const router = express.Router();

function issueCookieAndResponse(res, user, statusCode = 200) {
  const isDoctor = user.role === 'doctor';
  const expiresIn = isDoctor ? '7d' : '24h';
  const maxAgeMs = isDoctor ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000;

  const token = jwt.sign({ userId: user.id, role: user.role }, config.jwtSecret, {
    expiresIn
  });
  res.cookie('qhms_token', token, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: maxAgeMs
  });
  return res.status(statusCode).json({ token, user });
}

function generateNumericOtp(digits = 6) {
  const min = Math.pow(10, digits - 1);
  const max = Math.pow(10, digits) - 1;
  return String(crypto.randomInt(min, max + 1));
}

// POST /api/auth/register (Patient self-registration)
router.post('/register', async (req, res) => {
  try {
    const {
      full_name,
      email,
      password,
      phone,
      age,
      gender,
      blood_group,
      address,
      emergency_contact,
      medical_notes
    } = req.body || {};

    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'Full name, email, and password are required.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await db.get(`SELECT id FROM users WHERE email = ?`, [normalizedEmail]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const userId = await db.transaction(async () => {
      const uRes = await db.run(
        `INSERT INTO users (full_name, email, password_hash, role, phone)
         VALUES (?, ?, ?, 'patient', ?)`,
        [String(full_name).trim(), normalizedEmail, passwordHash, phone || null]
      );
      await db.run(
        `INSERT INTO patients (user_id, age, gender, blood_group, address, emergency_contact, medical_notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uRes.lastID,
          age ? Number(age) : null,
          gender || null,
          blood_group || null,
          address || null,
          emergency_contact || null,
          medical_notes || null
        ]
      );
      return uRes.lastID;
    });

    const user = await loadUserContext(userId);
    return issueCookieAndResponse(res, user, 201);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login (Patient, Doctor & Admin password login; optional expectedRole check)
router.post('/login', async (req, res) => {
  try {
    const { email, password, expectedRole } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const row = await db.get(`SELECT * FROM users WHERE email = ?`, [normalizedEmail]);
    if (!row || !row.is_active) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    if (expectedRole && row.role !== expectedRole) {
      return res.status(403).json({
        error: `This account is registered as "${row.role}". Please use the ${row.role} login tab.`
      });
    }

    const valid = bcrypt.compareSync(password, row.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = await loadUserContext(row.id);
    return issueCookieAndResponse(res, user, 200);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/admin/authenticator-setup - Get/ensure Admin's Authenticator TOTP setup (like Doctor login)
router.post('/admin/authenticator-setup', async (req, res) => {
  try {
    const raw = (req.body && (req.body.email || req.body.identifier)) || '';
    if (!raw) {
      return res.status(400).json({ error: 'Admin email or phone number is required.' });
    }
    const clean = String(raw).trim().toLowerCase();
    const adminUser = await db.get(
      `SELECT id, full_name, email, phone, totp_secret, is_active
       FROM users
       WHERE role = 'admin' AND is_active = 1 AND (LOWER(email) = ? OR phone = ?)`,
      [clean, String(raw).trim()]
    );
    if (!adminUser) {
      return res.status(404).json({ error: 'No active admin account found for that email or phone.' });
    }

    if (!adminUser.totp_secret) {
      const secret = generateBase32Secret();
      await db.run(`UPDATE users SET totp_secret = ? WHERE id = ?`, [secret, adminUser.id]);
      adminUser.totp_secret = secret;
    }

    const otpauthUri = buildOtpAuthUri({
      accountEmail: adminUser.email,
      issuer: 'QueueLessHMS',
      secret: adminUser.totp_secret
    });

    res.json({
      email: adminUser.email,
      full_name: adminUser.full_name,
      authenticatorSetup: {
        secret: adminUser.totp_secret,
        otpauthUri
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/admin/send-otp (Admin Firebase OTP Authenticator - Step 1)
router.post('/admin/send-otp', async (req, res) => {
  try {
    const { identifier } = req.body || {};
    if (!identifier) {
      return res.status(400).json({ error: 'Admin email or phone number is required.' });
    }

    const clean = String(identifier).trim().toLowerCase();
    let adminUser = await db.get(
      `SELECT id, full_name, email, phone, role, totp_secret, is_active
       FROM users
       WHERE role = 'admin' AND is_active = 1 AND (LOWER(email) = ? OR phone = ?)`,
      [clean, String(identifier).trim()]
    );

    if (!adminUser) {
      return res.status(404).json({ error: 'No active admin account found for that email or phone.' });
    }

    if (!adminUser.totp_secret) {
      const secret = generateBase32Secret();
      await db.run(`UPDATE users SET totp_secret = ? WHERE id = ?`, [secret, adminUser.id]);
      adminUser.totp_secret = secret;
    }

    const otp = generateNumericOtp(6);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    await db.run(
      `UPDATE otp_codes SET used = 1 WHERE user_id = ? AND purpose = 'admin_firebase_otp' AND used = 0`,
      [adminUser.id]
    );
    await db.run(
      `INSERT INTO otp_codes (user_id, purpose, code, expires_at) VALUES (?, 'admin_firebase_otp', ?, ?)`,
      [adminUser.id, otp, expiresAt]
    );

    const fbStatus = await firebaseService.getFirebaseStatus();
    await firebaseService.sendNotification({
      userId: adminUser.id,
      type: 'ADMIN_FIREBASE_OTP',
      title: 'Admin Firebase OTP Authenticator',
      message: `Your one-time verification code is ${otp}. Valid for 5 minutes.`,
      data: { purpose: 'admin_firebase_otp' }
    });

    const otpauthUri = buildOtpAuthUri({
      accountEmail: adminUser.email,
      issuer: 'QueueLessHMS',
      secret: adminUser.totp_secret
    });

    res.json({
      message: `Firebase OTP dispatched for ${adminUser.email}. You may enter the Firebase OTP or your Authenticator App 6-digit code.`,
      email: adminUser.email,
      phone: adminUser.phone,
      firebaseMode: fbStatus.mode,
      otpPreview: fbStatus.mode === 'simulation' ? otp : undefined,
      authenticatorSetup: {
        secret: adminUser.totp_secret,
        otpauthUri
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/admin/verify-otp (Admin Firebase OTP Authenticator - Step 2)
router.post('/admin/verify-otp', async (req, res) => {
  try {
    const { identifier, otp, firebaseIdToken } = req.body || {};

    if (firebaseIdToken && admin.apps.length > 0) {
      const decoded = await admin.auth().verifyIdToken(firebaseIdToken);
      const email = decoded.email ? decoded.email.toLowerCase() : null;
      const phone = decoded.phone_number || null;
      const adminUser = await db.get(
        `SELECT * FROM users WHERE role = 'admin' AND is_active = 1 AND (LOWER(email) = ? OR phone = ?)`,
        [email, phone]
      );
      if (!adminUser) {
        return res.status(403).json({ error: 'Firebase account is not registered as an Admin.' });
      }
      const user = await loadUserContext(adminUser.id);
      return issueCookieAndResponse(res, user, 200);
    }

    if (!identifier || !otp) {
      return res.status(400).json({ error: 'Admin email/phone and 6-digit OTP code are required.' });
    }

    const clean = String(identifier).trim().toLowerCase();
    const adminUser = await db.get(
      `SELECT * FROM users WHERE role = 'admin' AND is_active = 1 AND (LOWER(email) = ? OR phone = ?)`,
      [clean, String(identifier).trim()]
    );
    if (!adminUser) {
      return res.status(401).json({ error: 'Invalid admin credentials.' });
    }

    const totpValid = adminUser.totp_secret && verifyTotpCode(adminUser.totp_secret, otp, 1);

    if (!totpValid) {
      const otpRow = await db.get(
        `SELECT * FROM otp_codes
         WHERE user_id = ? AND purpose = 'admin_firebase_otp' AND used = 0
         ORDER BY id DESC LIMIT 1`,
        [adminUser.id]
      );

      if (!otpRow || otpRow.code !== String(otp).trim()) {
        return res.status(401).json({ error: 'Invalid Firebase OTP or Authenticator code.' });
      }
      if (new Date(otpRow.expires_at).getTime() < Date.now()) {
        return res.status(401).json({ error: 'OTP has expired. Please request a new code.' });
      }

      await db.run(`UPDATE otp_codes SET used = 1 WHERE id = ?`, [otpRow.id]);
    }

    const user = await loadUserContext(adminUser.id);
    return issueCookieAndResponse(res, user, 200);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/doctor/authenticator-setup - Get/ensure Doctor's Authenticator TOTP setup
router.post('/doctor/authenticator-setup', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: 'Doctor email is required.' });
    }
    const clean = String(email).trim().toLowerCase();
    const docUser = await db.get(
      `SELECT id, full_name, email, phone, totp_secret, is_active
       FROM users
       WHERE role = 'doctor' AND is_active = 1 AND LOWER(email) = ?`,
      [clean]
    );
    if (!docUser) {
      return res.status(404).json({ error: 'No active doctor account found for that email.' });
    }

    if (!docUser.totp_secret) {
      const secret = generateBase32Secret();
      await db.run(`UPDATE users SET totp_secret = ? WHERE id = ?`, [secret, docUser.id]);
      docUser.totp_secret = secret;
    }

    const otpauthUri = buildOtpAuthUri({
      accountEmail: docUser.email,
      issuer: 'QueueLessHMS-Doctor',
      secret: docUser.totp_secret
    });

    res.json({
      email: docUser.email,
      full_name: docUser.full_name,
      authenticatorSetup: {
        secret: docUser.totp_secret,
        otpauthUri
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/doctor/verify-otp - Doctor login via Authenticator App 6-digit TOTP
router.post('/doctor/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) {
      return res.status(400).json({ error: 'Doctor email and 6-digit Authenticator code are required.' });
    }
    const clean = String(email).trim().toLowerCase();
    const docUser = await db.get(
      `SELECT * FROM users WHERE role = 'doctor' AND is_active = 1 AND LOWER(email) = ?`,
      [clean]
    );
    if (!docUser) {
      return res.status(401).json({ error: 'Invalid doctor credentials.' });
    }
    if (!docUser.totp_secret || !verifyTotpCode(docUser.totp_secret, otp, 1)) {
      return res.status(401).json({ error: 'Invalid 6-digit Authenticator code.' });
    }

    const user = await loadUserContext(docUser.id);
    return issueCookieAndResponse(res, user, 200);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/forgot-password (Patient Forgot Password - Step 1)
router.post('/forgot-password', async (req, res) => {
  try {
    const { email } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: 'Registered patient email is required.' });
    }
    const cleanEmail = String(email).trim().toLowerCase();
    const user = await db.get(
      `SELECT id, full_name, email, role, is_active FROM users WHERE LOWER(email) = ?`,
      [cleanEmail]
    );
    if (!user || !user.is_active || user.role !== 'patient') {
      return res.status(404).json({ error: 'No active patient account found with that email.' });
    }

    const otp = generateNumericOtp(6);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

    await db.run(
      `UPDATE otp_codes SET used = 1 WHERE user_id = ? AND purpose = 'patient_password_reset' AND used = 0`,
      [user.id]
    );
    await db.run(
      `INSERT INTO otp_codes (user_id, purpose, code, expires_at) VALUES (?, 'patient_password_reset', ?, ?)`,
      [user.id, otp, expiresAt]
    );

    const fbStatus = await firebaseService.getFirebaseStatus();
    await firebaseService.sendNotification({
      userId: user.id,
      type: 'PASSWORD_RESET_OTP',
      title: 'Password Reset Verification Code',
      message: `Your password reset OTP is ${otp}. Valid for 10 minutes.`,
      data: { purpose: 'patient_password_reset' }
    });

    res.json({
      message: `Reset OTP generated for ${user.email}.`,
      otpPreview: fbStatus.mode === 'simulation' ? otp : undefined
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/reset-password (Patient Forgot Password - Step 2)
router.post('/reset-password', async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body || {};
    if (!email || !otp || !newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        error: 'Email, 6-digit OTP, and a new password (min 6 chars) are required.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const user = await db.get(
      `SELECT id, role, is_active FROM users WHERE LOWER(email) = ?`,
      [cleanEmail]
    );
    if (!user || !user.is_active || user.role !== 'patient') {
      return res.status(404).json({ error: 'Patient account not found.' });
    }

    const otpRow = await db.get(
      `SELECT * FROM otp_codes
       WHERE user_id = ? AND purpose = 'patient_password_reset' AND used = 0
       ORDER BY id DESC LIMIT 1`,
      [user.id]
    );

    if (!otpRow || otpRow.code !== String(otp).trim()) {
      return res.status(400).json({ error: 'Invalid OTP code.' });
    }
    if (new Date(otpRow.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: 'Reset OTP has expired. Please request a new one.' });
    }

    const hash = bcrypt.hashSync(newPassword, 10);
    await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, [hash, user.id]);
    await db.run(`UPDATE otp_codes SET used = 1 WHERE id = ?`, [otpRow.id]);

    res.json({ message: 'Password has been reset successfully. You can now sign in.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.clearCookie('qhms_token');
  res.json({ message: 'Logged out successfully' });
});

// GET /api/auth/me
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// PUT /api/auth/profile
router.put('/profile', requireAuth, async (req, res) => {
  try {
    const { full_name, phone, age, gender, blood_group, address, emergency_contact, medical_notes } =
      req.body || {};

    if (full_name) {
      await db.run(`UPDATE users SET full_name = ?, phone = ? WHERE id = ?`, [
        String(full_name).trim(),
        phone !== undefined ? phone : req.user.phone,
        req.user.id
      ]);
    } else if (phone !== undefined) {
      await db.run(`UPDATE users SET phone = ? WHERE id = ?`, [phone, req.user.id]);
    }

    if (req.user.role === 'patient') {
      await db.run(
        `UPDATE patients
         SET age = COALESCE(?, age),
             gender = COALESCE(?, gender),
             blood_group = COALESCE(?, blood_group),
             address = COALESCE(?, address),
             emergency_contact = COALESCE(?, emergency_contact),
             medical_notes = COALESCE(?, medical_notes)
         WHERE user_id = ?`,
        [
          age !== undefined && age !== '' ? Number(age) : null,
          gender || null,
          blood_group || null,
          address || null,
          emergency_contact || null,
          medical_notes || null,
          req.user.id
        ]
      );
    }

    const updated = await loadUserContext(req.user.id);
    res.json({ user: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/auth/password
router.put('/password', requireAuth, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        error: 'Current password and a new password (min 6 chars) are required.'
      });
    }
    const row = await db.get(`SELECT password_hash FROM users WHERE id = ?`, [req.user.id]);
    if (!row || !bcrypt.compareSync(currentPassword, row.password_hash)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    const hash = bcrypt.hashSync(newPassword, 10);
    await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, [hash, req.user.id]);
    res.json({ message: 'Password updated successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
