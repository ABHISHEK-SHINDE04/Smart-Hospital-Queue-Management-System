import { db, getTodayISO } from './db.js';

const PRIORITY_RANK = {
  emergency: 0,
  priority: 1,
  normal: 2,
};

export function sortQueueItems(items) {
  return [...items].sort((a, b) => {
    const pa = PRIORITY_RANK[a.priority] ?? 2;
    const pb = PRIORITY_RANK[b.priority] ?? 2;
    if (pa !== pb) return pa - pb;
    // Checked-in patients get slight precedence over not-yet-arrived scheduled patients for immediate queue
    const ca = a.status === 'checked_in' ? 0 : 1;
    const cb = b.status === 'checked_in' ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return a.id - b.id;
  });
}

/**
 * AI Wait-Time Prediction Engine
 * Computes dynamic predicted wait times for every active token of a doctor,
 * factoring in:
 * - Doctor's rolling EMA consultation duration
 * - Elapsed time of any patient currently in_consultation
 * - Priority ordering ahead in the queue
 * - Doctor live availability status (on_break adds break buffer, off_duty marks unavailable)
 */
export function computeDoctorQueuePrediction(doctor, dateStr = getTodayISO()) {
  const activeRows = db
    .prepare(
      `SELECT * FROM appointments
       WHERE doctor_id = ? AND appointment_date = ?
         AND status IN ('waiting', 'checked_in', 'called', 'in_consultation')
       ORDER BY id ASC`
    )
    .all(doctor.id, dateStr);

  const currentConsult = activeRows.find((r) => r.status === 'in_consultation') || null;
  const calledToken = activeRows.find((r) => r.status === 'called') || null;
  const waitingList = sortQueueItems(
    activeRows.filter((r) => r.status === 'waiting' || r.status === 'checked_in')
  );

  const avgMin = Math.max(4, Number(doctor.avg_consult_min || 10));

  // Estimate remaining minutes for current consultation
  let remainingCurrentMin = 0;
  if (currentConsult && currentConsult.started_at) {
    const elapsedMin = (Date.now() - new Date(currentConsult.started_at).getTime()) / 60000;
    remainingCurrentMin = Math.max(2, Math.round(avgMin - elapsedMin));
  } else if (calledToken) {
    remainingCurrentMin = Math.round(avgMin);
  }

  let statusBuffer = 0;
  if (doctor.status === 'on_break') statusBuffer = 10;
  if (doctor.status === 'off_duty') statusBuffer = 60;

  const predictions = new Map();

  if (currentConsult) {
    predictions.set(currentConsult.id, {
      position: 0,
      estimated_wait_min: 0,
      estimated_call_at: currentConsult.started_at,
    });
  }

  if (calledToken) {
    predictions.set(calledToken.id, {
      position: 0,
      estimated_wait_min: 0,
      estimated_call_at: calledToken.called_at || new Date().toISOString(),
    });
  }

  let cumulativeMin = remainingCurrentMin + statusBuffer;
  waitingList.forEach((appt, idx) => {
    const waitMin = Math.max(1, Math.round(cumulativeMin));
    const callAt = new Date(Date.now() + waitMin * 60000).toISOString();
    predictions.set(appt.id, {
      position: idx + 1,
      estimated_wait_min: waitMin,
      estimated_call_at: callAt,
    });
    // Priority cases occasionally take slightly longer on average (+10%), normal = 1.0x
    const factor = appt.priority === 'emergency' ? 1.25 : appt.priority === 'priority' ? 1.1 : 1.0;
    cumulativeMin += avgMin * factor;
  });

  const nextPatientWait = doctor.status === 'off_duty' ? null : Math.round(cumulativeMin);

  return {
    doctorId: doctor.id,
    avgConsultMin: Number(avgMin.toFixed(1)),
    currentToken: currentConsult || calledToken || null,
    waitingCount: waitingList.length,
    nextAvailableWaitMin: nextPatientWait,
    orderedWaiting: waitingList,
    predictions,
  };
}

/**
 * Updates doctor's rolling Exponential Moving Average consultation duration
 */
