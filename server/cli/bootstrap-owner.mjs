import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createReviewStore } from '../storage/review-store.mjs';
import { createSecurityAnchor } from '../security/security-anchor.mjs';
import { hashOpaqueToken, hashPassword, normalizeEmail } from '../security/auth.mjs';

async function ask(prompt) {
  const prompts = createInterface({ input: stdin, output: stdout });
  try { return await prompts.question(prompt); }
  finally { prompts.close(); }
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(new Error('Owner bootstrap requires an interactive local TTY.'));
      return;
    }
    stdout.write(prompt);
    let value = '';
    const finish = (error) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        if (character === '\u0003') return finish(new Error('Bootstrap cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u007f' || character === '\b') value = value.slice(0, -1);
        else if (character >= ' ') value += character;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function main() {
  let store;
  try {
    if (!stdin.isTTY) throw new Error('Owner bootstrap requires an interactive local TTY.');
    store = await createReviewStore();
    const workspaceId = store.crm.workspaceId();
    const bootstrapState = store.crm.getOwnerRecoveryState();
    if (!bootstrapState || bootstrapState.completed_at || bootstrapState.security_generation_mirror !== 0
      || bootstrapState.pending_recovery_operation_id) {
      throw new Error('First-owner bootstrap is allowed only on an uninitialized workspace.');
    }
    const anchor = createSecurityAnchor({ dataDirectory: path.dirname(store.databasePath) });
    const anchorState = anchor.initialize(workspaceId);
    if (anchorState.generation !== 0 || anchorState.operationId !== 'initial') {
      throw new Error('Existing security anchor is not in the initial generation; bootstrap is blocked.');
    }

    const email = (await ask('Owner email: ')).trim();
    const displayName = (await ask('Owner display name: ')).trim();
    if (!email || email.length > 254 || !/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(email) || !displayName || displayName.length > 160) {
      throw new Error('A valid owner email and display name are required.');
    }

    const password = await readHidden('Owner password (12–128 characters): ');
    const confirmation = await readHidden('Confirm password: ');
    if (password !== confirmation) throw new Error('Password confirmation does not match.');

    const recoverySecret = randomBytes(32).toString('base64url');
    const now = new Date();
    const ttlHours = Number(process.env.MAJLIS_RECOVERY_SECRET_TTL_HOURS || 72);
    if (!Number.isSafeInteger(ttlHours) || ttlHours < 1 || ttlHours > 720) {
      throw new Error('MAJLIS_RECOVERY_SECRET_TTL_HOURS must be an integer from 1 to 720.');
    }
    stdout.write('\nA recovery secret has been generated. Store it offline before continuing.\n');
    stdout.write(`Recovery secret: ${recoverySecret}\n`);
    stdout.write('Do not place the recovery secret in email, chat, source control, or application logs.\n');
    const saved = (await ask('Type SAVED after storing the recovery secret offline: ')).trim();
    if (saved !== 'SAVED') throw new Error('Bootstrap stopped before creating the owner account.');

    const result = store.crm.bootstrapOwner({
      userId: randomUUID(),
      email,
      normalizedEmail: normalizeEmail(email),
      displayName,
      passwordHash: await hashPassword(password),
      at: now.toISOString(),
      auditId: randomUUID(),
    }, {
      secretHash: hashOpaqueToken(recoverySecret),
      generation: anchorState.generation,
      expiresAt: new Date(now.getTime() + ttlHours * 60 * 60 * 1000).toISOString(),
    });

    stdout.write('\nOwner bootstrap completed.\n');
    stdout.write(`Workspace: ${result.workspaceId}\nOwner user ID: ${result.userId}\n`);
  } finally {
    if (store) store.close();
  }
}

main().catch((error) => {
  stdout.write(`Owner bootstrap failed: ${error.message}\n`);
  process.exitCode = 1;
});
