const fs = require('fs');
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const config = require('../config');
const db = require('../db/database');
const { requireAuth, requireRole, requireSuperAdmin } = require('../middleware/auth');
const queueService = require('../services/queueService');
const { formatLocalDate, addDays } = require('../utils/dateTime');
const { generateBase32Secret, buildOtpAuthUri } = require('../utils/totp');

const router = express.Router();

const uploadsDir = path.resolve(__dirname, '../../public/image/uploads');

function saveDoctorImageDataUrl(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    throw new Error('Invalid image file format. Supported: PNG, JPG, WEBP, GIF, SVG.');
  }
  const rawExt = match[1].toLowerCase();
  const ext = rawExt === 'jpeg' ? 'jpg' : rawExt === 'svg+xml' ? 'svg' : rawExt;
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 4 * 1024 * 1024) {
    throw new Error('Doctor image must be under 4 MB.');
  }
  if (config.isVercel) {
    // Vercel serverless filesystem is read-only; persist validated data URL in SQLite
    return dataUrl;
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  const filename = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  fs.writeFileSync(path.join(uploadsDir, filename), buf);
  return `/image/uploads/${filename}`;
}

function deleteUploadedDoctorImage(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return;
  if (!imageUrl.startsWith('/image/uploads/')) return;
  const safeName = path.basename(imageUrl);
  const fullPath = path.join(uploadsDir, safeName);
  if (fs.existsSync(fullPath)) {
    try {
      fs.unlinkSync(fullPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

// GET /api/admin/live-queue?date=YYYY-MM-DD
// Admin tracks how many people are in queue across the hospital and per doctor
router.get('/live-queue', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const date = req.query.date || formatLocalDate();
    const overview = await queueService.getLiveQueueOverview(date);
    res.json(overview);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/patients
router.get('/patients', requireAuth, requireRole('admin', 'doctor'), async (req, res) => {
  try {
    const patients = await db.all(
      `SELECT p.*, u.full_name, u.email, u.phone, u.is_active, u.created_at,
              (SELECT COUNT(*) FROM appointments a WHERE a.patient_id = p.id) AS total_appointments
       FROM patients p
       JOIN users u ON u.id = p.user_id
       ORDER BY u.full_name ASC`
    );
    res.json({ patients });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/appointments
router.get('/appointments', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { date, status, doctorId } = req.query;
    let sql = `
      SELECT a.*,
             COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
             COALESCE(pu.phone, a.walkin_patient_phone) AS patient_phone,
             du.full_name AS doctor_name,
             dep.name AS department_name
      FROM appointments a
      LEFT JOIN patients p ON p.id = a.patient_id
      LEFT JOIN users pu ON pu.id = p.user_id
      JOIN doctors d ON d.id = a.doctor_id
      JOIN users du ON du.id = d.user_id
      JOIN departments dep ON dep.id = d.department_id
      WHERE 1=1
    `;
    const params = [];

    if (date) {
      sql += ` AND a.appointment_date = ?`;
      params.push(date);
    }
    if (status) {
      sql += ` AND a.status = ?`;
      params.push(status);
    }
    if (doctorId) {
      sql += ` AND a.doctor_id = ?`;
      params.push(Number(doctorId));
    }

    sql += ` ORDER BY a.appointment_date DESC, a.is_emergency DESC, a.queue_position ASC, a.id DESC LIMIT 200`;
    const appointments = await db.all(sql, params);
    res.json({ appointments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/departments
router.post('/departments', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const { name, code, description, floor } = req.body || {};
    if (!name || !code) {
      return res.status(400).json({ error: 'Department name and code are required.' });
    }
    const ins = await db.run(
      `INSERT INTO departments (name, code, description, floor) VALUES (?, ?, ?, ?)`,
      [name.trim(), code.trim().toUpperCase(), description || null, floor || null]
    );
    const department = await db.get(`SELECT * FROM departments WHERE id = ?`, [ins.lastID]);
    res.status(201).json({ department });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/admin/doctors
router.post('/doctors', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const {
      full_name,
      email,
      password,
      phone,
      department_id,
      specialization,
      qualification,
      room_number,
      image_url,
      image_data,
      slot_duration_minutes,
      start_time,
      end_time
    } = req.body || {};

    if (!full_name || !email || !password || !department_id || !specialization) {
      return res.status(400).json({
        error: 'Name, email, password, department, and specialization are required.'
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const exists = await db.get(`SELECT id FROM users WHERE email = ?`, [normalizedEmail]);
    if (exists) {
      return res.status(409).json({ error: 'Email is already registered.' });
    }

    let resolvedImageUrl = image_url ? String(image_url).trim() : '/image/doc-default.svg';
    if (image_data) {
      resolvedImageUrl = saveDoctorImageDataUrl(image_data);
    }

    const hash = bcrypt.hashSync(password, 10);
    const totpSecret = generateBase32Secret();
    const doctorId = await db.transaction(async () => {
      const uRes = await db.run(
        `INSERT INTO users (full_name, email, password_hash, role, phone, totp_secret) VALUES (?, ?, ?, 'doctor', ?, ?)`,
        [full_name.trim(), normalizedEmail, hash, phone || null, totpSecret]
      );
      const slotDur = Number(slot_duration_minutes) || 15;
      const dRes = await db.run(
        `INSERT INTO doctors
          (user_id, department_id, specialization, qualification, room_number, image_url, start_time, end_time, slot_duration_minutes, avg_consultation_minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uRes.lastID,
          Number(department_id),
          specialization.trim(),
          qualification || null,
          room_number || 'OPD-101',
          resolvedImageUrl,
          start_time || '09:00',
          end_time || '17:00',
          slotDur,
          slotDur
        ]
      );
      return dRes.lastID;
    });

    const doctor = await db.get(
      `SELECT d.*, u.full_name, u.email, u.phone, u.totp_secret, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );
    doctor.otpauth_uri = buildOtpAuthUri({
      accountEmail: doctor.email,
      issuer: 'QueueLessHMS-Doctor',
      secret: doctor.totp_secret
    });
    res.status(201).json({ doctor });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/doctors - Admin list of doctors with emails & authenticator setup keys
router.get('/doctors', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT d.*, u.full_name, u.email, u.phone, u.totp_secret, u.is_active,
              dep.name AS department_name, dep.code AS department_code
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       ORDER BY dep.name ASC, u.full_name ASC`
    );
    const doctors = [];
    for (const row of rows) {
      let secret = row.totp_secret;
      if (!secret) {
        secret = generateBase32Secret();
        await db.run(`UPDATE users SET totp_secret = ? WHERE id = ?`, [secret, row.user_id]);
      }
      doctors.push({
        ...row,
        totp_secret: secret,
        otpauth_uri: buildOtpAuthUri({
          accountEmail: row.email,
          issuer: 'QueueLessHMS-Doctor',
          secret
        })
      });
    }
    res.json({ doctors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/doctors/:id - Admin updates Doctor email, profile, password, or authenticator key
router.put('/doctors/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    const existing = await db.get(
      `SELECT d.*, u.id AS user_id, u.email, u.totp_secret
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       WHERE d.id = ?`,
      [doctorId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }

    const {
      full_name,
      email,
      phone,
      department_id,
      specialization,
      room_number,
      image_url,
      image_data,
      remove_image,
      is_available,
      password,
      regenerateTotp
    } = req.body || {};

    let nextEmail = existing.email;
    if (email && String(email).trim()) {
      nextEmail = String(email).trim().toLowerCase();
      const conflict = await db.get(`SELECT id FROM users WHERE LOWER(email) = ? AND id != ?`, [
        nextEmail,
        existing.user_id
      ]);
      if (conflict) {
        return res.status(409).json({ error: 'Another user is already registered with this email.' });
      }
    }

    const nextSecret = regenerateTotp
      ? generateBase32Secret()
      : existing.totp_secret || generateBase32Secret();

    let nextImageUrl = existing.image_url;
    if (remove_image) {
      deleteUploadedDoctorImage(existing.image_url);
      nextImageUrl = null;
    } else if (image_data) {
      deleteUploadedDoctorImage(existing.image_url);
      nextImageUrl = saveDoctorImageDataUrl(image_data);
    } else if (image_url !== undefined) {
      const cleaned = String(image_url || '').trim();
      if (!cleaned) {
        deleteUploadedDoctorImage(existing.image_url);
        nextImageUrl = null;
      } else {
        if (cleaned !== existing.image_url) {
          deleteUploadedDoctorImage(existing.image_url);
        }
        nextImageUrl = cleaned;
      }
    }

    await db.transaction(async () => {
      await db.run(
        `UPDATE users
         SET full_name = COALESCE(?, full_name),
             email = ?,
             phone = COALESCE(?, phone),
             totp_secret = ?
         WHERE id = ?`,
        [full_name ? String(full_name).trim() : null, nextEmail, phone ?? null, nextSecret, existing.user_id]
      );

      if (password && String(password).length >= 6) {
        const hash = bcrypt.hashSync(String(password), 10);
        await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, [hash, existing.user_id]);
      }

      await db.run(
        `UPDATE doctors
         SET department_id = COALESCE(?, department_id),
             specialization = COALESCE(?, specialization),
             room_number = COALESCE(?, room_number),
             image_url = ?,
             is_available = COALESCE(?, is_available)
         WHERE id = ?`,
        [
          department_id ? Number(department_id) : null,
          specialization ? String(specialization).trim() : null,
          room_number ? String(room_number).trim() : null,
          nextImageUrl,
          is_available !== undefined ? (is_available ? 1 : 0) : null,
          doctorId
        ]
      );
    });

    const updated = await db.get(
      `SELECT d.*, u.full_name, u.email, u.phone, u.totp_secret, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );
    updated.otpauth_uri = buildOtpAuthUri({
      accountEmail: updated.email,
      issuer: 'QueueLessHMS-Doctor',
      secret: updated.totp_secret
    });

    res.json({ doctor: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/doctors/:id/image - Add or Update doctor image (Hospital Administrator or Admin)
router.put('/doctors/:id/image', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    const existing = await db.get(`SELECT id, image_url FROM doctors WHERE id = ?`, [doctorId]);
    if (!existing) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }
    const { image_data, image_url } = req.body || {};
    if (!image_data && !image_url) {
      return res.status(400).json({ error: 'Provide an image file upload or image URL.' });
    }

    let nextImageUrl = null;
    if (image_data) {
      nextImageUrl = saveDoctorImageDataUrl(image_data);
    } else {
      nextImageUrl = String(image_url).trim();
    }

    if (nextImageUrl !== existing.image_url) {
      deleteUploadedDoctorImage(existing.image_url);
    }

    await db.run(`UPDATE doctors SET image_url = ? WHERE id = ?`, [nextImageUrl, doctorId]);
    const doctor = await db.get(
      `SELECT d.*, u.full_name, u.email, dep.name AS department_name
       FROM doctors d JOIN users u ON u.id = d.user_id JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );
    res.json({ doctor });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// DELETE /api/admin/doctors/:id/image - Delete doctor image (Hospital Administrator or Admin)
router.delete('/doctors/:id/image', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    const existing = await db.get(`SELECT id, image_url FROM doctors WHERE id = ?`, [doctorId]);
    if (!existing) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }
    deleteUploadedDoctorImage(existing.image_url);
    await db.run(`UPDATE doctors SET image_url = NULL WHERE id = ?`, [doctorId]);
    const doctor = await db.get(
      `SELECT d.*, u.full_name, u.email, dep.name AS department_name
       FROM doctors d JOIN users u ON u.id = d.user_id JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );
    res.json({ message: 'Doctor image deleted successfully.', doctor });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/doctors/:id - Hospital Administrator or Admin deletes a Doctor
router.delete('/doctors/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    const existing = await db.get(`SELECT id, user_id, image_url FROM doctors WHERE id = ?`, [doctorId]);
    if (!existing) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }
    deleteUploadedDoctorImage(existing.image_url);
    await db.run(`DELETE FROM users WHERE id = ?`, [existing.user_id]);
    res.json({ message: 'Doctor deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/admins - List all admin accounts
router.get('/admins', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const rows = await db.all(
      `SELECT id, full_name, email, phone, totp_secret, is_super_admin, is_active, created_at
       FROM users
       WHERE role = 'admin'
       ORDER BY is_super_admin DESC, id ASC`
    );
    const admins = rows.map((a) => ({
      id: a.id,
      full_name: a.full_name,
      email: a.email,
      phone: a.phone,
      is_super_admin: Boolean(a.is_super_admin),
      is_active: a.is_active,
      created_at: a.created_at,
      ...(req.user.is_super_admin
        ? {
            totp_secret: a.totp_secret,
            otpauth_uri: a.totp_secret
              ? buildOtpAuthUri({ accountEmail: a.email, issuer: 'QueueLessHMS', secret: a.totp_secret })
              : null
          }
        : {})
    }));
    res.json({ admins });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/admins - ONLY Hospital Administrator can create another Admin
router.post('/admins', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const { full_name, email, phone, password } = req.body || {};
    if (!full_name || !email || !password) {
      return res.status(400).json({ error: 'Full name, email, and password are required.' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const exists = await db.get(`SELECT id FROM users WHERE LOWER(email) = ?`, [normalizedEmail]);
    if (exists) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const hash = bcrypt.hashSync(password, 10);
    const totpSecret = generateBase32Secret();
    const ins = await db.run(
      `INSERT INTO users (full_name, email, password_hash, role, phone, totp_secret, is_super_admin)
       VALUES (?, ?, ?, 'admin', ?, ?, 0)`,
      [String(full_name).trim(), normalizedEmail, hash, phone || null, totpSecret]
    );
    const adminUser = await db.get(
      `SELECT id, full_name, email, phone, role, totp_secret, is_super_admin, is_active, created_at FROM users WHERE id = ?`,
      [ins.lastID]
    );
    adminUser.is_super_admin = Boolean(adminUser.is_super_admin);
    adminUser.otpauth_uri = buildOtpAuthUri({
      accountEmail: adminUser.email,
      issuer: 'QueueLessHMS',
      secret: totpSecret
    });
    res.status(201).json({ admin: adminUser });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/admins/:id - ONLY Hospital Administrator can update Admin accounts
router.put('/admins/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    const existing = await db.get(`SELECT * FROM users WHERE id = ? AND role = 'admin'`, [targetId]);
    if (!existing) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }

    const { full_name, email, phone, password, is_active, regenerateTotp } = req.body || {};
    let nextEmail = existing.email;
    if (email && String(email).trim()) {
      nextEmail = String(email).trim().toLowerCase();
      const conflict = await db.get(`SELECT id FROM users WHERE LOWER(email) = ? AND id != ?`, [
        nextEmail,
        targetId
      ]);
      if (conflict) {
        return res.status(409).json({ error: 'Another user is already registered with this email.' });
      }
    }

    const nextSecret = regenerateTotp
      ? generateBase32Secret()
      : existing.totp_secret || generateBase32Secret();

    await db.run(
      `UPDATE users
       SET full_name = COALESCE(?, full_name),
           email = ?,
           phone = COALESCE(?, phone),
           totp_secret = ?,
           is_active = COALESCE(?, is_active)
       WHERE id = ?`,
      [
        full_name ? String(full_name).trim() : null,
        nextEmail,
        phone ?? null,
        nextSecret,
        is_active !== undefined ? (is_active ? 1 : 0) : null,
        targetId
      ]
    );

    if (password && String(password).length >= 6) {
      const hash = bcrypt.hashSync(String(password), 10);
      await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, [hash, targetId]);
    }

    const updated = await db.get(
      `SELECT id, full_name, email, phone, role, totp_secret, is_super_admin, is_active, created_at FROM users WHERE id = ?`,
      [targetId]
    );
    updated.is_super_admin = Boolean(updated.is_super_admin);
    updated.otpauth_uri = buildOtpAuthUri({
      accountEmail: updated.email,
      issuer: 'QueueLessHMS',
      secret: updated.totp_secret
    });
    res.json({ admin: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/admins/:id - ONLY Hospital Administrator can delete another Admin
router.delete('/admins/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  try {
    const targetId = Number(req.params.id);
    if (targetId === req.user.id) {
      return res.status(400).json({ error: 'Hospital Administrator cannot delete their own account.' });
    }
    const existing = await db.get(`SELECT id, is_super_admin FROM users WHERE id = ? AND role = 'admin'`, [
      targetId
    ]);
    if (!existing) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }
    if (existing.is_super_admin) {
      return res.status(400).json({ error: 'Cannot delete the Hospital Administrator account.' });
    }
    await db.run(`DELETE FROM users WHERE id = ?`, [targetId]);
    res.json({ message: 'Admin account deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/patients - Hospital Administrator or Admin creates a patient
router.post('/patients', requireAuth, requireRole('admin'), async (req, res) => {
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
    const existing = await db.get(`SELECT id FROM users WHERE LOWER(email) = ?`, [normalizedEmail]);
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = bcrypt.hashSync(password, 10);
    const patientId = await db.transaction(async () => {
      const uRes = await db.run(
        `INSERT INTO users (full_name, email, password_hash, role, phone)
         VALUES (?, ?, ?, 'patient', ?)`,
        [String(full_name).trim(), normalizedEmail, passwordHash, phone || null]
      );
      const pRes = await db.run(
        `INSERT INTO patients (user_id, age, gender, blood_group, address, emergency_contact, medical_notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          uRes.lastID,
          age !== undefined && age !== '' ? Number(age) : null,
          gender || null,
          blood_group || null,
          address || null,
          emergency_contact || null,
          medical_notes || null
        ]
      );
      return pRes.lastID;
    });

    const patient = await db.get(
      `SELECT p.*, u.full_name, u.email, u.phone, u.is_active, u.created_at
       FROM patients p JOIN users u ON u.id = p.user_id WHERE p.id = ?`,
      [patientId]
    );
    res.status(201).json({ patient });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/admin/patients/:id - Hospital Administrator or Admin updates a patient
router.put('/patients/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const patientId = Number(req.params.id);
    const existing = await db.get(
      `SELECT p.*, u.id AS user_id, u.email
       FROM patients p JOIN users u ON u.id = p.user_id WHERE p.id = ?`,
      [patientId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'Patient not found.' });
    }

    const {
      full_name,
      email,
      phone,
      password,
      age,
      gender,
      blood_group,
      address,
      emergency_contact,
      medical_notes
    } = req.body || {};

    let nextEmail = existing.email;
    if (email && String(email).trim()) {
      nextEmail = String(email).trim().toLowerCase();
      const conflict = await db.get(`SELECT id FROM users WHERE LOWER(email) = ? AND id != ?`, [
        nextEmail,
        existing.user_id
      ]);
      if (conflict) {
        return res.status(409).json({ error: 'Another user is already registered with this email.' });
      }
    }

    await db.transaction(async () => {
      await db.run(
        `UPDATE users
         SET full_name = COALESCE(?, full_name),
             email = ?,
             phone = COALESCE(?, phone)
         WHERE id = ?`,
        [full_name ? String(full_name).trim() : null, nextEmail, phone ?? null, existing.user_id]
      );
      if (password && String(password).length >= 6) {
        const hash = bcrypt.hashSync(String(password), 10);
        await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, [hash, existing.user_id]);
      }
      await db.run(
        `UPDATE patients
         SET age = ?,
             gender = ?,
             blood_group = ?,
             address = ?,
             emergency_contact = ?,
             medical_notes = ?
         WHERE id = ?`,
        [
          age !== undefined && age !== '' && age !== null ? Number(age) : existing.age,
          gender !== undefined ? gender || null : existing.gender,
          blood_group !== undefined ? blood_group || null : existing.blood_group,
          address !== undefined ? address || null : existing.address,
          emergency_contact !== undefined ? emergency_contact || null : existing.emergency_contact,
          medical_notes !== undefined ? medical_notes || null : existing.medical_notes,
          patientId
        ]
      );
    });

    const updated = await db.get(
      `SELECT p.*, u.full_name, u.email, u.phone, u.is_active, u.created_at
       FROM patients p JOIN users u ON u.id = p.user_id WHERE p.id = ?`,
      [patientId]
    );
    res.json({ patient: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/patients/:id - Hospital Administrator or Admin deletes a patient
router.delete('/patients/:id', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const patientId = Number(req.params.id);
    const existing = await db.get(`SELECT id, user_id FROM patients WHERE id = ?`, [patientId]);
    if (!existing) {
      return res.status(404).json({ error: 'Patient not found.' });
    }

    const activeAppts = await db.all(
      `SELECT DISTINCT doctor_id, appointment_date FROM appointments
       WHERE patient_id = ? AND status IN ('Waiting', 'Called', 'In Consultation')`,
      [patientId]
    );

    await db.run(`DELETE FROM users WHERE id = ?`, [existing.user_id]);

    for (const a of activeAppts) {
      await queueService.recalculateDoctorQueue(a.doctor_id, a.appointment_date);
    }

    res.json({ message: 'Patient deleted successfully.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/doctor-patient-lists?date=YYYY-MM-DD - Separate patient list per doctor
router.get('/doctor-patient-lists', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const date = req.query.date || formatLocalDate();
    const doctors = await db.all(
      `SELECT d.id, d.room_number, d.specialization, u.full_name AS doctor_name, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE u.is_active = 1
       ORDER BY dep.name ASC, u.full_name ASC`
    );

    const appointments = await db.all(
      `SELECT a.*,
              COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
              COALESCE(pu.phone, a.walkin_patient_phone) AS patient_phone,
              p.age, p.gender, p.blood_group
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN users pu ON pu.id = p.user_id
       WHERE a.appointment_date = ?
       ORDER BY
         CASE a.status
           WHEN 'In Consultation' THEN 0
           WHEN 'Called' THEN 1
           WHEN 'Waiting' THEN 2
           WHEN 'Completed' THEN 3
           ELSE 4
         END ASC,
         a.is_emergency DESC,
         a.queue_position ASC,
         a.token_sequence ASC`,
      [date]
    );

    const grouped = doctors.map((doc) => {
      const patients = appointments.filter((a) => a.doctor_id === doc.id);
      return {
        ...doc,
        totalCount: patients.length,
        activeCount: patients.filter((a) => ['Waiting', 'Called', 'In Consultation'].includes(a.status)).length,
        emergencyCount: patients.filter((a) => a.is_emergency === 1).length,
        patients
      };
    });

    res.json({ date, doctors: grouped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/reports?period=daily|weekly|monthly|custom&startDate=...&endDate=...&departmentId=...&doctorId=...
router.get('/reports', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const period = ['daily', 'weekly', 'monthly', 'custom'].includes(req.query.period)
      ? req.query.period
      : 'weekly';

    let endDate = req.query.endDate || req.query.date || formatLocalDate();
    let startDate = req.query.startDate || endDate;

    if (!req.query.startDate) {
      if (period === 'weekly') startDate = addDays(endDate, -6);
      else if (period === 'monthly') startDate = addDays(endDate, -29);
      else startDate = endDate;
    }

    const departmentId = req.query.departmentId ? Number(req.query.departmentId) : null;
    const doctorId = req.query.doctorId ? Number(req.query.doctorId) : null;

    const filterClauses = [`a.appointment_date BETWEEN ? AND ?`];
    const filterParams = [startDate, endDate];

    if (departmentId) {
      filterClauses.push(`d.department_id = ?`);
      filterParams.push(departmentId);
    }
    if (doctorId) {
      filterClauses.push(`a.doctor_id = ?`);
      filterParams.push(doctorId);
    }

    const whereSql = filterClauses.join(' AND ');

    const totals = await db.get(
      `SELECT
         COUNT(*) AS total_appointments,
         SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN a.status = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
         SUM(CASE WHEN a.status = 'No-Show' THEN 1 ELSE 0 END) AS no_show_count,
         SUM(CASE WHEN a.status IN ('Waiting', 'Called', 'In Consultation') THEN 1 ELSE 0 END) AS active_count,
         SUM(CASE WHEN a.is_emergency = 1 THEN 1 ELSE 0 END) AS emergency_count,
         ROUND(AVG(CASE WHEN a.status = 'Completed' THEN a.actual_duration_minutes END), 1) AS avg_consultation_minutes,
         ROUND(AVG(CASE WHEN a.status != 'Cancelled' THEN a.estimated_wait_minutes END), 1) AS avg_wait_minutes
       FROM appointments a
       JOIN doctors d ON d.id = a.doctor_id
       WHERE ${whereSql}`,
      filterParams
    );

    const byDepartment = await db.all(
      `SELECT
         dep.id AS department_id,
         dep.name AS department_name,
         dep.code AS department_code,
         COUNT(a.id) AS total_appointments,
         SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN a.status = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
         SUM(CASE WHEN a.is_emergency = 1 THEN 1 ELSE 0 END) AS emergency_count,
         ROUND(AVG(CASE WHEN a.status = 'Completed' THEN a.actual_duration_minutes END), 1) AS avg_consultation_minutes
       FROM departments dep
       LEFT JOIN doctors d ON d.department_id = dep.id
       LEFT JOIN appointments a ON a.doctor_id = d.id
         AND a.appointment_date BETWEEN ? AND ?
         ${doctorId ? 'AND a.doctor_id = ?' : ''}
       ${departmentId ? 'WHERE dep.id = ?' : ''}
       GROUP BY dep.id
       ORDER BY total_appointments DESC, dep.name ASC`,
      [
        startDate,
        endDate,
        ...(doctorId ? [doctorId] : []),
        ...(departmentId ? [departmentId] : [])
      ]
    );

    const byDoctor = await db.all(
      `SELECT
         d.id AS doctor_id,
         u.full_name AS doctor_name,
         dep.name AS department_name,
         d.avg_consultation_minutes AS current_avg_minutes,
         COUNT(a.id) AS total_appointments,
         SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN a.status = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
         SUM(CASE WHEN a.is_emergency = 1 THEN 1 ELSE 0 END) AS emergency_count
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       LEFT JOIN appointments a ON a.doctor_id = d.id AND a.appointment_date BETWEEN ? AND ?
       WHERE 1=1
         ${departmentId ? 'AND d.department_id = ?' : ''}
         ${doctorId ? 'AND d.id = ?' : ''}
       GROUP BY d.id
       ORDER BY total_appointments DESC, u.full_name ASC`,
      [
        startDate,
        endDate,
        ...(departmentId ? [departmentId] : []),
        ...(doctorId ? [doctorId] : [])
      ]
    );

    const dailyTrend = await db.all(
      `SELECT
         a.appointment_date,
         COUNT(*) AS total_appointments,
         SUM(CASE WHEN a.status = 'Completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN a.status = 'Cancelled' THEN 1 ELSE 0 END) AS cancelled_count,
         SUM(CASE WHEN a.is_emergency = 1 THEN 1 ELSE 0 END) AS emergency_count
       FROM appointments a
       JOIN doctors d ON d.id = a.doctor_id
       WHERE ${whereSql}
       GROUP BY a.appointment_date
       ORDER BY a.appointment_date ASC`,
      filterParams
    );

    const appointments = await db.all(
      `SELECT
         a.appointment_date,
         a.time_slot,
         a.token_number,
         COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
         du.full_name AS doctor_name,
         dep.name AS department_name,
         a.status,
         a.is_emergency,
         a.estimated_wait_minutes,
         a.actual_duration_minutes
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN users pu ON pu.id = p.user_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE ${whereSql}
       ORDER BY a.appointment_date DESC, a.time_slot ASC`,
      filterParams
    );

    res.json({
      period,
      startDate,
      endDate,
      departmentId,
      doctorId,
      totals: {
        total_appointments: totals?.total_appointments || 0,
        completed_count: totals?.completed_count || 0,
        cancelled_count: totals?.cancelled_count || 0,
        no_show_count: totals?.no_show_count || 0,
        active_count: totals?.active_count || 0,
        emergency_count: totals?.emergency_count || 0,
        avg_consultation_minutes: totals?.avg_consultation_minutes || 0,
        avg_wait_minutes: totals?.avg_wait_minutes || 0
      },
      byDepartment,
      byDoctor,
      dailyTrend,
      appointments
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
