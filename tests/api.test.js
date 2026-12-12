const fs = require('fs');
const path = require('path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const testDbPath = path.resolve(__dirname, '../data/test_queueless_hms.db');
if (fs.existsSync(testDbPath)) {
  fs.unlinkSync(testDbPath);
}
process.env.DB_PATH = testDbPath;

const app = require('../src/app');
const { seedDatabase } = require('../src/db/seed');
const { formatLocalDate } = require('../src/utils/dateTime');
const { generateTotpCode } = require('../src/utils/totp');

let server;
let baseUrl;

async function req(endpoint, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const resp = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await resp.json().catch(() => ({}));
  return { status: resp.status, data };
}

before(async () => {
  await seedDatabase({ force: true });
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Authentication, RBAC, and Patient Registration', async () => {
  const reg = await req('/api/auth/register', {
    method: 'POST',
    body: {
      full_name: 'Test Patient One',
      email: 'test.patient1@example.com',
      password: 'Password123',
      phone: '9999988888',
      age: 30,
      gender: 'Female'
    }
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.user.role, 'patient');
  assert.ok(reg.data.token);

  // Patient must be blocked from Admin live-queue endpoint
  const forbidden = await req('/api/admin/live-queue', { token: reg.data.token });
  assert.equal(forbidden.status, 403);
});

test('Booking, Conflict Prevention, Cancellation, Queue Recalculation & Admin Live Tracking', async () => {
  const today = formatLocalDate();

  // Register two new patients
  const p1 = await req('/api/auth/register', {
    method: 'POST',
    body: { full_name: 'Queue Patient A', email: 'qa@example.com', password: 'Password123' }
  });
  const p2 = await req('/api/auth/register', {
    method: 'POST',
    body: { full_name: 'Queue Patient B', email: 'qb@example.com', password: 'Password123' }
  });

  // Login as Admin
  const adm = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@queueless.hospital', password: 'Admin@123' }
  });
  assert.equal(adm.status, 200);

  // Pick Orthopedics doctor (id 3 in seeded DB) who starts with 1 appointment today
  const docs = await req('/api/doctors', { token: p1.data.token });
  const ortho = docs.data.doctors.find((d) => d.department_code === 'ORTH');
  assert.ok(ortho);

  const slotsRes = await req(`/api/doctors/${ortho.id}/slots?date=${today}`, { token: p1.data.token });
  const freeSlots = slotsRes.data.slots.filter((s) => s.available);
  assert.ok(freeSlots.length >= 2);

  // Book Patient A
  const b1 = await req('/api/appointments', {
    method: 'POST',
    token: p1.data.token,
    body: {
      doctor_id: ortho.id,
      appointment_date: today,
      time_slot: freeSlots[0].time,
      symptoms: 'Wrist sprain'
    }
  });
  assert.equal(b1.status, 201);
  assert.ok(b1.data.appointment.token_number.startsWith('ORTH-'));

  // Slot conflict check for Patient B on same slot
  const conflict = await req('/api/appointments', {
    method: 'POST',
    token: p2.data.token,
    body: {
      doctor_id: ortho.id,
      appointment_date: today,
      time_slot: freeSlots[0].time
    }
  });
  assert.equal(conflict.status, 409);

  // Book Patient B on next free slot
  const b2 = await req('/api/appointments', {
    method: 'POST',
    token: p2.data.token,
    body: {
      doctor_id: ortho.id,
      appointment_date: today,
      time_slot: freeSlots[1].time,
      symptoms: 'Back ache'
    }
  });
  assert.equal(b2.status, 201);
  const b2PosBefore = b2.data.appointment.queue_position;
  const b2WaitBefore = b2.data.appointment.estimated_wait_minutes;

  // Admin checks live queue headcount
  const liveBefore = await req(`/api/admin/live-queue?date=${today}`, { token: adm.data.token });
  assert.equal(liveBefore.status, 200);
  const orthoQueueBefore = liveBefore.data.doctors.find((d) => d.id === ortho.id);
  assert.equal(orthoQueueBefore.totalInQueue, 3); // 1 seeded + A + B

  // Patient A cancels appointment
  const cancelRes = await req(`/api/appointments/${b1.data.appointment.id}/cancel`, {
    method: 'POST',
    token: p1.data.token,
    body: { reason: 'Unable to travel' }
  });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.appointment.status, 'Cancelled');

  // Verify Patient B's queue position & wait time decreased!
  const p2Appts = await req('/api/appointments/my', { token: p2.data.token });
  const b2After = p2Appts.data.appointments.find((a) => a.id === b2.data.appointment.id);
  assert.equal(b2After.queue_position, b2PosBefore - 1);
  assert.ok(b2After.estimated_wait_minutes < b2WaitBefore);

  // Verify Admin live queue headcount dropped by 1
  const liveAfter = await req(`/api/admin/live-queue?date=${today}`, { token: adm.data.token });
  const orthoQueueAfter = liveAfter.data.doctors.find((d) => d.id === ortho.id);
  assert.equal(orthoQueueAfter.totalInQueue, 2);
});

