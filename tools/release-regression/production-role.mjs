import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { policy } from './policy.mjs';

export function validateProductionRoleEvidence(proof, { commit, nonce, now = Date.now(), maxAgeMs = 120_000 } = {}) {
  const t = policy.productionRole;
  const caller = `arn:aws:sts::${t.roleArn.split(':')[4]}:assumed-role/${t.roleArn.split('/').at(-1)}/${t.instanceId}`;
  if (!proof || proof.schema !== 1 || proof.outcome !== 'passed' || proof.credentialSource !== 'ec2-instance-profile' ||
      proof.commit !== commit || proof.nonce !== nonce || !/^[a-f0-9-]{36}$/.test(nonce || '') ||
      proof.roleArn !== t.roleArn || proof.callerArn !== caller || proof.instanceId !== t.instanceId ||
      proof.region !== t.region || proof.model !== t.model || proof.streamedResponseReceived !== true ||
      proof.stopReason !== 'end_turn' || typeof proof.requestId !== 'string' || !proof.requestId ||
      !Number.isFinite(Date.parse(proof.checkedAt)) || Date.parse(proof.checkedAt) > now + 60_000 || now - Date.parse(proof.checkedAt) > maxAgeMs)
    throw Error('Production role, target, completion, freshness or release binding did not pass');
  return proof;
}

export function checkProductionRole(config, commit, nonce = randomUUID()) {
  if (!/^[a-f0-9]{40}$/.test(commit || '')) throw Error('Full release commit is required');
  const key = config.productionRoleCheck?.sshKey;
  if (!key || (statSync(key).mode & 0o077) !== 0) throw Error('Configure a private productionRoleCheck.sshKey (mode 600 or 400)');
  const target = policy.productionRole;
  const data = Buffer.from(JSON.stringify({ target, commit, nonce })).toString('base64');
  const script = readFileSync(new URL('./production-role-probe.py', import.meta.url));
  // No remote shell interpolation from private configuration. Target and interpreter are policy-bound;
  // the sole dynamic remote argument is base64, while the private key stays a local SSH argv value.
  let output;
  try {
    output = execFileSync('ssh', ['-i', key, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=12', `${target.sshUser}@${target.host}`, `${target.python} - ${data}`],
      { input: script, encoding: 'utf8', timeout: 90_000, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch { throw Error('Production-role Bedrock check failed; inspect authorized AWS/SSH access. No fallback credentials or skipped check is allowed'); }
  return validateProductionRoleEvidence(JSON.parse(output), { commit, nonce });
}

export function checkLocalProductionRole(commit, nonce = randomUUID()) {
  if (!/^[a-f0-9]{40}$/.test(commit || '')) throw Error('Full release commit is required');
  const request = Buffer.from(JSON.stringify({ target: policy.productionRole, commit, nonce })).toString('base64');
  const output = execFileSync(policy.productionRole.python, [fileURLToPath(new URL('./production-role-probe.py', import.meta.url)), request],
    { encoding: 'utf8', timeout: 75_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return validateProductionRoleEvidence(JSON.parse(output), { commit, nonce });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string' }, commit: { type: 'string' }, nonce: { type: 'string' }, local: { type: 'boolean' } } });
    const proof = values.local ? checkLocalProductionRole(values.commit, values.nonce)
      : checkProductionRole(JSON.parse(readFileSync(values.config, 'utf8')), values.commit, values.nonce);
    console.log(JSON.stringify(proof));
  } catch { console.error('Production-role permission check BLOCKED: verify production SSH and EC2-role Bedrock/guardrail access'); process.exitCode = 1; }
}
