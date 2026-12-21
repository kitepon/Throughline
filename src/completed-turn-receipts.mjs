import { createHash, randomBytes } from 'node:crypto';
import { CLAUDE_HOST } from './hosts/identity.mjs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashAuditorBody } from './body-digest.mjs';
import { normalizeProjectPathForCompare } from './project-path.mjs';
import { applyAndVerifyWindowsAcl, createWindowsPrivateFile, isWindows, verifyWindowsAcl } from './os/windows-acl.mjs';
import { appStateRoot } from './storage-roots.mjs';

export const COMPLETED_TURN_RECEIPT_STORE_SCHEMA = 'throughline.completed_turn_receipts.v1';
export const COMPLETED_TURN_RECEIPT_SCHEMA_VERSION = '1.0';
export const COMPLETED_TURN_RECEIPT_LIMIT = 256;

const PRIVATE_DIRECTORY_CAPABILITY = Symbol('throughline.completed-turn-receipt-directory');
// A holder can validate an existing store and protect its replacement with two
// separate 15-second ACL processes. Allow that bounded work plus contention.
export const COMPLETED_TURN_RECEIPT_LOCK_TIMEOUT_MS = 60_000;

export function defaultCompletedTurnReceiptStorePath(projectSha256, env = process.env) {
  if (!isSha256(projectSha256)) throw new TypeError('projectSha256 must be a SHA-256 digest');
  return join(appStateRoot(env), 'completed-turn-receipts', `${projectSha256}.json`);
}

/**
 * Captures one Claude Stop completion after its L2 user/assistant pair is durable in SQLite.
 * The pair identity is immutable: a Stop retry returns the original receipt and never consumes
 * another sequence number.
 */
export function writeCompletedTurnReceipt(input, options = {}) {
  return writeCompletedTurnReceipts([input], options)[0];
}

/** Publish one Stop's completed pairs under one lock and one atomic replacement. */
export function writeCompletedTurnReceipts(inputs, options = {}) {
  if (!Array.isArray(inputs)) throw new TypeError('completed turn receipt inputs must be an array');
  inputs.forEach(assertExactInput);
  assertExactOptions(options);
  if (inputs.length === 0) return [];
  const normalized = inputs.map(normalizeInput);
  if (normalized.some((input) => input.projectSha256 !== normalized[0].projectSha256)) {
    throw new TypeError('completed turn receipt batch must use one project');
  }
  return withStoreLock(normalized[0], options, (privateDirectory, database) => {
    const store = readStore(normalized[0], options, privateDirectory);
    const chains = originChains(normalized);
    const skips = plannedSkips(database, chains, store);
    let changed = false;
    const receipts = normalized.map((input, index) => {
      const existing = store.receipts.find((receipt) => samePair(receipt, input));
      if (existing) return { ...existing };
      // Older than the retained window but already published: do not publish it again.
      if (chains.get(input.originSessionId).indexes.indexOf(index) < skips.get(input.originSessionId)) return null;
      const receipt = {
        schema_version: COMPLETED_TURN_RECEIPT_SCHEMA_VERSION,
        host: 'claude',
        project_sha256: input.projectSha256,
        target_session_id: input.targetSessionId,
        origin_session_id: input.originSessionId,
        user_sha256: input.userSha256,
        assistant_sha256: input.assistantSha256,
        completed_at: input.completedAt,
        sequence: store.next_sequence,
      };
      store.next_sequence += 1;
      store.receipts.push(receipt);
      if (store.receipts.length > COMPLETED_TURN_RECEIPT_LIMIT) {
        store.receipts.splice(0, store.receipts.length - COMPLETED_TURN_RECEIPT_LIMIT);
        store.history_floor = store.receipts[0].sequence;
      }
      changed = true;
      return { ...receipt };
    });
    if (changed) writeStore(store, normalized[0], options, privateDirectory);
    // Recorded after the store file is replaced; a failure before this point records nothing.
    writePublishedMarks(database, chains, store, receipts, normalized);
    return receipts;
  });
}

/**
 * Published-through watermark (ADR 0079). The store keeps only the latest 256 receipts, so a turn that left
 * the window cannot be told from a never-published one. Per origin session, the lock database remembers how
 * many leading pairs of the chain were published and a digest of those pairs. A later Stop whose leading pairs
 * have the same digest does not publish the evicted ones again; a rewritten chain (rollback) or a store that
 * is behind the mark publishes as before.
 */
const PUBLISHED_MARK_LIMIT = 64;

function originChains(inputs) {
  const chains = new Map();
  inputs.forEach((input, index) => {
    const chain = chains.get(input.originSessionId) ?? { indexes: [], identities: [] };
    chain.indexes.push(index);
    chain.identities.push(pairIdentity(input.userSha256, input.assistantSha256));
    chains.set(input.originSessionId, chain);
  });
  return chains;
}