test('Doctor Queue Control, Emergency Priority & Firebase Notifications', async () => {
  const docLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'sneha.kulkarni@queueless.hospital', password: 'Doctor@123' }
  });
  assert.equal(docLogin.status, 200);

  // Register FCM token for doctor
  const fcmReg = await req('/api/notifications/fcm-token', {
    method: 'POST',
    token: docLogin.data.token,
    body: { token: 'test-fcm-doctor-token-001', device_label: 'Test Runner' }
  });
  assert.equal(fcmReg.status, 200);

  // Register walk-in emergency priority case
  const emg = await req('/api/appointments/emergency', {
    method: 'POST',
    token: docLogin.data.token,
    body: {
      walkin_name: 'Emergency Walkin Test',
      walkin_phone: '9000011111',
      priority_level: 1,
      clinical_notes: 'Severe arrhythmia'
    }
  });
  assert.equal(emg.status, 201);
  assert.ok(emg.data.appointment.token_number.startsWith('EMG-'));

  // Doctor calls next patient -> must call an emergency patient ahead of normal waiting patients
  const callNext = await req('/api/appointments/doctor/call-next', {
    method: 'POST',
    token: docLogin.data.token,
    body: {}
  });
  assert.equal(callNext.status, 200);
  assert.equal(callNext.data.appointment.is_emergency, 1);

  // Check Firebase notifications & Admin Reports
  const adm = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@queueless.hospital', password: 'Admin@123' }
  });
  const fbLogs = await req('/api/notifications/logs', { token: adm.data.token });
  assert.equal(fbLogs.status, 200);
  assert.ok(fbLogs.data.logs.length > 0);
  assert.ok(fbLogs.data.tokens.some((t) => t.token === 'test-fcm-doctor-token-001'));

  const rep = await req('/api/admin/reports?period=weekly', { token: adm.data.token });
  assert.equal(rep.status, 200);
  assert.ok(rep.data.totals.total_appointments >= 5);
  assert.ok(rep.data.totals.cancelled_count >= 1);
  assert.ok(rep.data.totals.emergency_count >= 1);
});

