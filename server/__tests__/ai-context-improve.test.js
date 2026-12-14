/** @jest-environment node */

/**
 * AI context loader fixes (audit: ai-context-schema F1-F5 + F7 customData).
 *
 * The route layer feeding ai.service assumed portal-dialect rows only:
 * teacher-collection marks ({marks_obtained,total_marks}) scored a silent
 * 0%, table-derived portal courses ({subjectcode,subjectname}) produced an
 * empty subjects list, null percentages became false 0%s, the embedded
 * portal arrays outranked newer teacher rows (the opposite of the marks
 * routes), and portal data living only in the snapshot tier (SQL /
 * registration-number-keyed) never reached the AI context at all.
 *
 * All tests use the mocked harness patterns from ai-study-improve:
 * fake Firestore, stubbed ai.service methods capturing exactly what the
 * routes hand them. No provider network.
 */

jest.mock('@google/generative-ai', () => {
  const generateContent = jest.fn();
  const getGenerativeModel = jest.fn(() => ({ generateContent }));
  const GoogleGenerativeAI = jest.fn(() => ({ getGenerativeModel }));
  return { GoogleGenerativeAI, __generateContent: generateContent, __getGenerativeModel: getGenerativeModel };
});

jest.mock('../database/firebase', () => require('../test-utils/fake-firebase').createFirebaseMock());

const ORIGINAL_ENV = { ...process.env };
const AI_ENV_KEYS = [
  'OPENROUTER_API_KEY', 'OPENROUTER_CHAT_MODEL', 'OPENROUTER_CHAT_FALLBACK_MODELS',
  'OPENROUTER_CAPTCHA_MODEL', 'OPENROUTER_CAPTCHA_FALLBACK_MODELS',
  'OPENROUTER_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_MODEL'
];

function loadServices(overrides = {}) {
  jest.resetModules();
  const env = { ...ORIGINAL_ENV };
  AI_ENV_KEYS.forEach((key) => delete env[key]);
  process.env = {
    ...env,
    OPENROUTER_TIMEOUT_MS: '2000',
    OPENROUTER_OVERALL_TIMEOUT_MS: '8000',
    OPENROUTER_RETRY_BASE_DELAY_MS: '0',
    ...overrides
  };

  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});

  const ai = require('../services/ai.service');
  return { ai };
}

async function setupRouteHarness(overrides = {}) {
  const services = loadServices(overrides);
  const router = require('../routes/ai.routes');
  const firebase = require('../database/firebase');
  const { startHarness } = require('../test-utils/route-harness');
  const { tokenFor, USERS } = require('../test-utils/fixtures');

  firebase.__reset();

  const api = startHarness('/api/ai', router);
  return { ...services, api, firebase, tokenFor, USERS };
}

// [{subject, percentage}] with float-tolerant percentage comparison.
function expectPercentages(rows, expected) {
  expect(rows).toHaveLength(expected.length);
  expected.forEach(({ subject, percentage }, index) => {
    expect(rows[index].subject).toBe(subject);
    expect(rows[index].percentage).toBeCloseTo(percentage);
  });
}

afterEach(() => {
  jest.restoreAllMocks();
  delete global.fetch;
  process.env = { ...ORIGINAL_ENV };
});

describe('AI context loader: marks dialect (F1)', () => {
  test('teacher-collection marks_obtained 42/50 scores 84% (not the old silent 0%)', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, USERS.student);
      firebase.__seed('marks', 'm1', {
        student_id: 'STU1', subject: 'Maths', exam_type: 'mid', marks_obtained: 42, total_marks: 50
      });
      // camelCase variant of the same dialect.
      firebase.__seed('marks', 'm2', {
        student_id: 'STU1', subject: 'Chemistry', exam_type: 'mid', marksObtained: 30, totalMarks: 50
      });
      // Another student's row must not leak in.
      firebase.__seed('marks', 'm3', {
        student_id: 'STU2', subject: 'Other', exam_type: 'mid', marks_obtained: 1, total_marks: 100
      });

      let captured;
      ai.getSubjectRecommendations = jest.fn(async (marks, attendance) => {
        captured = { marks, attendance };
        return {};
      });

      const res = await api.get('/api/ai/recommendations', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(captured.marks).toHaveLength(2);
      const percentageBySubject = Object.fromEntries(
        captured.marks.map((m) => [m.subject, m.percentage])
      );
      expect(percentageBySubject.Maths).toBeCloseTo(84);
      expect(percentageBySubject.Chemistry).toBeCloseTo(60);
      expect(percentageBySubject.Other).toBeUndefined();
    } finally {
      await api.close();
    }
  });

  test('portal dialect still works: embedded marks field and precomputed percentage', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, {
        ...USERS.student,
        marks_data: [
          { subject: 'Physics', subject_code: 'PHY1001', marks: 42, total_marks: 50, percentage: 84 },
          { subject: 'Bio', subject_code: 'BIO1001', percentage: 73 }
        ]
      });

      let captured;
      ai.getSubjectRecommendations = jest.fn(async (marks, attendance) => {
        captured = { marks, attendance };
        return {};
      });

      const res = await api.get('/api/ai/recommendations', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expectPercentages(captured.marks, [
        { subject: 'Physics', percentage: 84 },
        { subject: 'Bio', percentage: 73 }
      ]);
    } finally {
      await api.close();
    }
  });
});

