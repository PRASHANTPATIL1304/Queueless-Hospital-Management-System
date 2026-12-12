const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { formatLocalDate, generateTimeSlots, formatTime12h } = require('../utils/dateTime');

const router = express.Router();

// GET /api/doctors/public - Public hospital directory for landing page
router.get('/public', async (req, res) => {
  try {
    const doctors = await db.all(
      `SELECT d.id, d.specialization, d.qualification, d.room_number, d.image_url,
              u.full_name, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE u.is_active = 1
       ORDER BY d.id ASC`
    );
    const stats = await db.get(
      `SELECT
         (SELECT COUNT(*) FROM doctors d JOIN users u ON u.id = d.user_id WHERE u.is_active = 1) AS doctor_count,
         (SELECT COUNT(*) FROM patients) AS patient_count,
         (SELECT COUNT(*) FROM departments) AS dept_count,
         (SELECT COUNT(*) FROM appointments WHERE status = 'Completed') AS completed_count`
    );
    res.json({ doctors, stats });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/doctors/departments
router.get('/departments', requireAuth, async (req, res) => {
  try {
    const departments = await db.all(`SELECT * FROM departments ORDER BY name ASC`);
    res.json({ departments });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/doctors
router.get('/', requireAuth, async (req, res) => {
  try {
    const { departmentId, search, date } = req.query;
    const targetDate = date || formatLocalDate();

    let sql = `
      SELECT d.*, u.full_name, u.email, u.phone,
             dep.name AS department_name, dep.code AS department_code, dep.floor
      FROM doctors d
      JOIN users u ON u.id = d.user_id
      JOIN departments dep ON dep.id = d.department_id
      WHERE u.is_active = 1
    `;
    const params = [];

    if (departmentId) {
      sql += ` AND d.department_id = ?`;
      params.push(Number(departmentId));
    }
    if (search) {
      sql += ` AND (u.full_name LIKE ? OR d.specialization LIKE ? OR dep.name LIKE ?)`;
      const term = `%${search.trim()}%`;
      params.push(term, term, term);
    }

    sql += ` ORDER BY dep.name ASC, u.full_name ASC`;
    const doctors = await db.all(sql, params);

    // Attach current queue count for targetDate
    const counts = await db.all(
      `SELECT doctor_id, COUNT(*) AS active_queue_count
       FROM appointments
       WHERE appointment_date = ?
         AND status IN ('Waiting', 'Called', 'In Consultation')
       GROUP BY doctor_id`,
      [targetDate]
    );
    const countMap = new Map(counts.map((c) => [c.doctor_id, c.active_queue_count]));

    const enriched = doctors.map((d) => ({
      ...d,
      active_queue_count: countMap.get(d.id) || 0
    }));

    res.json({ doctors: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/doctors/:id/slots?date=YYYY-MM-DD
router.get('/:id/slots', requireAuth, async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    const date = req.query.date || formatLocalDate();

    const doctor = await db.get(
      `SELECT d.*, u.full_name, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );
    if (!doctor) {
      return res.status(404).json({ error: 'Doctor not found' });
    }

    const allSlots = generateTimeSlots(
      doctor.start_time,
      doctor.end_time,
      doctor.slot_duration_minutes
    );

    const bookedRows = await db.all(
      `SELECT time_slot FROM appointments
       WHERE doctor_id = ? AND appointment_date = ?
         AND status IN ('Waiting', 'Called', 'In Consultation', 'Completed')`,
      [doctorId, date]
    );
    const bookedSet = new Set(bookedRows.map((r) => r.time_slot));
    const hourCounts = new Map();
    for (const r of bookedRows) {
      const hr = String(r.time_slot || '').slice(0, 2);
      hourCounts.set(hr, (hourCounts.get(hr) || 0) + 1);
    }

    const slots = allSlots.map((slot) => {
      const hr = slot.slice(0, 2);
      const hourPatientCount = hourCounts.get(hr) || 0;
      let crowdLevel = 'low';
      if (hourPatientCount >= 3) crowdLevel = 'high';
      else if (hourPatientCount === 2) crowdLevel = 'moderate';

      return {
        time: slot,
        display_time: formatTime12h(slot),
        available: doctor.is_available === 1 && !bookedSet.has(slot),
        hour_patient_count: hourPatientCount,
        crowd_level: crowdLevel
      };
    });

    res.json({
      doctor: {
        ...doctor,
        start_time_12h: formatTime12h(doctor.start_time),
        end_time_12h: formatTime12h(doctor.end_time)
      },
      date,
      slots
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/doctors/:id/schedule (Doctor own schedule or Admin)
router.put('/:id/schedule', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const doctorId = Number(req.params.id);
    if (req.user.role === 'doctor' && req.user.doctorId !== doctorId) {
      return res.status(403).json({ error: 'Doctors can only update their own schedule.' });
    }

    const {
      available_days,
      start_time,
      end_time,
      slot_duration_minutes,
      is_available,
      room_number
    } = req.body || {};

    await db.run(
      `UPDATE doctors
       SET available_days = COALESCE(?, available_days),
           start_time = COALESCE(?, start_time),
           end_time = COALESCE(?, end_time),
           slot_duration_minutes = COALESCE(?, slot_duration_minutes),
           is_available = COALESCE(?, is_available),
           room_number = COALESCE(?, room_number)
       WHERE id = ?`,
      [
        available_days || null,
        start_time || null,
        end_time || null,
        slot_duration_minutes ? Number(slot_duration_minutes) : null,
        is_available !== undefined ? (is_available ? 1 : 0) : null,
        room_number || null,
        doctorId
      ]
    );

    const updated = await db.get(
      `SELECT d.*, u.full_name, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );

    res.json({ doctor: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