test('Admin Firebase OTP Login, Patient Forgot Password & 12-Hour Crowd Slots', async () => {
  const today = formatLocalDate();

  // 1. Admin Firebase OTP & Authenticator App Login (including itsparsupatil444@gmail.com)
  const otpReq = await req('/api/auth/admin/send-otp', {
    method: 'POST',
    body: { identifier: 'itsparsupatil444@gmail.com' }
  });
  assert.equal(otpReq.status, 200);
  assert.ok(otpReq.data.otpPreview);
  assert.ok(otpReq.data.authenticatorSetup && otpReq.data.authenticatorSetup.secret);

  const totpCode = generateTotpCode(otpReq.data.authenticatorSetup.secret);
  const otpVerify = await req('/api/auth/admin/verify-otp', {
    method: 'POST',
    body: { identifier: 'itsparsupatil444@gmail.com', otp: totpCode }
  });
  assert.equal(otpVerify.status, 200);
  assert.equal(otpVerify.data.user.role, 'admin');
  assert.equal(otpVerify.data.user.email, 'itsparsupatil444@gmail.com');
  const admToken = otpVerify.data.token;

  // 2. Patient Forgot Password -> Reset -> Login with new password
  const forgotReq = await req('/api/auth/forgot-password', {
    method: 'POST',
    body: { email: 'test.patient1@example.com' }
  });
  assert.equal(forgotReq.status, 200);
  assert.ok(forgotReq.data.otpPreview);

  const resetRes = await req('/api/auth/reset-password', {
    method: 'POST',
    body: {
      email: 'test.patient1@example.com',
      otp: forgotReq.data.otpPreview,
      newPassword: 'NewPassword@456'
    }
  });
  assert.equal(resetRes.status, 200);

  const loginNew = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'test.patient1@example.com', password: 'NewPassword@456', expectedRole: 'patient' }
  });
  assert.equal(loginNew.status, 200);

  // 3. Public Doctors with Demo Images, 12-hour slots & crowd level coloring
  const pubDocs = await req('/api/doctors/public');
  assert.equal(pubDocs.status, 200);
  assert.ok(pubDocs.data.doctors.length >= 4);
  assert.ok(pubDocs.data.doctors[0].image_url);

  const docs = await req('/api/doctors', { token: loginNew.data.token });
  const cardDoc = docs.data.doctors.find((d) => d.department_code === 'CARD');
  assert.ok(cardDoc.image_url);
  const slotsRes = await req(`/api/doctors/${cardDoc.id}/slots?date=${today}`, {
    token: loginNew.data.token
  });
  assert.equal(slotsRes.status, 200);
  assert.ok(slotsRes.data.doctor.image_url);
  assert.ok(slotsRes.data.slots.length > 0);
  assert.ok(/AM|PM/.test(slotsRes.data.slots[0].display_time));
  assert.ok(['low', 'moderate', 'high'].includes(slotsRes.data.slots[0].crowd_level));

  // Verify 09:xx hour has 3+ booked patients -> high crowd level
  const nineAmSlot = slotsRes.data.slots.find((s) => s.time.startsWith('09:'));
  assert.equal(nineAmSlot.crowd_level, 'high');

  // 4. Regular Admin (itsparsupatil444@gmail.com) is blocked from creating Admins, allowed to create Patients
  const blockedAdmin = await req('/api/admin/admins', {
    method: 'POST',
    token: admToken,
    body: {
      full_name: 'Blocked Admin',
      email: 'blocked.admin@queueless.hospital',
      password: 'Password123'
    }
  });
  assert.equal(blockedAdmin.status, 403);

  // Hospital Administrator (admin@queueless.hospital) logs in with password & creates another Admin
  const superLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@queueless.hospital', password: 'Admin@123', expectedRole: 'admin' }
  });
  assert.equal(superLogin.status, 200);
  assert.equal(superLogin.data.user.is_super_admin, true);

  const newAdmin = await req('/api/admin/admins', {
    method: 'POST',
    token: superLogin.data.token,
    body: {
      full_name: 'Second Hospital Admin',
      email: 'admin2@queueless.hospital',
      phone: '9822000099',
      password: 'Admin2@123'
    }
  });
  assert.equal(newAdmin.status, 201);
  assert.equal(newAdmin.data.admin.role, 'admin');

  const newPat = await req('/api/admin/patients', {
    method: 'POST',
    token: admToken,
    body: {
      full_name: 'Admin Created Patient',
      email: 'adm.patient@example.com',
      password: 'Patient@999',
      phone: '9876543210',
      age: 41,
      gender: 'Male',
      blood_group: 'O+'
    }
  });
  assert.equal(newPat.status, 201);
  assert.equal(newPat.data.patient.full_name, 'Admin Created Patient');

  // 5. Admin Separate Patient List Per Doctor & Filtered Reports
  const docLists = await req(`/api/admin/doctor-patient-lists?date=${today}`, { token: admToken });
  assert.equal(docLists.status, 200);
  assert.ok(docLists.data.doctors.length >= 4);

  const filteredRep = await req(
    `/api/admin/reports?period=custom&startDate=${today}&endDate=${today}&departmentId=${cardDoc.department_id}&doctorId=${cardDoc.id}`,
    { token: admToken }
  );
  assert.equal(filteredRep.status, 200);
  assert.ok(Array.isArray(filteredRep.data.appointments));
});

