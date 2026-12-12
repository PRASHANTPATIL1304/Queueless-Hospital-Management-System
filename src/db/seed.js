const bcrypt = require('bcryptjs');
const db = require('./database');
const { initializeSchema } = require('./schema');
const queueService = require('../services/queueService');
const { formatLocalDate, addDays, minutesToTime } = require('../utils/dateTime');
const { generateBase32Secret } = require('../utils/totp');

async function ensureRequiredAdmins() {
  const adminHash = bcrypt.hashSync('Admin@123', 10);
  const requiredAdmins = [
    { name: 'Hospital Administrator', email: 'admin@queueless.hospital', phone: '9822000001', isSuperAdmin: 1 },
    { name: 'Prashant Patil', email: 'itsparsupatil444@gmail.com', phone: '9822000002', isSuperAdmin: 0 }
  ];

  for (const adm of requiredAdmins) {
    const existing = await db.get(
      `SELECT id, role, totp_secret, is_super_admin FROM users WHERE LOWER(email) = ?`,
      [adm.email]
    );
    if (!existing) {
      await db.run(
        `INSERT INTO users (full_name, email, password_hash, role, phone, totp_secret, is_super_admin)
         VALUES (?, ?, ?, 'admin', ?, ?, ?)`,
        [adm.name, adm.email, adminHash, adm.phone, generateBase32Secret(), adm.isSuperAdmin]
      );
    } else {
      const updates = [];
      const params = [];
      if (!existing.totp_secret) {
        updates.push('totp_secret = ?');
        params.push(generateBase32Secret());
      }
      if (adm.isSuperAdmin === 1 && !existing.is_super_admin) {
        updates.push('is_super_admin = 1');
      }
      if (updates.length) {
        params.push(existing.id);
        await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, params);
      }
    }
  }

  const missingSecrets = await db.all(
    `SELECT id FROM users WHERE role IN ('admin', 'doctor') AND (totp_secret IS NULL OR totp_secret = '')`
  );
  for (const row of missingSecrets) {
    await db.run(`UPDATE users SET totp_secret = ? WHERE id = ?`, [generateBase32Secret(), row.id]);
  }
}