function chainDigest(identities, count) {
  return sha256(identities.slice(0, count).join('\n'));
}

/**
 * origin -> number of leading batch pairs that were published earlier and have left the window. They are not published
 * again. The count comes from the origin's mark when the mark still describes this store; otherwise from the store: the
 * pairs before the oldest retained pair of this origin are older than the window (publishing them would push the
 * retained ones out and put old turns after newer ones). With nothing retained or nothing evicted the count is 0.
 */
function plannedSkips(database, chains, store) {
  database.exec(`CREATE TABLE IF NOT EXISTS published (
    origin_session_id TEXT PRIMARY KEY, count INTEGER NOT NULL, chain_sha256 TEXT NOT NULL,
    next_sequence INTEGER NOT NULL, last_sequence INTEGER NOT NULL, last_pair TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
  const select = database.prepare('SELECT count, chain_sha256, next_sequence, last_sequence, last_pair FROM published WHERE origin_session_id = ?');
  const skips = new Map();
  for (const [origin, chain] of chains) {
    const row = select.get(origin);
    if (row && markDescribesStore(row, chain, origin, store)) {
      skips.set(origin, row.count);
      continue;
    }
    let skip = 0;
    if (store.history_floor > 1) {
      for (const receipt of store.receipts) {
        if (receipt.origin_session_id !== origin) continue;
        const at = chain.identities.indexOf(pairIdentity(receipt.user_sha256, receipt.assistant_sha256));
        if (at >= 0) { skip = at; break; }
      }
    }
    skips.set(origin, skip);
  }
  return skips;
}

function pairIdentity(userSha256, assistantSha256) { return `${userSha256}\0${assistantSha256}`; }

function markDescribesStore(row, chain, origin, store) {
  if (row.count > chain.identities.length || store.next_sequence < row.next_sequence ||
    store.receipts.length === 0 || row.last_sequence >= store.next_sequence) return false;
  // The last pair the mark published must still sit at its sequence, else the store was replaced or cleared.
  if (row.last_sequence >= store.history_floor) {
    const last = store.receipts[row.last_sequence - store.history_floor];
    if (!last || last.origin_session_id !== origin || pairIdentity(last.user_sha256, last.assistant_sha256) !== row.last_pair) return false;
  }
  return chainDigest(chain.identities, row.count) === row.chain_sha256;
}

function writePublishedMarks(database, chains, store, receipts, inputs) {
  const read = database.prepare('SELECT last_sequence, last_pair FROM published WHERE origin_session_id = ?');
  const upsert = database.prepare(
    `INSERT INTO published (origin_session_id, count, chain_sha256, next_sequence, last_sequence, last_pair, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(origin_session_id) DO UPDATE SET count = excluded.count, chain_sha256 = excluded.chain_sha256,
       next_sequence = excluded.next_sequence, last_sequence = excluded.last_sequence, last_pair = excluded.last_pair,
       updated_at = excluded.updated_at`,
  );
  const now = Date.now();
  for (const [origin, chain] of chains) {
    // The newest pair of this origin that has a receipt in this batch; if every one left the window, keep the old one.
    let last = null;
    for (let at = chain.indexes.length - 1; at >= 0 && !last; at--) {
      const receipt = receipts[chain.indexes[at]];
      if (receipt) last = { sequence: receipt.sequence, pair: pairIdentity(receipt.user_sha256, receipt.assistant_sha256) };
    }
    const old = read.get(origin);
    if (!last && old) last = { sequence: old.last_sequence, pair: old.last_pair };
    if (!last) continue;
    upsert.run(origin, chain.identities.length, chainDigest(chain.identities, chain.identities.length),
      store.next_sequence, last.sequence, last.pair, now);
  }
  database.exec(`DELETE FROM published WHERE origin_session_id NOT IN
    (SELECT origin_session_id FROM published ORDER BY updated_at DESC, origin_session_id LIMIT ${PUBLISHED_MARK_LIMIT})`);
}

/** Read-only receipt snapshot. This never creates a directory, lock, or store file. */
export function readCompletedTurnReceiptSnapshot(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).some((key) => !['projectPath', 'env', 'storePath'].includes(key))) {
    throw new TypeError('completed turn receipt snapshot options are invalid');
  }
  const { projectPath, env = process.env, storePath } = input;
  const projectSha256 = sha256(normalizeProjectPathForCompare(assertProjectPath(projectPath)));
  const options = { env, storePath };
  const path = storePathFor({ projectSha256 }, options);
  try {
    const info = lstatSync(path);
    assertPrivateFile(info, env, path);
    assertPrivateDirectory(dirname(path), env);
    const store = JSON.parse(readFileSync(path, 'utf8'));
    validateStore(store, projectSha256);
    return cloneStore(store);
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStore(projectSha256);
    throw error;
  }
}

function normalizeInput(input) {
  return {
    projectSha256: sha256(normalizeProjectPathForCompare(assertProjectPath(input.projectPath))),
    targetSessionId: normalizeIdentity(input.targetSessionId, 'targetSessionId'),
    originSessionId: normalizeIdentity(input.originSessionId, 'originSessionId'),
    userSha256: hashAuditorBody(assertBody(input.userBody)),
    assistantSha256: hashAuditorBody(assertBody(input.assistantBody)),
    completedAt: normalizeCompletionTimestamp(input.completedAt),
  };
}

function emptyStore(projectSha256) {
  return {
    schema: COMPLETED_TURN_RECEIPT_STORE_SCHEMA,
    project_sha256: projectSha256,
    next_sequence: 1,
    history_floor: 1,
    receipts: [],
  };
}

function readStore(normalized, options, privateDirectory) {
  const path = storePathFor(normalized, options);
  try {
    const info = lstatSync(path);
    assertPrivateFile(info, options.env, path);
    assertPrivateDirectoryCapability(privateDirectory, dirname(path), options.env);
    const store = JSON.parse(readFileSync(path, 'utf8'));
    validateStore(store, normalized.projectSha256);
    return store;
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStore(normalized.projectSha256);
    throw error;
  }
}

function writeStore(store, normalized, options, privateDirectory) {
  validateStore(store, normalized.projectSha256);
  const path = storePathFor(normalized, options);
  const directory = dirname(path);
  assertPrivateDirectoryCapability(privateDirectory, directory, options.env);
  const temporary = join(directory, `.completed-turn-receipts.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(store)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (isWindows(options.env)) {
      applyAndVerifyWindowsAcl(temporary, false);
      assertPrivateFileShape(lstatSync(temporary));
    } else {
      chmodSync(temporary, 0o600);
    }
    renameSync(temporary, path);
    // The temporary file ACL is applied and read back before rename. Rename
    // preserves that ACL, so only the new final path shape needs an immediate
    // in-process check; native integration tests verify the external ACL.
    if (isWindows(options.env)) assertPrivateFileShape(lstatSync(path));
    else assertPrivateFile(lstatSync(path), options.env, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withStoreLock(normalized, options, operation) {
  const storePath = storePathFor(normalized, options);
  const directory = dirname(storePath);
  ensurePrivateDirectory(directory, options.env);
  const lockPath = `${storePath}.lock.sqlite`;
  let created = false;
  if (isWindows(options.env)) {
    created = !existsSync(lockPath) && createWindowsPrivateFile(lockPath);
  } else {
    try {
      writeFileSync(lockPath, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      created = true;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    if (created) chmodSync(lockPath, 0o600);
  }
  if (created && isWindows(options.env)) assertPrivateFileShape(lstatSync(lockPath));
  else assertPrivateFile(lstatSync(lockPath), options.env, lockPath);
  const database = new DatabaseSync(lockPath);
  let active = false;
  try {
    database.exec(`PRAGMA busy_timeout=${COMPLETED_TURN_RECEIPT_LOCK_TIMEOUT_MS}; PRAGMA synchronous=FULL; BEGIN IMMEDIATE`);
    active = true;
    const result = operation(privateDirectoryCapability(directory, options.env), database);
    database.exec('COMMIT');
    active = false;
    return result;
  } finally {
    if (active) { try { database.exec('ROLLBACK'); } catch {} }
    database.close();
  }
}

function ensurePrivateDirectory(directory, env) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  assertPrivateDirectoryShape(info);
  if (isWindows(env)) applyAndVerifyWindowsAcl(directory, true);
  else chmodSync(directory, 0o700);
  if (isWindows(env)) assertPrivateDirectoryShape(lstatSync(directory));
  else assertPrivateDirectory(directory, env);
}

function privateDirectoryCapability(directory, env) {
  return Object.freeze({ directory, windows: isWindows(env), [PRIVATE_DIRECTORY_CAPABILITY]: true });
}

function assertPrivateDirectoryCapability(capability, directory, env) {
  if (!capability || capability[PRIVATE_DIRECTORY_CAPABILITY] !== true ||
    capability.directory !== directory || capability.windows !== isWindows(env)) {
    assertPrivateDirectory(directory, env);
    return;
  }
  assertPrivateDirectoryShape(lstatSync(directory));
}

function assertPrivateDirectory(directory, env) {
  const info = lstatSync(directory);
  assertPrivateDirectoryShape(info);
  if (isWindows(env)) verifyWindowsAcl(directory, true);
  else assertPosixOwnerMode(info, 0o700);
}

function assertPrivateFile(info, env, path) {
  assertPrivateFileShape(info);
  if (isWindows(env)) verifyWindowsAcl(path, false);
  else assertPosixOwnerMode(info, 0o600);
}

function assertPrivateDirectoryShape(info) {
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('completed turn receipt directory unsafe');
}

function assertPrivateFileShape(info) {
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('completed turn receipt store path unsafe');
}

function assertPosixOwnerMode(info, expectedMode) {
  if ((info.mode & 0o777) !== expectedMode) throw new Error('completed turn receipt permissions unsafe');
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('completed turn receipt owner unsafe');
  }
}

function validateStore(store, expectedProjectSha256) {
  if (!store || typeof store !== 'object' || Array.isArray(store) ||
    !exactKeys(store, ['schema', 'project_sha256', 'next_sequence', 'history_floor', 'receipts']) ||
    store.schema !== COMPLETED_TURN_RECEIPT_STORE_SCHEMA ||
    store.project_sha256 !== expectedProjectSha256 || !isSha256(store.project_sha256) ||
    !Number.isSafeInteger(store.next_sequence) || store.next_sequence < 1 ||
    !Number.isSafeInteger(store.history_floor) || store.history_floor < 1 || store.history_floor > store.next_sequence ||
    !Array.isArray(store.receipts) || store.receipts.length > COMPLETED_TURN_RECEIPT_LIMIT) {
    throw new Error('completed turn receipt store schema invalid');
  }
  const identities = new Set();
  for (const [index, receipt] of store.receipts.entries()) {
    validateReceipt(receipt, store.next_sequence);
    const identity = receiptIdentity(receipt);
    if (identities.has(identity) || receipt.project_sha256 !== store.project_sha256 ||
      receipt.sequence !== store.history_floor + index) {
      throw new Error('completed turn receipt uniqueness invalid');
    }
    identities.add(identity);
  }
  if (store.receipts.length > 0 && store.history_floor !== store.receipts[0].sequence) {
    throw new Error('completed turn receipt history floor invalid');
  }
  if (store.receipts.length === 0 && store.history_floor !== store.next_sequence) {
    throw new Error('completed turn receipt history floor invalid');
  }
  if (store.receipts.length > 0 && store.next_sequence !== store.history_floor + store.receipts.length) {
    throw new Error('completed turn receipt sequence continuity invalid');
  }
}

function validateReceipt(receipt, nextSequence) {
  const keys = [
    'schema_version', 'host', 'project_sha256', 'target_session_id', 'origin_session_id',
    'user_sha256', 'assistant_sha256', 'completed_at', 'sequence',
  ];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
    !exactKeys(receipt, keys) || receipt.schema_version !== COMPLETED_TURN_RECEIPT_SCHEMA_VERSION ||
    receipt.host !== CLAUDE_HOST || !isSha256(receipt.project_sha256) ||
    !isIdentity(receipt.target_session_id) || !isIdentity(receipt.origin_session_id) ||
    !isSha256(receipt.user_sha256) || !isSha256(receipt.assistant_sha256) ||
    !Number.isSafeInteger(receipt.completed_at) || receipt.completed_at < 0 ||
    !Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1 || receipt.sequence >= nextSequence) {
    throw new Error('completed turn receipt value invalid');
  }
}

function samePair(receipt, input) {
  return receipt.project_sha256 === input.projectSha256 &&
    receipt.origin_session_id === input.originSessionId &&
    receipt.user_sha256 === input.userSha256 &&
    receipt.assistant_sha256 === input.assistantSha256;
}

function receiptIdentity(receipt) {
  return [receipt.project_sha256, receipt.origin_session_id,
    receipt.user_sha256, receipt.assistant_sha256].join('\0');
}

function assertBody(value) {
  if (typeof value !== 'string') throw new TypeError('receipt body must be a string');
  return value;
}

function normalizeIdentity(value, name) {
  if (!isIdentity(value)) throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function normalizeCompletionTimestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('completedAt must be a non-negative integer');
  return value;
}

function assertProjectPath(value) {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError('projectPath must be a non-empty string');
  return value;
}

function storePathFor(normalized, options) {
  return options.storePath || defaultCompletedTurnReceiptStorePath(normalized.projectSha256, options.env);
}

function cloneStore(store) {
  return {
    schema: store.schema,
    project_sha256: store.project_sha256,
    next_sequence: store.next_sequence,
    history_floor: store.history_floor,
    receipts: store.receipts.map((receipt) => ({ ...receipt })),
  };
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isSha256(value) { return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value); }
function isIdentity(value) { return typeof value === 'string' && value.length > 0 && value.length <= 4096; }
function exactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}
function assertExactInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    !exactKeys(input, ['projectPath', 'targetSessionId', 'originSessionId', 'userBody', 'assistantBody', 'completedAt'])) {
    throw new TypeError('completed turn receipt input is invalid');
  }
}
function assertExactOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
    Object.keys(options).some((key) => !['env', 'storePath'].includes(key))) {
    throw new TypeError('completed turn receipt options are invalid');
  }
}