test('Doctor Prescription with Medicines Date Range, Suggestions & Next Consultation Notification', async () => {
  const today = formatLocalDate();
  const docLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'rajesh.deshmukh@queueless.hospital', password: 'Doctor@123', expectedRole: 'doctor' }
  });
  assert.equal(docLogin.status, 200);

  const queueRes = await req(`/api/appointments/doctor/queue?date=${today}`, {
    token: docLogin.data.token
  });
  const targetAppt = queueRes.data.appointments.find((a) => a.patient_id !== null && a.status !== 'Cancelled');
  assert.ok(targetAppt);

  const presRes = await req(`/api/appointments/${targetAppt.id}/prescription`, {
    method: 'POST',
    token: docLogin.data.token,
    body: {
      diagnosis: 'Acute viral rhinitis',
      next_consultation_date: '2026-12-20',
      suggestions: 'Drink warm fluids and take steam inhalation twice daily.',
      medicines: [
        {
          medicine_name: 'Paracetamol 500mg',
          dosage: '1 Tablet',
          frequency: '1-0-1',
          from_date: today,
          to_date: '2026-12-16',
          instructions: 'After meals'
        }
      ],
      completeConsultation: true
    }
  });
  assert.equal(presRes.status, 201);
  assert.equal(presRes.data.prescription.next_consultation_date, '2026-12-20');
  assert.equal(presRes.data.prescription.medicines.length, 1);

  // Verify patient sees prescription & notification on their dashboard
  const patLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'kabir.singh@patient.in', password: 'Patient@123', expectedRole: 'patient' }
  });
  assert.equal(patLogin.status, 200);

  const myAppts = await req('/api/appointments/my', { token: patLogin.data.token });
  const prescribedAppt = myAppts.data.appointments.find((a) => a.id === targetAppt.id);
  assert.ok(prescribedAppt.prescription);
  assert.equal(prescribedAppt.prescription.next_consultation_date, '2026-12-20');
  assert.equal(prescribedAppt.prescription.medicines[0].from_date, today);
  assert.equal(prescribedAppt.prescription.medicines[0].to_date, '2026-12-16');

  const notifs = await req('/api/notifications', { token: patLogin.data.token });
  assert.ok(
    notifs.data.notifications.some((n) => n.type === 'NEXT_CONSULTATION_REMINDER' && n.message.includes('2026-12-20'))
  );
});

