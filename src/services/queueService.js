const db = require('../db/database');
const firebaseService = require('./firebaseService');
const { formatLocalDate, timeToMinutes, minutesToTime, nowTimeMinutes } = require('../utils/dateTime');

const PRIORITY_LABELS = {
  1: 'Critical (Level 1)',
  2: 'Urgent (Level 2)',
  3: 'High (Level 3)'
};

async function computeDoctorAvgDuration(doctorId) {
  const doctor = await db.get(`SELECT * FROM doctors WHERE id = ?`, [doctorId]);
  if (!doctor) return 15;

  const stats = await db.get(
    `SELECT AVG(actual_duration_minutes) AS avg_dur, COUNT(*) AS cnt
     FROM (
       SELECT actual_duration_minutes
       FROM appointments
       WHERE doctor_id = ?
         AND status = 'Completed'
         AND actual_duration_minutes IS NOT NULL
         AND actual_duration_minutes BETWEEN 2 AND 120
       ORDER BY consultation_ended_at DESC
       LIMIT 30
     )`,
    [doctorId]
  );

  const computed =
    stats && stats.cnt > 0 && stats.avg_dur
      ? Number(Number(stats.avg_dur).toFixed(1))
      : Number(doctor.slot_duration_minutes || 15);

  await db.run(`UPDATE doctors SET avg_consultation_minutes = ? WHERE id = ?`, [computed, doctorId]);
  return computed;
}

async function generateToken(doctorId, appointmentDate, isEmergency = false) {
  const doctor = await db.get(
    `SELECT d.*, dep.code AS dept_code
     FROM doctors d
     JOIN departments dep ON dep.id = d.department_id
     WHERE d.id = ?`,
    [doctorId]
  );
  if (!doctor) {
    throw new Error('Doctor not found');
  }

  const seqRow = await db.get(
    `SELECT COALESCE(MAX(token_sequence), 0) AS max_seq
     FROM appointments
     WHERE doctor_id = ? AND appointment_date = ?`,
    [doctorId, appointmentDate]
  );
  const nextSeq = (seqRow ? seqRow.max_seq : 0) + 1;
  const padded = String(nextSeq).padStart(3, '0');
  const prefix = isEmergency ? `EMG-${doctor.dept_code}` : doctor.dept_code;
  return {
    tokenNumber: `${prefix}-${padded}`,
    tokenSequence: nextSeq
  };
}

async function dispatchApproachingReminder(appt, doctorInfo, aheadCount, estWait) {
  if (!appt.patient_user_id) return;

  if (aheadCount > 0 && aheadCount <= 2) {
    const existingTwo = await db.get(
      `SELECT id FROM reminder_dispatches WHERE appointment_id = ? AND reminder_key = 'TWO_AHEAD'`,
      [appt.id]
    );
    if (!existingTwo) {
      await db.run(
        `INSERT OR IGNORE INTO reminder_dispatches (appointment_id, reminder_key) VALUES (?, 'TWO_AHEAD')`,
        [appt.id]
      );
      await firebaseService.sendNotification({
        userId: appt.patient_user_id,
        appointmentId: appt.id,
        type: 'APPROACHING_TURN',
        title: `Turn Approaching • Token ${appt.token_number}`,
        message: `Only ${aheadCount} patient${aheadCount === 1 ? '' : 's'} ahead of you for Dr. ${doctorInfo.doctor_name} (Room ${doctorInfo.room_number || 'OPD'}). Est. wait: ~${estWait} mins.`,
        data: {
          tokenNumber: appt.token_number,
          aheadCount,
          estWait
        }
      });
    }
  }

  if (estWait > 0 && estWait <= 15) {
    const existing15 = await db.get(
      `SELECT id FROM reminder_dispatches WHERE appointment_id = ? AND reminder_key = 'APPROACHING_15M'`,
      [appt.id]
    );
    if (!existing15) {
      await db.run(
        `INSERT OR IGNORE INTO reminder_dispatches (appointment_id, reminder_key) VALUES (?, 'APPROACHING_15M')`,
        [appt.id]
      );
      await firebaseService.sendNotification({
        userId: appt.patient_user_id,
        appointmentId: appt.id,
        type: 'VISIT_REMINDER',
        title: `Consultation in ~${estWait} mins`,
        message: `Token ${appt.token_number} with Dr. ${doctorInfo.doctor_name} is expected around ${appt.estimated_consultation_time}. Please proceed to the waiting area.`,
        data: {
          tokenNumber: appt.token_number,
          estWait
        }
      });
    }
  }
}

