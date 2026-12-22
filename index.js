import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { db, initDatabase, getTodayISO, nextTokenNumber, verifyPassword } from './db.js';
import {
  computeDoctorQueuePrediction,
  updateDoctorRollingAvg,
  analyzeSymptomsAI,
  generateHospitalAIInsights,
  sortQueueItems,
} from './aiEngine.js';
import { signToken, requireAuth } from './auth.js';

initDatabase();

const app = express();
const PORT = Number(process.env.PORT || 3001);

app.use(cors());
app.use(express.json());

// SSE Client Registry for real-time updates
const sseClients = new Set();

function broadcastUpdate(eventType = 'queue_updated', payload = {}) {
  const data = JSON.stringify({
    type: eventType,
    timestamp: new Date().toISOString(),
    ...payload,
  });
  for (const res of sseClients) {
    try {
      res.write(`event: ${eventType}\ndata: ${data}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

// Helper to enrich appointments with live AI position & wait prediction
function enrichAppointments(rows) {
  if (!rows.length) return [];
  const docIds = [...new Set(rows.map((r) => r.doctor_id))];
  const predByDoc = new Map();
  for (const did of docIds) {
    const doc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(did);
    if (doc) {
      predByDoc.set(did, computeDoctorQueuePrediction(doc));
    }
  }

  return rows.map((row) => {
    const pred = predByDoc.get(row.doctor_id);
    const live = pred?.predictions?.get(row.id);
    return {
      ...row,
      live_position: live ? live.position : null,
      live_estimated_wait_min: live ? live.estimated_wait_min : row.estimated_wait_min,
      estimated_call_at: live ? live.estimated_call_at : null,
    };
  });
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Real-time SSE Stream
app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, time: new Date().toISOString() })}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

// Hospital Overview (Departments + Doctors with Live AI Wait Predictions + Insights)
app.get('/api/overview', (req, res) => {
  const today = getTodayISO();
  const departments = db.prepare('SELECT * FROM departments ORDER BY id ASC').all();
  const doctors = db.prepare('SELECT * FROM doctors ORDER BY department_id ASC, id ASC').all();
  const announcements = db
    .prepare('SELECT * FROM announcements WHERE active = 1 ORDER BY id DESC')
    .all();

  const enrichedDoctors = doctors.map((doc) => {
    const dept = departments.find((d) => d.id === doc.department_id);
    const pred = computeDoctorQueuePrediction(doc, today);
    return {
      ...doc,
      department_code: dept?.code,
      department_name_en: dept?.name_en,
      department_name_mr: dept?.name_mr,
      waiting_count: pred.waitingCount,
      next_wait_min: pred.nextAvailableWaitMin,
      current_token: pred.currentToken?.token_number || null,
      current_status: pred.currentToken?.status || null,
    };
  });

  const ai = generateHospitalAIInsights();

  res.json({
    date: today,
    departments,
    doctors: enrichedDoctors,
    announcements,
    ai,
  });
});

// Live Waiting Room Display Board
app.get('/api/board', (req, res) => {
  const today = getTodayISO();
  const active = db
    .prepare(
      `SELECT a.*, d.code AS department_code, d.name_en AS department_name_en, d.name_mr AS department_name_mr,
              d.color AS department_color, doc.name_en AS doctor_name_en, doc.name_mr AS doctor_name_mr,
              doc.room_number, doc.status AS doctor_status
       FROM appointments a
       JOIN departments d ON a.department_id = d.id
       JOIN doctors doc ON a.doctor_id = doc.id
       WHERE a.appointment_date = ?
         AND a.status IN ('called', 'in_consultation', 'checked_in', 'waiting')
       ORDER BY a.id ASC`
    )
    .all(today);

  const enriched = enrichAppointments(active);
  const nowServing = enriched.filter((a) => a.status === 'called' || a.status === 'in_consultation');
  const upNext = sortQueueItems(
    enriched.filter((a) => a.status === 'checked_in' || a.status === 'waiting')
  ).slice(0, 12);

  const announcements = db
    .prepare('SELECT * FROM announcements WHERE active = 1 ORDER BY id DESC')
    .all();

  const completedToday = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM appointments WHERE appointment_date = ? AND status = 'completed'`
    )
    .get(today).cnt;

  res.json({
    date: today,
    nowServing,
    upNext,
    announcements,
    stats: {
      servingCount: nowServing.length,
      waitingCount: enriched.length - nowServing.length,
      completedToday,
    },
  });
});

// AI Triage & Doctor Recommendation
app.post('/api/ai/triage', (req, res) => {
  const { symptoms = '', age = 30, isPregnant = false } = req.body || {};
  const result = analyzeSymptomsAI({ symptoms, age, isPregnant });
  res.json(result);
});

// Query Appointments / Track Tokens
app.get('/api/appointments', (req, res) => {
  const { token, phone, date, doctorId, departmentId, status } = req.query;
  const conditions = [];
  const params = [];

  if (token) {
    conditions.push('UPPER(a.token_number) = UPPER(?)');
    params.push(String(token).trim());
  }
  if (phone) {
    conditions.push('a.patient_phone LIKE ?');
    params.push(`%${String(phone).trim()}%`);
  }
  if (date) {
    conditions.push('a.appointment_date = ?');
    params.push(String(date));
  } else if (!token && !phone) {
    conditions.push('a.appointment_date = ?');
    params.push(getTodayISO());
  }
  if (doctorId) {
    conditions.push('a.doctor_id = ?');
    params.push(Number(doctorId));
  }
  if (departmentId) {
    conditions.push('a.department_id = ?');
    params.push(Number(departmentId));
  }
  if (status && status !== 'all') {
    conditions.push('a.status = ?');
    params.push(String(status));
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT a.*, d.code AS department_code, d.name_en AS department_name_en, d.name_mr AS department_name_mr,
              d.floor AS department_floor, d.color AS department_color,
              doc.name_en AS doctor_name_en, doc.name_mr AS doctor_name_mr,
              doc.specialty_en AS doctor_specialty_en, doc.specialty_mr AS doctor_specialty_mr,
              doc.room_number, doc.status AS doctor_status, doc.avg_consult_min
       FROM appointments a
       JOIN departments d ON a.department_id = d.id
       JOIN doctors doc ON a.doctor_id = doc.id
       ${whereClause}
       ORDER BY a.id DESC`
    )
    .all(...params);

  res.json({ appointments: enrichAppointments(rows) });
});

// Book Appointment or Issue Walk-in Digital Token
app.post('/api/appointments', (req, res) => {
  const {
    departmentId,
    doctorId,
    patientName,
    patientAge,
    patientPhone,
    patientGender = 'other',
    visitType = 'appointment',
    appointmentDate,
    slotTime = 'Walk-in',
    symptoms = '',
    priority = 'normal',
    priorityReason = '',
    autoCheckIn = false,
  } = req.body || {};

  if (!departmentId || !doctorId || !patientName || !patientPhone) {
    return res.status(400).json({ error: 'Missing required booking fields' });
  }

  const dept = db.prepare('SELECT * FROM departments WHERE id = ?').get(Number(departmentId));
  const doc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(Number(doctorId));
  if (!dept || !doc) {
    return res.status(404).json({ error: 'Department or doctor not found' });
  }

  const dateStr = appointmentDate || getTodayISO();
  const ageNum = Math.max(0, Math.min(120, Number(patientAge) || 30));

  // Auto-upgrade senior citizens (65+) if normal priority
  let finalPriority = ['normal', 'priority', 'emergency'].includes(priority) ? priority : 'normal';
  let finalReason = priorityReason || '';
  if (finalPriority === 'normal' && ageNum >= 65) {
    finalPriority = 'priority';
    finalReason = 'Senior Citizen (65+)';
  }

  const predBefore = computeDoctorQueuePrediction(doc, dateStr);
  const initialWait = predBefore.nextAvailableWaitMin ?? Math.round(doc.avg_consult_min);
  const tokenNumber = nextTokenNumber(dept.code, dateStr);

  const initialStatus = visitType === 'walk_in' || autoCheckIn ? 'checked_in' : 'waiting';
  const checkedInAt = initialStatus === 'checked_in' ? new Date().toISOString() : null;

  const insert = db.prepare(`
    INSERT INTO appointments (
      token_number, department_id, doctor_id, patient_name, patient_age, patient_phone,
      patient_gender, visit_type, appointment_date, slot_time, symptoms, priority,
      priority_reason, status, estimated_wait_min, checked_in_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const info = insert.run(
    tokenNumber,
    dept.id,
    doc.id,
    String(patientName).trim(),
    ageNum,
    String(patientPhone).trim(),
    patientGender,
    visitType,
    dateStr,
    visitType === 'walk_in' ? 'Walk-in' : slotTime,
    String(symptoms).trim(),
    finalPriority,
    finalReason,
    initialStatus,
    initialWait,
    checkedInAt
  );

  const created = db
    .prepare(
      `SELECT a.*, d.code AS department_code, d.name_en AS department_name_en, d.name_mr AS department_name_mr,
              d.floor AS department_floor, d.color AS department_color,
              doc.name_en AS doctor_name_en, doc.name_mr AS doctor_name_mr,
              doc.specialty_en AS doctor_specialty_en, doc.specialty_mr AS doctor_specialty_mr,
              doc.room_number, doc.status AS doctor_status, doc.avg_consult_min
       FROM appointments a
       JOIN departments d ON a.department_id = d.id
       JOIN doctors doc ON a.doctor_id = doc.id
       WHERE a.id = ?`
    )
    .get(Number(info.lastInsertRowid));

  const [enriched] = enrichAppointments([created]);
  broadcastUpdate('queue_updated', { action: 'booked', token: tokenNumber });

  res.status(201).json({ appointment: enriched });
});

// Patient Check-in
app.patch('/api/appointments/:id/check-in', (req, res) => {
  const id = Number(req.params.id);
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });
  if (appt.status !== 'waiting') {
    return res.status(400).json({ error: 'Only waiting appointments can check in' });
  }
  const now = new Date().toISOString();
  db.prepare("UPDATE appointments SET status = 'checked_in', checked_in_at = ? WHERE id = ?").run(
    now,
    id
  );
  broadcastUpdate('queue_updated', { action: 'checked_in', id });
  res.json({ ok: true });
});

// Patient / Staff Cancel Appointment
app.patch('/api/appointments/:id/cancel', (req, res) => {
  const id = Number(req.params.id);
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });
  if (['completed', 'cancelled'].includes(appt.status)) {
    return res.status(400).json({ error: 'Appointment is already closed' });
  }
  db.prepare("UPDATE appointments SET status = 'cancelled' WHERE id = ?").run(id);
  broadcastUpdate('queue_updated', { action: 'cancelled', id });
  res.json({ ok: true });
});