test('Doctor Authenticator App Login & Admin Doctor Email Management', async () => {
  // 1. Admin logs in via OTP
  const otpReq = await req('/api/auth/admin/send-otp', {
    method: 'POST',
    body: { identifier: 'itsparsupatil444@gmail.com' }
  });
  const admVerify = await req('/api/auth/admin/verify-otp', {
    method: 'POST',
    body: { identifier: 'itsparsupatil444@gmail.com', otp: otpReq.data.otpPreview }
  });
  assert.equal(admVerify.status, 200);
  const admToken = admVerify.data.token;

  // 2. Admin lists doctors with emails & authenticator secrets
  const docList = await req('/api/admin/doctors', { token: admToken });
  assert.equal(docList.status, 200);
  const targetDoc = docList.data.doctors.find((d) => d.email === 'vikram.mehta@queueless.hospital');
  assert.ok(targetDoc);
  assert.ok(targetDoc.totp_secret);

  // 3. Admin updates doctor email
  const updateDoc = await req(`/api/admin/doctors/${targetDoc.id}`, {
    method: 'PUT',
    token: admToken,
    body: {
      email: 'dr.vikram.updated@queueless.hospital',
      room_number: 'OPD-112'
    }
  });
  assert.equal(updateDoc.status, 200);
  assert.equal(updateDoc.data.doctor.email, 'dr.vikram.updated@queueless.hospital');
  assert.equal(updateDoc.data.doctor.room_number, 'OPD-112');

  // 4. Doctor sets up & logs in via Authenticator App using updated email
  const docSetup = await req('/api/auth/doctor/authenticator-setup', {
    method: 'POST',
    body: { email: 'dr.vikram.updated@queueless.hospital' }
  });
  assert.equal(docSetup.status, 200);
  assert.ok(docSetup.data.authenticatorSetup.secret);

  const docTotp = generateTotpCode(docSetup.data.authenticatorSetup.secret);
  const docLoginTotp = await req('/api/auth/doctor/verify-otp', {
    method: 'POST',
    body: { email: 'dr.vikram.updated@queueless.hospital', otp: docTotp }
  });
  assert.equal(docLoginTotp.status, 200);
  assert.equal(docLoginTotp.data.user.role, 'doctor');
  assert.equal(docLoginTotp.data.user.email, 'dr.vikram.updated@queueless.hospital');

  // 5. Verify 15 days of patient appointments with at least 50 patients per day
  const monthRep = await req('/api/admin/reports?period=monthly', { token: admToken });
  assert.equal(monthRep.status, 200);
  assert.ok(monthRep.data.dailyTrend.length >= 15);
  for (const day of monthRep.data.dailyTrend) {
    assert.ok(day.total_appointments >= 50, `Expected >=50 appointments on ${day.appointment_date}, got ${day.total_appointments}`);
  }
});