async function seedDatabase({ force = false } = {}) {
  await initializeSchema();

  const existingUsers = await db.get(`SELECT COUNT(*) AS cnt FROM users`);
  if (!force && existingUsers && existingUsers.cnt > 0) {
    await ensureRequiredAdmins();
    return { seeded: false, message: 'Database already populated' };
  }

  if (force) {
    await db.exec(`
      DELETE FROM prescription_medicines;
      DELETE FROM prescriptions;
      DELETE FROM otp_codes;
      DELETE FROM reminder_dispatches;
      DELETE FROM notifications;
      DELETE FROM fcm_tokens;
      DELETE FROM emergency_cases;
      DELETE FROM appointments;
      DELETE FROM doctors;
      DELETE FROM patients;
      DELETE FROM departments;
      DELETE FROM users;
    `);
  }

  // 1. Departments
  const depts = [
    { name: 'Cardiology', code: 'CARD', description: 'Heart & Vascular Care', floor: '2nd Floor' },
    { name: 'General Medicine', code: 'GENM', description: 'Primary & Internal Medicine', floor: 'Ground Floor' },
    { name: 'Orthopedics', code: 'ORTH', description: 'Bone, Joint & Spine Care', floor: '1st Floor' },
    { name: 'Pediatrics', code: 'PEDI', description: 'Child & Adolescent Health', floor: '1st Floor' }
  ];

  const deptIds = {};
  for (const dep of depts) {
    const res = await db.run(
      `INSERT INTO departments (name, code, description, floor) VALUES (?, ?, ?, ?)`,
      [dep.name, dep.code, dep.description, dep.floor]
    );
    deptIds[dep.code] = res.lastID;
  }

  // 2. Admin Users (including itsparsupatil444@gmail.com with Authenticator TOTP secret)
  await ensureRequiredAdmins();
  const adminResRow = await db.get(`SELECT id FROM users WHERE email = 'admin@queueless.hospital'`);
  const adminRes = { lastID: adminResRow.id };

  // 3. Doctors
  const docHash = bcrypt.hashSync('Doctor@123', 10);
  const doctorsData = [
    {
      name: 'Dr. Sneha Kulkarni',
      email: 'sneha.kulkarni@queueless.hospital',
      phone: '9822001001',
      dept: 'CARD',
      spec: 'Senior Cardiologist',
      qual: 'MD, DM (Cardiology)',
      room: 'OPD-201',
      slot: 15,
      image: '/image/doc-1.jpg'
    },
    {
      name: 'Dr. Rajesh Deshmukh',
      email: 'rajesh.deshmukh@queueless.hospital',
      phone: '9822001002',
      dept: 'GENM',
      spec: 'Consultant Physician',
      qual: 'MBBS, MD (General Medicine)',
      room: 'OPD-102',
      slot: 10,
      image: '/image/doc-2.jpg'
    },
    {
      name: 'Dr. Ananya Joshi',
      email: 'ananya.joshi@queueless.hospital',
      phone: '9822001003',
      dept: 'ORTH',
      spec: 'Orthopedic Surgeon',
      qual: 'MBBS, MS (Ortho)',
      room: 'OPD-105',
      slot: 15,
      image: '/image/doc-3.jpg'
    },
    {
      name: 'Dr. Vikram Mehta',
      email: 'vikram.mehta@queueless.hospital',
      phone: '9822001004',
      dept: 'PEDI',
      spec: 'Pediatrician',
      qual: 'MBBS, MD (Pediatrics)',
      room: 'OPD-108',
      slot: 12,
      image: '/image/doc-4.jpg'
    }
  ];

  const doctorIds = [];
  for (const doc of doctorsData) {
    const uRes = await db.run(
      `INSERT INTO users (full_name, email, password_hash, role, phone, totp_secret) VALUES (?, ?, ?, 'doctor', ?, ?)`,
      [doc.name, doc.email, docHash, doc.phone, generateBase32Secret()]
    );
    const dRes = await db.run(
      `INSERT INTO doctors (user_id, department_id, specialization, qualification, room_number, image_url, slot_duration_minutes, avg_consultation_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [uRes.lastID, deptIds[doc.dept], doc.spec, doc.qual, doc.room, doc.image, doc.slot, doc.slot]
    );
    doctorIds.push({ id: dRes.lastID, userId: uRes.lastID, dept: doc.dept, name: doc.name });
  }

  // 4. Patients (60 realistic patient profiles)
  const patHash = bcrypt.hashSync('Patient@123', 10);
  const basePatients = [
    { name: 'Aarav Sharma', email: 'aarav.sharma@patient.in', phone: '9811002001', age: 34, gender: 'Male', blood: 'B+', addr: 'Kothrud, Pune' },
    { name: 'Priya Nair', email: 'priya.nair@patient.in', phone: '9811002002', age: 29, gender: 'Female', blood: 'O+', addr: 'Shivajinagar, Pune' },
    { name: 'Rohan Verma', email: 'rohan.verma@patient.in', phone: '9811002003', age: 45, gender: 'Male', blood: 'A+', addr: 'Baner, Pune' },
    { name: 'Meera Kulkarni', email: 'meera.kulkarni@patient.in', phone: '9811002004', age: 52, gender: 'Female', blood: 'AB+', addr: 'Deccan, Pune' },
    { name: 'Kabir Singh', email: 'kabir.singh@patient.in', phone: '9811002005', age: 8, gender: 'Male', blood: 'O+', addr: 'Aundh, Pune' },
    { name: 'Neha Gupta', email: 'neha.gupta@patient.in', phone: '9811002006', age: 38, gender: 'Female', blood: 'A-', addr: 'Karve Nagar, Pune' }
  ];

  const firstNames = [
    'Aditya', 'Snehal', 'Omkar', 'Pooja', 'Siddharth', 'Tanvi', 'Nikhil', 'Rutuja', 'Kunal', 'Shruti',
    'Pranav', 'Ankita', 'Varun', 'Sayali', 'Tejas', 'Manasi', 'Gaurav', 'Komal', 'Harsh', 'Dipali',
    'Saurabh', 'Vaishnavi', 'Yash', 'Mrunal', 'Akash', 'Pallavi', 'Swapnil', 'Roshni'
  ];
  const lastNames = [
    'Jadhav', 'Patil', 'Kulkarni', 'Deshmukh', 'Joshi', 'Gokhale', 'Shinde', 'More', 'Pawar', 'Chavan',
    'Bhosale', 'Kamble', 'Sane', 'Apte', 'Bhat', 'Naik', 'Rane', 'Sawant', 'Mane', 'Gaikwad'
  ];
  const bloodGroups = ['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-'];
  const areas = ['Kothrud, Pune', 'Deccan, Pune', 'Baner, Pune', 'Wakad, Pune', 'Aundh, Pune', 'Viman Nagar, Pune', 'Hadapsar, Pune', 'Katraj, Pune'];

  const patientsData = [...basePatients];
  for (let i = 7; i <= 60; i++) {
    const fn = firstNames[(i - 7) % firstNames.length];
    const ln = lastNames[(i * 3) % lastNames.length];
    const gender = i % 2 === 0 ? 'Female' : 'Male';
    patientsData.push({
      name: `${fn} ${ln}`,
      email: `patient${i}@patient.in`,
      phone: `981100${String(2000 + i).padStart(4, '0')}`,
      age: 12 + ((i * 7) % 62),
      gender,
      blood: bloodGroups[i % bloodGroups.length],
      addr: areas[i % areas.length]
    });
  }

  const patientIds = [];
  await db.transaction(async () => {
    for (const pat of patientsData) {
      const uRes = await db.run(
        `INSERT INTO users (full_name, email, password_hash, role, phone) VALUES (?, ?, ?, 'patient', ?)`,
        [pat.name, pat.email, patHash, pat.phone]
      );
      const pRes = await db.run(
        `INSERT INTO patients (user_id, age, gender, blood_group, address, emergency_contact)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [uRes.lastID, pat.age, pat.gender, pat.blood, pat.addr, '9800000000']
      );
      patientIds.push({ id: pRes.lastID, userId: uRes.lastID, name: pat.name });
    }
  });

  const today = formatLocalDate();
  const docTokenCounter = new Map();
  function nextToken(docIdx, dateStr, isEmg) {
    const doc = doctorIds[docIdx];
    const key = `${doc.id}:${dateStr}`;
    const seq = (docTokenCounter.get(key) || 0) + 1;
    docTokenCounter.set(key, seq);
    const padded = String(seq).padStart(3, '0');
    return {
      tokenNumber: `${isEmg ? 'EMG-' + doc.dept : doc.dept}-${padded}`,
      tokenSequence: seq
    };
  }

  const symptomsByDept = {
    CARD: ['BP checkup', 'Chest discomfort', 'ECG follow-up', 'Palpitations', 'Cardiac screening'],
    GENM: ['Viral fever', 'Headache & fatigue', 'Throat infection', 'Routine checkup', 'Stomach ache'],
    ORTH: ['Knee pain', 'Lower back strain', 'Shoulder stiffness', 'Joint follow-up', 'Sprain assessment'],
    PEDI: ['Pediatric fever', 'Vaccination review', 'Cough & cold', 'Growth checkup', 'Ear ache']
  };

  // 5. 14 Past Days Historical Appointments (54 patients/day = 756 historical appointments)
  await db.transaction(async () => {
    for (let daysAgo = -14; daysAgo <= -1; daysAgo++) {
      const dStr = addDays(today, daysAgo);
      const dailyTotal = 54; // > 50 patients/day

      for (let idx = 0; idx < dailyTotal; idx++) {
        const docIdx = idx % doctorIds.length;
        const doc = doctorIds[docIdx];
        const slotIndexInDoc = Math.floor(idx / doctorIds.length); // 0..13
        const slotMinutes = 9 * 60 + slotIndexInDoc * 15; // 09:00 .. 12:15 (unique per doc per day)
        const slot = minutesToTime(slotMinutes);
        const pat = patientIds[(idx + Math.abs(daysAgo) * 5) % patientIds.length];

        const isEmergency = idx === 4 || idx === 29 ? 1 : 0;
        const prio = isEmergency ? ((idx % 2) + 1) : 0;
        let status = 'Completed';
        if (!isEmergency && idx % 9 === 8) status = 'Cancelled';
        else if (!isEmergency && idx % 23 === 22) status = 'No-Show';

        const tok = nextToken(docIdx, dStr, isEmergency === 1);
        const dur = status === 'Completed' ? 8 + ((idx + Math.abs(daysAgo)) % 11) : null;
        const startIso = `${dStr}T${slot}:00`;
        const deptSyms = symptomsByDept[doc.dept];
        const sym = isEmergency
          ? `Emergency triage • ${deptSyms[idx % deptSyms.length]}`
          : deptSyms[idx % deptSyms.length];

        await db.run(
          `INSERT INTO appointments
            (patient_id, doctor_id, appointment_date, time_slot, token_number, token_sequence, status,
             is_emergency, priority_level, estimated_wait_minutes, symptoms,
             consultation_started_at, consultation_ended_at, actual_duration_minutes, cancellation_reason, cancelled_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            pat.id,
            doc.id,
            dStr,
            slot,
            tok.tokenNumber,
            tok.tokenSequence,
            status,
            isEmergency,
            prio,
            status === 'Cancelled' ? 0 : 10 + (slotIndexInDoc * 4),
            sym,
            status === 'Completed' ? startIso : null,
            status === 'Completed' ? startIso : null,
            dur,
            status === 'Cancelled' ? 'Patient rescheduled' : null,
            status === 'Cancelled' ? 'patient' : null
          ]
        );
      }
    }
  });

  // 6. Today's Data (54 total appointments today: 7 active live queue + 47 completed/cancelled earlier slots)
  const todayAppointments = [
    { docIdx: 0, patIdx: 0, slot: '09:00', status: 'In Consultation', emg: 0, prio: 0, sym: 'Chest discomfort & BP check' },
    { docIdx: 0, patIdx: 1, slot: '09:15', status: 'Waiting', emg: 0, prio: 0, sym: 'ECG review' },
    { docIdx: 0, patIdx: 2, slot: '09:30', status: 'Waiting', emg: 0, prio: 0, sym: 'Routine cardiac screening' },
    { docIdx: 0, patIdx: 3, slot: '09:45', status: 'Waiting', emg: 1, prio: 1, sym: 'Acute chest tightness (Emergency)' },
    { docIdx: 1, patIdx: 4, slot: '09:00', status: 'In Consultation', emg: 0, prio: 0, sym: 'Seasonal fever' },
    { docIdx: 1, patIdx: 5, slot: '09:15', status: 'Waiting', emg: 0, prio: 0, sym: 'Migraine & fatigue' },
    { docIdx: 2, patIdx: 2, slot: '10:00', status: 'Waiting', emg: 0, prio: 0, sym: 'Knee pain follow-up' }
  ];

  // Add 47 earlier completed/cancelled slots for today (keeping early morning & test slots open)
  const todayCompletedSlots = [
    // Doc 0 (CARD): 12 earlier slots (13:00..15:45)
    ...Array.from({ length: 12 }, (_, k) => ({
      docIdx: 0,
      patIdx: (10 + k) % patientIds.length,
      slot: minutesToTime(13 * 60 + k * 15),
      status: k === 10 ? 'Cancelled' : 'Completed',
      emg: 0,
      prio: 0,
      sym: symptomsByDept.CARD[k % 5],
      dur: k === 10 ? null : 11 + (k % 7)
    })),
    // Doc 1 (GENM): 12 earlier slots (13:00..15:45)
    ...Array.from({ length: 12 }, (_, k) => ({
      docIdx: 1,
      patIdx: (22 + k) % patientIds.length,
      slot: minutesToTime(13 * 60 + k * 15),
      status: k === 9 ? 'Cancelled' : 'Completed',
      emg: 0,
      prio: 0,
      sym: symptomsByDept.GENM[k % 5],
      dur: k === 9 ? null : 9 + (k % 5)
    })),
    // Doc 2 (ORTH): 11 earlier slots (13:00..15:30) leaving 09:00..12:45 (except 10:00) open for tests
    ...Array.from({ length: 11 }, (_, k) => ({
      docIdx: 2,
      patIdx: (34 + k) % patientIds.length,
      slot: minutesToTime(13 * 60 + k * 15),
      status: k === 8 ? 'Cancelled' : 'Completed',
      emg: 0,
      prio: 0,
      sym: symptomsByDept.ORTH[k % 5],
      dur: k === 8 ? null : 13 + (k % 6)
    })),
    // Doc 3 (PEDI): 12 earlier slots (13:00..15:45)
    ...Array.from({ length: 12 }, (_, k) => ({
      docIdx: 3,
      patIdx: (45 + k) % patientIds.length,
      slot: minutesToTime(13 * 60 + k * 15),
      status: k === 7 ? 'Cancelled' : 'Completed',
      emg: 0,
      prio: 0,
      sym: symptomsByDept.PEDI[k % 5],
      dur: k === 7 ? null : 10 + (k % 5)
    }))
  ];

  await db.transaction(async () => {
    for (const item of [...todayAppointments, ...todayCompletedSlots]) {
      const doc = doctorIds[item.docIdx];
      const pat = patientIds[item.patIdx];
      const tok = nextToken(item.docIdx, today, item.emg === 1);
      const startIso = `${today}T${item.slot}:00`;
      const ins = await db.run(
        `INSERT INTO appointments
          (patient_id, doctor_id, appointment_date, time_slot, token_number, token_sequence, status,
           is_emergency, priority_level, symptoms, consultation_started_at, consultation_ended_at,
           actual_duration_minutes, cancellation_reason, cancelled_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          pat.id,
          doc.id,
          today,
          item.slot,
          tok.tokenNumber,
          tok.tokenSequence,
          item.status,
          item.emg,
          item.prio,
          item.sym,
          item.status === 'In Consultation'
            ? new Date(Date.now() - 4 * 60000).toISOString()
            : item.status === 'Completed'
              ? startIso
              : null,
          item.status === 'Completed' ? startIso : null,
          item.dur || null,
          item.status === 'Cancelled' ? 'Schedule conflict' : null,
          item.status === 'Cancelled' ? 'patient' : null
        ]
      );

      if (item.emg === 1) {
        await db.run(
          `INSERT INTO emergency_cases
            (appointment_id, patient_id, doctor_id, priority_level, clinical_notes, registered_by_user_id, status)
           VALUES (?, ?, ?, ?, ?, ?, 'Active')`,
          [ins.lastID, pat.id, doc.id, item.prio, item.sym, adminRes.lastID]
        );
      }
    }
  });

  // Recalculate all doctors' queues for today
  for (const doc of doctorIds) {
    await queueService.recalculateDoctorQueue(doc.id, today);
  }

  // Seed demo FCM token & initial notification for Aarav Sharma so Firebase UI shows live records
  await db.run(
    `INSERT INTO fcm_tokens (user_id, token, device_label, platform) VALUES (?, ?, 'Chrome Web (Demo)', 'web')`,
    [patientIds[0].userId, 'demo-fcm-token-aarav-web-001']
  );

  await db.run(
    `INSERT INTO notifications (user_id, type, title, message, firebase_status, firebase_message_id)
     VALUES (?, 'BOOKING_CONFIRMED', 'Welcome to QueueLess HMS', 'Your Firebase push notification channel is active for real-time queue alerts and visit reminders.', 'simulated_fcm', 'projects/queueless-hms/messages/seed-001')`,
    [patientIds[0].userId]
  );

  // Seed a sample prescription with medicine date range, suggestions, and next consultation date
  const sampleCompleted = await db.get(
    `SELECT * FROM appointments WHERE patient_id = ? AND status = 'Completed' ORDER BY id ASC LIMIT 1`,
    [patientIds[0].id]
  );
  if (sampleCompleted) {
    const nextConsultDate = addDays(today, 7);
    const pRes = await db.run(
      `INSERT INTO prescriptions (appointment_id, doctor_id, patient_id, diagnosis, suggestions, next_consultation_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        sampleCompleted.id,
        sampleCompleted.doctor_id,
        patientIds[0].id,
        'Mild hypertension & routine cardiac evaluation',
        'Reduce salt intake, walk 30 mins daily, and monitor blood pressure every morning.',
        nextConsultDate
      ]
    );
    await db.run(
      `INSERT INTO prescription_medicines (prescription_id, medicine_name, dosage, frequency, from_date, to_date, instructions)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [pRes.lastID, 'Amlodipine 5mg', '1 Tablet', '0-0-1 (Night)', today, nextConsultDate, 'After dinner']
    );
    await db.run(
      `INSERT INTO prescription_medicines (prescription_id, medicine_name, dosage, frequency, from_date, to_date, instructions)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [pRes.lastID, 'Atorvastatin 10mg', '1 Tablet', '0-0-1 (Bedtime)', today, addDays(today, 14), 'Take with water']
    );
  }

  return { seeded: true, message: 'Sample hospital data seeded successfully' };
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  seedDatabase({ force })
    .then((res) => {
      console.log(res);
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}

module.exports = { seedDatabase };