// Reschedule Appointment
app.patch('/api/appointments/:id/reschedule', (req, res) => {
  const id = Number(req.params.id);
  const { appointmentDate, slotTime, doctorId } = req.body || {};
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });

  db.prepare(
    `UPDATE appointments
     SET appointment_date = COALESCE(?, appointment_date),
         slot_time = COALESCE(?, slot_time),
         doctor_id = COALESCE(?, doctor_id),
         status = 'waiting'
     WHERE id = ?`
  ).run(appointmentDate || null, slotTime || null, doctorId ? Number(doctorId) : null, id);

  broadcastUpdate('queue_updated', { action: 'rescheduled', id });
  res.json({ ok: true });
});

// Staff Auth Endpoints
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  if (!user || !verifyPassword(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  const token = signToken({ userId: user.id, role: user.role });
  res.json({
    token,
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      doctor_id: user.doctor_id,
      display_name_en: user.display_name_en,
      display_name_mr: user.display_name_mr,
      preferred_lang: user.preferred_lang,
    },
  });
});

app.get('/api/auth/me', requireAuth(), (req, res) => {
  res.json({ user: req.user });
});

app.patch('/api/auth/language', requireAuth(), (req, res) => {
  const { lang } = req.body || {};
  if (!['en', 'mr'].includes(lang)) {
    return res.status(400).json({ error: 'Invalid language' });
  }
  db.prepare('UPDATE users SET preferred_lang = ? WHERE id = ?').run(lang, req.user.id);
  res.json({ ok: true, preferred_lang: lang });
});

