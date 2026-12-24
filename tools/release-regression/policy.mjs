const interview = (scenario, mode = 'automatic') => Object.freeze({ scenario, mode });
const confident = interview('confident-interview');
const manual = interview('manual-interview', 'manual');
const hesitant = interview('hesitant-interview');
const silence = interview('silence-interview');
const elevate = Object.freeze({ scenario: 'elevate-learner', mode: null });
const scope = (id, stack, context, scenarios) => Object.freeze({ id, stack, context, scenarios: Object.freeze(scenarios) });

const matrix = Object.freeze([
  scope('personal', 'primary', 'personal', [confident, manual, hesitant, silence, elevate]),
  scope('organization-primary', 'primary', 'organization', [confident, hesitant, silence, elevate]),
  scope('organization-manual', 'organizationManual', 'organization', [manual]),
]);

export const preflightId = scope => `voice-preflight-${scope.id}`;
export const voiceId = (scope, scenario) => `voice-${scope.id}-${scenario}`;

// Changing required coverage changes the signed policy digest and needs a new run.
export const policy = Object.freeze({
  version: 3,
  maxAgeHours: 24,
  stages: ['gate-tests', 'production-role-permissions', 'server-build', 'web-typecheck', 'web-build', 'server-tests', 'web-tests',
    'agent-tests', 'voice-tool-typecheck', 'voice-tool-tests',
    ...matrix.map(preflightId), ...matrix.flatMap(scope => scope.scenarios.map(({ scenario }) => voiceId(scope, scenario))),
    'production-role-permissions-final'],
  productionRole: Object.freeze({ host: '13.219.136.19', sshUser: 'ubuntu',
    python: '/opt/spashtai/apps/agent/.venv/bin/python',
    roleArn: 'arn:aws:iam::465532803842:role/SpashtAI-EC2-Role', instanceId: 'i-0ee888fefd3dbc4ad',
    region: 'us-east-1', model: 'amazon.nova-lite-v1:0' }),
  matrix,
  // Static fixture stacks: nothing changes interview_conversation during a run. Each stack's row must match these
  // expectations (the fields conversationAccess reads; the legacy `enabled` column is recorded, not compared),
  // with signed observations before voice testing and before signing that must show the same row version.
  //   primary: on, per-user audience. Personal automatic/manual is decided by the automatic learner's grant;
  //            organization scope is automatic (conversationAccess ignores grants in a workspace data scope).
  //   organizationManual: disabled, so organization Interview is manual.
  fixtureFlag: Object.freeze({
    feature: 'interview_conversation',
    phases: Object.freeze(['before-voice', 'before-signing']),
    expected: Object.freeze({
      primary: Object.freeze({ hidden: false, disabled: false, audience: 'SELECTED_USERS' }),
      organizationManual: Object.freeze({ hidden: false, disabled: true, audience: 'SELECTED_USERS' }),
    }),
  }),
  // These four provider fault cases require a separately hosted HTTP emulator.
  // Normal evaluation/feedback is required by the real voice scenarios.
  optionalServerCases: [{ file: 'interview-practice-database.test.ts', name: 'runs the actual learner worker and Bedrock SDK over local HTTP:' }],
  databaseEnv: ['BANK_TEST_DATABASE_URL', 'WORKSPACE_TEST_DATABASE_URL', 'INVITATION_LIMIT_TEST_DATABASE_URL',
    'EMAIL_CODE_TEST_DATABASE_URL', 'REVIEW_TEST_DATABASE_URL'],
});