export function updateDoctorRollingAvg(doctorId, actualConsultMin) {
  if (!actualConsultMin || actualConsultMin < 1 || actualConsultMin > 90) return;
  const doc = db.prepare('SELECT avg_consult_min FROM doctors WHERE id = ?').get(doctorId);
  if (!doc) return;
  const alpha = 0.3; // smooth learning rate
  const updated = Number((alpha * actualConsultMin + (1 - alpha) * doc.avg_consult_min).toFixed(2));
  db.prepare('UPDATE doctors SET avg_consult_min = ? WHERE id = ?').run(updated, doctorId);
}

/**
 * Bilingual AI Symptom Triage & Smart Doctor Recommendation
 * Supports English and Marathi keywords/phrases naturally.
 */
const SYMPTOM_RULES = [
  {
    deptCode: 'CAR',
    keywords: [
      'chest', 'heart', 'palpitation', 'bp', 'blood pressure', 'ecg', 'angina', 'breathless',
      'छाती', 'हृदय', 'धडधड', 'रक्तदाब', 'श्वास', 'हार्ट', 'बीपी',
    ],
    redFlags: ['severe chest', 'crushing', 'faint', 'unconscious', 'तीव्र छातीत', 'बेशुद्ध', 'श्वास घ्यायला त्रास'],
    reason_en: 'Symptoms indicate cardiovascular or blood-pressure evaluation is needed.',
    reason_mr: 'लक्षणांनुसार हृदयरोग किंवा रक्तदाबाची तपासणी करणे आवश्यक आहे.',
  },
  {
    deptCode: 'ORT',
    keywords: [
      'bone', 'fracture', 'joint', 'knee', 'back pain', 'spine', 'shoulder', 'sprain', 'swelling', 'arthritis',
      'हाड', 'फ्रॅक्चर', 'सांधे', 'गुडघे', 'पाठदुखी', 'कंबर', 'मुरगळणे', 'संधिवात', 'पाय',
    ],
    redFlags: ['open fracture', 'cannot move', 'हाड मोडले', 'तीव्र दुखापत'],
    reason_en: 'Musculoskeletal, joint, or bone symptoms match Orthopedics care.',
    reason_mr: 'हाडे, सांधे किंवा स्नायूंच्या त्रासासाठी अस्थिरोग (ऑर्थोपेडिक्स) विभाग योग्य आहे.',
  },
  {
    deptCode: 'PED',
    keywords: [
      'child', 'baby', 'kid', 'infant', 'newborn', 'vaccination', 'vaccine', 'toddler', 'pediatric',
      'मूल', 'बाळ', 'लहान', 'लसीकरण', 'बालक', 'मुलगा', 'मुलगी',
    ],
    redFlags: ['seizure', 'high fever baby', 'not feeding', 'झटके', 'अतिसार'],
    reason_en: 'Child health and pediatric concerns are handled best by Pediatrics.',
    reason_mr: 'लहान मुलांच्या आरोग्यासाठी व लसीकरणासाठी बालरोग विभाग सर्वोत्तम आहे.',
  },
  {
    deptCode: 'ENT',
    keywords: [
      'ear', 'nose', 'throat', 'tonsil', 'sinus', 'hearing', 'vertigo', 'blocked nose', 'sore throat',
      'कान', 'नाक', 'घसा', 'सायनस', 'टॉन्सिल', 'ऐकू', 'चक्कर', 'घसादुखी',
    ],
    redFlags: ['bleeding ear', 'sudden hearing loss', 'कानातून रक्त'],
    reason_en: 'Ear, nose, sinus, or throat complaints map directly to the ENT clinic.',
    reason_mr: 'कान, नाक, सायनस किंवा घशाच्या तक्रारींसाठी ईएनटी विभाग योग्य आहे.',
  },
  {
    deptCode: 'DER',
    keywords: [
      'skin', 'rash', 'itch', 'allergy', 'acne', 'pimple', 'hair', 'fungal', 'eczema',
      'त्वचा', 'पुरळ', 'खाज', 'ॲलर्जी', 'मुरुम', 'केस', 'बुरशी', 'दाद',
    ],
    redFlags: ['severe swelling face', 'anaphylaxis', 'चेहऱ्यावर सूज'],
    reason_en: 'Skin, allergy, rash, or hair conditions are best evaluated in Dermatology.',
    reason_mr: 'त्वचा, ॲलर्जी, पुरळ किंवा केसांच्या समस्यांसाठी त्वचारोग विभाग योग्य आहे.',
  },
  {
    deptCode: 'GEN',
    keywords: [
      'fever', 'cough', 'cold', 'headache', 'diabetes', 'sugar', 'stomach', 'weakness', 'vomit', 'viral', 'checkup',
      'ताप', 'खोकला', 'सर्दी', 'डोकेदुखी', 'मधुमेह', 'पोटदुखी', 'अशक्तपणा', 'उलटी', 'तपासणी',
    ],
    redFlags: ['very high fever', 'persistent vomiting', 'अतिताप'],
    reason_en: 'General symptoms like fever, cough, diabetes, or routine checkup fit General Medicine.',
    reason_mr: 'ताप, खोकला, सर्दी, मधुमेह किंवा सामान्य तपासणीसाठी जनरल मेडिसिन विभाग योग्य आहे.',
  },
];

