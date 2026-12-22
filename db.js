import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'queueless.db');
export const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, original] = stored.split(':');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(original, 'hex'));
}

export function getTodayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS departments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      name_en TEXT NOT NULL,
      name_mr TEXT NOT NULL,
      description_en TEXT NOT NULL,
      description_mr TEXT NOT NULL,
      floor TEXT NOT NULL,
      icon TEXT NOT NULL,
      color TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS doctors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
      name_en TEXT NOT NULL,
      name_mr TEXT NOT NULL,
      specialty_en TEXT NOT NULL,
      specialty_mr TEXT NOT NULL,
      qualification TEXT NOT NULL,
      room_number TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'available',
      avg_consult_min REAL NOT NULL DEFAULT 10.0,
      consultation_fee INTEGER NOT NULL DEFAULT 500,
      shift_start TEXT NOT NULL DEFAULT '09:00',
      shift_end TEXT NOT NULL DEFAULT '17:00',
      experience_years INTEGER NOT NULL DEFAULT 8,
      rating REAL NOT NULL DEFAULT 4.8,
      avatar_color TEXT NOT NULL DEFAULT '#0d9488'
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_number TEXT NOT NULL,
      department_id INTEGER NOT NULL REFERENCES departments(id),
      doctor_id INTEGER NOT NULL REFERENCES doctors(id),
      patient_name TEXT NOT NULL,
      patient_age INTEGER NOT NULL,
      patient_phone TEXT NOT NULL,
      patient_gender TEXT NOT NULL DEFAULT 'other',
      visit_type TEXT NOT NULL DEFAULT 'appointment',
      appointment_date TEXT NOT NULL,
      slot_time TEXT NOT NULL,
      symptoms TEXT DEFAULT '',
      priority TEXT NOT NULL DEFAULT 'normal',
      priority_reason TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'waiting',
      estimated_wait_min INTEGER NOT NULL DEFAULT 0,
      actual_wait_min REAL,
      actual_consult_min REAL,
      notes TEXT DEFAULT '',
      checked_in_at TEXT,
      called_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_appointments_date_status ON appointments(appointment_date, status);
    CREATE INDEX IF NOT EXISTS idx_appointments_token ON appointments(token_number);
    CREATE INDEX IF NOT EXISTS idx_appointments_phone ON appointments(patient_phone);

    CREATE TABLE IF NOT EXISTS token_counters (
      dept_code TEXT NOT NULL,
      counter_date TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (dept_code, counter_date)
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      doctor_id INTEGER REFERENCES doctors(id) ON DELETE SET NULL,
      display_name_en TEXT NOT NULL,
      display_name_mr TEXT NOT NULL,
      preferred_lang TEXT NOT NULL DEFAULT 'en'
    );

    CREATE TABLE IF NOT EXISTS announcements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_en TEXT NOT NULL,
      message_mr TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const deptCount = db.prepare('SELECT COUNT(*) AS cnt FROM departments').get().cnt;
  if (deptCount === 0) {
    seedInitialData();
  }
}

export function nextTokenNumber(deptCode, dateStr) {
  const row = db
    .prepare('SELECT last_seq FROM token_counters WHERE dept_code = ? AND counter_date = ?')
    .get(deptCode, dateStr);
  let nextSeq = 1;
  if (row) {
    nextSeq = row.last_seq + 1;
    db.prepare('UPDATE token_counters SET last_seq = ? WHERE dept_code = ? AND counter_date = ?').run(
      nextSeq,
      deptCode,
      dateStr
    );
  } else {
    db.prepare('INSERT INTO token_counters (dept_code, counter_date, last_seq) VALUES (?, ?, ?)').run(
      deptCode,
      dateStr,
      nextSeq
    );
  }
  return `${deptCode}-${String(nextSeq).padStart(3, '0')}`;
}

