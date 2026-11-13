/**
 * @jest-environment jsdom
 */

// Exercises the REAL Chatbot class from client/js/chatbot.js (chatbot.test.js tests
// an inline copy of the logic, so it could not see bugs in the shipped file).

const Chatbot = require('../client/js/chatbot.js');

// Methods under test do not touch the DOM, so skip the constructor.
const bot = Object.create(Chatbot.prototype);

describe('Chatbot.isGreeting', () => {
  test.each(['hi', 'Hi there', 'hello', 'hey!', 'good morning', 'namaste friends', 'oh hi'])('%s is a greeting', (text) => {
    expect(bot.isGreeting(text.toLowerCase())).toBe(true);
  });

  test.each([
    'what is machine learning',
    'which subjects have labs',
    'this is about history',
    'show my timetable',
    'chip design'
  ])('%s is not mistaken for a greeting', (text) => {
    expect(bot.isGreeting(text)).toBe(false);
  });
});

describe('Chatbot.classifyQuestion', () => {
  test.each([
    ['how do I download the section notes', 'website'],
    ['when is the second internal exam', 'website'],
    ['what is the cost of the hostel fee', 'website'],
    ['hello', 'greeting']
  ])('%s -> %s, not maths', (text, expected) => {
    expect(bot.classifyQuestion(text)).toBe(expected);
  });

  test.each([
    ['what is sin 30', 'math'],
    ['value of cos(60)', 'math'],
    ['what is 2*2', 'math'],
    ['solve 100/4', 'math']
  ])('%s is still recognised as %s', (text, expected) => {
    expect(bot.classifyQuestion(text)).toBe(expected);
  });
});
