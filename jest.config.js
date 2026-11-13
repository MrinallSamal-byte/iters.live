module.exports = {
  // Server/Express tests run in Node. A DOM test opts in with a
  // `@jest-environment jsdom` docblock at the top of the file.
  testEnvironment: 'node',
  setupFilesAfterEnv: ['<rootDir>/jest.setup.js'],
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'server/**/*.js',
    '!server/seed/**',
    '!server/database/init.sql',
    '!**/node_modules/**'
  ],
  testMatch: [
    '**/__tests__/**/*.js',
    '**/?(*.)+(spec|test).js'
  ],
  testPathIgnorePatterns: [
    '/node_modules/',
    '/uploads/',
    '/releases/',
    '/e2e/' // Exclude Playwright tests from Jest
  ],
  coverageThreshold: {
    global: {
      // Regression floor set a few points under measured coverage (branches 42.1, functions 53.1,
      // lines 49.4, statements 49.0). Raise it as coverage improves; never lower it to make a build pass.
      // Raise it as coverage improves; never lower it to make a build pass.
      branches: 39,
      functions: 50,
      lines: 46,
      statements: 46
    }
  }
};
