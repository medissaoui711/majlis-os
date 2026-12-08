import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createReviewStore } from '../storage/review-store.mjs';
import { hashPassword, isValidEmail, normalizeEmail, verifyPassword } from '../security/auth.mjs';

async function ask(prompt) {
  const prompts = createInterface({ input: stdin, output: stdout });
  try { return await prompts.question(prompt); }
  finally { prompts.close(); }
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(new Error('Member provisioning requires an interactive local TTY.'));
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
        if (character === '\u0003') return finish(new Error('Member provisioning cancelled.'));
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
  if (!stdin.isTTY) throw new Error('Member provisioning requires an interactive local TTY.');
  const store = await createReviewStore();
  try {
    const ownerEmail = (await ask('Agency Owner email: ')).trim();
    const owner = store.crm.findUserForLogin(normalizeEmail(ownerEmail));
    if (!owner || owner.role !== 'agency_owner' || owner.user_status !== 'active' || owner.membership_status !== 'active') {
      throw new Error('An active Agency Owner account was not found.');
    }
    const ownerPassword = await readHidden('Agency Owner password: ');
    if (!await verifyPassword(ownerPassword, owner.password_hash)) {
      throw new Error('Agency Owner authentication failed.');
    }

    const email = (await ask('New member email: ')).trim();
    if (!isValidEmail(email)) throw new Error('A valid email address is required.');
    const displayName = (await ask('Display name: ')).trim();
    const role = (await ask('Role (sales / agency_operator / client_approver / client_contributor): ')).trim();
    if (!['sales','agency_operator','client_approver','client_contributor'].includes(role)) {
      throw new Error('Unsupported member role. Agency Owner cannot be created through member provisioning.');
    }
    const password = await readHidden('Initial password (12–128 characters): ');
    const confirmation = await readHidden('Confirm initial password: ');
    if (password !== confirmation) throw new Error('Password confirmation does not match.');

    const result = store.crm.createWorkspaceMember({
      actor: { actorId: owner.user_id, workspaceId: owner.workspace_id, role: owner.role },
      payload: {
        email, displayName, role, passwordHash: await hashPassword(password),
        reason: 'Provisioned locally by the authenticated Agency Owner.',
      },
      ids: { userId: randomUUID(), auditId: randomUUID() },
      now: new Date().toISOString(),
    });
    stdout.write('\nWorkspace member created. Share initial credentials with the member through a separate secure channel.\n');
    stdout.write(`User ID: ${result.body.data.member.id}\nEmail: ${result.body.data.member.email}\nRole: ${result.body.data.member.role}\n`);
  } finally {
    store.close();
  }
}

main().catch((error) => {
  stdout.write(`Member provisioning failed: ${error.message}\n`);
  process.exitCode = 1;
});
