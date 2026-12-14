// Changing required coverage changes the signed policy digest and needs a new run.
export const policy = Object.freeze({
  version: 1,
  maxAgeHours: 24,
  stages: ['gate-tests', 'server-build', 'web-typecheck', 'web-build', 'server-tests', 'web-tests',
    'agent-tests', 'voice-tool-typecheck', 'voice-tool-tests', 'voice-personal', 'voice-organization'],
  scenarios: ['confident-interview', 'manual-interview', 'hesitant-interview', 'silence-interview', 'elevate-learner'],
  // These four provider fault cases require a separately hosted HTTP emulator.
  // Normal evaluation/feedback is required by the real voice scenarios.
  optionalServerCases: [{ file: 'interview-practice-database.test.ts', name: 'runs the actual learner worker and Bedrock SDK over local HTTP:' }],
  databaseEnv: ['BANK_TEST_DATABASE_URL', 'WORKSPACE_TEST_DATABASE_URL', 'INVITATION_LIMIT_TEST_DATABASE_URL',
    'EMAIL_CODE_TEST_DATABASE_URL', 'REVIEW_TEST_DATABASE_URL'],
});
