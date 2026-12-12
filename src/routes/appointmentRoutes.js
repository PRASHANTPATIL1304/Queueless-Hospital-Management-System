const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const queueService = require('../services/queueService');
const firebaseService = require('../services/firebaseService');
const { formatLocalDate } = require('../utils/dateTime');

const router = express.Router();

async function attachPrescriptions(appointments) {
  if (!appointments || !appointments.length) return appointments;
  const ids = appointments.map((a) => a.id);
  const placeholders = ids.map(() => '?').join(',');
  const prescriptions = await db.all(
    `SELECT * FROM prescriptions WHERE appointment_id IN (${placeholders})`,
    ids
  );
  if (!prescriptions.length) {
    return appointments.map((a) => ({ ...a, prescription: null }));
  }
  const presIds = prescriptions.map((p) => p.id);
  const medPlaceholders = presIds.map(() => '?').join(',');
  const medicines = await db.all(
    `SELECT * FROM prescription_medicines WHERE prescription_id IN (${medPlaceholders}) ORDER BY id ASC`,
    presIds
  );
  const medsByPres = new Map();
  for (const m of medicines) {
    if (!medsByPres.has(m.prescription_id)) medsByPres.set(m.prescription_id, []);
    medsByPres.get(m.prescription_id).push(m);
  }
  const presByAppt = new Map();
  for (const p of prescriptions) {
    presByAppt.set(p.appointment_id, {
      ...p,
      medicines: medsByPres.get(p.id) || []
    });
  }
  return appointments.map((a) => ({
    ...a,
    prescription: presByAppt.get(a.id) || null
  }));
}