/**
 * Recalculates queue_position, estimated_wait_minutes, and estimated_consultation_time
 * for all active appointments of a doctor on a given date, and dispatches smart reminders.
 */
async function recalculateDoctorQueue(doctorId, appointmentDate, options = {}) {
  const { notifyDelayShift = false, delayReason = '' } = options;
  const avgDuration = await computeDoctorAvgDuration(doctorId);

  const doctorInfo = await db.get(
    `SELECT d.id, d.room_number, d.start_time, u.full_name AS doctor_name
     FROM doctors d
     JOIN users u ON u.id = d.user_id
     WHERE d.id = ?`,
    [doctorId]
  );
  if (!doctorInfo) return [];

  const activeRows = await db.all(
    `SELECT a.*,
            p.user_id AS patient_user_id,
            COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name
     FROM appointments a
     LEFT JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users pu ON pu.id = p.user_id
     WHERE a.doctor_id = ?
       AND a.appointment_date = ?
       AND a.status IN ('In Consultation', 'Called', 'Waiting')
     ORDER BY
       CASE a.status
         WHEN 'In Consultation' THEN 0
         WHEN 'Called' THEN 1
         ELSE 2
       END ASC,
       a.is_emergency DESC,
       CASE WHEN a.priority_level > 0 THEN a.priority_level ELSE 99 END ASC,
       a.time_slot ASC,
       a.token_sequence ASC`,
    [doctorId, appointmentDate]
  );

  const today = formatLocalDate();
  const isToday = appointmentDate === today;
  const currentMin = isToday ? Math.max(nowTimeMinutes(), timeToMinutes(doctorInfo.start_time)) : timeToMinutes(doctorInfo.start_time);

  let cumulativeWait = 0;
  let waitingPositionCounter = 0;
  const updatedRows = [];

  for (let i = 0; i < activeRows.length; i++) {
    const row = activeRows[i];
    const prevWait = Number(row.estimated_wait_minutes || 0);
    let position = 0;
    let estWait = 0;

    if (row.status === 'In Consultation') {
      position = 0;
      estWait = 0;
      let elapsed = 0;
      if (row.consultation_started_at) {
        const startedMs = new Date(row.consultation_started_at + (row.consultation_started_at.endsWith('Z') ? '' : 'Z')).getTime();
        if (!Number.isNaN(startedMs)) {
          elapsed = Math.max(0, (Date.now() - startedMs) / 60000);
        }
      }
      const remaining = Math.max(2, Math.round(avgDuration - elapsed));
      cumulativeWait += remaining;
    } else if (row.status === 'Called') {
      waitingPositionCounter += 1;
      position = waitingPositionCounter;
      estWait = Math.round(cumulativeWait);
      cumulativeWait += avgDuration;
    } else {
      // Waiting
      waitingPositionCounter += 1;
      position = waitingPositionCounter;
      estWait = Math.round(cumulativeWait);
      cumulativeWait += avgDuration;
    }

    const estTime = minutesToTime(currentMin + estWait);

    await db.run(
      `UPDATE appointments
       SET queue_position = ?,
           estimated_wait_minutes = ?,
           estimated_consultation_time = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [position, estWait, estTime, row.id]
    );

    const updated = {
      ...row,
      queue_position: position,
      estimated_wait_minutes: estWait,
      estimated_consultation_time: estTime
    };
    updatedRows.push(updated);

    if (row.status === 'Waiting' && isToday) {
      const aheadCount = i; // includes In Consultation, Called, and Waiting ahead
      await dispatchApproachingReminder(updated, doctorInfo, aheadCount, estWait);

      if (notifyDelayShift && row.patient_user_id && !row.is_emergency && estWait > prevWait) {
        await firebaseService.sendNotification({
          userId: row.patient_user_id,
          appointmentId: row.id,
          type: 'QUEUE_DELAY',
          title: `Queue Update • Token ${row.token_number}`,
          message: `${delayReason ? delayReason + ' ' : ''}Your updated queue position is #${position} with an estimated wait of ~${estWait} mins (around ${estTime}).`,
          data: {
            tokenNumber: row.token_number,
            queuePosition: position,
            estimatedWaitMinutes: estWait
          }
        });
      }
    }
  }

  firebaseService.broadcastGlobalEvent('queue_updated', {
    doctorId: Number(doctorId),
    appointmentDate,
    activeCount: updatedRows.length
  });

  return updatedRows;
}

