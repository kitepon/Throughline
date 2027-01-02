/**
 * session の種類: NULL は main、'fork' は read-only fork (schema v13)、'clone' は BellTeam の分身席 (schema v15)。
 * 正本: docs/architecture/fork-session-isolation.md, docs/architecture/clone-session-isolation.md
 */

import { isAbsolute, join } from 'node:path';
import { loadFlatMachine, nextState } from './flat-machine.mjs';
import { isSameProjectOrDescendant } from './project-path.mjs';

const MACHINE = loadFlatMachine(new URL('./session-kind.machine.json', import.meta.url));
const FORK = nextState(MACHINE, MACHINE.initial, 'MARK_FORK');
const CLONE = nextState(MACHINE, MACHINE.initial, 'MARK_CLONE');

/** read-only open は移行しないので、旧 DB には列が無い。その時は全行 main。 */
function sessionColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
}

/**
 * 自動選択の WHERE に足す断片。列の無い DB では空。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function mainSessionFilter(db) {
  return sessionColumns(db).has('session_kind') ? 'AND session_kind IS NULL' : '';
}

/** session 行の project と種類。行が無ければ undefined、列の無い旧 DB では main の形。 */
export function readSessionProjectRow(db, sessionId) {
  const columns = sessionColumns(db);
  const kind = ['session_kind', 'clone_id'].filter((name) => columns.has(name)).map((name) => `, ${name}`).join('');
  return db.prepare(`SELECT session_id, project_path${kind} FROM sessions WHERE session_id = ?`).get(sessionId);
}

/**
 * caller の project がこの session の project か。clone の行は本席の project に登録されているので、
 * その clone 自身の作業場 (`work/.clones/<id>` 以下) を渡されても一致とする。
 */
export function matchesSessionProject(session, projectRoot) {
  if (isSameProjectOrDescendant(session.project_path, projectRoot)) return true;
  return session.session_kind === 'clone' && Boolean(session.clone_id) &&
    isSameProjectOrDescendant(projectRoot, join(session.project_path, 'work', '.clones', session.clone_id));
}

/**
 * `candidateKey` が `projectKey` の分身の作業場 (`work/.clones/<id>` 以下) か。両方とも同じ正規化を通した path。
 */
export function isCloneWorkspaceDescendant(candidateKey, projectKey) {
  const root = projectKey.replace(/\/+$/, '');
  if (!candidateKey.startsWith(`${root}/`)) return false;
  const [work, clones, id] = candidateKey.slice(root.length + 1).split('/');
  return work === 'work' && clones === '.clones' && Boolean(id);
}

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sessionId
 * @returns {{ kind: 'fork', forkId: string | null, parentSessionId: string | null }
 *   | { kind: 'clone', cloneId: string | null } | null} main なら null
 */
export function readSessionKind(db, sessionId) {
  const columns = sessionColumns(db);
  if (!columns.has('session_kind')) return null;
  const extra = columns.has('clone_id') ? ', clone_id' : '';
  const row = db
    .prepare(`SELECT session_kind, fork_id, fork_parent_session_id${extra} FROM sessions WHERE session_id = ?`)
    .get(sessionId);
  if (row?.session_kind === 'clone') return { kind: 'clone', cloneId: row.clone_id ?? null };
  if (row?.session_kind !== 'fork') return null;
  return { kind: 'fork', forkId: row.fork_id ?? null, parentSessionId: row.fork_parent_session_id ?? null };
}

export function isForkSession(db, sessionId) {
  return readSessionKind(db, sessionId)?.kind === 'fork';
}

/** main ではない (fork か clone) 行は、main の記録を取らず、main へも合流しない。 */
export function isIsolatedSession(db, sessionId) {
  return readSessionKind(db, sessionId) !== null;
}

/**
 * Aiterm 0.70.6 が fork の席の process 環境へ渡す印。普通の席には無い。resume した fork も持ち続ける。
 * @param {Record<string, string | undefined>} env
 * @returns {{ forkId: string | null, parentSessionId: string | null } | null} fork でなければ null
 */
export function forkIdentityFromEnv(env) {
  if (env?.THROUGHLINE_SESSION_KIND !== 'fork') return null;
  return { forkId: env.THROUGHLINE_FORK_ID || null, parentSessionId: env.THROUGHLINE_PARENT_SESSION_ID || null };
}

/**
 * BellTeam の分身席の起動元が渡す印。欠けた印は、本文を main として残さないために失敗にする。
 * どの入口も、何かを書く前に呼ぶ。
 * @param {Record<string, string | undefined>} env
 * @returns {{ cloneId: string, projectPath: string } | null} clone でなければ null
 */