// Doctor / Admin Queue Actions
app.post('/api/doctors/:id/call-next', requireAuth(['doctor', 'admin', 'reception']), (req, res) => {
  const doctorId = Number(req.params.id);
  const doc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(doctorId);
  if (!doc) return res.status(404).json({ error: 'Doctor not found' });

  const today = getTodayISO();
  const now = new Date();
  const nowIso = now.toISOString();

  // Complete any active consultation or called patient for this doctor
  const active = db
    .prepare(
      `SELECT * FROM appointments
       WHERE doctor_id = ? AND appointment_date = ? AND status IN ('in_consultation', 'called')`
    )
    .all(doctorId, today);

  for (const item of active) {
    const startRef = item.started_at || item.called_at || item.created_at;
    const consultMin = Math.max(2, Math.round((now - new Date(startRef)) / 60000));
    db.prepare(
      `UPDATE appointments
       SET status = 'completed', completed_at = ?, actual_consult_min = COALESCE(actual_consult_min, ?)
       WHERE id = ?`
    ).run(nowIso, consultMin, item.id);
    updateDoctorRollingAvg(doctorId, consultMin);
  }

  const pred = computeDoctorQueuePrediction(doc, today);
  const nextAppt = pred.orderedWaiting[0];
  if (!nextAppt) {
    db.prepare("UPDATE doctors SET status = 'available' WHERE id = ?").run(doctorId);
    broadcastUpdate('queue_updated', { action: 'queue_cleared', doctorId });
    return res.json({ called: null, message: 'No waiting patients in queue' });
  }

  const waitRef = nextAppt.checked_in_at || nextAppt.created_at;
  const actualWaitMin = Math.max(0, Math.round((now - new Date(waitRef)) / 60000));

  db.prepare(
    `UPDATE appointments
     SET status = 'called', called_at = ?, actual_wait_min = ?
     WHERE id = ?`
  ).run(nowIso, actualWaitMin, nextAppt.id);

  db.prepare("UPDATE doctors SET status = 'in_consultation' WHERE id = ?").run(doctorId);

  broadcastUpdate('queue_updated', {
    action: 'token_called',
    doctorId,
    token: nextAppt.token_number,
  });

  const updated = db.prepare('SELECT * FROM appointments WHERE id = ?').get(nextAppt.id);
  res.json({ called: updated });
});

