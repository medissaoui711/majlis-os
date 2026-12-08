import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

function canonicalPayload(payload) {
  return JSON.stringify({
    version: payload.version,
    workspaceId: payload.workspaceId,
    generation: payload.generation,
    operationId: payload.operationId,
    updatedAt: payload.updatedAt,
  });
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function createSecurityAnchor({ dataDirectory, env = process.env }) {
  const anchorPath = env.MAJLIS_SECURITY_ANCHOR_PATH?.trim()
    ? path.resolve(env.MAJLIS_SECURITY_ANCHOR_PATH)
    : null;
  const encodedKey = env.MAJLIS_SECURITY_ANCHOR_KEY?.trim() || '';
  const key = encodedKey ? Buffer.from(encodedKey, 'base64url') : null;

  function configuration() {
    if (!anchorPath) throw new Error('MAJLIS_SECURITY_ANCHOR_PATH is required; CRM authentication is disabled.');
    if (!key || key.length < 32) throw new Error('MAJLIS_SECURITY_ANCHOR_KEY must be a base64url-encoded key of at least 32 bytes.');
    const resolvedDataDirectory = path.resolve(dataDirectory);
    if (isInside(resolvedDataDirectory, anchorPath)) {
      throw new Error('Security anchor must not be stored inside the SQLite data directory.');
    }
    mkdirSync(path.dirname(anchorPath), { recursive: true, mode: 0o700 });
    const databaseDevice = statSync(resolvedDataDirectory).dev;
    const anchorDevice = statSync(path.dirname(anchorPath)).dev;
    if (databaseDevice === anchorDevice) {
      throw new Error('Security anchor must be on a separate filesystem/volume from the SQLite data directory.');
    }
  }

  function sign(payload) {
    return createHmac('sha256', key).update(canonicalPayload(payload)).digest('base64url');
  }

  function write(payload) {
    const document = { ...payload, mac: sign(payload) };
    const temporaryPath = `${anchorPath}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor;
    try {
      descriptor = openSync(temporaryPath, 'wx', 0o600);
      writeFileSync(descriptor, JSON.stringify(document) + '\n');
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameSync(temporaryPath, anchorPath);
      if (process.platform !== 'win32') {
        const directoryDescriptor = openSync(path.dirname(anchorPath), 'r');
        try { fsyncSync(directoryDescriptor); } finally { closeSync(directoryDescriptor); }
      }
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      try { unlinkSync(temporaryPath); } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      }
      throw error;
    }
    return payload;
  }

  function read() {
    configuration();
    if (!existsSync(anchorPath)) throw new Error('Security anchor is missing; authenticated access is disabled.');
    const anchorStat = lstatSync(anchorPath);
    if (!anchorStat.isFile() || anchorStat.isSymbolicLink()) throw new Error('Security anchor must be a regular non-symlink file.');
    let document;
    try {
      document = JSON.parse(readFileSync(anchorPath, 'utf8'));
    } catch {
      throw new Error('Security anchor is unreadable or malformed; authenticated access is disabled.');
    }
    const { mac, ...payload } = document || {};
    if (!payload || payload.version !== 1 || typeof payload.workspaceId !== 'string'
      || !Number.isSafeInteger(payload.generation) || payload.generation < 0
      || typeof payload.operationId !== 'string' || typeof payload.updatedAt !== 'string'
      || typeof mac !== 'string') {
      throw new Error('Security anchor schema is invalid; authenticated access is disabled.');
    }
    const expected = Buffer.from(sign(payload));
    const supplied = Buffer.from(mac);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      throw new Error('Security anchor signature is invalid; authenticated access is disabled.');
    }
    return payload;
  }

  return Object.freeze({
    initialize(workspaceId) {
      configuration();
      if (existsSync(anchorPath)) {
        const current = read();
        if (current.workspaceId !== workspaceId) throw new Error('Security anchor workspace does not match this installation.');
        return current;
      }
      return write({
        version: 1,
        workspaceId,
        generation: 0,
        operationId: 'initial',
        updatedAt: new Date().toISOString(),
      });
    },
    read,
    advance(expectedGeneration, operationId) {
      const current = read();
      if (current.generation !== expectedGeneration) {
        throw new Error('Security anchor generation changed; recovery cannot advance it.');
      }
      if (typeof operationId !== 'string' || operationId.length < 16 || operationId.length > 128) {
        throw new Error('A stable recovery operation ID is required.');
      }
      return write({
        ...current,
        generation: current.generation + 1,
        operationId,
        updatedAt: new Date().toISOString(),
      });
    },
    assertGeneration(workspaceId, databaseGeneration) {
      const current = read();
      if (current.workspaceId !== workspaceId || current.generation !== databaseGeneration) {
        throw new Error('Security anchor and database generation do not match; authenticated access is disabled.');
      }
      return current;
    },
  });
}
