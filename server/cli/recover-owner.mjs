import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import initSqlJs from 'sql.js';
import { createReviewStore } from '../storage/review-store.mjs';
import { createSecurityAnchor } from '../security/security-anchor.mjs';
import { hashOpaqueToken, hashPassword } from '../security/auth.mjs';

const require = createRequire(import.meta.url);
const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(new Error('Owner recovery requires an interactive local TTY.'));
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
        if (character === '\u0003') return finish(new Error('Recovery cancelled.'));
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

async function ask(prompt) {
  const interfaceInstance = createInterface({ input: stdin, output: stdout });
  try { return await interfaceInstance.question(prompt); }
  finally { interfaceInstance.close(); }
}

async function verifyBackup(backupPath, dataDirectory) {
  const resolved = path.resolve(backupPath);
  if (!existsSync(resolved) || !lstatSync(resolved).isFile() || lstatSync(resolved).isSymbolicLink()) {
    throw new Error('A regular, non-symlink SQLite backup file is required.');
  }
  if (statSync(resolved).dev === statSync(dataDirectory).dev) {
    throw new Error('The recovery backup must be stored on a separate filesystem/volume from the live SQLite data directory.');
  }
  const bytes = readFileSync(resolved);
  const SQL = await initSqlJs({ locateFile: () => wasmPath });
  const database = new SQL.Database(new Uint8Array(bytes));
  try {
    const integrity = database.exec('PRAGMA integrity_check');
    const integrityValue = integrity[0]?.values?.[0]?.[0];
    if (integrityValue !== 'ok') throw new Error('SQLite backup integrity_check did not return ok.');
    const foreignKeys = database.exec('PRAGMA foreign_key_check');
    if (foreignKeys.length) throw new Error('SQLite backup contains foreign-key violations.');
    const tables = database.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='owner_bootstrap_state'");
    if (!tables.length) throw new Error('The backup does not contain the CRM owner bootstrap state.');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const manifestPath = `${resolved}.sha256`;
    if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink() || !lstatSync(manifestPath).isFile()) {
      throw new Error('The backup SHA-256 manifest is missing or invalid.');
    }
    const manifest = readFileSync(manifestPath, 'utf8');
    const expectedHash = manifest.match(/^([a-f0-9]{64})\\s/m)?.[1];
    if (!expectedHash || expectedHash !== sha256) throw new Error('The backup does not match its SHA-256 manifest.');
    return sha256;
  } finally {
    database.close();
  }
}

async function main() {
  if (!stdin.isTTY) throw new Error('Owner recovery requires an interactive local TTY.');
  let store;
  try {
    store = await createReviewStore();
    const dataDirectory = path.dirname(store.databasePath);
    const anchor = createSecurityAnchor({ dataDirectory });
    const state = store.crm.getOwnerRecoveryState();
    if (!state || !state.completed_at || !state.completed_by_user_id || state.owner_status !== 'active') {
      throw new Error('A completed bootstrap and active Agency Owner are required.');
    }

    const backupInput = (await ask('Path to verified offline SQLite backup on a separate volume: ')).trim();
    const backupHash = await verifyBackup(backupInput, dataDirectory);
    let anchorState = anchor.read();
    if (anchorState.workspaceId !== state.workspace_id) throw new Error('Security anchor workspace mismatch.');

    let operationId;
    let generation;
    if (state.pending_recovery_operation_id) {
      if (state.pending_backup_sha256 !== backupHash) {
        throw new Error('The verified backup does not match the backup recorded for the pending recovery operation.');
      }
      operationId = state.pending_recovery_operation_id;
      generation = state.pending_recovery_generation;
      if (anchorState.generation === state.security_generation_mirror) {
        anchorState = anchor.advance(anchorState.generation, operationId);
      } else if (anchorState.generation !== generation || anchorState.operationId !== operationId) {
        throw new Error('Pending recovery and external security anchor are inconsistent; automatic recovery is blocked.');
      }
      stdout.write(`Resuming pending recovery operation ${operationId}.\n`);
    } else {
      if (anchorState.generation !== state.security_generation_mirror
        || state.recovery_secret_generation !== state.security_generation_mirror) {
        throw new Error('Database and external security anchor generations do not match.');
      }
      const recoverySecret = await readHidden('Current one-time recovery secret: ');
      const newPassword = await readHidden('New owner password (12–128 characters): ');
      const confirmation = await readHidden('Confirm new password: ');
      if (newPassword !== confirmation) throw new Error('Password confirmation does not match.');

      const newRecoverySecret = randomBytes(32).toString('base64url');
      const ttlHours = Number(process.env.MAJLIS_RECOVERY_SECRET_TTL_HOURS || 72);
      if (!Number.isSafeInteger(ttlHours) || ttlHours < 1 || ttlHours > 720) {
        throw new Error('MAJLIS_RECOVERY_SECRET_TTL_HOURS must be an integer from 1 to 720.');
      }
      const newRecoverySecretExpiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000).toISOString();
      stdout.write('\nA new recovery secret has been generated. Store it offline before continuing.\n');
      stdout.write(`New recovery secret: ${newRecoverySecret}\n`);
      const saved = (await ask('Type SAVED after storing the new recovery secret offline: ')).trim();
      if (saved !== 'SAVED') throw new Error('Recovery stopped before changing security state.');

      operationId = randomUUID();
      generation = state.security_generation_mirror + 1;
      store.crm.prepareOwnerRecovery({
        operationId,
        secretHash: hashOpaqueToken(recoverySecret),
        newPasswordHash: await hashPassword(newPassword),
        newRecoverySecretHash: hashOpaqueToken(newRecoverySecret),
        newRecoverySecretExpiresAt,
        now: new Date().toISOString(),
        auditId: randomUUID(),
        backupHash,
      });
      anchorState = anchor.advance(anchorState.generation, operationId);
    }

    if (anchorState.generation !== generation || anchorState.operationId !== operationId) {
      throw new Error('External security anchor did not reach the pending recovery generation.');
    }
    const result = store.crm.completeOwnerRecovery({
      operationId, generation, now: new Date().toISOString(),
      auditId: randomUUID(), backupHash,
    });
    stdout.write('\nOwner recovery completed. All previous owner sessions were revoked.\n');
    stdout.write(`Workspace: ${result.workspaceId}\nOwner user ID: ${result.ownerUserId}\nSecurity generation: ${result.generation}\n`);
    stdout.write('Use the new password and retain the newly displayed recovery secret offline.\n');
  } finally {
    if (store) store.close();
  }
}

main().catch((error) => {
  stdout.write(`Owner recovery failed: ${error.message}\n`);
  process.exitCode = 1;
});