async function getLiveQueueOverview(dateStr = formatLocalDate()) {
  const doctors = await db.all(
    `SELECT d.id, d.room_number, d.specialization, d.avg_consultation_minutes, d.is_available,
            d.start_time, d.end_time, u.full_name AS doctor_name, dep.name AS department_name, dep.code AS dept_code
     FROM doctors d
     JOIN users u ON u.id = d.user_id
     JOIN departments dep ON dep.id = d.department_id
     WHERE u.is_active = 1
     ORDER BY dep.name ASC, u.full_name ASC`
  );

  const appointments = await db.all(
    `SELECT a.*,
            COALESCE(pu.full_name, a.walkin_patient_name) AS patient_name,
            COALESCE(pu.phone, a.walkin_patient_phone) AS patient_phone
     FROM appointments a
     LEFT JOIN patients p ON p.id = a.patient_id
     LEFT JOIN users pu ON pu.id = p.user_id
     WHERE a.appointment_date = ?
     ORDER BY
       CASE a.status
         WHEN 'In Consultation' THEN 0
         WHEN 'Called' THEN 1
         WHEN 'Waiting' THEN 2
         ELSE 3
       END ASC,
       a.is_emergency DESC,
       CASE WHEN a.priority_level > 0 THEN a.priority_level ELSE 99 END ASC,
       a.queue_position ASC,
       a.token_sequence ASC`,
    [dateStr]
  );

  const summary = {
    date: dateStr,
    totalInQueue: 0,
    totalWaiting: 0,
    totalCalled: 0,
    totalInConsultation: 0,
    totalCompleted: 0,
    totalCancelled: 0,
    totalEmergencyActive: 0
  };

  const byDoctor = doctors.map((doc) => {
    const docAppts = appointments.filter((a) => a.doctor_id === doc.id);
    const inConsultation = docAppts.find((a) => a.status === 'In Consultation') || null;
    const called = docAppts.filter((a) => a.status === 'Called');
    const waiting = docAppts.filter((a) => a.status === 'Waiting');
    const completed = docAppts.filter((a) => a.status === 'Completed');
    const cancelled = docAppts.filter((a) => a.status === 'Cancelled');
    const activeQueue = docAppts.filter((a) => ['In Consultation', 'Called', 'Waiting'].includes(a.status));
    const emergencyActive = activeQueue.filter((a) => a.is_emergency === 1).length;

    summary.totalInConsultation += inConsultation ? 1 : 0;
    summary.totalCalled += called.length;
    summary.totalWaiting += waiting.length;
    summary.totalCompleted += completed.length;
    summary.totalCancelled += cancelled.length;
    summary.totalEmergencyActive += emergencyActive;
    summary.totalInQueue += activeQueue.length;

    const lastInQueue = activeQueue[activeQueue.length - 1];
    const estimatedClearanceMinutes = lastInQueue
      ? Math.round((lastInQueue.estimated_wait_minutes || 0) + Number(doc.avg_consultation_minutes || 15))
      : 0;

    return {
      ...doc,
      currentToken: inConsultation ? inConsultation.token_number : called[0] ? called[0].token_number : null,
      currentPatientName: inConsultation
        ? inConsultation.patient_name
        : called[0]
          ? called[0].patient_name
          : null,
      inConsultationCount: inConsultation ? 1 : 0,
      calledCount: called.length,
      waitingCount: waiting.length,
      totalInQueue: activeQueue.length,
      emergencyCount: emergencyActive,
      completedCount: completed.length,
      cancelledCount: cancelled.length,
      estimatedClearanceMinutes,
      queue: activeQueue
    };
  });

  return { summary, doctors: byDoctor };
}

module.exports = {
  PRIORITY_LABELS,
  computeDoctorAvgDuration,
  generateToken,
  recalculateDoctorQueue,
  getLiveQueueOverview
};