// POST /api/appointments - Book an appointment
router.post('/', requireAuth, requireRole('patient', 'admin'), async (req, res) => {
  try {
    const { doctor_id, appointment_date, time_slot, symptoms, patient_id } = req.body || {};
    const targetDate = appointment_date || formatLocalDate();

    let resolvedPatientId = req.user.patientId;
    if (req.user.role === 'admin' && patient_id) {
      resolvedPatientId = Number(patient_id);
    }

    if (!resolvedPatientId) {
      return res.status(400).json({ error: 'Valid patient profile is required to book.' });
    }
    if (!doctor_id || !time_slot) {
      return res.status(400).json({ error: 'Doctor and time slot are required.' });
    }

    const doctor = await db.get(
      `SELECT d.*, u.full_name AS doctor_name, u.id AS doctor_user_id, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ? AND u.is_active = 1`,
      [Number(doctor_id)]
    );
    if (!doctor) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }
    if (!doctor.is_available) {
      return res.status(400).json({ error: 'Selected doctor is currently unavailable for bookings.' });
    }

    // Conflict check 1: same doctor + date + time_slot already booked
    const slotConflict = await db.get(
      `SELECT id FROM appointments
       WHERE doctor_id = ? AND appointment_date = ? AND time_slot = ?
         AND status IN ('Waiting', 'Called', 'In Consultation', 'Completed')`,
      [doctor.id, targetDate, time_slot]
    );
    if (slotConflict) {
      return res.status(409).json({
        error: 'This time slot is already booked. Please choose another available slot.'
      });
    }

    // Conflict check 2: same patient already has an active appointment with same doctor on same date
    const dupActive = await db.get(
      `SELECT id, token_number FROM appointments
       WHERE patient_id = ? AND doctor_id = ? AND appointment_date = ?
         AND status IN ('Waiting', 'Called', 'In Consultation')`,
      [resolvedPatientId, doctor.id, targetDate]
    );
    if (dupActive) {
      return res.status(409).json({
        error: `You already have an active appointment (${dupActive.token_number}) with this doctor on ${targetDate}.`
      });
    }

    const tok = await queueService.generateToken(doctor.id, targetDate, false);
    const ins = await db.run(
      `INSERT INTO appointments
        (patient_id, doctor_id, appointment_date, time_slot, token_number, token_sequence, status, symptoms)
       VALUES (?, ?, ?, ?, ?, ?, 'Waiting', ?)`,
      [
        resolvedPatientId,
        doctor.id,
        targetDate,
        time_slot,
        tok.tokenNumber,
        tok.tokenSequence,
        symptoms || null
      ]
    );

    const updatedQueue = await queueService.recalculateDoctorQueue(doctor.id, targetDate);
    const created = updatedQueue.find((a) => a.id === ins.lastID) ||
      (await db.get(`SELECT * FROM appointments WHERE id = ?`, [ins.lastID]));

    const patientRow = await db.get(
      `SELECT p.id, p.user_id, u.full_name FROM patients p JOIN users u ON u.id = p.user_id WHERE p.id = ?`,
      [resolvedPatientId]
    );

    if (patientRow) {
      await firebaseService.sendNotification({
        userId: patientRow.user_id,
        appointmentId: created.id,
        type: 'BOOKING_CONFIRMED',
        title: `Appointment Confirmed • Token ${created.token_number}`,
        message: `Booked with Dr. ${doctor.doctor_name} (${doctor.department_name}) on ${targetDate} at ${time_slot}. Queue position: #${created.queue_position}, Est. wait: ~${created.estimated_wait_minutes} mins.`,
        data: {
          tokenNumber: created.token_number,
          queuePosition: created.queue_position,
          estimatedWaitMinutes: created.estimated_wait_minutes
        }
      });
    }

    res.status(201).json({ appointment: created });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/appointments/my - Patient's appointments with live doctor current token
router.get('/my', requireAuth, requireRole('patient'), async (req, res) => {
  try {
    const appointments = await db.all(
      `SELECT a.*,
              du.full_name AS doctor_name,
              d.specialization,
              d.room_number,
              d.avg_consultation_minutes,
              dep.name AS department_name,
              dep.code AS department_code,
              (
                SELECT cur.token_number
                FROM appointments cur
                WHERE cur.doctor_id = a.doctor_id
                  AND cur.appointment_date = a.appointment_date
                  AND cur.status IN ('In Consultation', 'Called')
                ORDER BY CASE cur.status WHEN 'In Consultation' THEN 0 ELSE 1 END ASC
                LIMIT 1
              ) AS doctor_current_token,
              (
                SELECT COUNT(*)
                FROM appointments q
                WHERE q.doctor_id = a.doctor_id
                  AND q.appointment_date = a.appointment_date
                  AND q.status IN ('Waiting', 'Called', 'In Consultation')
              ) AS total_in_doctor_queue
       FROM appointments a
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE a.patient_id = ?
       ORDER BY a.appointment_date DESC,
                CASE WHEN a.status IN ('In Consultation', 'Called', 'Waiting') THEN 0 ELSE 1 END ASC,
                a.queue_position ASC,
                a.created_at DESC`,
      [req.user.patientId]
    );

    const enriched = await attachPrescriptions(appointments);
    res.json({ appointments: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/:id/cancel - Cancel appointment & recalculate queue
router.post('/:id/cancel', requireAuth, async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const { reason } = req.body || {};

    const appt = await db.get(
      `SELECT a.*,
              p.user_id AS patient_user_id,
              pu.full_name AS patient_name,
              du.full_name AS doctor_name,
              d.user_id AS doctor_user_id
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN users pu ON pu.id = p.user_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       WHERE a.id = ?`,
      [apptId]
    );

    if (!appt) {
      return res.status(404).json({ error: 'Appointment not found.' });
    }

    if (req.user.role === 'patient' && appt.patient_id !== req.user.patientId) {
      return res.status(403).json({ error: 'You can only cancel your own appointments.' });
    }
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Doctors can only cancel appointments in their own queue.' });
    }

    if (!['Waiting', 'Called'].includes(appt.status)) {
      return res.status(400).json({
        error: `Cannot cancel an appointment with status "${appt.status}".`
      });
    }

    await db.run(
      `UPDATE appointments
       SET status = 'Cancelled',
           queue_position = 0,
           estimated_wait_minutes = 0,
           cancellation_reason = ?,
           cancelled_by = ?,
           cancelled_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [reason || 'Cancelled by user', req.user.role, apptId]
    );

    // Resolve any linked emergency record if cancelled
    await db.run(`UPDATE emergency_cases SET status = 'Resolved' WHERE appointment_id = ?`, [apptId]);

    // Immediately recalculate remaining patients in the queue!
    const remainingQueue = await queueService.recalculateDoctorQueue(
      appt.doctor_id,
      appt.appointment_date
    );

    // Notify patient
    if (appt.patient_user_id) {
      await firebaseService.sendNotification({
        userId: appt.patient_user_id,
        appointmentId: appt.id,
        type: 'APPOINTMENT_CANCELLED',
        title: `Appointment Cancelled • Token ${appt.token_number}`,
        message: `Your appointment with Dr. ${appt.doctor_name} on ${appt.appointment_date} (${appt.time_slot}) has been cancelled. Queue updated automatically.`,
        data: { tokenNumber: appt.token_number }
      });
    }

    // Notify doctor of queue update
    if (appt.doctor_user_id) {
      await firebaseService.sendNotification({
        userId: appt.doctor_user_id,
        appointmentId: appt.id,
        type: 'APPOINTMENT_CANCELLED',
        title: `Queue Updated • Token ${appt.token_number} Cancelled`,
        message: `${appt.patient_name || appt.walkin_patient_name || 'Patient'} cancelled appointment (${appt.time_slot}). ${remainingQueue.length} patient(s) remaining in queue.`,
        data: { remainingCount: remainingQueue.length }
      });
    }

    const updated = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    res.json({
      message: 'Appointment cancelled and queue updated.',
      appointment: updated,
      remainingQueueCount: remainingQueue.length
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/appointments/doctor/queue - Doctor (or Admin for a doctorId) queue view
router.get('/doctor/queue', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const doctorId =
      req.user.role === 'doctor' ? req.user.doctorId : Number(req.query.doctorId);
    const date = req.query.date || formatLocalDate();

    if (!doctorId) {
      return res.status(400).json({ error: 'doctorId is required.' });
    }

    const doctor = await db.get(
      `SELECT d.*, u.full_name AS doctor_name, dep.name AS department_name
       FROM doctors d
       JOIN users u ON u.id = d.user_id
       JOIN departments dep ON dep.id = d.department_id
       WHERE d.id = ?`,
      [doctorId]
    );

    const appointments = await db.all(
      `SELECT a.*,
              COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
              COALESCE(pu.phone, a.walkin_patient_phone) AS patient_phone,
              p.age, p.gender, p.blood_group,
              ec.priority_level AS emergency_priority,
              ec.clinical_notes AS emergency_notes
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN users pu ON pu.id = p.user_id
       LEFT JOIN emergency_cases ec ON ec.appointment_id = a.id
       WHERE a.doctor_id = ? AND a.appointment_date = ?
       ORDER BY
         CASE a.status
           WHEN 'In Consultation' THEN 0
           WHEN 'Called' THEN 1
           WHEN 'Waiting' THEN 2
           WHEN 'Completed' THEN 3
           ELSE 4
         END ASC,
         a.is_emergency DESC,
         CASE WHEN a.priority_level > 0 THEN a.priority_level ELSE 99 END ASC,
         a.queue_position ASC,
         a.token_sequence ASC`,
      [doctorId, date]
    );

    const enriched = await attachPrescriptions(appointments);
    res.json({ doctor, date, appointments: enriched });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/doctor/call-next
router.post('/doctor/call-next', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const doctorId =
      req.user.role === 'doctor' ? req.user.doctorId : Number(req.body.doctor_id);
    const date = req.body.date || formatLocalDate();

    if (!doctorId) {
      return res.status(400).json({ error: 'doctor_id is required.' });
    }

    const nextPatient = await db.get(
      `SELECT a.*, p.user_id AS patient_user_id,
              COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
              d.room_number, du.full_name AS doctor_name
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       LEFT JOIN users pu ON pu.id = p.user_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       WHERE a.doctor_id = ? AND a.appointment_date = ? AND a.status = 'Waiting'
       ORDER BY
         a.is_emergency DESC,
         CASE WHEN a.priority_level > 0 THEN a.priority_level ELSE 99 END ASC,
         a.time_slot ASC,
         a.token_sequence ASC
       LIMIT 1`,
      [doctorId, date]
    );

    if (!nextPatient) {
      return res.status(404).json({ error: 'No waiting patients left in the queue.' });
    }

    await db.run(
      `UPDATE appointments
       SET status = 'Called', called_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [nextPatient.id]
    );

    await queueService.recalculateDoctorQueue(doctorId, date);

    if (nextPatient.patient_user_id) {
      await firebaseService.sendNotification({
        userId: nextPatient.patient_user_id,
        appointmentId: nextPatient.id,
        type: 'PATIENT_CALLED',
        title: `Please Proceed Now • Token ${nextPatient.token_number}`,
        message: `Dr. ${nextPatient.doctor_name} is calling Token ${nextPatient.token_number}. Please proceed to Room ${nextPatient.room_number || 'OPD'}.`,
        data: { tokenNumber: nextPatient.token_number, roomNumber: nextPatient.room_number || '' }
      });
    }

    const updated = await db.get(`SELECT * FROM appointments WHERE id = ?`, [nextPatient.id]);
    res.json({ appointment: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/:id/start - Start consultation
router.post('/:id/start', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const appt = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!['Waiting', 'Called'].includes(appt.status)) {
      return res.status(400).json({ error: `Cannot start consultation from status ${appt.status}` });
    }

    await db.run(
      `UPDATE appointments
       SET status = 'In Consultation',
           consultation_started_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [apptId]
    );

    await queueService.recalculateDoctorQueue(appt.doctor_id, appt.appointment_date);
    const updated = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    res.json({ appointment: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/:id/complete - Complete consultation & record duration
router.post('/:id/complete', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const appt = await db.get(
      `SELECT a.*, p.user_id AS patient_user_id, du.full_name AS doctor_name
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       WHERE a.id = ?`,
      [apptId]
    );
    if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (!['Waiting', 'Called', 'In Consultation'].includes(appt.status)) {
      return res.status(400).json({ error: `Cannot complete from status ${appt.status}` });
    }

    let durationMinutes = 12;
    if (appt.consultation_started_at) {
      const startedMs = new Date(
        appt.consultation_started_at + (appt.consultation_started_at.endsWith('Z') ? '' : 'Z')
      ).getTime();
      if (!Number.isNaN(startedMs)) {
        durationMinutes = Math.max(2, Math.round(((Date.now() - startedMs) / 60000) * 10) / 10);
      }
    } else {
      const doc = await db.get(`SELECT avg_consultation_minutes FROM doctors WHERE id = ?`, [appt.doctor_id]);
      durationMinutes = doc ? Number(doc.avg_consultation_minutes) : 15;
    }

    await db.run(
      `UPDATE appointments
       SET status = 'Completed',
           queue_position = 0,
           estimated_wait_minutes = 0,
           consultation_started_at = COALESCE(consultation_started_at, CURRENT_TIMESTAMP),
           consultation_ended_at = CURRENT_TIMESTAMP,
           actual_duration_minutes = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [durationMinutes, apptId]
    );

    await db.run(`UPDATE emergency_cases SET status = 'Resolved' WHERE appointment_id = ?`, [apptId]);
    await queueService.recalculateDoctorQueue(appt.doctor_id, appt.appointment_date);

    if (appt.patient_user_id) {
      await firebaseService.sendNotification({
        userId: appt.patient_user_id,
        appointmentId: appt.id,
        type: 'CONSULTATION_COMPLETED',
        title: `Consultation Completed • Token ${appt.token_number}`,
        message: `Your consultation with Dr. ${appt.doctor_name} has been completed (${durationMinutes} mins). Thank you for visiting QueueLess HMS.`,
        data: { tokenNumber: appt.token_number }
      });
    }

    const updated = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    res.json({ appointment: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/:id/no-show
router.post('/:id/no-show', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const appt = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await db.run(
      `UPDATE appointments
       SET status = 'No-Show', queue_position = 0, estimated_wait_minutes = 0, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [apptId]
    );
    await db.run(`UPDATE emergency_cases SET status = 'Resolved' WHERE appointment_id = ?`, [apptId]);
    await queueService.recalculateDoctorQueue(appt.doctor_id, appt.appointment_date);

    const updated = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    res.json({ appointment: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/emergency - Register & prioritize an emergency case
router.post('/emergency', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const {
      doctor_id,
      patient_id,
      walkin_name,
      walkin_phone,
      priority_level,
      clinical_notes,
      appointment_date
    } = req.body || {};

    const resolvedDoctorId =
      req.user.role === 'doctor' ? req.user.doctorId : Number(doctor_id);
    const targetDate = appointment_date || formatLocalDate();
    const prio = Number(priority_level);

    if (!resolvedDoctorId || ![1, 2, 3].includes(prio) || !clinical_notes) {
      return res.status(400).json({
        error: 'Doctor, valid priority level (1=Critical, 2=Urgent, 3=High), and clinical notes are required.'
      });
    }
    if (!patient_id && !walkin_name) {
      return res.status(400).json({
        error: 'Select an existing patient or enter walk-in emergency patient name.'
      });
    }

    const doctor = await db.get(
      `SELECT d.*, u.full_name AS doctor_name, u.id AS doctor_user_id
       FROM doctors d JOIN users u ON u.id = d.user_id WHERE d.id = ?`,
      [resolvedDoctorId]
    );
    if (!doctor) {
      return res.status(404).json({ error: 'Doctor not found.' });
    }

    const tok = await queueService.generateToken(resolvedDoctorId, targetDate, true);
    const now = new Date();
    const slotStr = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    const insAppt = await db.run(
      `INSERT INTO appointments
        (patient_id, walkin_patient_name, walkin_patient_phone, doctor_id, appointment_date, time_slot,
         token_number, token_sequence, status, is_emergency, priority_level, symptoms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Waiting', 1, ?, ?)`,
      [
        patient_id ? Number(patient_id) : null,
        patient_id ? null : walkin_name,
        patient_id ? null : walkin_phone || null,
        resolvedDoctorId,
        targetDate,
        slotStr,
        tok.tokenNumber,
        tok.tokenSequence,
        prio,
        clinical_notes
      ]
    );

    await db.run(
      `INSERT INTO emergency_cases
        (appointment_id, patient_id, walkin_name, walkin_phone, doctor_id, priority_level, clinical_notes, registered_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        insAppt.lastID,
        patient_id ? Number(patient_id) : null,
        patient_id ? null : walkin_name,
        patient_id ? null : walkin_phone || null,
        resolvedDoctorId,
        prio,
        clinical_notes,
        req.user.id
      ]
    );

    const updatedQueue = await queueService.recalculateDoctorQueue(resolvedDoctorId, targetDate, {
      notifyDelayShift: true,
      delayReason: 'An emergency patient has been prioritized in your doctor queue.'
    });

    const created = updatedQueue.find((a) => a.id === insAppt.lastID);

    // Notify doctor of emergency priority case
    await firebaseService.sendNotification({
      userId: doctor.doctor_user_id,
      appointmentId: insAppt.lastID,
      type: 'EMERGENCY_PRIORITY',
      title: `EMERGENCY ${queueService.PRIORITY_LABELS[prio]} • ${tok.tokenNumber}`,
      message: `Emergency case prioritized: ${walkin_name || 'Registered Patient'} — ${clinical_notes}.`,
      data: { tokenNumber: tok.tokenNumber, priorityLevel: prio }
    });

    if (patient_id) {
      const pat = await db.get(`SELECT user_id FROM patients WHERE id = ?`, [Number(patient_id)]);
      if (pat) {
        await firebaseService.sendNotification({
          userId: pat.user_id,
          appointmentId: insAppt.lastID,
          type: 'EMERGENCY_PRIORITY',
          title: `Emergency Priority Assigned • ${tok.tokenNumber}`,
          message: `You have been prioritized for Dr. ${doctor.doctor_name} (${queueService.PRIORITY_LABELS[prio]}). Queue position: #${created ? created.queue_position : 1}.`,
          data: { tokenNumber: tok.tokenNumber }
        });
      }
    }

    res.status(201).json({ appointment: created, queueLength: updatedQueue.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/appointments/:id/prescription
router.get('/:id/prescription', requireAuth, async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const appt = await db.get(`SELECT * FROM appointments WHERE id = ?`, [apptId]);
    if (!appt) return res.status(404).json({ error: 'Appointment not found.' });

    if (req.user.role === 'patient' && appt.patient_id !== req.user.patientId) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const prescription = await db.get(`SELECT * FROM prescriptions WHERE appointment_id = ?`, [apptId]);
    if (!prescription) {
      return res.json({ prescription: null });
    }
    const medicines = await db.all(
      `SELECT * FROM prescription_medicines WHERE prescription_id = ? ORDER BY id ASC`,
      [prescription.id]
    );
    res.json({ prescription: { ...prescription, medicines } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/appointments/:id/prescription - Doctor adds medicines (from-to date), suggestions & next consultation date
router.post('/:id/prescription', requireAuth, requireRole('doctor', 'admin'), async (req, res) => {
  try {
    const apptId = Number(req.params.id);
    const {
      diagnosis,
      suggestions,
      next_consultation_date,
      medicines = [],
      completeConsultation = false
    } = req.body || {};

    const appt = await db.get(
      `SELECT a.*, p.user_id AS patient_user_id, du.full_name AS doctor_name
       FROM appointments a
       LEFT JOIN patients p ON p.id = a.patient_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       WHERE a.id = ?`,
      [apptId]
    );
    if (!appt) return res.status(404).json({ error: 'Appointment not found.' });
    if (req.user.role === 'doctor' && appt.doctor_id !== req.user.doctorId) {
      return res.status(403).json({ error: 'Doctors can only prescribe for their own appointments.' });
    }

    const cleanMedicines = (Array.isArray(medicines) ? medicines : []).filter(
      (m) => m && m.medicine_name && String(m.medicine_name).trim()
    );
    for (const m of cleanMedicines) {
      if (!m.from_date || !m.to_date) {
        return res.status(400).json({
          error: `Please provide both From Date and To Date for medicine "${m.medicine_name}".`
        });
      }
    }

    const prescriptionId = await db.transaction(async () => {
      const existing = await db.get(`SELECT id FROM prescriptions WHERE appointment_id = ?`, [apptId]);
      let presId;
      if (existing) {
        await db.run(
          `UPDATE prescriptions
           SET diagnosis = ?, suggestions = ?, next_consultation_date = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ?`,
          [diagnosis || null, suggestions || null, next_consultation_date || null, existing.id]
        );
        await db.run(`DELETE FROM prescription_medicines WHERE prescription_id = ?`, [existing.id]);
        presId = existing.id;
      } else {
        const ins = await db.run(
          `INSERT INTO prescriptions (appointment_id, doctor_id, patient_id, diagnosis, suggestions, next_consultation_date)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            apptId,
            appt.doctor_id,
            appt.patient_id || null,
            diagnosis || null,
            suggestions || null,
            next_consultation_date || null
          ]
        );
        presId = ins.lastID;
      }

      for (const m of cleanMedicines) {
        await db.run(
          `INSERT INTO prescription_medicines
            (prescription_id, medicine_name, dosage, frequency, from_date, to_date, instructions)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            presId,
            String(m.medicine_name).trim(),
            m.dosage || null,
            m.frequency || null,
            m.from_date,
            m.to_date,
            m.instructions || null
          ]
        );
      }

      return presId;
    });

    if (completeConsultation && ['Waiting', 'Called', 'In Consultation'].includes(appt.status)) {
      let durationMinutes = 12;
      if (appt.consultation_started_at) {
        const startedMs = new Date(
          appt.consultation_started_at + (appt.consultation_started_at.endsWith('Z') ? '' : 'Z')
        ).getTime();
        if (!Number.isNaN(startedMs)) {
          durationMinutes = Math.max(2, Math.round(((Date.now() - startedMs) / 60000) * 10) / 10);
        }
      } else {
        const doc = await db.get(`SELECT avg_consultation_minutes FROM doctors WHERE id = ?`, [appt.doctor_id]);
        durationMinutes = doc ? Number(doc.avg_consultation_minutes) : 15;
      }
      await db.run(
        `UPDATE appointments
         SET status = 'Completed',
             queue_position = 0,
             estimated_wait_minutes = 0,
             consultation_started_at = COALESCE(consultation_started_at, CURRENT_TIMESTAMP),
             consultation_ended_at = CURRENT_TIMESTAMP,
             actual_duration_minutes = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        [durationMinutes, apptId]
      );
      await db.run(`UPDATE emergency_cases SET status = 'Resolved' WHERE appointment_id = ?`, [apptId]);
      await queueService.recalculateDoctorQueue(appt.doctor_id, appt.appointment_date);
    }

    if (appt.patient_user_id) {
      const nextDateMsg = next_consultation_date
        ? ` Next consultation date: ${next_consultation_date}.`
        : '';
      const medMsg = cleanMedicines.length
        ? ` ${cleanMedicines.length} medicine(s) prescribed.`
        : '';
      const sugMsg = suggestions ? ` Advice: ${suggestions}` : '';

      await firebaseService.sendNotification({
        userId: appt.patient_user_id,
        appointmentId: appt.id,
        type: next_consultation_date ? 'NEXT_CONSULTATION_REMINDER' : 'PRESCRIPTION_ADDED',
        title: next_consultation_date
          ? `Prescription & Follow-Up (${next_consultation_date}) • Dr. ${appt.doctor_name}`
          : `Prescription Added • Dr. ${appt.doctor_name}`,
        message: `Your prescription for Token ${appt.token_number} is ready.${medMsg}${nextDateMsg}${sugMsg}`,
        data: {
          tokenNumber: appt.token_number,
          nextConsultationDate: next_consultation_date || '',
          medicineCount: cleanMedicines.length
        }
      });
    }

    const prescription = await db.get(`SELECT * FROM prescriptions WHERE id = ?`, [prescriptionId]);
    const savedMeds = await db.all(
      `SELECT * FROM prescription_medicines WHERE prescription_id = ? ORDER BY id ASC`,
      [prescriptionId]
    );

    res.status(201).json({
      prescription: { ...prescription, medicines: savedMeds }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
