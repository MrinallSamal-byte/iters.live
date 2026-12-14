/**
 * @jest-environment jsdom
 *
 * Phase 3 offline flashcard/practice generators for the REAL client util
 * (client/js/flashcard-generator.js). Pure string-in/string-out: no fetch,
 * no AI key, no network.
 */

const fs = require('fs');
const path = require('path');

const sourcePath = path.join(__dirname, '..', 'client', 'js', 'flashcard-generator.js');
const moduleSource = fs.readFileSync(sourcePath, 'utf8');

function createGenerator() {
  const fakeWindow = {};
  const fakeModule = { exports: {} };
  const factory = new Function(
    'window',
    'module',
    'exports',
    `${moduleSource}\nreturn window.FlashcardGenerator;`
  );
  return factory(fakeWindow, fakeModule, fakeModule.exports);
}

const NOTES = [
  'Photosynthesis is the process by which green plants make food using sunlight.',
  'Gravity is a force that attracts masses toward each other.',
  'The water cycle is the continuous movement of water through evaporation, condensation, and precipitation.',
  'Plants absorb carbon dioxide from the atmosphere during photosynthesis in their green leaves.'
].join(' ');

describe('FlashcardGenerator production load path', () => {
  it('attaches the API surface to window via require', () => {
    expect(() => require('../client/js/flashcard-generator.js')).not.toThrow();
    expect(window.FlashcardGenerator).toBeDefined();
    expect(typeof window.FlashcardGenerator.generateFlashcards).toBe('function');
    expect(typeof window.FlashcardGenerator.generatePracticeQuestions).toBe('function');
    expect(typeof window.FlashcardGenerator.splitSentences).toBe('function');
    expect(typeof window.FlashcardGenerator.createSeededRng).toBe('function');
  });

  it('loads in isolation through a fake window (linkEncoding factory pattern)', () => {
    const generator = createGenerator();
    expect(generator).toBeDefined();
    expect(typeof generator.generateFlashcards).toBe('function');
  });
});

describe('generateFlashcards — definitional cards', () => {
  const generator = createGenerator();

  it('turns an "X is Y" sentence into a What-is card with the source sentence', () => {
    const cards = generator.generateFlashcards(
      'Photosynthesis is the process by which green plants make food using sunlight.'
    );
    expect(cards).toHaveLength(1);
    expect(Object.keys(cards[0]).sort()).toEqual(['answer', 'question', 'source']);
    expect(cards[0].question).toBe('What is Photosynthesis?');
    expect(cards[0].answer).toContain('process');
    expect(cards[0].answer).toContain('green plants');
    expect(cards[0].source).toBe(
      'Photosynthesis is the process by which green plants make food using sunlight.'
    );
  });

  it.each([
    ['Momentum: the product of mass and velocity of a moving object.', 'What is Momentum?', 'product of mass'],
    ['Gravity - a force that attracts objects with mass toward each other.', 'What is Gravity?', 'force that attracts'],
    ['Mammals are warm-blooded animals that feed their young with milk.', 'What are Mammals?', 'warm-blooded'],
    ['Entropy refers to the measure of disorder in a thermodynamic system.', 'What is Entropy?', 'measure of disorder'],
    ['The water cycle is the continuous movement of water in nature.', 'What is the water cycle?', 'continuous movement']
  ])('handles %s', (sentence, expectedQuestion, answerFragment) => {
    const cards = generator.generateFlashcards(sentence);
    expect(cards).toHaveLength(1);
    expect(cards[0].question).toBe(expectedQuestion);
    expect(cards[0].answer).toContain(answerFragment);
    expect(cards[0].source).toBe(sentence);
  });

  it('ranks definitional sentences ahead of generic ones regardless of text order', () => {
    const text = [
      'Students read their textbooks carefully before lectures every morning in class.',
      'Photosynthesis is the process by which green plants make food using sunlight.'
    ].join(' ');
    const cards = generator.generateFlashcards(text);
    expect(cards[0].question).toBe('What is Photosynthesis?');
  });

  it('makes a cloze card from a keyword-rich non-definitional sentence', () => {
    const cards = generator.generateFlashcards(
      'Leaves for photosynthesis absorb sunlight and release oxygen during photosynthesis.'
    );
    expect(cards).toHaveLength(1);
    expect(cards[0].question).toContain('Fill in the blank:');
    expect(cards[0].question).toContain('_____');
    expect(cards[0].answer).toBe('photosynthesis');
  });

  it('handles bulleted notes without terminal periods', () => {
    const text = '- Photosynthesis is the process by which plants make food using sunlight\n'
      + '- Gravity is a force that attracts objects with mass toward each other';
    const cards = generator.generateFlashcards(text);
    expect(cards.map((card) => card.question)).toEqual(
      expect.arrayContaining(['What is Photosynthesis?', 'What is Gravity?'])
    );
  });
});