// Update Appointment Status / Priority / Doctor / Notes
app.patch('/api/appointments/:id/status', requireAuth(['doctor', 'admin', 'reception']), (req, res) => {
  const id = Number(req.params.id);
  const { status, priority, priorityReason, doctorId, notes } = req.body || {};
  const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  if (!appt) return res.status(404).json({ error: 'Appointment not found' });

  const now = new Date();
  const nowIso = now.toISOString();

  if (priority && ['normal', 'priority', 'emergency'].includes(priority)) {
    db.prepare('UPDATE appointments SET priority = ?, priority_reason = ? WHERE id = ?').run(
      priority,
      priorityReason ?? appt.priority_reason,
      id
    );
  }

  if (doctorId && Number(doctorId) !== appt.doctor_id) {
    db.prepare('UPDATE appointments SET doctor_id = ? WHERE id = ?').run(Number(doctorId), id);
  }

  if (notes !== undefined) {
    db.prepare('UPDATE appointments SET notes = ? WHERE id = ?').run(String(notes), id);
  }

  if (status) {
    if (status === 'called') {
      const waitRef = appt.checked_in_at || appt.created_at;
      const actualWait = Math.max(0, Math.round((now - new Date(waitRef)) / 60000));
      db.prepare("UPDATE appointments SET status = 'called', called_at = ?, actual_wait_min = ? WHERE id = ?").run(
        nowIso,
        actualWait,
        id
      );
    } else if (status === 'in_consultation') {
      const waitRef = appt.checked_in_at || appt.created_at;
      const actualWait = appt.actual_wait_min ?? Math.max(0, Math.round((now - new Date(waitRef)) / 60000));
      db.prepare(
        "UPDATE appointments SET status = 'in_consultation', started_at = ?, called_at = COALESCE(called_at, ?), actual_wait_min = ? WHERE id = ?"
      ).run(nowIso, nowIso, actualWait, id);
      db.prepare("UPDATE doctors SET status = 'in_consultation' WHERE id = ?").run(appt.doctor_id);
    } else if (status === 'completed') {
      const startRef = appt.started_at || appt.called_at || appt.created_at;
      const consultMin = Math.max(2, Math.round((now - new Date(startRef)) / 60000));
      db.prepare(
        "UPDATE appointments SET status = 'completed', completed_at = ?, actual_consult_min = ? WHERE id = ?"
      ).run(nowIso, consultMin, id);
      updateDoctorRollingAvg(appt.doctor_id, consultMin);
      db.prepare("UPDATE doctors SET status = 'available' WHERE id = ?").run(appt.doctor_id);
    } else if (['waiting', 'checked_in', 'no_show', 'cancelled'].includes(status)) {
      db.prepare('UPDATE appointments SET status = ? WHERE id = ?').run(status, id);
    }
  }

  broadcastUpdate('queue_updated', { action: 'status_updated', id, status });
  const updated = db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
  res.json({ appointment: updated });
});

