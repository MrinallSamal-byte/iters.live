/**
 * @jest-environment jsdom
 *
 * Phase 3 offline study helpers (client/js/study-tools.js):
 * extractive summarizer, note cleaner, and plain-English attendance
 * answers. Pure/offline only — no network, no AI key. Mirrors the
 * linkEncoding test structure (window global + fake-window factory,
 * plus the guarded module.exports used by chatbot/toast).
 */

const fs = require('fs');
const path = require('path');

const StudyTools = require('../client/js/study-tools.js');

const sourcePath = path.join(__dirname, '..', 'client', 'js', 'study-tools.js');
const moduleSource = fs.readFileSync(sourcePath, 'utf8');

function createStudyTools(fakeWindow = {}) {
  const factory = new Function(
    'window',
    `${moduleSource}\nreturn window.StudyTools;`
  );
  const api = factory(fakeWindow);
  return { StudyTools: api, fakeWindow };
}

describe('StudyTools surface (window global + module.exports)', () => {
  it('attaches the full API to window and exports the same object', () => {
    expect(() => require('../client/js/study-tools.js')).not.toThrow();
    expect(window.StudyTools).toBeDefined();
    expect(window.studyTools).toBe(window.StudyTools);
    expect(StudyTools).toBe(window.StudyTools);
    ['summarizeNotes', 'cleanNoteText', 'answerAttendanceQuestion'].forEach((key) => {
      expect(typeof window.StudyTools[key]).toBe('function');
    });
    expect(window.StudyTools.MAX_NOTE_LENGTH).toBe(20000);
    expect(window.StudyTools.DEFAULT_ATTENDANCE_TARGET).toBe(75);
    expect(window.StudyTools.ATTENDANCE_EPSILON).toBe(1e-9);
  });

  it('loads against a bare fake window with no document/window globals (linkEncoding pattern)', () => {
    const fakeWindow = {};
    const { StudyTools: api } = createStudyTools(fakeWindow);
    expect(api).toBe(fakeWindow.StudyTools);
    expect(api.cleanNoteText('  hello   **world**  ')).toBe('hello world');
    expect(api.answerAttendanceQuestion({ attended: 18, held: 20, target: 75 }))
      .toContain('You can miss 4 more classes');
  });
});

describe('cleanNoteText — markdown/whitespace noise and length cap', () => {
  it('strips markdown noise and HTML, keeping the words', () => {
    const cleaned = StudyTools.cleanNoteText(
      '# Title\n\n**Bold** and [link](https://example.com) and `code`.\n'
      + '- first item\n> quoted note\n<script>alert(1)</script>Visible <b>text</b>.'
    );
    expect(cleaned).toBe('Title\n\nBold and link and code.\nfirst item\nquoted note\nVisible text.');
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('**');
    expect(cleaned).not.toContain('(https');
  });

  it('normalizes tabs, CRLF, NBSP and runs of blank lines', () => {
    expect(StudyTools.cleanNoteText('  too   many\t\tspaces\r\n\r\n\r\nand\u00a0lines  '))
      .toBe('too many spaces\n\nand lines');
    expect(StudyTools.cleanNoteText('a\u00a0b\u2003c')).toBe('a b c');
  });

  it('drops list markers, rules and table pipes', () => {
    expect(StudyTools.cleanNoteText('1. First point\n2) Second point\n---\n| A | B |\n|---|---|\n| x | y |'))
      .toBe('First point\nSecond point\n\nA B\n\nx y');
  });

  it('is XSS-safe plain text: tags and handlers never survive', () => {
    const cleaned = StudyTools.cleanNoteText('Hi <img src=x onerror=alert(1)> <a href="javascript:alert(1)">click</a>');
    expect(cleaned).toBe('Hi click');
    expect(cleaned).not.toContain('<');
    expect(cleaned).not.toContain('onerror');
    expect(cleaned).not.toContain('javascript:');
  });

  it('caps long input at MAX_NOTE_LENGTH and honours a custom cap', () => {
    const cleaned = StudyTools.cleanNoteText('word '.repeat(6000));
    expect(cleaned.length).toBeLessThanOrEqual(StudyTools.MAX_NOTE_LENGTH);
    expect(cleaned.length).toBeGreaterThan(0);
    expect(cleaned.startsWith('word word word')).toBe(true);

    const capped = StudyTools.cleanNoteText('alpha beta gamma delta epsilon zeta', { maxLength: 10 });
    expect(capped).toBe('alpha beta');
    expect(capped.length).toBeLessThanOrEqual(10);
  });

  it.each([null, undefined, 42, {}, [], true])('returns empty string for non-string %p', (value) => {
    expect(StudyTools.cleanNoteText(value)).toBe('');
  });
});

