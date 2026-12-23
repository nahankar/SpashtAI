// Changing required coverage changes the signed policy digest and needs a new run.
export const policy = Object.freeze({
  version: 3,
  maxAgeHours: 24,
  stages: ['gate-tests', 'production-role-permissions', 'server-build', 'web-typecheck', 'web-build', 'server-tests', 'web-tests',
    'agent-tests', 'voice-tool-typecheck', 'voice-tool-tests', 'voice-personal', 'voice-organization', 'production-role-permissions-final'],
  productionRole: Object.freeze({ host: '13.219.136.19', sshUser: 'ubuntu',
    python: '/opt/spashtai/apps/agent/.venv/bin/python',
    roleArn: 'arn:aws:iam::465532803842:role/SpashtAI-EC2-Role', instanceId: 'i-0ee888fefd3dbc4ad',
    region: 'us-east-1', model: 'amazon.nova-lite-v1:0' }),
  // v3: signed fixture-flag evidence, in this order. before-voice and after-voice-personal must show the same
  // updatedAt (nothing wrote the global flag during Personal); after-voice-organization and before-signing too
  // (nothing wrote it after the matrix restored it). Every check is at the private fixture baseline.
  fixtureFlagChecks: ['before-voice', 'after-voice-personal', 'after-voice-organization', 'before-signing'],
  scenarios: ['confident-interview', 'manual-interview', 'hesitant-interview', 'silence-interview', 'elevate-learner'],
  // These four provider fault cases require a separately hosted HTTP emulator.
  // Normal evaluation/feedback is required by the real voice scenarios.
  optionalServerCases: [{ file: 'interview-practice-database.test.ts', name: 'runs the actual learner worker and Bedrock SDK over local HTTP:' }],
  databaseEnv: ['BANK_TEST_DATABASE_URL', 'WORKSPACE_TEST_DATABASE_URL', 'INVITATION_LIMIT_TEST_DATABASE_URL',
    'EMAIL_CODE_TEST_DATABASE_URL', 'REVIEW_TEST_DATABASE_URL'],
});
