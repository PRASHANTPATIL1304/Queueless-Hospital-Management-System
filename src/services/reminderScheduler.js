const db = require('../db/database');
const firebaseService = require('./firebaseService');
const { formatLocalDate, timeToMinutes, nowTimeMinutes } = require('../utils/dateTime');

let timerHandle = null;

async function runReminderSweep() {
  try {
    const today = formatLocalDate();
    const nowMin = nowTimeMinutes();

    const rows = await db.all(
      `SELECT a.*,
              p.user_id AS patient_user_id,
              d.room_number,
              du.full_name AS doctor_name
       FROM appointments a
       JOIN patients p ON p.id = a.patient_id
       JOIN doctors d ON d.id = a.doctor_id
       JOIN users du ON du.id = d.user_id
       WHERE a.appointment_date = ?
         AND a.status = 'Waiting'
         AND p.user_id IS NOT NULL`,
      [today]
    );

    for (const row of rows) {
      const slotMin = timeToMinutes(row.time_slot);
      const minsUntilSlot = slotMin - nowMin;

      // 60-minute advance hospital visit reminder
      if (minsUntilSlot > 15 && minsUntilSlot <= 60) {
        const sent = await db.get(
          `SELECT id FROM reminder_dispatches WHERE appointment_id = ? AND reminder_key = 'VISIT_REMINDER_60M'`,
          [row.id]
        );
        if (!sent) {
          await db.run(
            `INSERT OR IGNORE INTO reminder_dispatches (appointment_id, reminder_key) VALUES (?, 'VISIT_REMINDER_60M')`,
            [row.id]
          );
          await firebaseService.sendNotification({
            userId: row.patient_user_id,
            appointmentId: row.id,
            type: 'VISIT_REMINDER',
            title: `Hospital Visit Reminder • Token ${row.token_number}`,
            message: `Your appointment with Dr. ${row.doctor_name} (${row.time_slot}) is coming up within the hour. Current queue position: #${row.queue_position}.`,
            data: { tokenNumber: row.token_number }
          });
        }
      }
    }
  } catch (err) {
    console.error('[ReminderScheduler] Error during sweep:', err.message);
  }
}

function startReminderScheduler() {
  if (timerHandle) return;
  runReminderSweep();
  timerHandle = setInterval(runReminderSweep, 60 * 1000);
}

function stopReminderScheduler() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}

module.exports = {
  runReminderSweep,
  startReminderScheduler,
  stopReminderScheduler
};