describe('AI context loader: subject names (F2)', () => {
  test('table-derived subjectname courses yield a non-empty subjects list', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, {
        ...USERS.student,
        courses_data: [
          { subjectcode: 'CSE2001', subjectname: 'Data Structures' },
          { name: 'Maths' },
          { subject: 'OS' }
        ]
      });

      let captured;
      ai.generateStudyPlan = jest.fn(async (studentData) => {
        captured = studentData;
        return { weeks: [] };
      });

      const res = await api.post('/api/ai/study-plan', {
        preferences: { studyHours: 4 }
      }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(captured.subjects).toEqual(['Data Structures', 'Maths', 'OS']);
    } finally {
      await api.close();
    }
  });

  test('when courses yield no names, subjects fall back to marks/attendance subjects', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student2.id, {
        ...USERS.student2,
        courses_data: [{ subjectcode: 'CSE3001' }],
        marks_data: [{ subject: 'Algorithms', marks: 40, total_marks: 50 }]
      });

      let captured;
      ai.generateStudyPlan = jest.fn(async (studentData) => {
        captured = studentData;
        return { weeks: [] };
      });

      const res = await api.post('/api/ai/study-plan', {
        preferences: { studyHours: 4 }
      }, { token: tokenFor(USERS.student2) });

      expect(res.status).toBe(200);
      expect(captured.subjects).toEqual(['Algorithms']);
    } finally {
      await api.close();
    }
  });
});

describe('AI context loader: portal snapshot tier (F3)', () => {
  test('snapshot-only user (registration-number-keyed portal doc) gets a non-empty context', async () => {
    const { ai, api, firebase, tokenFor } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      // No users/STU9 document at all: auth passes the token claims through
      // (registration_number REG9) and every uid-keyed read misses. The
      // portal data lives only under the registration-number key, which is
      // exactly what getPortalSnapshotForUser finds via its reg-number key.
      const snapshotUser = {
        id: 'STU9', registration_number: 'REG9', name: 'Snapshot Student',
        email: 'snapshot@iter.edu', role: 'student', department: 'CSE',
        year: 3, section: 'A', is_active: true
      };
      firebase.__seed('users', 'REG9', {
        registration_number: 'REG9',
        role: 'student',
        profile: { registration_number: 'REG9', registrationNumber: 'REG9' },
        marks_data: [
          { subject: 'Data Structures', subject_code: 'CSE2001', marks: 42, total_marks: 50, percentage: 84, exam_type: 'mid' }
        ],
        attendance_data: [
          { subject: 'Data Structures', subject_code: 'CSE2001', present_count: 18, total_classes: 20, percentage: 90 }
        ],
        courses_data: [
          { subjectcode: 'CSE2001', subjectname: 'Data Structures' }
        ]
      });

      let capturedMarks;
      let capturedAttendance;
      ai.getSubjectRecommendations = jest.fn(async (marks, attendance) => {
        capturedMarks = marks;
        capturedAttendance = attendance;
        return {};
      });
      let capturedPlanInput;
      ai.generateStudyPlan = jest.fn(async (studentData) => {
        capturedPlanInput = studentData;
        return { weeks: [] };
      });

      const token = tokenFor(snapshotUser);
      const recRes = await api.get('/api/ai/recommendations', { token });
      expect(recRes.status).toBe(200);
      expectPercentages(capturedMarks, [{ subject: 'Data Structures', percentage: 84 }]);
      expectPercentages(capturedAttendance, [{ subject: 'Data Structures', percentage: 90 }]);

      const planRes = await api.post('/api/ai/study-plan', {
        preferences: { studyHours: 4 }
      }, { token });
      expect(planRes.status).toBe(200);
      expect(capturedPlanInput.subjects).toEqual(['Data Structures']);
      expectPercentages(capturedPlanInput.marks, [{ subject: 'Data Structures', percentage: 84 }]);
    } finally {
      await api.close();
    }
  });
});