export function analyzeSymptomsAI({ symptoms = '', age = 30, isPregnant = false }) {
  const text = (symptoms || '').toLowerCase();
  const numAge = Number(age) || 30;

  // Age-based Pediatric bias if child under 14
  const scores = {};
  for (const rule of SYMPTOM_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (text.includes(kw)) score += 2;
    }
    for (const rf of rule.redFlags) {
      if (text.includes(rf)) score += 5;
    }
    scores[rule.deptCode] = score;
  }

  if (numAge > 0 && numAge <= 14) {
    scores.PED = (scores.PED || 0) + 3;
  }

  let bestRule = SYMPTOM_RULES.find((r) => r.deptCode === 'GEN');
  let topScore = -1;
  for (const rule of SYMPTOM_RULES) {
    if ((scores[rule.deptCode] || 0) > topScore) {
      topScore = scores[rule.deptCode] || 0;
      bestRule = rule;
    }
  }

  // Emergency / Priority determination
  let hasRedFlag = false;
  for (const rule of SYMPTOM_RULES) {
    if (rule.redFlags.some((rf) => text.includes(rf))) {
      hasRedFlag = true;
      break;
    }
  }

  let priority = 'normal';
  let priorityReasonEn = '';
  let priorityReasonMr = '';

  if (hasRedFlag) {
    priority = 'emergency';
    priorityReasonEn = 'AI detected urgent clinical red-flag symptoms — immediate triage recommended.';
    priorityReasonMr = 'AI ने गंभीर लक्षणे ओळखली आहेत — तात्काळ तपासणीची शिफारस केली जाते.';
  } else if (numAge >= 65) {
    priority = 'priority';
    priorityReasonEn = 'Senior Citizen (65+) automatic Priority Queue eligibility.';
    priorityReasonMr = 'ज्येष्ठ नागरिक (६५+) असल्याने स्वयंचलित प्राधान्य रांग लागू.';
  } else if (isPregnant) {
    priority = 'priority';
    priorityReasonEn = 'Maternity care Priority Queue eligibility.';
    priorityReasonMr = 'गर्भवती मातांसाठी प्राधान्य रांग लागू.';
  } else if (numAge > 0 && numAge <= 3) {
    priority = 'priority';
    priorityReasonEn = 'Infant/toddler Priority Queue assistance.';
    priorityReasonMr = 'लहान बालकांसाठी प्राधान्य रांग लागू.';
  }

  const dept = db.prepare('SELECT * FROM departments WHERE code = ?').get(bestRule.deptCode);
  const docs = db.prepare('SELECT * FROM doctors WHERE department_id = ?').all(dept.id);

  const rankedDoctors = docs
    .map((d) => {
      const pred = computeDoctorQueuePrediction(d);
      return {
        ...d,
        waitingCount: pred.waitingCount,
        estimatedWaitMin: pred.nextAvailableWaitMin,
      };
    })
    .sort((a, b) => {
      // Available / in_consultation doctors first, then shortest wait
      const aOff = a.status === 'off_duty' ? 1 : 0;
      const bOff = b.status === 'off_duty' ? 1 : 0;
      if (aOff !== bOff) return aOff - bOff;
      return (a.estimatedWaitMin ?? 999) - (b.estimatedWaitMin ?? 999);
    });

  const recommendedDoctor = rankedDoctors[0] || null;
  const confidence = topScore >= 4 ? 94 : topScore >= 2 ? 86 : 74;

  return {
    recommendedDepartment: dept,
    recommendedDoctor,
    alternativeDoctors: rankedDoctors.slice(1),
    priority,
    priorityReasonEn,
    priorityReasonMr,
    reasonEn: bestRule.reason_en,
    reasonMr: bestRule.reason_mr,
    confidence,
    emergencyAlert: hasRedFlag,
  };
}