export function cloneIdentityFromEnv(env) {
  if (env?.THROUGHLINE_SESSION_KIND !== 'clone') return null;
  const cloneId = env.THROUGHLINE_CLONE_ID?.trim();
  const projectPath = env.THROUGHLINE_PROJECT_PATH;
  if (!cloneId || !projectPath || !isAbsolute(projectPath)) {
    throw Object.assign(
      new Error('E_CLONE_ENV_INVALID: a clone session needs THROUGHLINE_CLONE_ID and an absolute THROUGHLINE_PROJECT_PATH'),
      { code: 'E_CLONE_ENV_INVALID' },
    );
  }
  return { cloneId, projectPath };
}

/** 環境の印、無ければ保存済みの clone 行 (env 無しの resume でも分身のまま)。 */
export function resolveCloneIdentity(db, sessionId, env) {
  const fromEnv = cloneIdentityFromEnv(env);
  if (fromEnv) return fromEnv;
  if (readSessionKind(db, sessionId)?.kind !== 'clone') return null;
  const row = readSessionProjectRow(db, sessionId);
  return { cloneId: row.clone_id, projectPath: row.project_path };
}

/**
 * 起動元が権威をもって渡した fork の印を session 行へ残す。印は消さない (後の capture も fork のまま)。
 * main として本文を持つ行には付けない: 取り違えると main の記憶が自動の記憶から消える。
 * 各入口は本文を書く前に呼ぶので、初回の fork 行には本文が無い。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} sessionId
 * @param {{ forkId: string | null, parentSessionId: string | null }} identity
 * @returns {'marked' | 'main_records_exist' | 'session_missing'}
 */
export function markForkSession(db, sessionId, { forkId = null, parentSessionId = null } = {}) {
  const changed = db
    .prepare(
      `UPDATE sessions SET session_kind = ?, fork_id = ?, fork_parent_session_id = ?
       WHERE session_id = ?
         AND (session_kind = 'fork'
           OR (session_kind IS NULL AND NOT EXISTS (SELECT 1 FROM bodies WHERE session_id = ?)))`,
    )
    .run(FORK, forkId, parentSessionId, sessionId, sessionId).changes;
  if (changed > 0) return 'marked';
  return db.prepare('SELECT 1 FROM sessions WHERE session_id = ?').get(sessionId) ? 'main_records_exist' : 'session_missing';
}

/**
 * clone の印を付け、project を本席へそろえる。main の本文がある行・fork の行・別の clone の行は変えない。
 * @returns {'marked' | 'main_records_exist' | 'kind_conflict' | 'clone_id_conflict' | 'session_missing'}
 */
export function markCloneSession(db, sessionId, { cloneId, projectPath }) {
  const changed = db
    .prepare(
      `UPDATE sessions SET session_kind = ?, clone_id = ?, project_path = ?
       WHERE session_id = ?
         AND ((session_kind = 'clone' AND clone_id = ?)
           OR (session_kind IS NULL AND NOT EXISTS (SELECT 1 FROM bodies WHERE session_id = ?)))`,
    )
    .run(CLONE, cloneId, projectPath, sessionId, cloneId, sessionId).changes;
  if (changed > 0) return 'marked';
  const kind = db.prepare('SELECT session_kind FROM sessions WHERE session_id = ?').get(sessionId);
  if (!kind) return 'session_missing';
  if (kind.session_kind === 'clone') return 'clone_id_conflict';
  return kind.session_kind === 'fork' ? 'kind_conflict' : 'main_records_exist';
}

/** 入口共通: clone の行を確保して印を付ける。戻り値は markCloneSession と同じ。 */
export function registerCloneSession(db, sessionId, identity, now = Date.now()) {
  db.prepare(
    `INSERT OR IGNORE INTO sessions (session_id, project_path, status, created_at, updated_at)
     VALUES (?, ?, 'active', ?, ?)`,
  ).run(sessionId, identity.projectPath, now, now);
  return markCloneSession(db, sessionId, identity);
}

/**
 * 入口共通: 環境が fork を示す時だけ、行を確保して印を付ける。
 * @returns {null | 'marked' | 'main_records_exist' | 'session_missing'} fork でなければ null
 */
export function markForkSessionFromEnv(db, sessionId, projectPath, env, now = Date.now()) {
  const identity = forkIdentityFromEnv(env);
  if (!identity) return null;
  db.prepare(
    `INSERT OR IGNORE INTO sessions (session_id, project_path, status, created_at, updated_at)
     VALUES (?, ?, 'active', ?, ?)`,
  ).run(sessionId, projectPath, now, now);
  return markForkSession(db, sessionId, identity);
}
