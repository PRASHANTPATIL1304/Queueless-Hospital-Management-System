const db = require('./database');

async function initializeSchema() {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('patient', 'doctor', 'admin')),
      phone TEXT,
      totp_secret TEXT,
      is_super_admin INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS patients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      age INTEGER,
      gender TEXT,
      blood_group TEXT,
      address TEXT,
      emergency_contact TEXT,
      medical_notes TEXT
    );

    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      code TEXT UNIQUE NOT NULL,
      description TEXT,
      floor TEXT
    );

    CREATE TABLE IF NOT EXISTS doctors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      department_id INTEGER NOT NULL REFERENCES departments(id),
      specialization TEXT NOT NULL,
      qualification TEXT,
      room_number TEXT,
      image_url TEXT,
      available_days TEXT NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat',
      start_time TEXT NOT NULL DEFAULT '09:00',
      end_time TEXT NOT NULL DEFAULT '17:00',
      slot_duration_minutes INTEGER NOT NULL DEFAULT 15,
      avg_consultation_minutes REAL NOT NULL DEFAULT 15.0,
      is_available INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id INTEGER REFERENCES patients(id) ON DELETE CASCADE,
      walkin_patient_name TEXT,
      walkin_patient_phone TEXT,
      doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
      appointment_date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      token_number TEXT NOT NULL,
      token_sequence INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Waiting'
        CHECK(status IN ('Waiting', 'Called', 'In Consultation', 'Completed', 'Cancelled', 'No-Show')),
      is_emergency INTEGER NOT NULL DEFAULT 0,
      priority_level INTEGER NOT NULL DEFAULT 0,
      queue_position INTEGER NOT NULL DEFAULT 0,
      estimated_wait_minutes INTEGER NOT NULL DEFAULT 0,
      estimated_consultation_time TEXT,
      symptoms TEXT,
      cancellation_reason TEXT,
      cancelled_by TEXT,
      cancelled_at DATETIME,
      called_at DATETIME,
      consultation_started_at DATETIME,
      consultation_ended_at DATETIME,
      actual_duration_minutes REAL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS emergency_cases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER UNIQUE REFERENCES appointments(id) ON DELETE CASCADE,
      patient_id INTEGER REFERENCES patients(id) ON DELETE SET NULL,
      walkin_name TEXT,
      walkin_phone TEXT,
      doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
      priority_level INTEGER NOT NULL CHECK(priority_level IN (1, 2, 3)),
      clinical_notes TEXT NOT NULL,
      registered_by_user_id INTEGER NOT NULL REFERENCES users(id),
      status TEXT NOT NULL DEFAULT 'Active' CHECK(status IN ('Active', 'Resolved')),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS fcm_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT 'Web Browser',
      platform TEXT NOT NULL DEFAULT 'web',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_seen_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, token)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      appointment_id INTEGER REFERENCES appointments(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      firebase_status TEXT NOT NULL DEFAULT 'pending',
      firebase_message_id TEXT,
      firebase_payload TEXT,
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reminder_dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
      reminder_key TEXT NOT NULL,
      sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(appointment_id, reminder_key)
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK(purpose IN ('admin_firebase_otp', 'patient_password_reset')),
      code TEXT NOT NULL,
      expires_at DATETIME NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS prescriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      appointment_id INTEGER UNIQUE NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
      doctor_id INTEGER NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
      patient_id INTEGER REFERENCES patients(id) ON DELETE CASCADE,
      diagnosis TEXT,
      suggestions TEXT,
      next_consultation_date TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS prescription_medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      prescription_id INTEGER NOT NULL REFERENCES prescriptions(id) ON DELETE CASCADE,
      medicine_name TEXT NOT NULL,
      dosage TEXT,
      frequency TEXT,
      from_date TEXT NOT NULL,
      to_date TEXT NOT NULL,
      instructions TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_appointments_doc_date
      ON appointments(doctor_id, appointment_date, status);
    CREATE INDEX IF NOT EXISTS idx_appointments_patient
      ON appointments(patient_id, appointment_date);
    CREATE INDEX IF NOT EXISTS idx_notifications_user
      ON notifications(user_id, is_read, created_at);
    CREATE INDEX IF NOT EXISTS idx_otp_user_purpose
      ON otp_codes(user_id, purpose, used);
    CREATE INDEX IF NOT EXISTS idx_prescriptions_patient
      ON prescriptions(patient_id, created_at);
  `);

  const userCols = await db.all(`PRAGMA table_info(users)`);
  if (!userCols.some((c) => c.name === 'totp_secret')) {
    await db.exec(`ALTER TABLE users ADD COLUMN totp_secret TEXT;`);
  }
  if (!userCols.some((c) => c.name === 'is_super_admin')) {
    await db.exec(`ALTER TABLE users ADD COLUMN is_super_admin INTEGER NOT NULL DEFAULT 0;`);
  }
  const docCols = await db.all(`PRAGMA table_info(doctors)`);
  if (!docCols.some((c) => c.name === 'image_url')) {
    await db.exec(`ALTER TABLE doctors ADD COLUMN image_url TEXT;`);
  }
}

module.exports = { initializeSchema };