describe('generateFlashcards — caps, dedupe, empty input', () => {
  const generator = createGenerator();

  it('caps output at maxCards and returns [] for maxCards 0 / negative', () => {
    expect(generator.generateFlashcards(NOTES, { maxCards: 2 })).toHaveLength(2);
    expect(generator.generateFlashcards(NOTES, { maxCards: 0 })).toEqual([]);
    expect(generator.generateFlashcards(NOTES, { maxCards: -3 })).toEqual([]);
  });

  it('defaults to at most 20 cards', () => {
    const many = Array.from({ length: 25 }, (_, i) => (
      `Term${i + 1} is the concept number ${i + 1} explained in these study notes.`
    )).join(' ');
    expect(generator.generateFlashcards(many)).toHaveLength(20);
    expect(generator.generateFlashcards(many, { maxCards: 30 })).toHaveLength(25);
  });

  it('dedupes exact duplicate sentences', () => {
    const sentence = 'Gravity is a force that attracts masses toward each other.';
    expect(generator.generateFlashcards(`${sentence} ${sentence}`)).toHaveLength(1);
  });

  it('dedupes repeated definitions of the same term', () => {
    const text = [
      'Gravity is a force that attracts objects with mass toward each other.',
      'Gravity is the attraction between objects that possess mass.'
    ].join(' ');
    const cards = generator.generateFlashcards(text);
    expect(cards.filter((card) => card.question === 'What is Gravity?')).toHaveLength(1);
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   \n\t  '],
    ['null', null],
    ['undefined', undefined],
    ['non-string number', 42],
    ['single short greeting', 'Hello there friend.'],
    ['punctuation only', '!!! ??? ...'],
    ['three-word sentence', 'Photosynthesis is important.']
  ])('returns [] for %s', (label, input) => {
    expect(generator.generateFlashcards(input)).toEqual([]);
    expect(generator.generatePracticeQuestions(input)).toEqual([]);
  });

  it('tolerates missing or malformed options', () => {
    expect(generator.generateFlashcards(NOTES, null)).toHaveLength(4);
    expect(generator.generateFlashcards(NOTES)).toHaveLength(4);
    expect(generator.generateFlashcards(NOTES, { rng: 'not-a-function' }))
      .toEqual(generator.generateFlashcards(NOTES));
  });
});