describe('AI context loader: unknown percentages excluded (F4)', () => {
  test('null attendance and scoreless marks rows are excluded from tutor averages, not scored 0', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, {
        ...USERS.student,
        marks_data: [
          { subject: 'Maths', marks: 42, total_marks: 50 },
          // No score at all: previously calculatePercentage -> 0, dragging
          // the average to 42 and flagging Ghost as a weak subject.
          { subject: 'Ghost', exam_type: 'quiz' }
        ],
        attendance_data: [
          // percentage:null = counts unknown (soa-data dialect B).
          { subject: 'Maths', subject_code: 'M1', present_count: 0, total_classes: 0, percentage: null },
          { subject: 'Physics', subject_code: 'P1', present_count: 9, total_classes: 10, percentage: 90 }
        ]
      });

      let capturedProfile;
      ai.getPersonalizedTutorRecommendations = jest.fn(async (profile) => {
        capturedProfile = profile;
        return {};
      });

      const res = await api.post('/api/ai/tutor-recommendations', {
        learningStyle: 'visual'
      }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expect(capturedProfile.marks.average).toBeCloseTo(84);
      expect(capturedProfile.attendance.average).toBeCloseTo(90);
      expect(capturedProfile.weakSubjects).toEqual([]);
      expect(capturedProfile.weakSubjects).not.toContain('Ghost');
      expect(capturedProfile.strongSubjects).toEqual(['Maths']);
    } finally {
      await api.close();
    }
  });
});

describe('AI context loader: source precedence matches marks routes (F5)', () => {
  test('both sources present: teacher collection wins over embedded portal data', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, {
        ...USERS.student,
        marks_data: [{ subject: 'PortalMaths', marks: 10, total_marks: 100 }],
        attendance_data: [{ subject: 'PortalAtt', percentage: 10 }]
      });
      firebase.__seed('marks', 'm1', {
        student_id: 'STU1', subject: 'TeacherMaths', exam_type: 'mid', marks_obtained: 42, total_marks: 50
      });
      firebase.__seed('attendance', 'a1', { student_id: 'STU1', subject: 'TeacherAtt', status: 'present' });
      firebase.__seed('attendance', 'a2', { student_id: 'STU1', subject: 'TeacherAtt', status: 'present' });

      let captured;
      ai.getSubjectRecommendations = jest.fn(async (marks, attendance) => {
        captured = { marks, attendance };
        return {};
      });

      const res = await api.get('/api/ai/recommendations', { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      // Marks-route winner: loadStudentMarks returns the teacher collection
      // whenever it is non-empty; the portal tier is only a fallback.
      expectPercentages(captured.marks, [{ subject: 'TeacherMaths', percentage: 84 }]);
      expectPercentages(captured.attendance, [{ subject: 'TeacherAtt', percentage: 100 }]);
    } finally {
      await api.close();
    }
  });
});

describe('predict-performance customData guard (F7)', () => {
  test('raw-dialect customData marks are normalized before they reach ai.service', async () => {
    const { ai, api, firebase, tokenFor, USERS } = await setupRouteHarness({
      OPENROUTER_API_KEY: '', GEMINI_API_KEY: ''
    });
    try {
      firebase.__seed('users', USERS.student.id, {
        ...USERS.student,
        marks_data: [{ subject: 'RealMaths', marks: 84, total_marks: 100 }]
      });

      let captured;
      ai.predictExamPerformance = jest.fn(async (studentData) => {
        captured = studentData;
        return {};
      });

      const res = await api.post('/api/ai/predict-performance', {
        studyHours: 4,
        customData: {
          marks: [
            // Raw teacher dialect: ai.service reads only .percentage, so
            // unsanitized this scored a present-but-zero 0%.
            { subject: 'WhatIf', marks_obtained: 30, total_marks: 50 },
            { subject: 'NoScore' }
          ],
          attendance: [
            { subject: 'WhatIf', percentage: null },
            { subject: 'Gym', percentage: '80%' }
          ]
        }
      }, { token: tokenFor(USERS.student) });

      expect(res.status).toBe(200);
      expectPercentages(captured.marks, [{ subject: 'WhatIf', percentage: 60 }]);
      expect(captured.marks[0]).not.toHaveProperty('marks_obtained');
      expect(captured.attendance).toEqual([{ subject: 'Gym', percentage: 80 }]);
      expect(captured.studyHours).toBe(4);
    } finally {
      await api.close();
    }
  });
});