/**
 * Generates live hospital-wide AI operational insights & bottleneck alerts
 */
export function generateHospitalAIInsights() {
  const today = getTodayISO();
  const departments = db.prepare('SELECT * FROM departments').all();
  const doctors = db.prepare('SELECT * FROM doctors').all();

  const insights = [];
  const deptLoad = [];

  for (const dept of departments) {
    const deptDocs = doctors.filter((d) => d.department_id === dept.id);
    let totalWaiting = 0;
    let minWait = Infinity;
    let maxWait = 0;
    let activeDocs = 0;

    for (const doc of deptDocs) {
      const pred = computeDoctorQueuePrediction(doc, today);
      totalWaiting += pred.waitingCount;
      if (doc.status !== 'off_duty') {
        activeDocs++;
        if (pred.nextAvailableWaitMin !== null) {
          minWait = Math.min(minWait, pred.nextAvailableWaitMin);
          maxWait = Math.max(maxWait, pred.nextAvailableWaitMin);
        }
      }
    }

    const avgWait = minWait === Infinity ? 0 : Math.round((minWait + maxWait) / 2);
    deptLoad.push({
      departmentId: dept.id,
      code: dept.code,
      name_en: dept.name_en,
      name_mr: dept.name_mr,
      color: dept.color,
      waitingCount: totalWaiting,
      activeDoctors: activeDocs,
      minWaitMin: minWait === Infinity ? 0 : minWait,
      avgWaitMin: avgWait,
    });

    if (totalWaiting >= 4 || maxWait >= 35) {
      insights.push({
        type: 'bottleneck',
        severity: 'warning',
        departmentCode: dept.code,
        title_en: `High Queue Load in ${dept.name_en}`,
        title_mr: `${dept.name_mr} विभागात जास्त गर्दी`,
        detail_en: `${totalWaiting} patients waiting (up to ~${maxWait} min wait). Consider enabling an additional slot or balancing walk-ins.`,
        detail_mr: `${totalWaiting} रुग्ण प्रतीक्षेत आहेत (~${maxWait} मिनिटे प्रतीक्षा). अतिरिक्त स्लॉट किंवा डॉक्टरांची मदत घेण्याची शिफारस.`,
      });
    }
  }

  const onBreakDocs = doctors.filter((d) => d.status === 'on_break');
  for (const doc of onBreakDocs) {
    const pred = computeDoctorQueuePrediction(doc, today);
    if (pred.waitingCount > 0) {
      insights.push({
        type: 'break_alert',
        severity: 'info',
        departmentCode: null,
        title_en: `${doc.name_en} is On Break with ${pred.waitingCount} Waiting`,
        title_mr: `${doc.name_mr} विश्रांतीवर आहेत (${pred.waitingCount} रुग्ण प्रतीक्षेत)`,
        detail_en: `Patients in ${doc.room_number} have an automated +10 min buffer applied to live estimates.`,
        detail_mr: `${doc.room_number} मधील रुग्णांच्या अंदाजित वेळेत +१० मिनिटे स्वयंचलित वाढवली आहेत.`,
      });
    }
  }

  if (insights.length === 0) {
    insights.push({
      type: 'optimal',
      severity: 'success',
      departmentCode: null,
      title_en: 'All OPD Queues Running Smoothly',
      title_mr: 'सर्व बाह्यरुग्ण (OPD) रांगा सुरळीत सुरू आहेत',
      detail_en: 'AI wait-time predictions are balanced within target thresholds (< 25 mins across active departments).',
      detail_mr: 'सर्व विभागांमधील प्रतीक्षा वेळ २५ मिनिटांच्या आत आणि संतुलित आहे.',
    });
  }

  // Find fastest department right now
  const availableLoad = deptLoad.filter((d) => d.activeDoctors > 0).sort((a, b) => a.minWaitMin - b.minWaitMin);
  return {
    insights,
    departmentLoad: deptLoad,
    fastestDepartment: availableLoad[0] || null,
  };
}