describe('summarizeNotes — extractive, diverse, original order', () => {
  const notes = [
    'Photosynthesis is the process plants use to convert sunlight water and carbon dioxide into glucose and oxygen.',
    'Photosynthesis converts sunlight water and carbon dioxide into glucose and oxygen in plant leaves.',
    'Sunlight captured by chlorophyll drives photosynthesis and glucose production in leaves.',
    'The cafe near campus sells sandwiches coffee and snacks to hungry students every morning.',
    'Mitochondria produce energy for the cell by respiration and they release energy stored in glucose as ATP.',
    'Respiration in mitochondria releases ATP energy from glucose so the cell can do work.'
  ].join(' ');

  it('picks diverse key sentences, not near-duplicates or filler', () => {
    const summary = StudyTools.summarizeNotes(notes, { sentences: 3 });
    expect((summary.match(/\./g) || []).length).toBe(3);
    expect(summary).toContain('Photosynthesis is the process plants use');
    expect(summary).toContain('Sunlight captured by chlorophyll');
    expect(summary).toContain('Mitochondria produce energy');
    // Near-duplicate of the first sentence and the low-keyword filler lose.
    expect(summary).not.toContain('Photosynthesis converts sunlight');
    expect(summary).not.toContain('cafe near campus');
  });

  it('returns picked sentences in original order', () => {
    const summary = StudyTools.summarizeNotes(notes, { sentences: 3 });
    const first = summary.indexOf('Photosynthesis is the process');
    const second = summary.indexOf('chlorophyll');
    const third = summary.indexOf('Mitochondria');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  it('defaults to 3 sentences', () => {
    const text = Array.from({ length: 8 }, (_, i) => `Unique topic${i} includes concept${i} detail${i} example${i}.`).join(' ');
    const summary = StudyTools.summarizeNotes(text);
    expect((summary.match(/\./g) || []).length).toBe(3);
  });

  it('keeps decimals and abbreviations inside their sentence', () => {
    const decimals = StudyTools.summarizeNotes(
      'Pi is about 3.14 in value. The mitochondria produce ATP energy for the cell. '
      + 'Photosynthesis converts sunlight into glucose and oxygen in leaves.',
      { sentences: 3 }
    );
    expect(decimals).toContain('Pi is about 3.14 in value.');

    const abbreviations = StudyTools.summarizeNotes(
      'Dr. Rao explained e.g. sorting examples clearly. Sorting helps arrange data quickly. '
      + 'Cooking rice needs clean water and heat.',
      { sentences: 3 }
    );
    expect(abbreviations).toContain('Dr. Rao explained e.g. sorting examples clearly.');
  });

  it.each(['', '   \n\t  ', '!!! ??? ...', '## \n'])('returns empty string for empty/garbage %p', (value) => {
    expect(StudyTools.summarizeNotes(value)).toBe('');
  });

  it.each([null, undefined, 42, {}, []])('returns empty string for non-string %p', (value) => {
    expect(StudyTools.summarizeNotes(value)).toBe('');
  });

  it('returns short input as-is, punctuation or not', () => {
    expect(StudyTools.summarizeNotes('One short sentence.')).toBe('One short sentence.');
    expect(StudyTools.summarizeNotes('Gravity pulls objects toward Earth'))
      .toBe('Gravity pulls objects toward Earth');
    expect(StudyTools.summarizeNotes('Photosynthesis')).toBe('Photosynthesis');
  });

  it('handles sentence-count edges without crashing', () => {
    const two = 'Alpha beta gamma delta. Epsilon zeta eta theta.';
    expect(StudyTools.summarizeNotes(two, { sentences: 0 })).toBe('');
    expect(StudyTools.summarizeNotes(two, { sentences: -2 })).toBe('');
    // Invalid count falls back to the default (3), so both sentences return.
    expect(StudyTools.summarizeNotes(two, { sentences: 'banana' })).toBe(two);
    // Asking for more than exists returns everything available.
    expect(StudyTools.summarizeNotes(two, { sentences: 99 })).toBe(two);
  });

  it('de-duplicates a heavily repeated sentence', () => {
    const repeated = 'Repeated keyword sentence about photosynthesis and glucose. '.repeat(20);
    expect(StudyTools.summarizeNotes(repeated, { sentences: 1 }))
      .toBe('Repeated keyword sentence about photosynthesis and glucose.');
    expect(StudyTools.summarizeNotes(repeated, 1))
      .toBe('Repeated keyword sentence about photosynthesis and glucose.');
  });

  it('stays bounded on long input', () => {
    const long = Array.from({ length: 200 }, (_, i) => `Lesson ${i} covers topic${i} concept${i} in detail and practice.`).join(' ');
    const summary = StudyTools.summarizeNotes(long, { sentences: 3 });
    expect(summary.length).toBeLessThan(long.length);
    expect(summary.split('. ')).toHaveLength(3);
    expect(summary.startsWith('Lesson 0')).toBe(true);
  });

  it('never emits HTML from hostile notes', () => {
    const summary = StudyTools.summarizeNotes(
      '<script>alert(1)</script>Gravity pulls objects toward Earth. Gravity explains falling objects and orbits.'
    );
    expect(summary).not.toContain('<script');
    expect(summary).not.toContain('<img');
    expect(summary).toContain('Gravity pulls objects toward Earth.');
  });
});

describe('answerAttendanceQuestion — server bunk-plan math, epsilon included', () => {
  it('above target: "You can miss N more class(es)..."', () => {
    expect(StudyTools.answerAttendanceQuestion({ attended: 18, held: 20, target: 75 }))
      .toContain('You can miss 4 more classes and stay at or above 75%');
    expect(StudyTools.answerAttendanceQuestion({ attended: 16, held: 20, target: 75 }))
      .toContain('You can miss 1 more class and stay at or above 75%');
    expect(StudyTools.answerAttendanceQuestion({ attended: 16, held: 20, target: 75 }))
      .toContain('80%');
  });

  it('exactly at target: can miss 0, attend everything next', () => {
    const at75 = StudyTools.answerAttendanceQuestion({ attended: 15, held: 20, target: 75 });
    expect(at75).toContain('You can miss 0 more classes');
    expect(at75).toContain('attend every upcoming class');
    // Epsilon boundaries named in student-attendance.js (80%/85% float traps).
    expect(StudyTools.answerAttendanceQuestion({ attended: 4, held: 5, target: 80 }))
      .toContain('You can miss 0 more classes and stay at or above 80%');
    expect(StudyTools.answerAttendanceQuestion({ attended: 17, held: 20, target: 85 }))
      .toContain('You can miss 0 more classes and stay at or above 85%');
  });

  it('below target: attend the next N classes in a row', () => {
    expect(StudyTools.answerAttendanceQuestion({ attended: 14, held: 20, target: 75 }))
      .toContain('Attend the next 4 more classes in a row to reach 75%');
    const singular = StudyTools.answerAttendanceQuestion({ attended: 2, held: 3, target: 75 });
    expect(singular).toContain('66.67%');
    expect(singular).toContain('Attend the next 1 more class in a row');
    expect(StudyTools.answerAttendanceQuestion({ attended: 1, held: 3, target: 75 }))
      .toContain('Attend the next 5 more classes in a row');
  });

  it('epsilon regression: 0/1 at 80% needs 4 more classes, not 5', () => {
    const answer = StudyTools.answerAttendanceQuestion({ attended: 0, held: 1, target: 80 });
    expect(answer).toContain('Attend the next 4 more classes in a row to reach 80%');
    expect(answer).not.toContain('next 5 more');
  });

  it('exact-decimal trap: 0/10 at 99.9% needs 9990, not 9991', () => {
    // Float quotient lands >1e-9 above the exact integer 9990 once
    // held >= 10; the old ceil(deficit / (1 - ratio) - 1e-9) inflated
    // recovery by one at every such boundary (planner parity).
    const answer = StudyTools.answerAttendanceQuestion({ attended: 0, held: 10, target: 99.9 });
    expect(answer).toContain('Attend the next 9990 more classes in a row to reach 99.9%');
    expect(answer).not.toContain('next 9991 more');
    expect(StudyTools.answerAttendanceQuestion({ attended: 0, held: 100, target: 99.9 }))
      .toContain('Attend the next 99900 more classes');
    // At 99.9% with a = 0 the exact quotient is always 999 * held.
    for (let held = 1; held <= 20; held += 1) {
      expect(StudyTools.answerAttendanceQuestion({ attended: 0, held, target: 99.9 }))
        .toContain(`Attend the next ${999 * held} more classes`);
    }
    // Landing exactly on 99.9% (9990/10000) meets it: nothing skippable.
    expect(StudyTools.answerAttendanceQuestion({ attended: 9990, held: 10000, target: 99.9 }))
      .toContain('You can miss 0 more classes and stay at or above 99.9%');
  });

  it('exact boundary at large held counts is not inflated by one', () => {
    // (1684174 + 14) / (1871306 + 14) is exactly 90%; 13 more is below.
    const answer = StudyTools.answerAttendanceQuestion({
      attended: 1684174, held: 1871306, target: 90
    });
    expect(answer).toContain('Attend the next 14 more classes in a row to reach 90%');
    expect(answer).not.toContain('next 15 more');
  });

  it('fraction targets (<= 1) stay exact: 0.999 is 99.9%, 0.29 is 29%', () => {
    // Intentional feature (documented in study-tools.js): fraction
    // targets scale x100. The exact math uses the fraction's decimal
    // as written, not the float product (0.29 * 100 !== 29 exactly).
    expect(StudyTools.answerAttendanceQuestion({ attended: 0, held: 10, target: 0.999 }))
      .toContain('Attend the next 9990 more classes in a row to reach 99.9%');
    expect(StudyTools.answerAttendanceQuestion({ attended: 0, held: 71, target: 0.29 }))
      .toContain('Attend the next 29 more classes in a row to reach 29%');
  });

  it('75.5% is an exact decimal: boundaries use counts, not the rounded percent', () => {
    // 151/200 is exactly 75.5%: meets, nothing skippable.
    expect(StudyTools.answerAttendanceQuestion({ attended: 151, held: 200, target: 75.5 }))
      .toContain('You can miss 0 more classes and stay at or above 75.5%');
    // 114/151 = 75.496...% displays as 75.5% but is below target.
    expect(StudyTools.answerAttendanceQuestion({ attended: 114, held: 151, target: 75.5 }))
      .toContain('Attend the next 1 more class in a row to reach 75.5%');
  });

  it('retained 1e-9 tolerance: 2/3 at 66.66666666666667% still meets', () => {
    expect(StudyTools.answerAttendanceQuestion({
      attended: 2, held: 3, target: 66.66666666666667
    })).toContain('You can miss 0 more classes');
  });

  it('held = 0 at a 100% target is not "unrecoverable" (planner: attend 1)', () => {
    const answer = StudyTools.answerAttendanceQuestion({ attended: 0, held: 0, target: 100 });
    expect(answer).toContain('No classes have been held yet');
    expect(answer).toContain('Attend your first class');
    expect(answer).not.toContain('cannot be recovered');
    expect(answer).not.toContain('Attend the next');
  });

  it('100% target: missed classes cannot be recovered, perfect record can miss 0', () => {
    expect(StudyTools.answerAttendanceQuestion({ attended: 9, held: 10, target: 100 }))
      .toContain('cannot be recovered');
    expect(StudyTools.answerAttendanceQuestion({ attended: 10, held: 10, target: 100 }))
      .toContain('You can miss 0 more classes and stay at or above 100%');
  });

  it('no classes held yet', () => {
    expect(StudyTools.answerAttendanceQuestion({ attended: 0, held: 0, target: 75 }))
      .toContain('No classes have been held yet');
  });

  it('defaults the target to 75% and accepts fraction/positional/string forms', () => {
    expect(StudyTools.answerAttendanceQuestion({ attended: 8, held: 10 }))
      .toContain('stay at or above 75%');
    expect(StudyTools.answerAttendanceQuestion({ attended: 18, held: 20, target: 0.75 }))
      .toContain('You can miss 4 more classes and stay at or above 75%');
    expect(StudyTools.answerAttendanceQuestion(18, 20, 75))
      .toContain('You can miss 4 more classes');
    expect(StudyTools.answerAttendanceQuestion({ attended: '16', held: '20', target: '75' }))
      .toContain('You can miss 1 more class');
  });

  it('invalid input gets a friendly plain-text answer, never a crash or markup', () => {
    const invalid = "couldn't work that out";
    expect(StudyTools.answerAttendanceQuestion(null)).toContain(invalid);
    expect(StudyTools.answerAttendanceQuestion({})).toContain(invalid);
    expect(StudyTools.answerAttendanceQuestion({ attended: -1, held: 3, target: 75 })).toContain(invalid);
    expect(StudyTools.answerAttendanceQuestion({ attended: 'x', held: 3, target: 75 })).toContain(invalid);
    expect(StudyTools.answerAttendanceQuestion({ attended: 3 })).toContain(invalid);
    expect(StudyTools.answerAttendanceQuestion({ attended: '<script>', held: 3, target: 75 }))
      .not.toContain('<script');

    const impossible = StudyTools.answerAttendanceQuestion({ attended: 5, held: 3, target: 75 });
    expect(impossible).toContain("can't have attended 5 classes if only 3 have been held");
  });
});

// Deep-audit regressions: sentence splitting at initials/acronyms/version
// chains/IPs, sentence-final "etc.", lower-case ellipses, period-less
// bullet lines, glued headings, keyword stuffing, curly-apostrophe
// stopwords, punctuation-variant duplicates, CJK terminators, boolean
// counts, and bracket/comment/script-heavy pastes (quadratic regexes).
describe('summarizeNotes — deep-audit sentence splitting', () => {
  it('keeps spaced initials and dotted acronyms inside their sentence', () => {
    expect(StudyTools.summarizeNotes(
      'J. R. R. Tolkien wrote stories about hobbits and rings. He died in 1973.',
      { sentences: 20 }
    )).toBe('J. R. R. Tolkien wrote stories about hobbits and rings. He died in 1973.');
    expect(StudyTools.summarizeNotes(
      'The U.S.A. is a large country. Its capital is Washington.',
      { sentences: 20 }
    )).toBe('The U.S.A. is a large country. Its capital is Washington.');
  });

  it('keeps version chains and IPs intact (second dot used to split)', () => {
    expect(StudyTools.summarizeNotes(
      'Version 1.2.3 is the latest release for students today. It fixes many bugs quickly.',
      { sentences: 20 }
    )).toBe('Version 1.2.3 is the latest release for students today. It fixes many bugs quickly.');
    expect(StudyTools.summarizeNotes(
      'The server at 192.168.0.1 responded slowly today. Admins restarted it.',
      { sentences: 20 }
    )).toBe('The server at 192.168.0.1 responded slowly today. Admins restarted it.');
  });

  it('lets sentence-final "etc." close the sentence', () => {
    const summary = StudyTools.summarizeNotes(
      'We bought pens, notebooks, etc. Then we went to class together for lectures today.',
      { sentences: 1 }
    );
    expect(summary).toBe('Then we went to class together for lectures today.');
  });

  it('does not split an ellipsis that continues into lowercase', () => {
    expect(StudyTools.summarizeNotes(
      'The result was surprising... and nobody expected it at all. Everyone stared at the board silently.',
      { sentences: 1 }
    )).toBe('The result was surprising... and nobody expected it at all.');
  });

  it('treats period-less bullet lines as separate sentences', () => {
    expect(StudyTools.summarizeNotes(
      '- Gravity pulls objects toward Earth\n- Light travels very fast in vacuum\n- Heat expands metals when they are hot',
      { sentences: 1 }
    )).toBe('Gravity pulls objects toward Earth');
  });

  it('does not glue a heading onto the following sentence', () => {
    expect(StudyTools.summarizeNotes(
      '# Photosynthesis Overview\nPhotosynthesis is the process by which plants make food using sunlight. Gravity is a force that attracts masses toward each other.',
      { sentences: 1 }
    )).toBe('Photosynthesis is the process by which plants make food using sunlight.');
  });

  it('still rejoins hard-wrapped lines mid-sentence', () => {
    expect(StudyTools.summarizeNotes(
      'Photosynthesis is the process by which plants,\nusing sunlight and water, make food for growth.\nGravity attracts masses toward each other.',
      { sentences: 1 }
    )).toBe('Photosynthesis is the process by which plants, using sunlight and water, make food for growth.');
  });

  it('splits CJK sentences at ideographic full stops', () => {
    const summary = StudyTools.summarizeNotes(
      '光合作用是植物利用阳光制造食物的过程。引力是使物体相互吸引的力。线粒体通过呼吸作用为细胞产生能量。',
      { sentences: 2 }
    );
    expect((summary.match(/。/g) || []).length).toBe(2);
    expect(summary).toContain('光合作用');
  });
});

describe('summarizeNotes — deep-audit scoring', () => {
  const STUFFED = 'Photosynthesis photosynthesis photosynthesis photosynthesis '
    + 'photosynthesis photosynthesis photosynthesis photosynthesis.';
  const REAL = [
    'Mitochondria produce energy for the cell by respiration releases ATP from glucose stores.',
    'Gravity attracts objects with mass toward each other across empty space in the universe.',
    'Volcanoes erupt when magma rises through cracks and releases gas pressure suddenly.'
  ].join(' ');

  it('a keyword-stuffed sentence no longer beats real sentences', () => {
    const one = StudyTools.summarizeNotes(`${STUFFED} ${REAL}`, { sentences: 1 });
    expect(one).not.toContain('Photosynthesis photosynthesis');
    expect(StudyTools.summarizeNotes(`${STUFFED} ${REAL}`, { sentences: 2 }))
      .not.toContain('Photosynthesis photosynthesis');
  });

  it('curly-apostrophe stopwords (don’t) are not keyword-stuffable', () => {
    const summary = StudyTools.summarizeNotes(
      'Don’t don’t don’t don’t don’t don’t don’t don’t. '
      + 'Mitochondria produce energy for the cell through respiration and ATP release. '
      + 'Gravity attracts masses toward each other across space.',
      { sentences: 1 }
    );
    expect(summary).toBe('Mitochondria produce energy for the cell through respiration and ATP release.');
  });

  it('dedupes near-duplicates differing only in punctuation/case', () => {
    const summary = StudyTools.summarizeNotes(
      'Gravity attracts objects with mass toward each other across space. '
      + 'gravity attracts objects with mass toward each other across space! '
      + 'Cooking rice requires clean water steady heat and a covered pot now.',
      { sentences: 2 }
    );
    expect(summary).toBe(
      'Gravity attracts objects with mass toward each other across space. '
      + 'Cooking rice requires clean water steady heat and a covered pot now.'
    );
  });

  it('boolean sentence counts fall back to the default instead of 1', () => {
    const two = 'Alpha beta gamma delta. Epsilon zeta eta theta.';
    expect(StudyTools.summarizeNotes(two, { sentences: true })).toBe(two);
  });
});

describe('cleanNoteText — deep-audit robustness', () => {
  it('removes script/style blocks with attributes', () => {
    expect(StudyTools.cleanNoteText(
      'Hi <script type="text/javascript">evil()</script><style>.x{color:red}</style>Visible text here.'
    )).toBe('Hi Visible text here.');
  });

  it('survives bracket- and comment-heavy pastes without hanging', () => {
    const brackets = '['.repeat(5000) + 'x' + ']'.repeat(5000);
    expect(StudyTools.cleanNoteText(brackets)).toHaveLength(10001);
    expect(StudyTools.cleanNoteText('Keep this <!-- secret note text'))
      .toBe('Keep this <!-- secret note text');
    expect(StudyTools.cleanNoteText('Keep <!-- secret --> this text.')).toBe('Keep this text.');
  });
});