// Update Doctor Status
app.patch('/api/doctors/:id/status', requireAuth(['doctor', 'admin', 'reception']), (req, res) => {
  const id = Number(req.params.id);
  const { status } = req.body || {};
  if (!['available', 'in_consultation', 'on_break', 'off_duty'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const doc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(id);
  if (!doc) return res.status(404).json({ error: 'Doctor not found' });

  db.prepare('UPDATE doctors SET status = ? WHERE id = ?').run(status, id);
  broadcastUpdate('queue_updated', { action: 'doctor_status', id, status });
  res.json({ ok: true });
});

// Admin: Create Doctor
app.post('/api/doctors', requireAuth(['admin']), (req, res) => {
  const {
    department_id,
    name_en,
    name_mr,
    specialty_en,
    specialty_mr,
    qualification = 'MBBS, MD',
    room_number,
    avg_consult_min = 10,
    consultation_fee = 500,
    shift_start = '09:00',
    shift_end = '17:00',
    experience_years = 8,
  } = req.body || {};

  if (!department_id || !name_en || !room_number) {
    return res.status(400).json({ error: 'Missing required doctor fields' });
  }

  const info = db
    .prepare(
      `INSERT INTO doctors (
        department_id, name_en, name_mr, specialty_en, specialty_mr, qualification,
        room_number, status, avg_consult_min, consultation_fee, shift_start, shift_end,
        experience_years, rating, avatar_color
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'available', ?, ?, ?, ?, ?, 4.8, '#0d9488')`
    )
    .run(
      Number(department_id),
      name_en,
      name_mr || name_en,
      specialty_en || 'Consultant Specialist',
      specialty_mr || specialty_en || 'तज्ज्ञ डॉक्टर',
      qualification,
      room_number,
      Number(avg_consult_min),
      Number(consultation_fee),
      shift_start,
      shift_end,
      Number(experience_years)
    );

  broadcastUpdate('queue_updated', { action: 'doctor_added', id: Number(info.lastInsertRowid) });
  const doctor = db.prepare('SELECT * FROM doctors WHERE id = ?').get(Number(info.lastInsertRowid));
  res.status(201).json({ doctor });
});

// Admin: Update Doctor Details
app.patch('/api/doctors/:id', requireAuth(['admin']), (req, res) => {
  const id = Number(req.params.id);
  const { room_number, avg_consult_min, consultation_fee, shift_start, shift_end, status } = req.body || {};
  const doc = db.prepare('SELECT * FROM doctors WHERE id = ?').get(id);
  if (!doc) return res.status(404).json({ error: 'Doctor not found' });

  db.prepare(
    `UPDATE doctors
     SET room_number = COALESCE(?, room_number),
         avg_consult_min = COALESCE(?, avg_consult_min),
         consultation_fee = COALESCE(?, consultation_fee),
         shift_start = COALESCE(?, shift_start),
         shift_end = COALESCE(?, shift_end),
         status = COALESCE(?, status)
     WHERE id = ?`
  ).run(
    room_number || null,
    avg_consult_min ? Number(avg_consult_min) : null,
    consultation_fee ? Number(consultation_fee) : null,
    shift_start || null,
    shift_end || null,
    status || null,
    id
  );

  broadcastUpdate('queue_updated', { action: 'doctor_updated', id });
  res.json({ doctor: db.prepare('SELECT * FROM doctors WHERE id = ?').get(id) });
});

// Announcements
app.post('/api/announcements', requireAuth(['admin', 'reception']), (req, res) => {
  const { message_en, message_mr, severity = 'info' } = req.body || {};
  if (!message_en) return res.status(400).json({ error: 'Message is required' });

  const info = db
    .prepare('INSERT INTO announcements (message_en, message_mr, severity, active) VALUES (?, ?, ?, 1)')
    .run(message_en, message_mr || message_en, severity);

  broadcastUpdate('queue_updated', { action: 'announcement_added' });
  res.status(201).json({
    announcement: db.prepare('SELECT * FROM announcements WHERE id = ?').get(Number(info.lastInsertRowid)),
  });
});

app.delete('/api/announcements/:id', requireAuth(['admin', 'reception']), (req, res) => {
  db.prepare('DELETE FROM announcements WHERE id = ?').run(Number(req.params.id));
  broadcastUpdate('queue_updated', { action: 'announcement_removed' });
  res.json({ ok: true });
});

// Admin Analytics
app.get('/api/analytics', requireAuth(['admin', 'reception', 'doctor']), (req, res) => {
  const today = getTodayISO();
  const rows = db.prepare('SELECT * FROM appointments WHERE appointment_date = ?').all(today);

  const total = rows.length;
  const completed = rows.filter((r) => r.status === 'completed');
  const activeWaiting = rows.filter((r) => ['waiting', 'checked_in', 'called', 'in_consultation'].includes(r.status));
  const noShow = rows.filter((r) => r.status === 'no_show').length;
  const cancelled = rows.filter((r) => r.status === 'cancelled').length;

  const waitMeasured = rows.filter((r) => typeof r.actual_wait_min === 'number');
  const avgActualWait = waitMeasured.length
    ? Number((waitMeasured.reduce((acc, r) => acc + r.actual_wait_min, 0) / waitMeasured.length).toFixed(1))
    : 0;

  const avgPredictionError = waitMeasured.length
    ? Number(
        (
          waitMeasured.reduce((acc, r) => acc + Math.abs((r.estimated_wait_min || 0) - r.actual_wait_min), 0) /
          waitMeasured.length
        ).toFixed(1)
      )
    : 0;

  const consultMeasured = completed.filter((r) => typeof r.actual_consult_min === 'number');
  const avgConsult = consultMeasured.length
    ? Number((consultMeasured.reduce((acc, r) => acc + r.actual_consult_min, 0) / consultMeasured.length).toFixed(1))
    : 10;

  const ai = generateHospitalAIInsights();

  res.json({
    date: today,
    summary: {
      total,
      completed: completed.length,
      active: activeWaiting.length,
      noShow,
      cancelled,
      avgActualWait,
      avgPredictionError,
      avgConsult,
    },
    departmentLoad: ai.departmentLoad,
    insights: ai.insights,
  });
});

// Serve production Vite build when dist/ exists
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`QueueLess backend running at http://localhost:${PORT}`);
});
