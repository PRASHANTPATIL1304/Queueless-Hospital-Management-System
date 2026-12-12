function formatLocalDate(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + deltaDays);
  return formatLocalDate(dt);
}

function timeToMinutes(hhmm) {
  const [h, m] = String(hhmm || '09:00').split(':').map(Number);
  return h * 60 + m;
}

function minutesToTime(totalMinutes) {
  const clamped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const h = String(Math.floor(clamped / 60)).padStart(2, '0');
  const m = String(clamped % 60).padStart(2, '0');
  return `${h}:${m}`;
}

function nowTimeMinutes() {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function generateTimeSlots(startTime, endTime, slotDurationMinutes) {
  const slots = [];
  const start = timeToMinutes(startTime);
  const end = timeToMinutes(endTime);
  const step = Math.max(5, Number(slotDurationMinutes) || 15);
  for (let t = start; t + step <= end; t += step) {
    slots.push(minutesToTime(t));
  }
  return slots;
}

function formatTime12h(hhmm) {
  if (!hhmm || !String(hhmm).includes(':')) return hhmm || '';
  const [rawH, rawM] = String(hhmm).split(':').map(Number);
  const period = rawH >= 12 ? 'PM' : 'AM';
  const h12 = rawH % 12 === 0 ? 12 : rawH % 12;
  return `${String(h12).padStart(2, '0')}:${String(rawM).padStart(2, '0')} ${period}`;
}

module.exports = {
  formatLocalDate,
  addDays,
  timeToMinutes,
  minutesToTime,
  nowTimeMinutes,
  generateTimeSlots,
  formatTime12h
};
