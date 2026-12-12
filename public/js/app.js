(() => {
  const state = {
    user: null,
    eventSource: null,
    cancelTargetId: null,
    prescribeTargetAppt: null,
    lastReportData: null,
    departments: [],
    doctors: [],
    admins: [],
    patients: [],
    patientAppointments: [],
    doctorAppointments: [],
    expandedDoctorIds: new Set()
  };

  function todayStr() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function addDaysStr(dateStr, deltaDays) {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    dt.setDate(dt.getDate() + deltaDays);
    const yy = dt.getFullYear();
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  function formatTime12h(hhmm) {
    if (!hhmm || !String(hhmm).includes(':')) return hhmm || '';
    const [rawH, rawM] = String(hhmm).split(':').map(Number);
    const period = rawH >= 12 ? 'PM' : 'AM';
    const h12 = rawH % 12 === 0 ? 12 : rawH % 12;
    return `${String(h12).padStart(2, '0')}:${String(rawM).padStart(2, '0')} ${period}`;
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function api(url, options = {}) {
    const opts = {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      credentials: 'same-origin',
      ...options
    };
    const resp = await fetch(url, opts);
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Request failed (${resp.status})`);
    }
    return data;
  }

  function showToast(title, message, variant = 'primary') {
    const container = document.getElementById('toastContainer');
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const bgClass =
      variant === 'danger'
        ? 'text-bg-danger'
        : variant === 'success'
          ? 'text-bg-success'
          : variant === 'warning'
            ? 'text-bg-warning'
            : 'text-bg-dark';

    const html = `
      <div id="${id}" class="toast align-items-center ${bgClass} border-0 shadow" role="alert">
        <div class="d-flex">
          <div class="toast-body">
            <div class="fw-bold">${escapeHtml(title)}</div>
            <div class="small">${escapeHtml(message)}</div>
          </div>
          <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
        </div>
      </div>`;
    container.insertAdjacentHTML('beforeend', html);
    const el = document.getElementById(id);
    const toast = new bootstrap.Toast(el, { delay: 5000 });
    toast.show();
    el.addEventListener('hidden.bs.toast', () => el.remove());
  }

  function statusBadge(status) {
    const map = {
      Waiting: 'bg-warning-subtle text-warning-emphasis border border-warning-subtle',
      Called: 'bg-info-subtle text-info-emphasis border border-info-subtle',
      'In Consultation': 'bg-primary text-white',
      Completed: 'bg-success-subtle text-success-emphasis border border-success-subtle',
      Cancelled: 'bg-danger-subtle text-danger-emphasis border border-danger-subtle',
      'No-Show': 'bg-secondary-subtle text-secondary-emphasis'
    };
    return `<span class="status-badge ${map[status] || 'bg-light text-dark'}">${escapeHtml(status)}</span>`;
  }

  function priorityBadge(level) {
    if (!level) return '';
    const labels = { 1: 'CRITICAL', 2: 'URGENT', 3: 'HIGH' };
    return `<span class="badge bg-danger ms-1"><i class="bi bi-heart-pulse-fill me-1"></i>${labels[level] || 'EMERGENCY'}</span>`;
  }

  // ==================== AUTH & SESSION ====================
  async function checkSession() {
    try {
      const data = await api('/api/auth/me');
      onAuthenticated(data.user);
    } catch {
      showAuthView();
    }
  }

  function showAuthView() {
    state.user = null;
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    document.getElementById('mainNavbar').classList.add('d-none');
    document.getElementById('appShell').classList.add('d-none');
    document.getElementById('authView').classList.remove('d-none');
    loadPublicLandingData();
  }

  async function loadPublicLandingData() {
    try {
      const data = await api('/api/doctors/public');
      if (data.stats) {
        if (data.stats.doctor_count) {
          document.getElementById('statDoctorsCount').textContent = `${data.stats.doctor_count}+`;
        }
        if (data.stats.patient_count) {
          document.getElementById('statPatientsCount').textContent = `${data.stats.patient_count}+`;
        }
        if (data.stats.dept_count) {
          document.getElementById('statDeptsCount').textContent = `${data.stats.dept_count}+`;
        }
      }
      if (data.doctors && data.doctors.length) {
        const grid = document.getElementById('landingDoctorsGrid');
        grid.innerHTML = data.doctors
          .map(
            (d) => `
            <div class="mm-doctor-box">
              <img src="${escapeHtml(d.image_url || '/image/doc-default.svg')}" alt="${escapeHtml(d.full_name)}" />
              <h3>${escapeHtml(d.full_name)}</h3>
              <span>${escapeHtml(d.specialization)} • ${escapeHtml(d.department_name)}</span>
              <div class="small text-muted mt-1">Room ${escapeHtml(d.room_number || 'OPD')}</div>
              <div class="mm-share">
                <a href="#appointment" class="fab fa-facebook-f"></a>
                <a href="#appointment" class="fab fa-twitter"></a>
                <a href="#appointment" class="fab fa-instagram"></a>
                <a href="#appointment" class="fab fa-linkedin"></a>
              </div>
              <button type="button" class="mm-btn open-patient-auth-btn mt-3">
                book appointment <span class="fas fa-chevron-right"></span>
              </button>
            </div>`
          )
          .join('');
        grid.querySelectorAll('.open-patient-auth-btn').forEach((btn) => {
          btn.addEventListener('click', () => openAuthModal('patient', 'login'));
        });
      }
    } catch {
      // keep static fallback doctors if offline
    }
  }

  function openAuthModal(role = 'patient', patientMode = 'login') {
    const modalEl = document.getElementById('authModal');
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);

    if (role === 'patient') {
      bootstrap.Tab.getOrCreateInstance(document.getElementById('patientAuthTabBtn')).show();
      const isReg = patientMode === 'register';
      document.getElementById('patientLoginSubView').classList.toggle('d-none', isReg);
      document.getElementById('patientRegisterSubView').classList.toggle('d-none', !isReg);
      document.getElementById('showPatientLoginSubBtn').className = isReg ? 'btn btn-outline-primary' : 'btn btn-primary';
      document.getElementById('showPatientRegisterSubBtn').className = isReg ? 'btn btn-primary' : 'btn btn-outline-primary';
    } else if (role === 'doctor') {
      bootstrap.Tab.getOrCreateInstance(document.getElementById('doctorAuthTabBtn')).show();
    } else if (role === 'admin') {
      bootstrap.Tab.getOrCreateInstance(document.getElementById('adminAuthTabBtn')).show();
    }

    modal.show();
  }

  function onAuthenticated(user) {
    state.user = user;
    const authModalEl = document.getElementById('authModal');
    const authModalInst = bootstrap.Modal.getInstance(authModalEl);
    if (authModalInst) authModalInst.hide();

    document.getElementById('authView').classList.add('d-none');
    document.getElementById('mainNavbar').classList.remove('d-none');
    document.getElementById('appShell').classList.remove('d-none');

    document.getElementById('navRoleBadge').textContent =
      user.role === 'admin' && user.is_super_admin ? 'HOSPITAL ADMINISTRATOR' : user.role;
    document.getElementById('navUserName').textContent = user.full_name;

    document.getElementById('patientPortal').classList.add('d-none');
    document.getElementById('doctorPortal').classList.add('d-none');
    document.getElementById('adminPortal').classList.add('d-none');

    connectEventStream();
    setupFirebasePushRegistration();
    loadNotifications();

    if (user.role === 'patient') {
      document.getElementById('patientPortal').classList.remove('d-none');
      initPatientPortal();
    } else if (user.role === 'doctor') {
      document.getElementById('doctorPortal').classList.remove('d-none');
      initDoctorPortal();
    } else if (user.role === 'admin') {
      document.getElementById('adminPortal').classList.remove('d-none');
      initAdminPortal();
    }
  }

  function connectEventStream() {
    if (state.eventSource) state.eventSource.close();
    const es = new EventSource('/api/notifications/stream');

    es.addEventListener('notification', (ev) => {
      const notif = JSON.parse(ev.data);
      showToast(notif.title, notif.message, notif.type === 'EMERGENCY_PRIORITY' ? 'danger' : 'primary');
      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification(notif.title, { body: notif.message });
        } catch {
          // ignore browser notification errors
        }
      }
      loadNotifications();
      if (state.user && state.user.role === 'patient') {
        loadPatientAppointments();
      }
    });

    es.addEventListener('queue_updated', () => {
      if (!state.user) return;
      if (state.user.role === 'patient') loadPatientAppointments();
      if (state.user.role === 'doctor') loadDoctorQueue();
      if (state.user.role === 'admin') {
        loadAdminLiveQueue();
        loadAdminDoctorPatientLists();
      }
    });

    state.eventSource = es;
  }

  // ==================== FIREBASE NOTIFICATION SYSTEM ====================
  async function setupFirebasePushRegistration() {
    try {
      const statusData = await api('/api/notifications/firebase-status');
      const fb = statusData.firebase;
      document.getElementById('drawerFirebaseModeText').textContent = fb.adminSdkReady
        ? 'Firebase Admin SDK Live (FCM)'
        : 'FCM Simulation + Real-Time Web Push Active';

      let localToken = localStorage.getItem(`qhms_fcm_token_${state.user.id}`);
      if (!localToken) {
        localToken = `web-fcm-${state.user.id}-${Math.random().toString(36).slice(2, 10)}`;
        localStorage.setItem(`qhms_fcm_token_${state.user.id}`, localToken);
      }

      if (fb.webConfigReady && 'serviceWorker' in navigator && window.firebase) {
        try {
          if (!firebase.apps.length) firebase.initializeApp(fb.webConfig);
          const messaging = firebase.messaging();
          const swReg = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
          const realToken = await messaging.getToken({
            vapidKey: fb.webConfig.vapidKey || undefined,
            serviceWorkerRegistration: swReg
          });
          if (realToken) localToken = realToken;
        } catch {
          // Fallback to local device token
        }
      }

      await api('/api/notifications/fcm-token', {
        method: 'POST',
        body: JSON.stringify({
          token: localToken,
          device_label: navigator.userAgent.includes('Chrome') ? 'Chrome Web Browser' : 'Web Browser',
          platform: 'web'
        })
      });
    } catch {
      // ignore setup failures
    }
  }

  async function loadNotifications() {
    try {
      const data = await api('/api/notifications');
      const badge = document.getElementById('notifBadgeCount');
      if (data.unreadCount > 0) {
        badge.textContent = data.unreadCount;
        badge.classList.remove('d-none');
      } else {
        badge.classList.add('d-none');
      }

      const list = document.getElementById('notificationsList');
      if (!data.notifications.length) {
        list.innerHTML = `<div class="p-4 text-center text-muted small">No notifications yet.</div>`;
        return;
      }

      list.innerHTML = data.notifications
        .map(
          (n) => `
          <div class="list-group-item ${n.is_read ? 'notif-item-read' : 'notif-item-unread'} py-3">
            <div class="d-flex justify-content-between align-items-start gap-2">
              <div class="fw-semibold small">${escapeHtml(n.title)}</div>
              <span class="badge bg-light text-dark border" style="font-size:0.65rem;">
                ${escapeHtml(n.firebase_status)}
              </span>
            </div>
            <div class="small text-secondary mt-1">${escapeHtml(n.message)}</div>
            <div class="d-flex justify-content-between align-items-center mt-2">
              <span class="text-muted" style="font-size:0.72rem;">${escapeHtml(n.created_at)}</span>
              ${
                n.is_read
                  ? ''
                  : `<button class="btn btn-link btn-sm p-0 text-decoration-none mark-read-btn" data-id="${n.id}">Mark read</button>`
              }
            </div>
          </div>`
        )
        .join('');

      list.querySelectorAll('.mark-read-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          await api(`/api/notifications/${btn.dataset.id}/read`, { method: 'POST' });
          loadNotifications();
        });
      });
    } catch {
      // ignore
    }
  }

  // ==================== PATIENT PORTAL ====================
  async function initPatientPortal() {
    document.getElementById('bookDate').value = todayStr();
    document.getElementById('bookDate').min = todayStr();
    fillPatientProfileForm();
    await loadDepartmentsAndDoctors();
    await loadPatientAppointments();
  }

  function fillPatientProfileForm() {
    const u = state.user;
    const p = u.profile || {};
    document.getElementById('profName').value = u.full_name || '';
    document.getElementById('profPhone').value = u.phone || '';
    document.getElementById('profAge').value = p.age || '';
    document.getElementById('profGender').value = p.gender || '';
    document.getElementById('profBlood').value = p.blood_group || '';
    document.getElementById('profEmergencyContact').value = p.emergency_contact || '';
    document.getElementById('profAddress').value = p.address || '';
    document.getElementById('profNotes').value = p.medical_notes || '';
  }

  async function loadDepartmentsAndDoctors() {
    const [depRes, docRes] = await Promise.all([
      api('/api/doctors/departments'),
      api(`/api/doctors?date=${encodeURIComponent(todayStr())}`)
    ]);
    state.departments = depRes.departments;
    state.doctors = docRes.doctors;

    const deptSel = document.getElementById('bookDeptFilter');
    deptSel.innerHTML =
      `<option value="">All Departments</option>` +
      state.departments.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join('');

    renderBookableDoctors();
  }

  function renderBookableDoctors() {
    const deptFilter = document.getElementById('bookDeptFilter').value;
    const search = document.getElementById('bookDocSearch').value.trim().toLowerCase();

    const filtered = state.doctors.filter((d) => {
      if (deptFilter && String(d.department_id) !== deptFilter) return false;
      if (
        search &&
        !d.full_name.toLowerCase().includes(search) &&
        !d.specialization.toLowerCase().includes(search) &&
        !d.department_name.toLowerCase().includes(search)
      ) {
        return false;
      }
      return true;
    });

    const container = document.getElementById('doctorsListContainer');
    if (!filtered.length) {
      container.innerHTML = `<div class="col-12 text-muted small">No matching doctors found.</div>`;
      return;
    }

    container.innerHTML = filtered
      .map(
        (d) => `
        <div class="col-md-6">
          <div class="border rounded-3 p-3 h-100 d-flex flex-column justify-content-between ${d.is_available ? 'bg-white' : 'bg-light opacity-75'}">
            <div>
              <div class="d-flex justify-content-between align-items-start mb-2">
                <span class="badge bg-primary-subtle text-primary">${escapeHtml(d.department_name)}</span>
                <span class="badge ${d.is_available ? 'bg-success-subtle text-success' : 'bg-secondary'}">
                  ${d.is_available ? 'Available' : 'Unavailable'}
                </span>
              </div>
              <div class="d-flex gap-3 align-items-center">
                <img src="${escapeHtml(d.image_url || '/image/doc-default.svg')}" alt="${escapeHtml(d.full_name)}" class="doc-avatar-card" />
                <div>
                  <h6 class="fw-bold mb-0">${escapeHtml(d.full_name)}</h6>
                  <div class="small text-muted">${escapeHtml(d.specialization)} • ${escapeHtml(d.room_number || 'OPD')}</div>
                </div>
              </div>
              <div class="small mt-2">
                <i class="bi bi-people me-1"></i><strong>${d.active_queue_count}</strong> in queue today<br/>
                <i class="bi bi-clock me-1"></i>Avg consult: ~<strong>${Math.round(d.avg_consultation_minutes)} mins</strong>
              </div>
            </div>
            <button class="btn btn-sm btn-outline-primary mt-3 select-doctor-btn" data-id="${d.id}" ${d.is_available ? '' : 'disabled'}>
              Select &amp; View 12h Slots
            </button>
          </div>
        </div>`
      )
      .join('');

    container.querySelectorAll('.select-doctor-btn').forEach((btn) => {
      btn.addEventListener('click', () => loadDoctorSlots(Number(btn.dataset.id)));
    });
  }

  async function loadDoctorSlots(doctorId) {
    document.getElementById('bookDoctorId').value = doctorId;
    const date = document.getElementById('bookDate').value || todayStr();
    const data = await api(`/api/doctors/${doctorId}/slots?date=${encodeURIComponent(date)}`);
    const doc = data.doctor;

    document.getElementById('selectedDoctorBanner').className = 'alert alert-info small';
    document.getElementById('selectedDoctorBanner').innerHTML = `
      <div class="d-flex gap-3 align-items-center">
        <img src="${escapeHtml(doc.image_url || '/image/doc-default.svg')}" alt="${escapeHtml(doc.full_name)}" class="doc-avatar-detail" />
        <div>
          <strong class="fs-6">${escapeHtml(doc.full_name)}</strong> <span class="badge bg-primary-subtle text-primary">${escapeHtml(doc.department_name)}</span><br/>
          <span>${escapeHtml(doc.specialization || '')}${doc.qualification ? ' • ' + escapeHtml(doc.qualification) : ''}</span><br/>
          <span>Room: <strong>${escapeHtml(doc.room_number || 'OPD')}</strong> • Hours: ${escapeHtml(doc.start_time_12h || formatTime12h(doc.start_time))} - ${escapeHtml(doc.end_time_12h || formatTime12h(doc.end_time))} • Avg: ${Math.round(doc.avg_consultation_minutes)} mins</span>
        </div>
      </div>
    `;

    const slotsEl = document.getElementById('slotsContainer');
    document.getElementById('bookSelectedSlot').value = '';
    document.getElementById('confirmBookingBtn').disabled = true;

    slotsEl.innerHTML = data.slots
      .map((s) => {
        const crowdClass =
          s.crowd_level === 'high'
            ? 'slot-crowd-high'
            : s.crowd_level === 'moderate'
              ? 'slot-crowd-moderate'
              : 'slot-crowd-low';
        const label = s.display_time || formatTime12h(s.time);
        const crowdTip = s.available
          ? `${s.hour_patient_count} patient(s) in this hour (${s.crowd_level} load)`
          : 'Already booked';

        return `
          <button type="button"
            class="btn btn-sm slot-btn ${s.available ? crowdClass : 'btn-outline-secondary opacity-50'}"
            data-slot="${s.time}"
            title="${escapeHtml(crowdTip)}"
            ${s.available ? '' : 'disabled'}>
            <div>${escapeHtml(label)}</div>
            <div style="font-size:0.68rem;font-weight:500;">${s.available ? `${s.hour_patient_count} in hr` : 'Booked'}</div>
          </button>`;
      })
      .join('');

    slotsEl.querySelectorAll('.slot-btn:not([disabled])').forEach((btn) => {
      btn.addEventListener('click', () => {
        slotsEl.querySelectorAll('.slot-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById('bookSelectedSlot').value = btn.dataset.slot;
        document.getElementById('confirmBookingBtn').disabled = false;
      });
    });
  }

  async function loadPatientAppointments() {
    const data = await api('/api/appointments/my');
    const appts = data.appointments;
    state.patientAppointments = appts;

    const active = appts.filter((a) => ['Waiting', 'Called', 'In Consultation'].includes(a.status));
    const cardsEl = document.getElementById('patientActiveCards');

    if (!active.length) {
      cardsEl.innerHTML = `
        <div class="col-12">
          <div class="card-elevated p-4 text-center text-muted">
            <i class="bi bi-calendar-check fs-2 d-block mb-2"></i>
            You have no active queue appointments right now. Switch to <strong>Book Appointment</strong> to schedule a visit.
          </div>
        </div>`;
    } else {
      cardsEl.innerHTML = active
        .map(
          (a) => `
          <div class="col-md-6 col-xl-4">
            <div class="card-elevated p-3 h-100 border-start border-4 ${a.is_emergency ? 'border-danger' : 'border-primary'}">
              <div class="d-flex justify-content-between align-items-start mb-2">
                <div>
                  <span class="token-pill ${a.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(a.token_number)}</span>
                  ${priorityBadge(a.priority_level)}
                </div>
                ${statusBadge(a.status)}
              </div>
              <h6 class="fw-bold mb-0">${escapeHtml(a.doctor_name)}</h6>
              <div class="small text-muted mb-3">${escapeHtml(a.department_name)} • Room ${escapeHtml(a.room_number || 'OPD')} • ${escapeHtml(a.appointment_date)} (${escapeHtml(formatTime12h(a.time_slot))})</div>

              <div class="row g-2 text-center bg-light rounded-3 p-2 mb-3">
                <div class="col-4 border-end">
                  <div class="small text-muted">Position</div>
                  <div class="fw-bold fs-5">${a.status === 'In Consultation' ? 'NOW' : '#' + a.queue_position}</div>
                </div>
                <div class="col-4 border-end">
                  <div class="small text-muted">Est. Wait</div>
                  <div class="fw-bold fs-5">${a.estimated_wait_minutes}m</div>
                </div>
                <div class="col-4">
                  <div class="small text-muted">Now Serving</div>
                  <div class="fw-bold small mt-1">${escapeHtml(a.doctor_current_token || 'Starting')}</div>
                </div>
              </div>

              <div class="d-flex justify-content-between align-items-center small">
                <span class="text-muted">Est. Call: <strong>${escapeHtml(formatTime12h(a.estimated_consultation_time || a.time_slot))}</strong> (${a.total_in_doctor_queue} in queue)</span>
                ${
                  ['Waiting', 'Called'].includes(a.status)
                    ? `<button class="btn btn-sm btn-outline-danger cancel-appt-trigger"
                         data-id="${a.id}"
                         data-token="${escapeHtml(a.token_number)}"
                         data-doctor="${escapeHtml(a.doctor_name)}"
                         data-date="${escapeHtml(a.appointment_date)}"
                         data-slot="${escapeHtml(formatTime12h(a.time_slot))}">
                         Cancel
                       </button>`
                    : ''
                }
              </div>
            </div>
          </div>`
        )
        .join('');
    }

    const tbody = document.getElementById('patientHistoryBody');
    if (!appts.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted py-4">No appointments found.</td></tr>`;
    } else {
      tbody.innerHTML = appts
        .map(
          (a) => `
          <tr>
            <td><span class="token-pill ${a.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(a.token_number)}</span></td>
            <td><strong>${escapeHtml(a.doctor_name)}</strong><br/><span class="small text-muted">${escapeHtml(a.department_name)}</span></td>
            <td>${escapeHtml(a.appointment_date)}<br/><span class="small text-muted">${escapeHtml(formatTime12h(a.time_slot))}</span></td>
            <td>${['Waiting', 'Called'].includes(a.status) ? '#' + a.queue_position : '-'}</td>
            <td>${['Waiting', 'Called'].includes(a.status) ? `~${a.estimated_wait_minutes} min` : '-'}</td>
            <td>
              ${statusBadge(a.status)}
              ${a.prescription && a.prescription.next_consultation_date ? `<div class="small text-primary mt-1 fw-semibold">Next Visit: ${escapeHtml(a.prescription.next_consultation_date)}</div>` : ''}
            </td>
            <td class="text-end">
              <div class="d-flex gap-1 justify-content-end">
                ${
                  a.prescription
                    ? `<button class="btn btn-sm btn-outline-primary view-pres-btn" data-appt-id="${a.id}">
                         <i class="bi bi-file-medical me-1"></i>Prescription
                       </button>`
                    : ''
                }
                ${
                  ['Waiting', 'Called'].includes(a.status)
                    ? `<button class="btn btn-sm btn-outline-danger cancel-appt-trigger"
                         data-id="${a.id}"
                         data-token="${escapeHtml(a.token_number)}"
                         data-doctor="${escapeHtml(a.doctor_name)}"
                         data-date="${escapeHtml(a.appointment_date)}"
                         data-slot="${escapeHtml(formatTime12h(a.time_slot))}">
                         <i class="bi bi-x-circle me-1"></i>Cancel
                       </button>`
                    : ''
                }
              </div>
            </td>
          </tr>`
        )
        .join('');
    }

    document.querySelectorAll('.cancel-appt-trigger').forEach((btn) => {
      btn.addEventListener('click', () => openCancelConfirmModal(btn.dataset));
    });

    document.querySelectorAll('.view-pres-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const appt = state.patientAppointments.find((x) => x.id === Number(btn.dataset.apptId));
        if (appt && appt.prescription) openViewPrescriptionModal(appt);
      });
    });

    renderPatientPrescriptionsTab(appts);
  }

  function renderPatientPrescriptionsTab(appts) {
    const withPres = appts.filter((a) => a.prescription);
    const container = document.getElementById('patientPrescriptionsContainer');
    if (!withPres.length) {
      container.innerHTML = `
        <div class="col-12">
          <div class="card-elevated p-4 text-center text-muted">
            No prescriptions recorded yet. Prescriptions added by your doctor during consultation will appear here along with follow-up dates.
          </div>
        </div>`;
      return;
    }

    container.innerHTML = withPres
      .map((a) => {
        const p = a.prescription;
        return `
          <div class="col-lg-6">
            <div class="card-elevated p-3 p-md-4 h-100">
              <div class="d-flex justify-content-between align-items-start mb-2">
                <div>
                  <span class="token-pill">${escapeHtml(a.token_number)}</span>
                  <strong class="ms-2">${escapeHtml(a.doctor_name)}</strong>
                  <div class="small text-muted">${escapeHtml(a.department_name)} • Consulted on ${escapeHtml(a.appointment_date)}</div>
                </div>
                ${
                  p.next_consultation_date
                    ? `<span class="badge bg-primary-subtle text-primary border border-primary-subtle">Next Visit: ${escapeHtml(p.next_consultation_date)}</span>`
                    : ''
                }
              </div>
              ${p.diagnosis ? `<div class="small mb-2"><strong>Diagnosis:</strong> ${escapeHtml(p.diagnosis)}</div>` : ''}
              <div class="table-responsive mb-2">
                <table class="table table-sm table-bordered mb-0 small">
                  <thead class="table-light">
                    <tr>
                      <th>Medicine</th>
                      <th>Dosage &amp; Freq</th>
                      <th>Use Dates (From - To)</th>
                      <th>Notes</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${
                      p.medicines.length
                        ? p.medicines
                            .map(
                              (m) => `
                              <tr>
                                <td class="fw-semibold">${escapeHtml(m.medicine_name)}</td>
                                <td>${escapeHtml(m.dosage || '-')} <span class="text-muted">${escapeHtml(m.frequency || '')}</span></td>
                                <td><span class="badge bg-light text-dark border">${escapeHtml(m.from_date)}</span> to <span class="badge bg-light text-dark border">${escapeHtml(m.to_date)}</span></td>
                                <td>${escapeHtml(m.instructions || '-')}</td>
                              </tr>`
                            )
                            .join('')
                        : `<tr><td colspan="4" class="text-muted text-center">No medicines listed.</td></tr>`
                    }
                  </tbody>
                </table>
              </div>
              ${
                p.suggestions
                  ? `<div class="alert alert-success py-2 px-3 small mb-2"><strong>Suggestions to Follow:</strong> ${escapeHtml(p.suggestions)}</div>`
                  : ''
              }
              <button class="btn btn-sm btn-outline-primary view-pres-card-btn" data-appt-id="${a.id}">
                <i class="bi bi-printer me-1"></i>Open Printable View
              </button>
            </div>
          </div>`;
      })
      .join('');

    container.querySelectorAll('.view-pres-card-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const appt = state.patientAppointments.find((x) => x.id === Number(btn.dataset.apptId));
        if (appt && appt.prescription) openViewPrescriptionModal(appt);
      });
    });
  }

  function openViewPrescriptionModal(appt) {
    const p = appt.prescription;
    document.getElementById('viewPrescriptionBody').innerHTML = `
      <div class="d-flex justify-content-between border-bottom pb-2 mb-3">
        <div>
          <h5 class="fw-bold mb-0">${escapeHtml(appt.doctor_name)}</h5>
          <div class="small text-muted">${escapeHtml(appt.department_name)} • Token ${escapeHtml(appt.token_number)} • Visit Date: ${escapeHtml(appt.appointment_date)}</div>
        </div>
        ${
          p.next_consultation_date
            ? `<div class="text-end"><span class="badge bg-primary fs-6">Next Consultation: ${escapeHtml(p.next_consultation_date)}</span></div>`
            : ''
        }
      </div>
      ${p.diagnosis ? `<p class="mb-3"><strong>Diagnosis:</strong> ${escapeHtml(p.diagnosis)}</p>` : ''}
      <h6 class="fw-bold">Prescribed Medicines</h6>
      <table class="table table-bordered table-sm mb-3">
        <thead class="table-light">
          <tr>
            <th>Medicine</th>
            <th>Dosage</th>
            <th>Frequency</th>
            <th>From Date</th>
            <th>To Date</th>
            <th>Instructions</th>
          </tr>
        </thead>
        <tbody>
          ${
            p.medicines.length
              ? p.medicines
                  .map(
                    (m) => `
                    <tr>
                      <td class="fw-semibold">${escapeHtml(m.medicine_name)}</td>
                      <td>${escapeHtml(m.dosage || '-')}</td>
                      <td>${escapeHtml(m.frequency || '-')}</td>
                      <td>${escapeHtml(m.from_date)}</td>
                      <td>${escapeHtml(m.to_date)}</td>
                      <td>${escapeHtml(m.instructions || '-')}</td>
                    </tr>`
                  )
                  .join('')
              : `<tr><td colspan="6" class="text-center text-muted">No medicines prescribed.</td></tr>`
          }
        </tbody>
      </table>
      ${p.suggestions ? `<div class="alert alert-info small mb-0"><strong>Suggestions to Follow:</strong><br/>${escapeHtml(p.suggestions)}</div>` : ''}
    `;
    bootstrap.Modal.getOrCreateInstance(document.getElementById('viewPrescriptionModal')).show();
  }

  function openCancelConfirmModal(info) {
    state.cancelTargetId = Number(info.id);
    document.getElementById('cancelReasonInput').value = '';
    document.getElementById('cancelApptSummary').innerHTML = `
      <div><strong>Token:</strong> ${escapeHtml(info.token)}</div>
      <div><strong>Doctor:</strong> ${escapeHtml(info.doctor)}</div>
      <div><strong>Date &amp; Time:</strong> ${escapeHtml(info.date)} at ${escapeHtml(info.slot)}</div>
    `;
    bootstrap.Modal.getOrCreateInstance(document.getElementById('cancelConfirmModal')).show();
  }

  // ==================== DOCTOR PORTAL ====================
  async function initDoctorPortal() {
    document.getElementById('doctorQueueDate').value = todayStr();
    const doc = state.user.profile;
    if (doc) {
      document.getElementById('doctorSubHeader').textContent = `${doc.department_name} • ${doc.specialization} • Room ${doc.room_number}`;
      document.getElementById('schedAvailable').checked = doc.is_available === 1;
      document.getElementById('schedRoom').value = doc.room_number || '';
      document.getElementById('schedDuration').value = doc.slot_duration_minutes || 15;
      document.getElementById('schedStart').value = doc.start_time || '09:00';
      document.getElementById('schedEnd').value = doc.end_time || '17:00';
      document.getElementById('schedDays').value = doc.available_days || '';
    }
    await loadPatientsDropdown('docEmgPatientId', '-- Walk-in Emergency Patient --');
    await loadDoctorQueue();
  }

  async function loadPatientsDropdown(selectId, defaultText) {
    try {
      const res = await api('/api/admin/patients');
      const sel = document.getElementById(selectId);
      sel.innerHTML =
        `<option value="">${escapeHtml(defaultText)}</option>` +
        res.patients
          .map((p) => `<option value="${p.id}">${escapeHtml(p.full_name)} (${escapeHtml(p.phone || p.email)})</option>`)
          .join('');
    } catch {
      // ignore
    }
  }

  async function loadDoctorQueue() {
    const date = document.getElementById('doctorQueueDate').value || todayStr();
    const data = await api(`/api/appointments/doctor/queue?date=${encodeURIComponent(date)}`);
    const appts = data.appointments;
    state.doctorAppointments = appts;
    const doc = data.doctor;

    const current = appts.find((a) => a.status === 'In Consultation');
    const waiting = appts.filter((a) => a.status === 'Waiting');
    const called = appts.filter((a) => a.status === 'Called');
    const completed = appts.filter((a) => a.status === 'Completed');
    const emg = appts.filter((a) => a.is_emergency === 1 && ['Waiting', 'Called', 'In Consultation'].includes(a.status));

    document.getElementById('doctorKpiRow').innerHTML = `
      <div class="col-6 col-md-3">
        <div class="kpi-card">
          <div class="small text-muted">Currently Serving</div>
          <div class="kpi-value text-primary">${escapeHtml(current ? current.token_number : called[0] ? called[0].token_number : 'None')}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card">
          <div class="small text-muted">Patients in Queue</div>
          <div class="kpi-value text-warning">${waiting.length + called.length}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card">
          <div class="small text-muted">Active Emergencies</div>
          <div class="kpi-value text-danger">${emg.length}</div>
        </div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card">
          <div class="small text-muted">Avg Consult / Completed</div>
          <div class="kpi-value text-success">${Math.round(doc.avg_consultation_minutes)}m <span class="fs-6 text-muted">/ ${completed.length}</span></div>
        </div>
      </div>`;

    const tbody = document.getElementById('doctorQueueBody');
    if (!appts.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted py-4">No appointments scheduled for ${escapeHtml(date)}.</td></tr>`;
      return;
    }

    tbody.innerHTML = appts
      .map(
        (a) => `
        <tr class="${a.is_emergency && a.status === 'Waiting' ? 'table-danger' : ''}">
          <td><strong>${['Waiting', 'Called'].includes(a.status) ? '#' + a.queue_position : a.status === 'In Consultation' ? 'NOW' : '-'}</strong></td>
          <td>
            <span class="token-pill ${a.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(a.token_number)}</span>
            ${priorityBadge(a.priority_level)}
          </td>
          <td>
            <strong>${escapeHtml(a.patient_name || 'Walk-in')}</strong>
            <div class="small text-muted">${escapeHtml(a.patient_phone || '')} ${a.age ? `• ${a.age}y ${escapeHtml(a.gender || '')}` : ''}</div>
          </td>
          <td>
            <div>${escapeHtml(formatTime12h(a.time_slot))}</div>
            <div class="small text-muted">${['Waiting', 'Called'].includes(a.status) ? `Est. ${escapeHtml(formatTime12h(a.estimated_consultation_time || a.time_slot))} (${a.estimated_wait_minutes}m)` : ''}</div>
          </td>
          <td class="small">
            ${escapeHtml(a.emergency_notes || a.symptoms || '-')}
            ${a.prescription ? `<div class="text-success fw-semibold mt-1"><i class="bi bi-check-circle me-1"></i>Prescribed (${a.prescription.medicines.length} med${a.prescription.next_consultation_date ? `, Next: ${escapeHtml(a.prescription.next_consultation_date)}` : ''})</div>` : ''}
          </td>
          <td>${statusBadge(a.status)}</td>
          <td class="text-end">
            <div class="d-flex flex-wrap gap-1 justify-content-end">
              ${
                ['Waiting', 'Called'].includes(a.status)
                  ? `<button class="btn btn-sm btn-outline-primary doc-action-btn" data-id="${a.id}" data-action="start">Start</button>`
                  : ''
              }
              ${
                ['In Consultation', 'Called', 'Waiting', 'Completed'].includes(a.status)
                  ? `<button class="btn btn-sm btn-outline-dark doc-prescribe-btn" data-id="${a.id}">
                       <i class="bi bi-file-medical me-1"></i>Prescribe
                     </button>`
                  : ''
              }
              ${
                ['Waiting', 'Called', 'In Consultation'].includes(a.status)
                  ? `<button class="btn btn-sm btn-success doc-action-btn" data-id="${a.id}" data-action="complete">Complete</button>`
                  : ''
              }
              ${
                ['Waiting', 'Called'].includes(a.status)
                  ? `<button class="btn btn-sm btn-outline-secondary doc-action-btn" data-id="${a.id}" data-action="no-show">No-Show</button>`
                  : ''
              }
            </div>
          </td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.doc-action-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/api/appointments/${btn.dataset.id}/${btn.dataset.action}`, { method: 'POST' });
          showToast('Queue Updated', `Action "${btn.dataset.action}" completed.`, 'success');
          loadDoctorQueue();
        } catch (err) {
          showToast('Action Error', err.message, 'danger');
        }
      });
    });

    tbody.querySelectorAll('.doc-prescribe-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const appt = state.doctorAppointments.find((x) => x.id === Number(btn.dataset.id));
        if (appt) openDoctorPrescriptionModal(appt);
      });
    });
  }

  function addMedicineRow(med = {}) {
    const container = document.getElementById('medicineRowsContainer');
    const row = document.createElement('div');
    row.className = 'border rounded-3 p-2 bg-light medicine-row';
    const defFrom = med.from_date || todayStr();
    const defTo = med.to_date || addDaysStr(todayStr(), 5);
    row.innerHTML = `
      <div class="row g-2 align-items-end">
        <div class="col-md-3">
          <label class="form-label small mb-0">Medicine Name *</label>
          <input type="text" class="form-control form-control-sm med-name" value="${escapeHtml(med.medicine_name || '')}" placeholder="e.g. Paracetamol 500mg" required />
        </div>
        <div class="col-md-2">
          <label class="form-label small mb-0">Dosage</label>
          <input type="text" class="form-control form-control-sm med-dosage" value="${escapeHtml(med.dosage || '')}" placeholder="1 Tab" />
        </div>
        <div class="col-md-2">
          <label class="form-label small mb-0">Frequency</label>
          <input type="text" class="form-control form-control-sm med-freq" value="${escapeHtml(med.frequency || '')}" placeholder="1-0-1" />
        </div>
        <div class="col-md-2">
          <label class="form-label small mb-0">From Date *</label>
          <input type="date" class="form-control form-control-sm med-from" value="${escapeHtml(defFrom)}" required />
        </div>
        <div class="col-md-2">
          <label class="form-label small mb-0">To Date *</label>
          <input type="date" class="form-control form-control-sm med-to" value="${escapeHtml(defTo)}" required />
        </div>
        <div class="col-md-1 text-end">
          <button type="button" class="btn btn-sm btn-outline-danger remove-med-btn" title="Remove">
            <i class="bi bi-trash"></i>
          </button>
        </div>
        <div class="col-12">
          <input type="text" class="form-control form-control-sm med-instr" value="${escapeHtml(med.instructions || '')}" placeholder="Instructions (e.g., After food, with warm water)" />
        </div>
      </div>`;
    row.querySelector('.remove-med-btn').addEventListener('click', () => row.remove());
    container.appendChild(row);
  }

  function openDoctorPrescriptionModal(appt) {
    state.prescribeTargetAppt = appt;
    document.getElementById('presModalPatientSummary').innerHTML = `
      <strong>Patient:</strong> ${escapeHtml(appt.patient_name || 'Walk-in')} &nbsp;|&nbsp;
      <strong>Token:</strong> ${escapeHtml(appt.token_number)} &nbsp;|&nbsp;
      <strong>Symptoms:</strong> ${escapeHtml(appt.symptoms || appt.emergency_notes || 'N/A')}
    `;

    const existing = appt.prescription;
    document.getElementById('presDiagnosis').value = existing?.diagnosis || '';
    document.getElementById('presNextDate').value = existing?.next_consultation_date || '';
    document.getElementById('presSuggestions').value = existing?.suggestions || '';
    document.getElementById('presCompleteCheck').checked = ['Waiting', 'Called', 'In Consultation'].includes(appt.status);

    const container = document.getElementById('medicineRowsContainer');
    container.innerHTML = '';
    if (existing && existing.medicines && existing.medicines.length) {
      existing.medicines.forEach((m) => addMedicineRow(m));
    } else {
      addMedicineRow();
    }

    bootstrap.Modal.getOrCreateInstance(document.getElementById('doctorPrescriptionModal')).show();
  }

  // ==================== ADMIN PORTAL ====================
  async function initAdminPortal() {
    const today = todayStr();
    document.getElementById('adminQueueDate').value = today;
    document.getElementById('adminApptFilterDate').value = today;
    document.getElementById('reportToDate').value = today;
    document.getElementById('reportFromDate').value = addDaysStr(today, -6);

    await Promise.all([
      loadAdminLiveQueue(),
      loadAdminStaffAndPatients(),
      loadAdminAppointments(),
      loadAdminDoctorPatientLists(),
      loadAdminReports(),
      loadAdminFirebasePanel()
    ]);
  }

  async function loadAdminLiveQueue() {
    const date = document.getElementById('adminQueueDate').value || todayStr();
    const data = await api(`/api/admin/live-queue?date=${encodeURIComponent(date)}`);
    const s = data.summary;

    document.getElementById('adminQueueKpis').innerHTML = `
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card border-primary">
          <div class="small text-muted">Total People in Queue</div>
          <div class="kpi-value text-primary">${s.totalInQueue}</div>
        </div>
      </div>
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card">
          <div class="small text-muted">Waiting</div>
          <div class="kpi-value text-warning">${s.totalWaiting}</div>
        </div>
      </div>
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card">
          <div class="small text-muted">In Consultation</div>
          <div class="kpi-value text-info">${s.totalInConsultation}</div>
        </div>
      </div>
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card">
          <div class="small text-muted">Active Emergencies</div>
          <div class="kpi-value text-danger">${s.totalEmergencyActive}</div>
        </div>
      </div>
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card">
          <div class="small text-muted">Completed</div>
          <div class="kpi-value text-success">${s.totalCompleted}</div>
        </div>
      </div>
      <div class="col-6 col-md-4 col-xl-2">
        <div class="kpi-card">
          <div class="small text-muted">Cancelled</div>
          <div class="kpi-value text-secondary">${s.totalCancelled}</div>
        </div>
      </div>`;

    const tbody = document.getElementById('adminDoctorQueueSummaryBody');
    tbody.innerHTML = data.doctors
      .map(
        (d) => `
        <tr>
          <td><strong>${escapeHtml(d.doctor_name)}</strong><div class="small text-muted">${escapeHtml(d.specialization)}</div></td>
          <td>${escapeHtml(d.department_name)}<div class="small text-muted">${escapeHtml(d.room_number)}</div></td>
          <td>${d.currentToken ? `<span class="token-pill">${escapeHtml(d.currentToken)}</span>` : '<span class="text-muted small">Idle</span>'}</td>
          <td><span class="badge bg-primary fs-6">${d.totalInQueue}</span></td>
          <td>${d.waitingCount}</td>
          <td>${d.emergencyCount > 0 ? `<span class="badge bg-danger">${d.emergencyCount}</span>` : '0'}</td>
          <td>${d.completedCount}</td>
          <td>${Math.round(d.avg_consultation_minutes)}m</td>
          <td>${d.estimatedClearanceMinutes}m</td>
          <td class="text-end">
            <button class="btn btn-sm btn-outline-primary toggle-doc-queue-btn" data-id="${d.id}">
              ${state.expandedDoctorIds.has(d.id) ? 'Hide' : 'View'} Queue
            </button>
          </td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.toggle-doc-queue-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.id);
        if (state.expandedDoctorIds.has(id)) state.expandedDoctorIds.delete(id);
        else state.expandedDoctorIds.add(id);
        loadAdminLiveQueue();
      });
    });

    const expandedEl = document.getElementById('adminExpandedDoctorQueues');
    const expandedDocs = data.doctors.filter((d) => state.expandedDoctorIds.has(d.id));
    expandedEl.innerHTML = expandedDocs
      .map(
        (d) => `
        <div class="col-md-6">
          <div class="card-elevated p-3">
            <div class="d-flex justify-content-between align-items-center mb-2">
              <h6 class="fw-bold mb-0">${escapeHtml(d.doctor_name)} • Live Queue (${d.totalInQueue})</h6>
              <span class="badge bg-light text-dark">${escapeHtml(d.room_number)}</span>
            </div>
            ${
              d.queue.length
                ? `<ul class="list-group list-group-flush small">
                    ${d.queue
                      .map(
                        (q) => `
                        <li class="list-group-item d-flex justify-content-between align-items-center px-0">
                          <div>
                            <span class="token-pill ${q.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(q.token_number)}</span>
                            <strong class="ms-2">${escapeHtml(q.patient_name || 'Walk-in')}</strong>
                            ${priorityBadge(q.priority_level)}
                          </div>
                          <div class="text-end">
                            ${statusBadge(q.status)}
                            <div class="text-muted">${q.status === 'In Consultation' ? 'In Cabin' : `Pos #${q.queue_position} • ~${q.estimated_wait_minutes}m`}</div>
                          </div>
                        </li>`
                      )
                      .join('')}
                   </ul>`
                : `<div class="text-muted small">Queue is currently empty.</div>`
            }
          </div>
        </div>`
      )
      .join('');
  }

  async function loadAdminDoctorPatientLists() {
    const date = document.getElementById('adminApptFilterDate').value || todayStr();
    const data = await api(`/api/admin/doctor-patient-lists?date=${encodeURIComponent(date)}`);
    const container = document.getElementById('adminSeparateDoctorPatients');

    container.innerHTML = data.doctors
      .map(
        (doc) => `
        <div class="col-lg-6">
          <div class="border rounded-3 p-3 h-100 bg-light-subtle">
            <div class="d-flex justify-content-between align-items-center mb-2">
              <div>
                <h6 class="fw-bold mb-0">${escapeHtml(doc.doctor_name)}</h6>
                <div class="small text-muted">${escapeHtml(doc.department_name)} • ${escapeHtml(doc.room_number)}</div>
              </div>
              <div class="d-flex gap-1">
                <span class="badge bg-primary">${doc.activeCount} Active</span>
                <span class="badge bg-secondary">${doc.totalCount} Total</span>
                ${doc.emergencyCount > 0 ? `<span class="badge bg-danger">${doc.emergencyCount} EMG</span>` : ''}
              </div>
            </div>
            ${
              doc.patients.length
                ? `<div class="table-responsive">
                    <table class="table table-sm table-borderless align-middle mb-0 small bg-white rounded">
                      <thead class="table-light">
                        <tr>
                          <th>Token</th>
                          <th>Patient</th>
                          <th>Slot (12h)</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        ${doc.patients
                          .map(
                            (p) => `
                            <tr>
                              <td><span class="token-pill ${p.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(p.token_number)}</span></td>
                              <td><strong>${escapeHtml(p.patient_name || 'Walk-in')}</strong><div class="text-muted" style="font-size:0.72rem;">${escapeHtml(p.patient_phone || '')}</div></td>
                              <td>${escapeHtml(formatTime12h(p.time_slot))}</td>
                              <td>${statusBadge(p.status)}</td>
                            </tr>`
                          )
                          .join('')}
                      </tbody>
                    </table>
                   </div>`
                : `<div class="small text-muted py-2">No patients scheduled for this doctor on ${escapeHtml(date)}.</div>`
            }
          </div>
        </div>`
      )
      .join('');
  }

  async function loadAdminStaffAndPatients() {
    const [depRes, docRes, patRes, admRes] = await Promise.all([
      api('/api/doctors/departments'),
      api('/api/admin/doctors'),
      api('/api/admin/patients'),
      api('/api/admin/admins')
    ]);
    state.departments = depRes.departments;
    state.doctors = docRes.doctors;
    state.admins = admRes.admins;
    state.patients = patRes.patients;

    const isSuperAdmin = Boolean(state.user && state.user.is_super_admin);
    document.getElementById('adminAddAdminCard').classList.toggle('d-none', !isSuperAdmin);
    const permBanner = document.getElementById('adminRolePermissionBanner');
    permBanner.classList.remove('d-none');
    permBanner.innerHTML = isSuperAdmin
      ? '<i class="bi bi-shield-fill-check me-1"></i><strong>Hospital Administrator Mode:</strong> You can Create, Update, and Delete <strong>Admins, Doctors, and Patients</strong>.'
      : '<i class="bi bi-info-circle me-1"></i><strong>Admin Mode:</strong> You can Create, Update, and Delete <strong>Doctors and Patients</strong>. Admin accounts are managed exclusively by the Hospital Administrator.';

    const deptOptsHtml = depRes.departments
      .map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`)
      .join('');
    document.getElementById('newDocDept').innerHTML = deptOptsHtml;
    document.getElementById('editDocDept').innerHTML = deptOptsHtml;
    document.getElementById('admEmgDoctorId').innerHTML = docRes.doctors
      .map((d) => `<option value="${d.id}">${escapeHtml(d.full_name)} (${escapeHtml(d.department_name)})</option>`)
      .join('');
    document.getElementById('admEmgPatientId').innerHTML =
      `<option value="">-- Walk-in Patient --</option>` +
      patRes.patients
        .map((p) => `<option value="${p.id}">${escapeHtml(p.full_name)} (${escapeHtml(p.phone || p.email)})</option>`)
        .join('');

    // Report filter dropdowns
    document.getElementById('reportDeptFilter').innerHTML =
      `<option value="">All Departments</option>` +
      depRes.departments.map((d) => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join('');
    document.getElementById('reportDoctorFilter').innerHTML =
      `<option value="">All Doctors</option>` +
      docRes.doctors.map((d) => `<option value="${d.id}">${escapeHtml(d.full_name)}</option>`).join('');

    document.getElementById('adminAdminsBody').innerHTML = admRes.admins
      .map(
        (a) => `
        <tr>
          <td>
            <strong>${escapeHtml(a.full_name)}</strong>
            ${a.is_super_admin ? '<span class="badge bg-dark ms-1">Hospital Admin</span>' : ''}
          </td>
          <td class="small">${escapeHtml(a.email)}</td>
          <td class="small">${escapeHtml(a.phone || '-')}</td>
          <td class="small"><code>${escapeHtml(a.totp_secret || 'Restricted')}</code></td>
          <td><span class="badge ${a.is_active ? 'bg-success-subtle text-success' : 'bg-secondary'}">${a.is_active ? 'Active' : 'Inactive'}</span></td>
          <td class="text-end">
            ${
              isSuperAdmin
                ? `<div class="btn-group btn-group-sm">
                     <button class="btn btn-outline-primary edit-adm-btn" data-id="${a.id}"><i class="bi bi-pencil"></i></button>
                     ${
                       !a.is_super_admin && a.id !== state.user.id
                         ? `<button class="btn btn-outline-danger del-adm-btn" data-id="${a.id}" data-name="${escapeHtml(a.full_name)}"><i class="bi bi-trash"></i></button>`
                         : ''
                     }
                   </div>`
                : '<span class="text-muted small">Read-only</span>'
            }
          </td>
        </tr>`
      )
      .join('');

    document.querySelectorAll('.edit-adm-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const adm = state.admins.find((x) => x.id === Number(btn.dataset.id));
        if (adm) openAdminEditAdminModal(adm);
      });
    });

    document.querySelectorAll('.del-adm-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Delete admin "${btn.dataset.name}"?`)) return;
        try {
          await api(`/api/admin/admins/${btn.dataset.id}`, { method: 'DELETE' });
          showToast('Admin Deleted', 'Administrator account removed.', 'success');
          loadAdminStaffAndPatients();
        } catch (err) {
          showToast('Error', err.message, 'danger');
        }
      });
    });

    document.getElementById('adminDoctorsBody').innerHTML = docRes.doctors
      .map(
        (d) => `
        <tr>
          <td>
            <img src="${escapeHtml(d.image_url || '/image/doc-default.svg')}" alt="${escapeHtml(d.full_name)}"
                 style="width:42px;height:42px;object-fit:cover;border-radius:8px;border:1px solid #16a085;" />
          </td>
          <td><strong>${escapeHtml(d.full_name)}</strong><div class="small text-muted">${escapeHtml(d.specialization)}</div></td>
          <td class="small"><strong>${escapeHtml(d.email)}</strong><div class="text-muted">${escapeHtml(d.phone || '')}</div></td>
          <td class="small">${escapeHtml(d.department_name)}<div class="text-muted">${escapeHtml(d.room_number)} • ${Math.round(d.avg_consultation_minutes)}m</div></td>
          <td class="small"><code>${escapeHtml(d.totp_secret || '-')}</code></td>
          <td><span class="badge ${d.is_available ? 'bg-success-subtle text-success' : 'bg-secondary'}">${d.is_available ? 'Active' : 'Off'}</span></td>
          <td class="text-end">
            <div class="btn-group btn-group-sm">
              <button class="btn btn-outline-primary edit-doc-btn" data-id="${d.id}" title="Edit Doctor & Image"><i class="bi bi-pencil"></i></button>
              ${
                d.image_url
                  ? `<button class="btn btn-outline-warning del-doc-img-btn" data-id="${d.id}" data-name="${escapeHtml(d.full_name)}" title="Delete Doctor Image"><i class="bi bi-image"></i></button>`
                  : ''
              }
              <button class="btn btn-outline-danger del-doc-btn" data-id="${d.id}" data-name="${escapeHtml(d.full_name)}" title="Delete Doctor"><i class="bi bi-trash"></i></button>
            </div>
          </td>
        </tr>`
      )
      .join('');

    document.querySelectorAll('.edit-doc-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const doc = state.doctors.find((x) => x.id === Number(btn.dataset.id));
        if (doc) openAdminEditDoctorModal(doc);
      });
    });

    document.querySelectorAll('.del-doc-img-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Delete photo for "${btn.dataset.name}"?`)) return;
        try {
          await api(`/api/admin/doctors/${btn.dataset.id}/image`, { method: 'DELETE' });
          showToast('Image Deleted', 'Doctor image removed.', 'success');
          loadAdminStaffAndPatients();
        } catch (err) {
          showToast('Error', err.message, 'danger');
        }
      });
    });

    document.querySelectorAll('.del-doc-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Delete doctor "${btn.dataset.name}" and their appointments?`)) return;
        try {
          await api(`/api/admin/doctors/${btn.dataset.id}`, { method: 'DELETE' });
          showToast('Doctor Deleted', 'Doctor removed successfully.', 'success');
          loadAdminStaffAndPatients();
          loadAdminLiveQueue();
          loadAdminDoctorPatientLists();
        } catch (err) {
          showToast('Error', err.message, 'danger');
        }
      });
    });

    document.getElementById('adminPatientsBody').innerHTML = patRes.patients
      .map(
        (p) => `
        <tr>
          <td><strong>${escapeHtml(p.full_name)}</strong></td>
          <td class="small">${escapeHtml(p.phone || '')}<br/>${escapeHtml(p.email)}</td>
          <td class="small">${p.age || '-'} / ${escapeHtml(p.gender || '-')} / ${escapeHtml(p.blood_group || '-')}</td>
          <td><span class="badge bg-light text-dark border">${p.total_appointments}</span></td>
          <td class="text-end">
            <div class="btn-group btn-group-sm">
              <button class="btn btn-outline-success edit-pat-btn" data-id="${p.id}" title="Edit Patient"><i class="bi bi-pencil"></i></button>
              <button class="btn btn-outline-danger del-pat-btn" data-id="${p.id}" data-name="${escapeHtml(p.full_name)}" title="Delete Patient"><i class="bi bi-trash"></i></button>
            </div>
          </td>
        </tr>`
      )
      .join('');

    document.querySelectorAll('.edit-pat-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pat = state.patients.find((x) => x.id === Number(btn.dataset.id));
        if (pat) openAdminEditPatientModal(pat);
      });
    });

    document.querySelectorAll('.del-pat-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Delete patient "${btn.dataset.name}" and their records?`)) return;
        try {
          await api(`/api/admin/patients/${btn.dataset.id}`, { method: 'DELETE' });
          showToast('Patient Deleted', 'Patient removed successfully.', 'success');
          loadAdminStaffAndPatients();
          loadAdminLiveQueue();
          loadAdminAppointments();
          loadAdminDoctorPatientLists();
        } catch (err) {
          showToast('Error', err.message, 'danger');
        }
      });
    });
  }

  async function loadAdminAppointments() {
    const date = document.getElementById('adminApptFilterDate').value;
    const status = document.getElementById('adminApptFilterStatus').value;
    const qs = new URLSearchParams();
    if (date) qs.set('date', date);
    if (status) qs.set('status', status);

    const data = await api(`/api/admin/appointments?${qs.toString()}`);
    const tbody = document.getElementById('adminAllApptsBody');
    if (!data.appointments.length) {
      tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted py-3">No appointments match filters.</td></tr>`;
      return;
    }

    tbody.innerHTML = data.appointments
      .map(
        (a) => `
        <tr>
          <td><span class="token-pill ${a.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(a.token_number)}</span>${priorityBadge(a.priority_level)}</td>
          <td>${escapeHtml(a.patient_name || 'Walk-in')}</td>
          <td class="small">${escapeHtml(a.doctor_name)}<br/><span class="text-muted">${escapeHtml(a.department_name)}</span></td>
          <td class="small">${escapeHtml(a.appointment_date)}<br/>${escapeHtml(formatTime12h(a.time_slot))}</td>
          <td class="small">${['Waiting', 'Called'].includes(a.status) ? `#${a.queue_position} (~${a.estimated_wait_minutes}m)` : '-'}</td>
          <td>${statusBadge(a.status)}</td>
          <td class="text-end">
            ${
              ['Waiting', 'Called'].includes(a.status)
                ? `<button class="btn btn-sm btn-outline-danger admin-cancel-btn"
                     data-id="${a.id}" data-token="${escapeHtml(a.token_number)}"
                     data-doctor="${escapeHtml(a.doctor_name)}"
                     data-date="${escapeHtml(a.appointment_date)}"
                     data-slot="${escapeHtml(formatTime12h(a.time_slot))}">Cancel</button>`
                : '-'
            }
          </td>
        </tr>`
      )
      .join('');

    tbody.querySelectorAll('.admin-cancel-btn').forEach((btn) => {
      btn.addEventListener('click', () => openCancelConfirmModal(btn.dataset));
    });
  }

  async function loadAdminReports() {
    const startDate = document.getElementById('reportFromDate').value || todayStr();
    const endDate = document.getElementById('reportToDate').value || todayStr();
    const departmentId = document.getElementById('reportDeptFilter').value;
    const doctorId = document.getElementById('reportDoctorFilter').value;

    const qs = new URLSearchParams({ period: 'custom', startDate, endDate });
    if (departmentId) qs.set('departmentId', departmentId);
    if (doctorId) qs.set('doctorId', doctorId);

    const data = await api(`/api/admin/reports?${qs.toString()}`);
    state.lastReportData = data;
    const t = data.totals;

    document.getElementById('adminReportSummaryCards').innerHTML = `
      <div class="col-6 col-md-3">
        <div class="kpi-card"><div class="small text-muted">Total (${escapeHtml(data.startDate)} to ${escapeHtml(data.endDate)})</div><div class="kpi-value">${t.total_appointments}</div></div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card"><div class="small text-muted">Completed / Cancelled</div><div class="kpi-value text-success">${t.completed_count} <span class="fs-6 text-danger">/ ${t.cancelled_count}</span></div></div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card"><div class="small text-muted">Avg Consult Duration</div><div class="kpi-value text-primary">${t.avg_consultation_minutes || 0}m</div></div>
      </div>
      <div class="col-6 col-md-3">
        <div class="kpi-card"><div class="small text-muted">Emergencies / Avg Wait</div><div class="kpi-value text-danger">${t.emergency_count} <span class="fs-6 text-muted">/ ${t.avg_wait_minutes || 0}m</span></div></div>
      </div>`;

    document.getElementById('reportDeptBody').innerHTML = data.byDepartment
      .map(
        (d) => `
        <tr>
          <td><strong>${escapeHtml(d.department_name)}</strong></td>
          <td>${d.total_appointments}</td>
          <td>${d.completed_count || 0}</td>
          <td>${d.cancelled_count || 0}</td>
          <td>${d.emergency_count || 0}</td>
          <td>${d.avg_consultation_minutes || '-'}</td>
        </tr>`
      )
      .join('');

    document.getElementById('reportDoctorBody').innerHTML = data.byDoctor
      .map(
        (d) => `
        <tr>
          <td><strong>${escapeHtml(d.doctor_name)}</strong></td>
          <td>${escapeHtml(d.department_name)}</td>
          <td>${d.total_appointments}</td>
          <td>${d.completed_count || 0}</td>
          <td>${Math.round(d.current_avg_minutes)}m</td>
        </tr>`
      )
      .join('');

    document.getElementById('reportAppointmentsBody').innerHTML = data.appointments.length
      ? data.appointments
          .map(
            (a) => `
            <tr>
              <td>${escapeHtml(a.appointment_date)}</td>
              <td>${escapeHtml(formatTime12h(a.time_slot))}</td>
              <td><span class="token-pill ${a.is_emergency ? 'token-pill-emergency' : ''}">${escapeHtml(a.token_number)}</span></td>
              <td>${escapeHtml(a.patient_name || 'Walk-in')}</td>
              <td>${escapeHtml(a.doctor_name)}</td>
              <td>${escapeHtml(a.department_name)}</td>
              <td>${statusBadge(a.status)}</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="7" class="text-center text-muted py-3">No appointments in selected filter range.</td></tr>`;
  }

  async function loadAdminFirebasePanel() {
    const [statusRes, logsRes] = await Promise.all([
      api('/api/notifications/firebase-status'),
      api('/api/notifications/logs')
    ]);
    const fb = statusRes.firebase;

    document.getElementById('adminFirebaseStatusCard').innerHTML = `
      <div class="d-flex justify-content-between mb-2">
        <span class="small text-muted">Engine Mode</span>
        <span class="badge ${fb.adminSdkReady ? 'bg-success' : 'bg-warning text-dark'}">${fb.adminSdkReady ? 'Live Firebase Admin SDK' : 'Structured FCM Simulation + SSE'}</span>
      </div>
      <div class="d-flex justify-content-between mb-2">
        <span class="small text-muted">Active FCM Device Tokens</span>
        <strong>${fb.activeDeviceTokens} (${fb.usersWithTokens} users)</strong>
      </div>
      <div class="d-flex justify-content-between">
        <span class="small text-muted">Web Push Config</span>
        <span>${fb.webConfigReady ? 'Configured' : 'Local Service Worker + SSE Fallback'}</span>
      </div>`;

    document.getElementById('adminFcmTokensBody').innerHTML = logsRes.tokens.length
      ? logsRes.tokens
          .map(
            (t) => `
            <tr>
              <td><strong>${escapeHtml(t.full_name)}</strong></td>
              <td><span class="badge bg-light text-dark border">${escapeHtml(t.role)}</span></td>
              <td class="small">${escapeHtml(t.device_label)}</td>
              <td class="small text-truncate" style="max-width: 180px;"><code>${escapeHtml(t.token)}</code></td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="text-muted small">No tokens registered yet.</td></tr>`;

    document.getElementById('adminFirebaseLogsBody').innerHTML = logsRes.logs
      .map(
        (l) => `
        <tr>
          <td class="small"><strong>${escapeHtml(l.recipient_name)}</strong><br/><span class="text-muted">${escapeHtml(l.recipient_role)}</span></td>
          <td class="small"><code>${escapeHtml(l.type)}</code></td>
          <td class="small"><strong>${escapeHtml(l.title)}</strong><br/>${escapeHtml(l.message)}</td>
          <td><span class="badge ${l.firebase_status === 'sent_fcm' ? 'bg-success' : 'bg-info-subtle text-info-emphasis'}">${escapeHtml(l.firebase_status)}</span></td>
          <td class="small text-muted">${escapeHtml(l.created_at)}</td>
        </tr>`
      )
      .join('');
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to read selected image file.'));
      reader.readAsDataURL(file);
    });
  }

  function openAdminEditDoctorModal(doc) {
    document.getElementById('editDocId').value = doc.id;
    document.getElementById('editDocName').value = doc.full_name || '';
    document.getElementById('editDocEmail').value = doc.email || '';
    document.getElementById('editDocPhone').value = doc.phone || '';
    document.getElementById('editDocDept').value = doc.department_id;
    document.getElementById('editDocSpec').value = doc.specialization || '';
    document.getElementById('editDocRoom').value = doc.room_number || '';
    document.getElementById('editDocImage').value = doc.image_url || '';
    document.getElementById('editDocImageFile').value = '';
    document.getElementById('editDocPhotoPreview').src = doc.image_url || '/image/doc-default.svg';
    document.getElementById('editDocPass').value = '';
    document.getElementById('editDocAvail').checked = doc.is_available === 1;
    document.getElementById('editDocRegenTotp').checked = false;
    document.getElementById('editDocError').classList.add('d-none');

    const qrUrl = doc.otpauth_uri
      ? `https://api.qrserver.com/v1/create-qr-code/?size=110x110&data=${encodeURIComponent(doc.otpauth_uri)}`
      : '';
    document.getElementById('editDocTotpPreview').innerHTML = `
      <div class="d-flex gap-3 align-items-center">
        ${qrUrl ? `<img src="${qrUrl}" alt="Doctor Authenticator QR" width="90" height="90" class="rounded border bg-white p-1" />` : ''}
        <div>
          <div class="fw-semibold">Doctor Authenticator App Setup Key</div>
          <code>${escapeHtml(doc.totp_secret || 'Will generate on save')}</code>
          <div class="text-muted mt-1" style="font-size:0.74rem;">Scan QR in Google/Microsoft Authenticator for 6-digit login.</div>
        </div>
      </div>`;

    bootstrap.Modal.getOrCreateInstance(document.getElementById('adminEditDoctorModal')).show();
  }

  function openAdminEditAdminModal(adm) {
    document.getElementById('editAdmId').value = adm.id;
    document.getElementById('editAdmName').value = adm.full_name || '';
    document.getElementById('editAdmEmail').value = adm.email || '';
    document.getElementById('editAdmPhone').value = adm.phone || '';
    document.getElementById('editAdmPass').value = '';
    document.getElementById('editAdmActive').checked = adm.is_active === 1;
    document.getElementById('editAdmRegenTotp').checked = false;
    document.getElementById('editAdmError').classList.add('d-none');
    bootstrap.Modal.getOrCreateInstance(document.getElementById('adminEditAdminModal')).show();
  }

  function openAdminEditPatientModal(pat) {
    document.getElementById('editPatId').value = pat.id;
    document.getElementById('editPatName').value = pat.full_name || '';
    document.getElementById('editPatEmail').value = pat.email || '';
    document.getElementById('editPatPhone').value = pat.phone || '';
    document.getElementById('editPatPass').value = '';
    document.getElementById('editPatAge').value = pat.age ?? '';
    document.getElementById('editPatGender').value = pat.gender || '';
    document.getElementById('editPatBlood').value = pat.blood_group || '';
    document.getElementById('editPatEmergencyContact').value = pat.emergency_contact || '';
    document.getElementById('editPatAddress').value = pat.address || '';
    document.getElementById('editPatNotes').value = pat.medical_notes || '';
    document.getElementById('editPatError').classList.add('d-none');
    bootstrap.Modal.getOrCreateInstance(document.getElementById('adminEditPatientModal')).show();
  }

  // ==================== EVENT LISTENERS ====================
  document.addEventListener('DOMContentLoaded', () => {
    checkSession();

    // Med_Minus Landing Navbar & CTA buttons
    const mmMenuBtn = document.getElementById('mmMenuBtn');
    const mmNavbar = document.getElementById('mmNavbar');
    if (mmMenuBtn && mmNavbar) {
      mmMenuBtn.addEventListener('click', () => mmNavbar.classList.toggle('active'));
      mmNavbar.querySelectorAll('a').forEach((a) =>
        a.addEventListener('click', () => mmNavbar.classList.remove('active'))
      );
    }

    document.getElementById('navOpenLoginBtn').addEventListener('click', () => openAuthModal('patient', 'login'));
    document.getElementById('heroBookApptBtn').addEventListener('click', () => openAuthModal('patient', 'login'));
    document.querySelectorAll('.open-patient-auth-btn').forEach((btn) => {
      btn.addEventListener('click', () => openAuthModal('patient', 'login'));
    });
    document.querySelectorAll('.open-patient-register-btn').forEach((btn) => {
      btn.addEventListener('click', () => openAuthModal('patient', 'register'));
    });

    // Patient Login / Registration inline switcher
    function setPatientAuthMode(mode) {
      const isReg = mode === 'register';
      document.getElementById('patientLoginSubView').classList.toggle('d-none', isReg);
      document.getElementById('patientRegisterSubView').classList.toggle('d-none', !isReg);
      document.getElementById('showPatientLoginSubBtn').className = isReg ? 'btn btn-outline-primary' : 'btn btn-primary';
      document.getElementById('showPatientRegisterSubBtn').className = isReg ? 'btn btn-primary' : 'btn btn-outline-primary';
    }
    document.getElementById('showPatientLoginSubBtn').addEventListener('click', () => setPatientAuthMode('login'));
    document.getElementById('showPatientRegisterSubBtn').addEventListener('click', () => setPatientAuthMode('register'));
    document.getElementById('inlineGotoRegisterBtn').addEventListener('click', () => setPatientAuthMode('register'));
    document.getElementById('inlineBackToLoginBtn').addEventListener('click', () => setPatientAuthMode('login'));

    // Doctor Password / Authenticator App switcher
    function setDoctorAuthMode(mode) {
      const isAuth = mode === 'authenticator';
      document.getElementById('doctorPassSubView').classList.toggle('d-none', isAuth);
      document.getElementById('doctorAuthSubView').classList.toggle('d-none', !isAuth);
      document.getElementById('showDocPassModeBtn').className = isAuth ? 'btn btn-outline-dark' : 'btn btn-dark';
      document.getElementById('showDocAuthModeBtn').className = isAuth ? 'btn btn-dark' : 'btn btn-outline-dark';
    }
    document.getElementById('showDocPassModeBtn').addEventListener('click', () => setDoctorAuthMode('password'));
    document.getElementById('showDocAuthModeBtn').addEventListener('click', () => setDoctorAuthMode('authenticator'));

    // Admin Password / Authenticator App switcher (matching Doctor Login)
    function setAdminAuthMode(mode) {
      const isAuth = mode === 'authenticator';
      document.getElementById('adminPassSubView').classList.toggle('d-none', isAuth);
      document.getElementById('adminAuthSubView').classList.toggle('d-none', !isAuth);
      document.getElementById('showAdminPassModeBtn').className = isAuth ? 'btn btn-outline-dark' : 'btn btn-dark';
      document.getElementById('showAdminAuthModeBtn').className = isAuth ? 'btn btn-dark' : 'btn btn-outline-dark';
    }
    document.getElementById('showAdminPassModeBtn').addEventListener('click', () => setAdminAuthMode('password'));
    document.getElementById('showAdminAuthModeBtn').addEventListener('click', () => setAdminAuthMode('authenticator'));

    // Admin Password Login
    document.getElementById('adminPasswordLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('adminPassLoginError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('adminLoginEmail').value,
            password: document.getElementById('adminLoginPassword').value,
            expectedRole: 'admin'
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Patient Login
    document.getElementById('patientLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('patientLoginError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('patientLoginEmail').value,
            password: document.getElementById('patientLoginPassword').value,
            expectedRole: 'patient'
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Doctor Password Login
    document.getElementById('doctorLoginForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('doctorLoginError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('doctorLoginEmail').value,
            password: document.getElementById('doctorLoginPassword').value,
            expectedRole: 'doctor'
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Doctor Authenticator App (QR Setup + 6-Digit Verify)
    document.getElementById('doctorFetchAuthSetupForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const setupBox = document.getElementById('doctorAuthSetupBox');
      const errEl = document.getElementById('doctorAuthError');
      errEl.classList.add('d-none');
      setupBox.classList.add('d-none');
      try {
        const res = await api('/api/auth/doctor/authenticator-setup', {
          method: 'POST',
          body: JSON.stringify({ email: document.getElementById('doctorAuthEmail').value })
        });
        const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=130x130&data=${encodeURIComponent(res.authenticatorSetup.otpauthUri)}`;
        setupBox.innerHTML = `
          <div class="d-flex flex-wrap gap-3 align-items-center">
            <img src="${qrUrl}" alt="Doctor Authenticator QR" class="rounded border bg-white p-1" width="110" height="110" />
            <div>
              <div class="fw-bold mb-1">${escapeHtml(res.full_name)} • Authenticator App Setup</div>
              <div class="text-muted mb-1">Scan QR in Google/Microsoft Authenticator or enter key:</div>
              <code class="fs-6">${escapeHtml(res.authenticatorSetup.secret)}</code>
            </div>
          </div>`;
        setupBox.classList.remove('d-none');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    document.getElementById('doctorVerifyAuthForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('doctorAuthError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/doctor/verify-otp', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('doctorAuthEmail').value,
            otp: document.getElementById('doctorAuthOtp').value
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Admin Firebase OTP & Authenticator App (Send + Verify)
    document.getElementById('adminSendOtpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const infoBox = document.getElementById('adminOtpInfoBox');
      const setupBox = document.getElementById('adminAuthenticatorSetupBox');
      const errEl = document.getElementById('adminOtpError');
      errEl.classList.add('d-none');
      infoBox.classList.add('d-none');
      setupBox.classList.add('d-none');
      try {
        const res = await api('/api/auth/admin/send-otp', {
          method: 'POST',
          body: JSON.stringify({
            identifier: document.getElementById('adminOtpIdentifier').value
          })
        });
        infoBox.className = 'alert alert-info small py-2';
        infoBox.innerHTML = `${escapeHtml(res.message)}${res.otpPreview ? ` <br/><strong>Firebase OTP:</strong> <code>${escapeHtml(res.otpPreview)}</code>` : ''}`;
        infoBox.classList.remove('d-none');

        if (res.authenticatorSetup) {
          const qrUrl = `https://api.qrserver.com/v1/create-qr-code/?size=140x140&data=${encodeURIComponent(res.authenticatorSetup.otpauthUri)}`;
          setupBox.innerHTML = `
            <div class="d-flex flex-wrap gap-3 align-items-center">
              <img src="${qrUrl}" alt="Authenticator QR" class="rounded border bg-white p-1" width="110" height="110" />
              <div>
                <div class="fw-bold mb-1">Pair Authenticator App (Google / Microsoft Authenticator)</div>
                <div class="text-muted mb-1">Scan QR or enter setup key manually:</div>
                <code class="fs-6">${escapeHtml(res.authenticatorSetup.secret)}</code>
              </div>
            </div>`;
          setupBox.classList.remove('d-none');
        }
      } catch (err) {
        infoBox.className = 'alert alert-danger small py-2';
        infoBox.textContent = err.message;
        infoBox.classList.remove('d-none');
      }
    });

    document.getElementById('adminVerifyOtpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('adminOtpError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/admin/verify-otp', {
          method: 'POST',
          body: JSON.stringify({
            identifier: document.getElementById('adminOtpIdentifier').value,
            otp: document.getElementById('adminOtpCode').value
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Forgot Password Modal (Patient)
    document.getElementById('openForgotPassBtn').addEventListener('click', () => {
      document.getElementById('forgotOtpAlert').classList.add('d-none');
      document.getElementById('forgotResetForm').classList.add('d-none');
      document.getElementById('forgotResetError').classList.add('d-none');
      bootstrap.Modal.getOrCreateInstance(document.getElementById('forgotPasswordModal')).show();
    });

    document.getElementById('forgotSendOtpForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const alertBox = document.getElementById('forgotOtpAlert');
      try {
        const res = await api('/api/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({ email: document.getElementById('forgotEmailInput').value })
        });
        alertBox.className = 'alert alert-info small py-2';
        alertBox.innerHTML = `${escapeHtml(res.message)}${res.otpPreview ? ` <br/><strong>Reset OTP:</strong> <code>${escapeHtml(res.otpPreview)}</code>` : ''}`;
        alertBox.classList.remove('d-none');
        document.getElementById('forgotResetForm').classList.remove('d-none');
      } catch (err) {
        alertBox.className = 'alert alert-danger small py-2';
        alertBox.textContent = err.message;
        alertBox.classList.remove('d-none');
      }
    });

    document.getElementById('forgotResetForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('forgotResetError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/reset-password', {
          method: 'POST',
          body: JSON.stringify({
            email: document.getElementById('forgotEmailInput').value,
            otp: document.getElementById('forgotOtpCode').value,
            newPassword: document.getElementById('forgotNewPassword').value
          })
        });
        bootstrap.Modal.getInstance(document.getElementById('forgotPasswordModal')).hide();
        showToast('Password Reset', res.message, 'success');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Patient Register
    document.getElementById('registerForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('registerError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/auth/register', {
          method: 'POST',
          body: JSON.stringify({
            full_name: document.getElementById('regName').value,
            phone: document.getElementById('regPhone').value,
            email: document.getElementById('regEmail').value,
            password: document.getElementById('regPassword').value,
            age: document.getElementById('regAge').value,
            gender: document.getElementById('regGender').value,
            blood_group: document.getElementById('regBlood').value,
            emergency_contact: document.getElementById('regEmergencyContact').value,
            address: document.getElementById('regAddress').value,
            medical_notes: document.getElementById('regNotes').value
          })
        });
        onAuthenticated(res.user);
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Logout (explicit click only)
    document.getElementById('logoutBtn').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      showAuthView();
    });

    // Notifications Drawer
    document.getElementById('openNotifDrawerBtn').addEventListener('click', () => {
      loadNotifications();
      bootstrap.Offcanvas.getOrCreateInstance(document.getElementById('notificationsDrawer')).show();
    });

    document.getElementById('markAllReadBtn').addEventListener('click', async () => {
      await api('/api/notifications/read-all', { method: 'POST' });
      loadNotifications();
    });

    document.getElementById('sendSelfTestPushBtn').addEventListener('click', async () => {
      await api('/api/notifications/test-push', { method: 'POST', body: JSON.stringify({}) });
    });

    document.getElementById('enableBrowserPushBtn').addEventListener('click', async () => {
      if ('Notification' in window) {
        const perm = await Notification.requestPermission();
        showToast('Browser Notifications', `Permission status: ${perm}`, perm === 'granted' ? 'success' : 'warning');
      }
    });

    // Confirm Cancellation Modal
    document.getElementById('confirmCancelApptBtn').addEventListener('click', async () => {
      if (!state.cancelTargetId) return;
      try {
        const reason = document.getElementById('cancelReasonInput').value.trim();
        await api(`/api/appointments/${state.cancelTargetId}/cancel`, {
          method: 'POST',
          body: JSON.stringify({ reason })
        });
        bootstrap.Modal.getInstance(document.getElementById('cancelConfirmModal')).hide();
        showToast('Appointment Cancelled', 'Your appointment was cancelled and the queue was updated.', 'success');
        if (state.user.role === 'patient') {
          loadPatientAppointments();
          loadDepartmentsAndDoctors();
        } else if (state.user.role === 'admin') {
          loadAdminAppointments();
          loadAdminDoctorPatientLists();
          loadAdminLiveQueue();
        }
      } catch (err) {
        showToast('Cancellation Error', err.message, 'danger');
      }
    });

    // Patient listeners
    document.getElementById('bookDeptFilter').addEventListener('change', renderBookableDoctors);
    document.getElementById('bookDocSearch').addEventListener('input', renderBookableDoctors);
    document.getElementById('bookDate').addEventListener('change', () => {
      const docId = document.getElementById('bookDoctorId').value;
      if (docId) loadDoctorSlots(Number(docId));
    });
    document.getElementById('refreshPatientApptsBtn').addEventListener('click', loadPatientAppointments);

    document.getElementById('bookAppointmentForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('bookingError');
      errEl.classList.add('d-none');
      try {
        const res = await api('/api/appointments', {
          method: 'POST',
          body: JSON.stringify({
            doctor_id: Number(document.getElementById('bookDoctorId').value),
            appointment_date: document.getElementById('bookDate').value,
            time_slot: document.getElementById('bookSelectedSlot').value,
            symptoms: document.getElementById('bookSymptoms').value
          })
        });
        showToast('Token Generated', `Booked! Your Token is ${res.appointment.token_number}`, 'success');
        document.getElementById('bookSymptoms').value = '';
        await loadDoctorSlots(Number(document.getElementById('bookDoctorId').value));
        await loadPatientAppointments();
        await loadDepartmentsAndDoctors();
        bootstrap.Tab.getOrCreateInstance(
          document.querySelector('#patientNavTabs button[data-bs-target="#patientQueueTab"]')
        ).show();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    document.getElementById('patientProfileForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/auth/profile', {
          method: 'PUT',
          body: JSON.stringify({
            full_name: document.getElementById('profName').value,
            phone: document.getElementById('profPhone').value,
            age: document.getElementById('profAge').value,
            gender: document.getElementById('profGender').value,
            blood_group: document.getElementById('profBlood').value,
            emergency_contact: document.getElementById('profEmergencyContact').value,
            address: document.getElementById('profAddress').value,
            medical_notes: document.getElementById('profNotes').value
          })
        });
        state.user = res.user;
        document.getElementById('navUserName').textContent = res.user.full_name;
        showToast('Profile Saved', 'Your personal details have been updated.', 'success');
      } catch (err) {
        showToast('Profile Error', err.message, 'danger');
      }
    });

    // Doctor listeners
    document.getElementById('doctorQueueDate').addEventListener('change', loadDoctorQueue);
    document.getElementById('refreshDoctorQueueBtn').addEventListener('click', loadDoctorQueue);
    document.getElementById('callNextBtn').addEventListener('click', async () => {
      try {
        const date = document.getElementById('doctorQueueDate').value || todayStr();
        const res = await api('/api/appointments/doctor/call-next', {
          method: 'POST',
          body: JSON.stringify({ date })
        });
        showToast('Patient Called', `Calling Token ${res.appointment.token_number}`, 'success');
        loadDoctorQueue();
      } catch (err) {
        showToast('Queue Notice', err.message, 'warning');
      }
    });

    document.getElementById('addMedicineRowBtn').addEventListener('click', () => addMedicineRow());

    document.getElementById('doctorPrescriptionForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.prescribeTargetAppt) return;
      try {
        const medRows = Array.from(document.querySelectorAll('#medicineRowsContainer .medicine-row'));
        const medicines = medRows
          .map((row) => ({
            medicine_name: row.querySelector('.med-name').value.trim(),
            dosage: row.querySelector('.med-dosage').value.trim(),
            frequency: row.querySelector('.med-freq').value.trim(),
            from_date: row.querySelector('.med-from').value,
            to_date: row.querySelector('.med-to').value,
            instructions: row.querySelector('.med-instr').value.trim()
          }))
          .filter((m) => m.medicine_name);

        await api(`/api/appointments/${state.prescribeTargetAppt.id}/prescription`, {
          method: 'POST',
          body: JSON.stringify({
            diagnosis: document.getElementById('presDiagnosis').value.trim(),
            next_consultation_date: document.getElementById('presNextDate').value || null,
            suggestions: document.getElementById('presSuggestions').value.trim(),
            medicines,
            completeConsultation: document.getElementById('presCompleteCheck').checked
          })
        });

        bootstrap.Modal.getInstance(document.getElementById('doctorPrescriptionModal')).hide();
        showToast('Prescription Saved', 'Prescription and follow-up alert sent to patient dashboard.', 'success');
        loadDoctorQueue();
      } catch (err) {
        showToast('Prescription Error', err.message, 'danger');
      }
    });

    document.getElementById('doctorEmergencyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const patientId = document.getElementById('docEmgPatientId').value;
        const res = await api('/api/appointments/emergency', {
          method: 'POST',
          body: JSON.stringify({
            patient_id: patientId ? Number(patientId) : null,
            walkin_name: document.getElementById('docEmgWalkinName').value,
            walkin_phone: document.getElementById('docEmgWalkinPhone').value,
            priority_level: Number(document.getElementById('docEmgPriority').value),
            clinical_notes: document.getElementById('docEmgNotes').value
          })
        });
        showToast('Emergency Prioritized', `Token ${res.appointment.token_number} added at #${res.appointment.queue_position}.`, 'danger');
        e.target.reset();
        loadDoctorQueue();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('doctorScheduleForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/doctors/${state.user.doctorId}/schedule`, {
          method: 'PUT',
          body: JSON.stringify({
            is_available: document.getElementById('schedAvailable').checked,
            room_number: document.getElementById('schedRoom').value,
            slot_duration_minutes: Number(document.getElementById('schedDuration').value),
            start_time: document.getElementById('schedStart').value,
            end_time: document.getElementById('schedEnd').value,
            available_days: document.getElementById('schedDays').value
          })
        });
        showToast('Schedule Saved', 'Consultation hours and availability updated.', 'success');
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    // Admin listeners
    document.getElementById('adminQueueDate').addEventListener('change', loadAdminLiveQueue);
    document.getElementById('refreshAdminQueueBtn').addEventListener('click', loadAdminLiveQueue);
    document.getElementById('adminApptFilterDate').addEventListener('change', () => {
      loadAdminAppointments();
      loadAdminDoctorPatientLists();
    });
    document.getElementById('adminApptFilterStatus').addEventListener('change', loadAdminAppointments);

    document.getElementById('adminEmergencyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const patId = document.getElementById('admEmgPatientId').value;
        const res = await api('/api/appointments/emergency', {
          method: 'POST',
          body: JSON.stringify({
            doctor_id: Number(document.getElementById('admEmgDoctorId').value),
            patient_id: patId ? Number(patId) : null,
            walkin_name: document.getElementById('admEmgWalkinName').value,
            walkin_phone: document.getElementById('admEmgWalkinPhone').value,
            priority_level: Number(document.getElementById('admEmgPriority').value),
            clinical_notes: document.getElementById('admEmgNotes').value
          })
        });
        showToast('Emergency Dispatched', `Token ${res.appointment.token_number} prioritized.`, 'danger');
        e.target.reset();
        loadAdminLiveQueue();
        loadAdminAppointments();
        loadAdminDoctorPatientLists();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('adminAddAdminForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/admins', {
          method: 'POST',
          body: JSON.stringify({
            full_name: document.getElementById('newAdmName').value,
            phone: document.getElementById('newAdmPhone').value,
            email: document.getElementById('newAdmEmail').value,
            password: document.getElementById('newAdmPass').value
          })
        });
        showToast('Admin Created', 'New administrator account added.', 'success');
        e.target.reset();
        loadAdminStaffAndPatients();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('adminCreatePatientForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/patients', {
          method: 'POST',
          body: JSON.stringify({
            full_name: document.getElementById('admPatName').value,
            phone: document.getElementById('admPatPhone').value,
            email: document.getElementById('admPatEmail').value,
            password: document.getElementById('admPatPassword').value,
            age: document.getElementById('admPatAge').value,
            gender: document.getElementById('admPatGender').value,
            blood_group: document.getElementById('admPatBlood').value,
            emergency_contact: document.getElementById('admPatEmergencyContact').value,
            address: document.getElementById('admPatAddress').value,
            medical_notes: document.getElementById('admPatNotes').value
          })
        });
        showToast('Patient Created', 'Patient account registered by Admin.', 'success');
        e.target.reset();
        loadAdminStaffAndPatients();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('adminAddDeptForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/admin/departments', {
          method: 'POST',
          body: JSON.stringify({
            name: document.getElementById('newDeptName').value,
            code: document.getElementById('newDeptCode').value,
            floor: document.getElementById('newDeptFloor').value
          })
        });
        showToast('Department Added', 'New department created.', 'success');
        e.target.reset();
        loadAdminStaffAndPatients();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('adminAddDoctorForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const file = document.getElementById('newDocImageFile').files[0];
        const imageData = file ? await readFileAsDataUrl(file) : null;
        await api('/api/admin/doctors', {
          method: 'POST',
          body: JSON.stringify({
            full_name: document.getElementById('newDocName').value,
            email: document.getElementById('newDocEmail').value,
            password: document.getElementById('newDocPass').value,
            department_id: Number(document.getElementById('newDocDept').value),
            specialization: document.getElementById('newDocSpec').value,
            room_number: document.getElementById('newDocRoom').value,
            image_url: document.getElementById('newDocImage').value.trim() || undefined,
            image_data: imageData || undefined
          })
        });
        showToast('Doctor Added', 'New doctor profile & photo created.', 'success');
        e.target.reset();
        loadAdminStaffAndPatients();
        loadAdminLiveQueue();
        loadAdminDoctorPatientLists();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('editDocImageFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (file) {
        const dataUrl = await readFileAsDataUrl(file);
        document.getElementById('editDocPhotoPreview').src = dataUrl;
      }
    });

    document.getElementById('editDocImage').addEventListener('input', (e) => {
      const val = e.target.value.trim();
      document.getElementById('editDocPhotoPreview').src = val || '/image/doc-default.svg';
    });

    document.getElementById('deleteDocImageBtn').addEventListener('click', async () => {
      const docId = Number(document.getElementById('editDocId').value);
      if (!docId) return;
      try {
        await api(`/api/admin/doctors/${docId}/image`, { method: 'DELETE' });
        document.getElementById('editDocImage').value = '';
        document.getElementById('editDocImageFile').value = '';
        document.getElementById('editDocPhotoPreview').src = '/image/doc-default.svg';
        showToast('Image Deleted', 'Doctor photo removed.', 'success');
        loadAdminStaffAndPatients();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });

    document.getElementById('adminEditDoctorForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('editDocError');
      errEl.classList.add('d-none');
      try {
        const docId = Number(document.getElementById('editDocId').value);
        const pass = document.getElementById('editDocPass').value;
        const file = document.getElementById('editDocImageFile').files[0];
        const imageData = file ? await readFileAsDataUrl(file) : null;
        await api(`/api/admin/doctors/${docId}`, {
          method: 'PUT',
          body: JSON.stringify({
            full_name: document.getElementById('editDocName').value,
            email: document.getElementById('editDocEmail').value,
            phone: document.getElementById('editDocPhone').value,
            department_id: Number(document.getElementById('editDocDept').value),
            specialization: document.getElementById('editDocSpec').value,
            room_number: document.getElementById('editDocRoom').value,
            image_url: document.getElementById('editDocImage').value.trim(),
            image_data: imageData || undefined,
            is_available: document.getElementById('editDocAvail').checked,
            password: pass ? pass : undefined,
            regenerateTotp: document.getElementById('editDocRegenTotp').checked
          })
        });
        bootstrap.Modal.getInstance(document.getElementById('adminEditDoctorModal')).hide();
        showToast('Doctor Updated', 'Doctor email, photo, and profile saved.', 'success');
        loadAdminStaffAndPatients();
        loadAdminLiveQueue();
        loadAdminDoctorPatientLists();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    document.getElementById('adminEditAdminForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('editAdmError');
      errEl.classList.add('d-none');
      try {
        const admId = Number(document.getElementById('editAdmId').value);
        const pass = document.getElementById('editAdmPass').value;
        await api(`/api/admin/admins/${admId}`, {
          method: 'PUT',
          body: JSON.stringify({
            full_name: document.getElementById('editAdmName').value,
            email: document.getElementById('editAdmEmail').value,
            phone: document.getElementById('editAdmPhone').value,
            is_active: document.getElementById('editAdmActive').checked,
            password: pass ? pass : undefined,
            regenerateTotp: document.getElementById('editAdmRegenTotp').checked
          })
        });
        bootstrap.Modal.getInstance(document.getElementById('adminEditAdminModal')).hide();
        showToast('Admin Updated', 'Administrator account updated.', 'success');
        loadAdminStaffAndPatients();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    document.getElementById('adminEditPatientForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('editPatError');
      errEl.classList.add('d-none');
      try {
        const patId = Number(document.getElementById('editPatId').value);
        const pass = document.getElementById('editPatPass').value;
        await api(`/api/admin/patients/${patId}`, {
          method: 'PUT',
          body: JSON.stringify({
            full_name: document.getElementById('editPatName').value,
            email: document.getElementById('editPatEmail').value,
            phone: document.getElementById('editPatPhone').value,
            password: pass ? pass : undefined,
            age: document.getElementById('editPatAge').value,
            gender: document.getElementById('editPatGender').value,
            blood_group: document.getElementById('editPatBlood').value,
            emergency_contact: document.getElementById('editPatEmergencyContact').value,
            address: document.getElementById('editPatAddress').value,
            medical_notes: document.getElementById('editPatNotes').value
          })
        });
        bootstrap.Modal.getInstance(document.getElementById('adminEditPatientModal')).hide();
        showToast('Patient Updated', 'Patient account updated.', 'success');
        loadAdminStaffAndPatients();
        loadAdminLiveQueue();
        loadAdminAppointments();
        loadAdminDoctorPatientLists();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('d-none');
      }
    });

    // Reports filters & presets
    document.querySelectorAll('.report-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const end = todayStr();
        const preset = btn.dataset.preset;
        document.getElementById('reportToDate').value = end;
        document.getElementById('reportFromDate').value =
          preset === 'daily' ? end : preset === 'weekly' ? addDaysStr(end, -6) : addDaysStr(end, -29);
        loadAdminReports();
      });
    });

    ['reportFromDate', 'reportToDate', 'reportDeptFilter', 'reportDoctorFilter'].forEach((id) => {
      document.getElementById(id).addEventListener('change', loadAdminReports);
    });

    document.getElementById('exportReportCsvBtn').addEventListener('click', () => {
      if (!state.lastReportData) return;
      const r = state.lastReportData;
      const rows = [
        ['Report Filter Range', `${r.startDate} to ${r.endDate}`, 'Department ID', r.departmentId || 'All', 'Doctor ID', r.doctorId || 'All'],
        [],
        ['Department Summary'],
        ['Department', 'Total', 'Completed', 'Cancelled', 'Emergency', 'Avg Consult Min'],
        ...r.byDepartment.map((d) => [
          d.department_name,
          d.total_appointments,
          d.completed_count || 0,
          d.cancelled_count || 0,
          d.emergency_count || 0,
          d.avg_consultation_minutes || 0
        ]),
        [],
        ['Appointment Details'],
        ['Date', 'Slot (12h)', 'Token', 'Patient', 'Doctor', 'Department', 'Status', 'Emergency'],
        ...r.appointments.map((a) => [
          a.appointment_date,
          formatTime12h(a.time_slot),
          a.token_number,
          a.patient_name || 'Walk-in',
          a.doctor_name,
          a.department_name,
          a.status,
          a.is_emergency ? 'Yes' : 'No'
        ])
      ];
      const csv = rows.map((row) => row.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `queueless-report-${r.startDate}-to-${r.endDate}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    });

    document.getElementById('adminTestPushForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/notifications/test-push', {
          method: 'POST',
          body: JSON.stringify({
            title: document.getElementById('testPushTitle').value,
            message: document.getElementById('testPushBody').value
          })
        });
        showToast('Firebase Push Sent', 'Notification dispatched and logged.', 'success');
        loadAdminFirebasePanel();
      } catch (err) {
        showToast('Error', err.message, 'danger');
      }
    });
  });
})();