function seedInitialData() {
  const departments = [
    {
      code: 'GEN',
      name_en: 'General Medicine',
      name_mr: 'सामान्य औषधोपचार (जनरल मेडिसिन)',
      description_en: 'Fever, infections, diabetes, blood pressure, and primary health checkups.',
      description_mr: 'ताप, संसर्ग, मधुमेह, रक्तदाब आणि प्राथमिक आरोग्य तपासणी.',
      floor: 'Ground Floor - Wing A',
      icon: 'Stethoscope',
      color: '#0d9488',
    },
    {
      code: 'CAR',
      name_en: 'Cardiology',
      name_mr: 'हृदयरोग विभाग (कार्डिओलॉजी)',
      description_en: 'Heart care, chest pain evaluation, ECG, hypertension, and cardiac follow-ups.',
      description_mr: 'हृदयाची काळजी, छातीत दुखणे तपासणी, ईसीजी, उच्च रक्तदाब आणि हृदय फॉलो-अप.',
      floor: '2nd Floor - Wing B',
      icon: 'HeartPulse',
      color: '#e11d48',
    },
    {
      code: 'ORT',
      name_en: 'Orthopedics',
      name_mr: 'अस्थिरोग विभाग (ऑर्थोपेडिक्स)',
      description_en: 'Bone fractures, joint pain, backache, sports injuries, and arthritis care.',
      description_mr: 'हाडांचे फ्रॅक्चर, सांधेदुखी, पाठदुखी, क्रीडा दुखापत आणि संधिवात उपचार.',
      floor: '1st Floor - Wing A',
      icon: 'Bone',
      color: '#d97706',
    },
    {
      code: 'PED',
      name_en: 'Pediatrics',
      name_mr: 'बालरोग विभाग (पेडियाट्रिक्स)',
      description_en: 'Child healthcare, newborn checkups, vaccinations, and pediatric fever.',
      description_mr: 'मुलांचे आरोग्य, नवजात बालकांची तपासणी, लसीकरण आणि लहान मुलांचा ताप.',
      floor: '1st Floor - Wing C',
      icon: 'Baby',
      color: '#0284c7',
    },
    {
      code: 'ENT',
      name_en: 'ENT (Ear, Nose & Throat)',
      name_mr: 'कान, नाक व घसा विभाग (ईएनटी)',
      description_en: 'Ear infections, sinusitis, throat pain, tonsils, and hearing checkups.',
      description_mr: 'कानाचा संसर्ग, सायनस, घसादुखी, टॉन्सिल्स आणि श्रवण तपासणी.',
      floor: '2nd Floor - Wing A',
      icon: 'Ear',
      color: '#7c3aed',
    },
    {
      code: 'DER',
      name_en: 'Dermatology',
      name_mr: 'त्वचारोग विभाग (डर्मॅटोलॉजी)',
      description_en: 'Skin allergies, rashes, fungal infections, acne, and hair disorders.',
      description_mr: 'त्वचेची ॲलर्जी, पुरळ, बुरशीजन्य संसर्ग, मुरुमे आणि केसांचे विकार.',
      floor: '3rd Floor - Wing B',
      icon: 'Sparkles',
      color: '#059669',
    },
  ];

  const insertDept = db.prepare(`
    INSERT INTO departments (code, name_en, name_mr, description_en, description_mr, floor, icon, color)
    VALUES (@code, @name_en, @name_mr, @description_en, @description_mr, @floor, @icon, @color)
  `);

  const deptMap = {};
  for (const d of departments) {
    const res = insertDept.run(d);
    deptMap[d.code] = Number(res.lastInsertRowid);
  }

  const doctors = [
    {
      dept: 'GEN',
      name_en: 'Dr. Rajesh Kulkarni',
      name_mr: 'डॉ. राजेश कुलकर्णी',
      specialty_en: 'Senior Consultant Physician',
      specialty_mr: 'वरिष्ठ सल्लागार फिजिशियन',
      qualification: 'MBBS, MD (Medicine)',
      room_number: 'OPD-101',
      status: 'in_consultation',
      avg_consult_min: 8.5,
      consultation_fee: 400,
      shift_start: '09:00',
      shift_end: '18:00',
      experience_years: 14,
      rating: 4.9,
      avatar_color: '#0d9488',
    },
    {
      dept: 'GEN',
      name_en: 'Dr. Meera Gokhale',
      name_mr: 'डॉ. मीरा गोखले',
      specialty_en: 'Internal Medicine Specialist',
      specialty_mr: 'अंतर्गत औषधोपचार तज्ज्ञ',
      qualification: 'MBBS, DNB (Medicine)',
      room_number: 'OPD-102',
      status: 'available',
      avg_consult_min: 9.0,
      consultation_fee: 350,
      shift_start: '09:30',
      shift_end: '17:30',
      experience_years: 9,
      rating: 4.8,
      avatar_color: '#14b8a6',
    },
    {
      dept: 'CAR',
      name_en: 'Dr. Ananya Deshmukh',
      name_mr: 'डॉ. अनन्या देशमुख',
      specialty_en: 'Interventional Cardiologist',
      specialty_mr: 'हृदयरोग शल्यचिकित्सक व तज्ज्ञ',
      qualification: 'MBBS, MD, DM (Cardiology)',
      room_number: 'OPD-204',
      status: 'in_consultation',
      avg_consult_min: 14.0,
      consultation_fee: 800,
      shift_start: '09:00',
      shift_end: '17:00',
      experience_years: 16,
      rating: 4.9,
      avatar_color: '#e11d48',
    },
    {
      dept: 'ORT',
      name_en: 'Dr. Vikram Patil',
      name_mr: 'डॉ. विक्रम पाटील',
      specialty_en: 'Orthopedic & Joint Surgeon',
      specialty_mr: 'अस्थिरोग व सांधेरोपण तज्ज्ञ',
      qualification: 'MBBS, MS (Ortho)',
      room_number: 'OPD-112',
      status: 'available',
      avg_consult_min: 11.0,
      consultation_fee: 600,
      shift_start: '10:00',
      shift_end: '18:00',
      experience_years: 12,
      rating: 4.7,
      avatar_color: '#d97706',
    },
    {
      dept: 'PED',
      name_en: 'Dr. Priya Joshi',
      name_mr: 'डॉ. प्रिया जोशी',
      specialty_en: 'Consultant Pediatrician',
      specialty_mr: 'बालरोग तज्ज्ञ',
      qualification: 'MBBS, MD (Pediatrics)',
      room_number: 'OPD-118',
      status: 'in_consultation',
      avg_consult_min: 10.0,
      consultation_fee: 500,
      shift_start: '09:00',
      shift_end: '18:00',
      experience_years: 11,
      rating: 4.9,
      avatar_color: '#0284c7',
    },
    {
      dept: 'ENT',
      name_en: 'Dr. Sneha Nair',
      name_mr: 'डॉ. स्नेहा नायर',
      specialty_en: 'ENT & Head-Neck Specialist',
      specialty_mr: 'कान, नाक व घसा तज्ज्ञ',
      qualification: 'MBBS, MS (ENT)',
      room_number: 'OPD-209',
      status: 'on_break',
      avg_consult_min: 9.5,
      consultation_fee: 500,
      shift_start: '09:30',
      shift_end: '17:30',
      experience_years: 8,
      rating: 4.8,
      avatar_color: '#7c3aed',
    },
    {
      dept: 'DER',
      name_en: 'Dr. Amit Shah',
      name_mr: 'डॉ. अमित शहा',
      specialty_en: 'Clinical Dermatologist',
      specialty_mr: 'त्वचारोग व सौंदर्यतज्ज्ञ',
      qualification: 'MBBS, DVD, MD (Derm)',
      room_number: 'OPD-305',
      status: 'available',
      avg_consult_min: 8.0,
      consultation_fee: 550,
      shift_start: '10:00',
      shift_end: '18:00',
      experience_years: 10,
      rating: 4.7,
      avatar_color: '#059669',
    },
  ];

  const insertDoc = db.prepare(`
    INSERT INTO doctors (
      department_id, name_en, name_mr, specialty_en, specialty_mr, qualification,
      room_number, status, avg_consult_min, consultation_fee, shift_start, shift_end,
      experience_years, rating, avatar_color
    ) VALUES (
      @department_id, @name_en, @name_mr, @specialty_en, @specialty_mr, @qualification,
      @room_number, @status, @avg_consult_min, @consultation_fee, @shift_start, @shift_end,
      @experience_years, @rating, @avatar_color
    )
  `);

  const docIds = {};
  for (const doc of doctors) {
    const { dept, ...docFields } = doc;
    const res = insertDoc.run({
      department_id: deptMap[dept],
      ...docFields,
    });
    docIds[doc.name_en] = Number(res.lastInsertRowid);
  }

  // Seed users for Doctor / Reception / Admin login
  const insertUser = db.prepare(`
    INSERT INTO users (username, password_hash, role, doctor_id, display_name_en, display_name_mr, preferred_lang)
    VALUES (@username, @password_hash, @role, @doctor_id, @display_name_en, @display_name_mr, 'en')
  `);

  insertUser.run({
    username: 'admin',
    password_hash: hashPassword('admin123'),
    role: 'admin',
    doctor_id: null,
    display_name_en: 'Hospital Operations Admin',
    display_name_mr: 'रुग्णालय संचालन प्रशासक',
  });
  insertUser.run({
    username: 'reception',
    password_hash: hashPassword('reception123'),
    role: 'reception',
    doctor_id: null,
    display_name_en: 'Front Desk Reception',
    display_name_mr: 'स्वागत कक्ष (रिसेप्शन)',
  });
  insertUser.run({
    username: 'dr.kulkarni',
    password_hash: hashPassword('doctor123'),
    role: 'doctor',
    doctor_id: docIds['Dr. Rajesh Kulkarni'],
    display_name_en: 'Dr. Rajesh Kulkarni',
    display_name_mr: 'डॉ. राजेश कुलकर्णी',
  });
  insertUser.run({
    username: 'dr.deshmukh',
    password_hash: hashPassword('doctor123'),
    role: 'doctor',
    doctor_id: docIds['Dr. Ananya Deshmukh'],
    display_name_en: 'Dr. Ananya Deshmukh',
    display_name_mr: 'डॉ. अनन्या देशमुख',
  });
  insertUser.run({
    username: 'dr.joshi',
    password_hash: hashPassword('doctor123'),
    role: 'doctor',
    doctor_id: docIds['Dr. Priya Joshi'],
    display_name_en: 'Dr. Priya Joshi',
    display_name_mr: 'डॉ. प्रिया जोशी',
  });

  // Seed today's realistic queue across departments
  const today = getTodayISO();
  const nowMs = Date.now();
  const minsAgo = (m) => new Date(nowMs - m * 60000).toISOString();

  const seedAppointments = [
    // Completed earlier today (for AI rolling metrics & analytics)
    {
      dept: 'GEN',
      doc: 'Dr. Rajesh Kulkarni',
      patient_name: 'Suresh Pawar',
      patient_age: 54,
      patient_phone: '9822011223',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '09:15',
      symptoms: 'Blood pressure follow-up',
      priority: 'normal',
      priority_reason: '',
      status: 'completed',
      estimated_wait_min: 10,
      actual_wait_min: 8,
      actual_consult_min: 8,
      checked_in_at: minsAgo(110),
      called_at: minsAgo(102),
      started_at: minsAgo(101),
      completed_at: minsAgo(93),
    },
    {
      dept: 'GEN',
      doc: 'Dr. Rajesh Kulkarni',
      patient_name: 'Sunita Shinde',
      patient_age: 68,
      patient_phone: '9822011224',
      patient_gender: 'female',
      visit_type: 'walk_in',
      slot_time: 'Walk-in',
      symptoms: 'High fever and weakness',
      priority: 'priority',
      priority_reason: 'Senior Citizen (65+)',
      status: 'completed',
      estimated_wait_min: 8,
      actual_wait_min: 6,
      actual_consult_min: 9,
      checked_in_at: minsAgo(85),
      called_at: minsAgo(79),
      started_at: minsAgo(78),
      completed_at: minsAgo(69),
    },
    {
      dept: 'CAR',
      doc: 'Dr. Ananya Deshmukh',
      patient_name: 'Madhav Chavan',
      patient_age: 62,
      patient_phone: '9823012345',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '09:30',
      symptoms: 'Routine ECG review',
      priority: 'normal',
      priority_reason: '',
      status: 'completed',
      estimated_wait_min: 12,
      actual_wait_min: 14,
      actual_consult_min: 14,
      checked_in_at: minsAgo(95),
      called_at: minsAgo(81),
      started_at: minsAgo(80),
      completed_at: minsAgo(66),
    },
    // Currently in consultation
    {
      dept: 'GEN',
      doc: 'Dr. Rajesh Kulkarni',
      patient_name: 'Aarti Jadhav',
      patient_age: 34,
      patient_phone: '9890112233',
      patient_gender: 'female',
      visit_type: 'appointment',
      slot_time: '10:30',
      symptoms: 'Seasonal viral fever and cough',
      priority: 'normal',
      priority_reason: '',
      status: 'in_consultation',
      estimated_wait_min: 9,
      actual_wait_min: 7,
      actual_consult_min: null,
      checked_in_at: minsAgo(12),
      called_at: minsAgo(5),
      started_at: minsAgo(4),
      completed_at: null,
    },
    {
      dept: 'CAR',
      doc: 'Dr. Ananya Deshmukh',
      patient_name: 'Prakash Bhosale',
      patient_age: 59,
      patient_phone: '9823055667',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '10:30',
      symptoms: 'Mild chest tightness on exertion',
      priority: 'priority',
      priority_reason: 'Cardiac evaluation priority',
      status: 'in_consultation',
      estimated_wait_min: 14,
      actual_wait_min: 10,
      actual_consult_min: null,
      checked_in_at: minsAgo(16),
      called_at: minsAgo(6),
      started_at: minsAgo(5),
      completed_at: null,
    },
    {
      dept: 'PED',
      doc: 'Dr. Priya Joshi',
      patient_name: 'Aarav Kale',
      patient_age: 5,
      patient_phone: '9765011223',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '10:45',
      symptoms: 'Fever since last night',
      priority: 'normal',
      priority_reason: '',
      status: 'in_consultation',
      estimated_wait_min: 10,
      actual_wait_min: 8,
      actual_consult_min: null,
      checked_in_at: minsAgo(11),
      called_at: minsAgo(3),
      started_at: minsAgo(3),
      completed_at: null,
    },
    // Waiting / Checked-in patients
    {
      dept: 'GEN',
      doc: 'Dr. Rajesh Kulkarni',
      patient_name: 'Rohan More',
      patient_age: 29,
      patient_phone: '9881098765',
      patient_gender: 'male',
      visit_type: 'walk_in',
      slot_time: 'Walk-in',
      symptoms: 'Persistent headache and sore throat',
      priority: 'normal',
      priority_reason: '',
      status: 'checked_in',
      estimated_wait_min: 5,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: minsAgo(9),
      called_at: null,
      started_at: null,
      completed_at: null,
    },
    {
      dept: 'GEN',
      doc: 'Dr. Rajesh Kulkarni',
      patient_name: 'Kaveri Sawant',
      patient_age: 71,
      patient_phone: '9881098766',
      patient_gender: 'female',
      visit_type: 'appointment',
      slot_time: '11:00',
      symptoms: 'Dizziness and blood sugar check',
      priority: 'priority',
      priority_reason: 'Senior Citizen (65+)',
      status: 'waiting',
      estimated_wait_min: 13,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: null,
      called_at: null,
      started_at: null,
      completed_at: null,
    },
    {
      dept: 'CAR',
      doc: 'Dr. Ananya Deshmukh',
      patient_name: 'Nitin Deshpande',
      patient_age: 48,
      patient_phone: '9822543210',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '11:00',
      symptoms: 'Palpitations and BP monitoring',
      priority: 'normal',
      priority_reason: '',
      status: 'checked_in',
      estimated_wait_min: 9,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: minsAgo(7),
      called_at: null,
      started_at: null,
      completed_at: null,
    },
    {
      dept: 'ORT',
      doc: 'Dr. Vikram Patil',
      patient_name: 'Snehal Kadam',
      patient_age: 41,
      patient_phone: '9850011223',
      patient_gender: 'female',
      visit_type: 'walk_in',
      slot_time: 'Walk-in',
      symptoms: 'Right knee swelling after fall',
      priority: 'normal',
      priority_reason: '',
      status: 'called',
      estimated_wait_min: 0,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: minsAgo(10),
      called_at: minsAgo(1),
      started_at: null,
      completed_at: null,
    },
    {
      dept: 'PED',
      doc: 'Dr. Priya Joshi',
      patient_name: 'Anvi Kulkarni',
      patient_age: 3,
      patient_phone: '9860099887',
      patient_gender: 'female',
      visit_type: 'walk_in',
      slot_time: 'Walk-in',
      symptoms: 'Vaccination and cough',
      priority: 'normal',
      priority_reason: '',
      status: 'checked_in',
      estimated_wait_min: 7,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: minsAgo(5),
      called_at: null,
      started_at: null,
      completed_at: null,
    },
    {
      dept: 'ENT',
      doc: 'Dr. Sneha Nair',
      patient_name: 'Omkar Gaikwad',
      patient_age: 25,
      patient_phone: '9922012345',
      patient_gender: 'male',
      visit_type: 'appointment',
      slot_time: '11:15',
      symptoms: 'Ear pain and blocked nose',
      priority: 'normal',
      priority_reason: '',
      status: 'waiting',
      estimated_wait_min: 15,
      actual_wait_min: null,
      actual_consult_min: null,
      checked_in_at: null,
      called_at: null,
      started_at: null,
      completed_at: null,
    },
  ];

  const insertAppt = db.prepare(`
    INSERT INTO appointments (
      token_number, department_id, doctor_id, patient_name, patient_age, patient_phone,
      patient_gender, visit_type, appointment_date, slot_time, symptoms, priority,
      priority_reason, status, estimated_wait_min, actual_wait_min, actual_consult_min,
      checked_in_at, called_at, started_at, completed_at
    ) VALUES (
      @token_number, @department_id, @doctor_id, @patient_name, @patient_age, @patient_phone,
      @patient_gender, @visit_type, @appointment_date, @slot_time, @symptoms, @priority,
      @priority_reason, @status, @estimated_wait_min, @actual_wait_min, @actual_consult_min,
      @checked_in_at, @called_at, @started_at, @completed_at
    )
  `);

  for (const a of seedAppointments) {
    const token = nextTokenNumber(a.dept, today);
    insertAppt.run({
      token_number: token,
      department_id: deptMap[a.dept],
      doctor_id: docIds[a.doc],
      patient_name: a.patient_name,
      patient_age: a.patient_age,
      patient_phone: a.patient_phone,
      patient_gender: a.patient_gender,
      visit_type: a.visit_type,
      appointment_date: today,
      slot_time: a.slot_time,
      symptoms: a.symptoms,
      priority: a.priority,
      priority_reason: a.priority_reason,
      status: a.status,
      estimated_wait_min: a.estimated_wait_min,
      actual_wait_min: a.actual_wait_min,
      actual_consult_min: a.actual_consult_min,
      checked_in_at: a.checked_in_at,
      called_at: a.called_at,
      started_at: a.started_at,
      completed_at: a.completed_at,
    });
  }

  db.prepare(`
    INSERT INTO announcements (message_en, message_mr, severity, active)
    VALUES (?, ?, 'info', 1)
  `).run(
    'Senior citizens (65+) and maternity patients receive automatic Priority Queue assistance. Please scan your digital token QR at the reception desk.',
    'ज्येष्ठ नागरिक (६५+) आणि गर्भवती मातांना प्राधान्य रांग (Priority Queue) सुविधा उपलब्ध आहे. कृपया स्वागत कक्षावर डिजिटल टोकन QR स्कॅन करा.'
  );
}