test('Hospital Administrator vs Regular Admin Permissions & Full CRUD (Admins, Doctors, Patients)', async () => {
  // Hospital Administrator logs in with password (just like Doctor login)
  const superLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'admin@queueless.hospital', password: 'Admin@123', expectedRole: 'admin' }
  });
  assert.equal(superLogin.status, 200);
  assert.equal(superLogin.data.user.is_super_admin, true);
  const superToken = superLogin.data.token;

  // Admin Authenticator setup endpoint (matching Doctor Authenticator)
  const admAuthSetup = await req('/api/auth/admin/authenticator-setup', {
    method: 'POST',
    body: { email: 'itsparsupatil444@gmail.com' }
  });
  assert.equal(admAuthSetup.status, 200);
  assert.ok(admAuthSetup.data.authenticatorSetup.secret);

  // Regular Admin logs in via password
  const regAdmLogin = await req('/api/auth/login', {
    method: 'POST',
    body: { email: 'itsparsupatil444@gmail.com', password: 'Admin@123', expectedRole: 'admin' }
  });
  assert.equal(regAdmLogin.status, 200);
  assert.equal(regAdmLogin.data.user.is_super_admin, false);
  const regAdmToken = regAdmLogin.data.token;

  // Hospital Administrator creates, updates, and deletes an Admin
  const createdAdm = await req('/api/admin/admins', {
    method: 'POST',
    token: superToken,
    body: {
      full_name: 'Temp Sub Admin',
      email: 'temp.subadmin@queueless.hospital',
      phone: '9822009999',
      password: 'Password123'
    }
  });
  assert.equal(createdAdm.status, 201);
  const subAdmId = createdAdm.data.admin.id;

  // Regular Admin CANNOT update or delete Admins (403)
  const regUpdateAdm = await req(`/api/admin/admins/${subAdmId}`, {
    method: 'PUT',
    token: regAdmToken,
    body: { full_name: 'Hacked' }
  });
  assert.equal(regUpdateAdm.status, 403);

  const regDelAdm = await req(`/api/admin/admins/${subAdmId}`, {
    method: 'DELETE',
    token: regAdmToken
  });
  assert.equal(regDelAdm.status, 403);

  // Hospital Administrator updates and deletes that Admin
  const superUpdAdm = await req(`/api/admin/admins/${subAdmId}`, {
    method: 'PUT',
    token: superToken,
    body: { full_name: 'Updated Sub Admin', phone: '9822008888' }
  });
  assert.equal(superUpdAdm.status, 200);
  assert.equal(superUpdAdm.data.admin.full_name, 'Updated Sub Admin');

  const superDelAdm = await req(`/api/admin/admins/${subAdmId}`, {
    method: 'DELETE',
    token: superToken
  });
  assert.equal(superDelAdm.status, 200);

  // Regular Admin CAN create, update, and delete Doctors & Patients
  const samplePngBase64 =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  const depts = await req('/api/doctors/departments', { token: regAdmToken });
  const createdDoc = await req('/api/admin/doctors', {
    method: 'POST',
    token: regAdmToken,
    body: {
      full_name: 'Dr. Temp Test',
      email: 'dr.temp@queueless.hospital',
      password: 'Password123',
      department_id: depts.data.departments[0].id,
      specialization: 'Test Specialist',
      image_data: samplePngBase64
    }
  });
  assert.equal(createdDoc.status, 201);
  assert.ok(createdDoc.data.doctor.image_url.startsWith('/image/uploads/doc-'));
  const uploadedPath1 = path.resolve(__dirname, '../public', createdDoc.data.doctor.image_url.slice(1));
  assert.ok(fs.existsSync(uploadedPath1));

  // Hospital Administrator updates doctor image
  const updImg = await req(`/api/admin/doctors/${createdDoc.data.doctor.id}/image`, {
    method: 'PUT',
    token: superToken,
    body: { image_data: samplePngBase64 }
  });
  assert.equal(updImg.status, 200);
  assert.notEqual(updImg.data.doctor.image_url, createdDoc.data.doctor.image_url);
  assert.equal(fs.existsSync(uploadedPath1), false);
  const uploadedPath2 = path.resolve(__dirname, '../public', updImg.data.doctor.image_url.slice(1));
  assert.ok(fs.existsSync(uploadedPath2));

  // Regular Admin deletes doctor image
  const delImg = await req(`/api/admin/doctors/${createdDoc.data.doctor.id}/image`, {
    method: 'DELETE',
    token: regAdmToken
  });
  assert.equal(delImg.status, 200);
  assert.equal(delImg.data.doctor.image_url, null);
  assert.equal(fs.existsSync(uploadedPath2), false);

  const delDoc = await req(`/api/admin/doctors/${createdDoc.data.doctor.id}`, {
    method: 'DELETE',
    token: regAdmToken
  });
  assert.equal(delDoc.status, 200);

  const createdPat = await req('/api/admin/patients', {
    method: 'POST',
    token: regAdmToken,
    body: {
      full_name: 'Temp Patient',
      email: 'temp.pat@example.com',
      password: 'Password123',
      age: 28,
      gender: 'Female'
    }
  });
  assert.equal(createdPat.status, 201);

  const updatedPat = await req(`/api/admin/patients/${createdPat.data.patient.id}`, {
    method: 'PUT',
    token: regAdmToken,
    body: { full_name: 'Temp Patient Updated', age: 29, blood_group: 'B+' }
  });
  assert.equal(updatedPat.status, 200);
  assert.equal(updatedPat.data.patient.full_name, 'Temp Patient Updated');
  assert.equal(updatedPat.data.patient.age, 29);

  const delPat = await req(`/api/admin/patients/${createdPat.data.patient.id}`, {
    method: 'DELETE',
    token: regAdmToken
  });
  assert.equal(delPat.status, 200);
});