describe('determinism', () => {
  const generator = createGenerator();

  it('produces identical output on repeated calls by default', () => {
    expect(generator.generateFlashcards(NOTES)).toEqual(generator.generateFlashcards(NOTES));
    expect(generator.generatePracticeQuestions(NOTES, { count: 3 }))
      .toEqual(generator.generatePracticeQuestions(NOTES, { count: 3 }));
  });

  it('createSeededRng is reproducible and stays in [0, 1)', () => {
    const first = generator.createSeededRng(42);
    const second = generator.createSeededRng(42);
    const firstValues = [first(), first(), first(), first(), first()];
    const secondValues = [second(), second(), second(), second(), second()];
    expect(firstValues).toEqual(secondValues);
    firstValues.forEach((value) => {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    });
  });

  it('same seed gives same shuffled selection; custom rng is honoured', () => {
    const seededA = generator.generateFlashcards(NOTES, { seed: 123 });
    const seededB = generator.generateFlashcards(NOTES, { seed: 123 });
    expect(seededA).toEqual(seededB);
    expect(seededA).toHaveLength(4);

    const constantRng = () => 0.5;
    expect(generator.generateFlashcards(NOTES, { rng: constantRng, maxCards: 3 }))
      .toEqual(generator.generateFlashcards(NOTES, { rng: constantRng, maxCards: 3 }));
    expect(generator.generatePracticeQuestions(NOTES, { count: 3, seed: 'notes' }))
      .toEqual(generator.generatePracticeQuestions(NOTES, { count: 3, seed: 'notes' }));
  });

  it('never calls Math.random', () => {
    const spy = jest.spyOn(Math, 'random');
    generator.generateFlashcards(NOTES);
    generator.generateFlashcards(NOTES, { seed: 7 });
    generator.generatePracticeQuestions(NOTES, { count: 4, seed: 7 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('generatePracticeQuestions', () => {
  const generator = createGenerator();

  it('returns plain {question, type, answer, source} prompts by default', () => {
    const questions = generator.generatePracticeQuestions(NOTES, { count: 3 });
    expect(questions).toHaveLength(3);
    questions.forEach((item) => {
      expect(Object.keys(item).sort()).toEqual(['answer', 'question', 'source', 'type']);
      expect(typeof item.question).toBe('string');
      expect(typeof item.answer).toBe('string');
      expect(typeof item.source).toBe('string');
    });
  });

  it('mixes define/explain/cloze round-robin by default', () => {
    const questions = generator.generatePracticeQuestions(NOTES, { count: 3 });
    expect(questions.map((item) => item.type)).toEqual(['define', 'explain', 'cloze']);
    expect(questions[0].question).toMatch(/^Define .+\.$/);
    expect(questions[1].question).toContain('Explain');
    expect(questions[2].question).toContain('_____');
  });

  it('honours the types filter', () => {
    const defineOnly = generator.generatePracticeQuestions(NOTES, { count: 10, types: ['define'] });
    expect(defineOnly.length).toBeGreaterThan(0);
    expect(defineOnly.every((item) => item.type === 'define')).toBe(true);
    expect(defineOnly.every((item) => item.question.startsWith('Define '))).toBe(true);

    const clozeOnly = generator.generatePracticeQuestions(NOTES, { count: 10, types: ['cloze'] });
    expect(clozeOnly.every((item) => item.type === 'cloze')).toBe(true);
    expect(clozeOnly.every((item) => item.question.includes('_____'))).toBe(true);

    const explainOnly = generator.generatePracticeQuestions(NOTES, { count: 10, types: ['explain'] });
    expect(explainOnly.every((item) => item.type === 'explain')).toBe(true);
  });

  it('normalizes type aliases, a bare string type, and rejects unknown-only types', () => {
    const aliased = generator.generatePracticeQuestions(NOTES, {
      count: 2,
      types: ['definition', 'fill-blank']
    });
    expect(aliased.map((item) => item.type)).toEqual(['define', 'cloze']);

    const bareString = generator.generatePracticeQuestions(NOTES, { count: 2, types: 'define' });
    expect(bareString.every((item) => item.type === 'define')).toBe(true);

    expect(generator.generatePracticeQuestions(NOTES, { types: ['bogus-type'] })).toEqual([]);
  });

  it('caps at count, never repeats a question, and stops at available candidates', () => {
    const questions = generator.generatePracticeQuestions(NOTES, { count: 50 });
    expect(questions).toHaveLength(4);
    const prompts = questions.map((item) => item.question);
    expect(new Set(prompts).size).toBe(prompts.length);
    expect(generator.generatePracticeQuestions(NOTES, { count: 0 })).toEqual([]);
  });
});

describe('plain-text safety (XSS-safe by construction)', () => {
  const generator = createGenerator();
  const MALICIOUS = '<script>alert(1)</script> '
    + 'Photosynthesis is the process by which green plants make food using sunlight. '
    + '<img src=x onerror=alert(2)> '
    + 'Gravity is a force that attracts objects with mass toward each other.';

  it('emits no markup from flashcards or practice questions', () => {
    const allStrings = [
      ...generator.generateFlashcards(MALICIOUS).flatMap((card) => [card.question, card.answer, card.source]),
      ...generator.generatePracticeQuestions(MALICIOUS, { count: 4 })
        .flatMap((item) => [item.question, item.answer, item.source])
    ];
    expect(allStrings.length).toBeGreaterThan(0);
    allStrings.forEach((value) => {
      expect(value).not.toContain('<script');
      expect(value).not.toContain('<img');
      expect(value).not.toContain('onerror');
      expect(value).not.toMatch(/<\/?[a-z][^>]*>/i);
    });
    // The surviving definition is still usable.
    expect(generator.generateFlashcards(MALICIOUS).map((card) => card.question))
      .toContain('What is Photosynthesis?');
  });
});

describe('splitSentences helper', () => {
  const generator = createGenerator();

  it('splits on terminal punctuation and handles empty input', () => {
    expect(generator.splitSentences('Gravity is a force. Photosynthesis is a process!'))
      .toEqual(['Gravity is a force.', 'Photosynthesis is a process!']);
    expect(generator.splitSentences('')).toEqual([]);
    expect(generator.splitSentences(null)).toEqual([]);
  });
});
