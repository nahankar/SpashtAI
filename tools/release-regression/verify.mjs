import { parseArgs } from 'node:util';
import { verifyFile } from './gate.mjs';
try {
  const { values } = parseArgs({ options: { report: { type: 'string' }, key: { type: 'string' }, commit: { type: 'string' }, root: { type: 'string' } } });
  if (Object.values(values).length !== 4) throw Error('Required: --report --key --commit --root');
  verifyFile(values);
  console.log(`Release regression gate PASSED for ${values.commit}`);
} catch (error) {
  console.error(`Deployment blocked: ${error.message}`);
  process.exitCode = 1;
}
