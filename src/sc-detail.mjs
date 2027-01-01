#!/usr/bin/env node
/**
 * sc-detail — /sc-detail スラッシュコマンドの実行本体
 *
 * 使い方:
 *   node src/sc-detail.mjs <時刻>
 *   node src/sc-detail.mjs <開始時刻>-<終了時刻>
 *   node src/sc-detail.mjs <日付>T<時刻>
 *
 * 時刻フォーマット: HH:MM:SS または HH:MM（秒省略可）。日付は YYYY-MM-DD。
 * 日付を省いた時は、今日から1日ずつ遡り、その時刻のターンがある最も新しい日を対象にする
 * （注入文の [HH:MM:SS] は過去の時刻で、前日以前のことがある）。
 * 複数ターンが同一時刻にヒットする場合は全部返す。
 *
 * 出力: 指定時刻のターン（または範囲内の全ターン）の L2 (bodies) + L3 (details)
 *       を人間可読なテキストで stdout に出力する。
 *
 * 分身席 (clone) の記録は `--clone <id> [時刻] [--project <path>]` でだけ読める。時刻を省くと全ターン。
 * リモート端末の分身は `--clone <id> [時刻] --bot <botId>` で、その Bot の保存先を read-only で読む。
 *
 * 注意:
 *   - 現在の作業ディレクトリ（cwd）のプロジェクトに属するターンのみを対象にする
 *   - session_id は merge chain 解決後の合流先（target）を使う
 *   - Antigravity の長い道具の出力は前後だけを出す。`--full` で全部を出す
 *   - 複数セッションの ID を跨いで時刻で検索するので、project_path でフィルタ必須
 */

import { getDb, openReadOnlyDb } from './db.mjs';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { sameProjectPath } from './project-path.mjs';
import { remoteStoreLocation } from './remote-ingest.mjs';
import { DETAIL_KIND, DETAIL_KIND_VALUES } from './constants.mjs';
import { cloneIdentityFromEnv } from './session-kind.mjs';
import { isAntigravitySessionId } from './hosts/identity.mjs';

// Antigravity stores whole step outputs, some of tens of millions of characters (ADR 0086).
const LONG_OUTPUT_CHARS = 50_000;

function parseTimeArg(arg) {
  const m = String(arg || '')
    .trim()
    .match(/^(?:(\d{4})-(\d{2})-(\d{2})[T ])?(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const [, year, month, day, hh, mm, ss] = m;
  return {
    // null = 日付指定なし（今日から遡って探す）
    date: year != null ? { year: Number(year), month: Number(month), day: Number(day) } : null,
    hours: Number(hh),
    minutes: Number(mm),
    seconds: ss != null ? Number(ss) : null, // null = 秒指定なし（その分内すべて）
  };
}

/**
 * 時刻の指定を解釈する。範囲は `<開始>-<終了>`。終了の日付を省くと開始と同じ日になる。
 * @returns {{ from: object, to: object } | null}
 */
export function parseDetailArg(arg) {
  const s = String(arg || '').trim();
  const single = parseTimeArg(s);
  if (single) return { from: single, to: single };
  // 日付にも `-` があるので、時刻の直後の `-` で開始と終了を分ける
  const m = s.match(/^(.*?\d:\d{2}(?::\d{2})?)\s*-\s*(.+)$/);
  if (!m) return null;
  const from = parseTimeArg(m[1]);
  const to = parseTimeArg(m[2]);
  if (!from || !to) return null;
  return { from, to: to.date ? to : { ...to, date: from.date } };
}

/**
 * 時刻の指定を、日付 base（年月日だけを使う）の上のタイムスタンプ範囲（ms）にする。
 * 秒が null の場合は、開始は 00 秒、終了は 59 秒までを含める。
 */
export function detailRangeOn(spec, base) {
  const at = (t, endOfUnit) => {
    const date = t.date ?? { year: base.getFullYear(), month: base.getMonth() + 1, day: base.getDate() };
    const seconds = t.seconds != null ? t.seconds : endOfUnit ? 59 : 0;
    return new Date(
      date.year, date.month - 1, date.day, t.hours, t.minutes, seconds, endOfUnit ? 999 : 0,
    ).getTime();
  };
  return { start: at(spec.from, false), end: at(spec.to, true) };
}

function formatDate(unixMs) {
  const d = new Date(unixMs);
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mo}-${day}`;
}

function formatTime(unixMs) {
  const d = new Date(unixMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** `--clone <id> [時刻] [--project <path> | --bot <botId>]`。--project を省くと、分身席の中では本席の project、外では cwd。 */
function parseCloneArgs(args) {
  const out = { cloneId: null, projectPath: null, botId: null, time: undefined };
  for (let i = 0; i < args.length; i++) {
    const item = args[i];
    if (item === '--clone' || item === '--project' || item === '--bot') {
      const value = args[++i]?.trim();
      if (!value || value.startsWith('-')) throw new Error(`${item} に値がありません`);
      if (item === '--clone') out.cloneId = value;
      else if (item === '--bot') out.botId = value;
      else if (isAbsolute(value)) out.projectPath = value;
      else throw new Error('--project は絶対パスで指定してください');
    } else if (item.startsWith('-') || out.time !== undefined) {
      throw new Error(`不明な引数: ${item}`);
    } else {
      out.time = item;
    }
  }
  if (out.botId) {
    if (out.projectPath) throw new Error('--bot と --project は同時に指定できません');
    const location = remoteStoreLocation(out.botId);
    out.projectPath = location.projectPath;
    out.dbPath = location.dbPath;
  }
  out.projectPath ??= cloneIdentityFromEnv(process.env)?.projectPath ?? process.cwd();
  return out;
}

/**
 * コアロジック。bin/throughline.mjs などから直接呼び出せるよう、
 * process.argv ではなく引数配列を受け取る。
 * @param {string[]} args
 */
export function run(argv) {
  const full = argv.includes('--full');
  const args = argv.filter((item) => item !== '--full');
  let clone = null;
  let arg = args[0];
  if (args.includes('--bot') && !args.includes('--clone')) {
    process.stderr.write('[sc-detail] --bot は --clone と一緒に指定してください\n');
    process.exit(1);
  }
  if (args.includes('--clone')) {
    try {
      clone = parseCloneArgs(args);
    } catch (err) {
      process.stderr.write(`[sc-detail] ${err.message}\n`);
      process.exit(1);
    }
    arg = clone.time;
  }
  if (!clone && !arg) {
    process.stderr.write(
      '使い方: throughline detail <HH:MM:SS>\n' +
        '       throughline detail <HH:MM:SS>-<HH:MM:SS>\n' +
        '       throughline detail <YYYY-MM-DD>T<HH:MM:SS>\n' +
        '       throughline detail --clone <id> [<時刻>] [--project <path> | --bot <botId>]\n' +
        '日付を省くと、今日から遡って、その時刻のターンがある最も新しい日を探します。\n',
    );
    process.exit(1);
  }

  const spec = arg === undefined ? null : parseDetailArg(arg);
  if (arg !== undefined && !spec) {
    process.stderr.write(`[sc-detail] 時刻フォーマットが無効: ${arg}\n`);
    process.exit(1);
  }

  const label = arg ?? `clone ${clone?.cloneId}`;
  const notFound = () => {
    process.stdout.write(
      `## Throughline /sc-detail\n\n指定時刻 ${label} に該当するターンが見つかりませんでした。\n`,
    );
    process.exit(0);
  };

  // --bot の読み取りは保存先を作らず、移行もしない。無い保存先と schema 15 より前の保存先に clone は無い。
  if (clone?.botId && !existsSync(clone.dbPath)) notFound();
  const db = clone?.botId ? openReadOnlyDb(clone.dbPath) : getDb();
  if (clone?.botId && !db.prepare('PRAGMA table_info(sessions)').all().some((c) => c.name === 'clone_id')) notFound();

  // 本席の detail は分身の記録を混ぜない。--clone はその分身だけを読む。
  let projectFilter = "lower(s.project_path) = lower(?) AND s.session_kind IS NOT 'clone'";
  let scope = [process.cwd()];
  if (clone) {
    const ids = db
      .prepare("SELECT session_id, project_path FROM sessions WHERE session_kind = 'clone' AND clone_id = ?")
      .all(clone.cloneId)
      .filter((row) => sameProjectPath(row.project_path, clone.projectPath))
      .map((row) => row.session_id);
    if (ids.length === 0) notFound();
    projectFilter = `s.session_id IN (${ids.map(() => '?').join(', ')})`;
    scope = ids;
  }

  // 指定時刻範囲内のターンを bodies から取得（project_path でフィルタ）
  // bodies と sessions を JOIN して同プロジェクトに絞る
  const bodyStmt = db.prepare(
    `SELECT b.session_id, b.origin_session_id, b.turn_number, b.role, b.text, b.created_at
     FROM bodies b
     JOIN sessions s ON s.session_id = b.session_id
     WHERE ${projectFilter}
       AND b.created_at BETWEEN ? AND ?
     ORDER BY b.created_at ASC, b.role ASC`,
  );

  let bodyRows = [];
  if (!spec) {
    bodyRows = bodyStmt.all(...scope, 0, Number.MAX_SAFE_INTEGER);
  } else if (spec.from.date) {
    const range = detailRangeOn(spec, new Date());
    bodyRows = bodyStmt.all(...scope, range.start, range.end);
  } else {
    // 日付の指定が無い時は、今日から1日ずつ遡り、最初にターンが見つかった日を対象にする。
    // この project の最古の本文より前までは探さない。
    const oldest = db
      .prepare(
        `SELECT MIN(b.created_at) AS oldest
         FROM bodies b
         JOIN sessions s ON s.session_id = b.session_id
         WHERE ${projectFilter}`,
      )
      .get(...scope)?.oldest;
    const today = new Date();
    for (let back = 0; oldest != null; back += 1) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - back);
      const range = detailRangeOn(spec, day);
      if (range.end < oldest) break;
      bodyRows = bodyStmt.all(...scope, range.start, range.end);
      if (bodyRows.length > 0) break;
    }
  }

  if (bodyRows.length === 0) notFound();
  // 今日以外の日のターンを返す時は、どの日のターンかを明示する
  const foundDate = formatDate(bodyRows[0].created_at);
  const dateNote = !spec?.from.date && foundDate !== formatDate(Date.now()) ? `（${foundDate}）` : '';

  // ターン単位でグルーピング（同じ session_id + origin + turn_number）
  const turnKeys = new Set();
  for (const r of bodyRows) {
    turnKeys.add(`${r.session_id}\x00${r.origin_session_id}\x00${r.turn_number}`);
  }

  // `detail` finds turns by body time, so the command that prints one in full uses it too.
  const turnTimes = new Map(bodyRows.map((r) => [`${r.origin_session_id}\x00${r.turn_number}`, r.created_at]));
  const shorten = (d) => {
    const text = d.output_text;
    if (full || text.length <= LONG_OUTPUT_CHARS || !isAntigravitySessionId(d.origin_session_id)) return text;
    const at = turnTimes.get(`${d.origin_session_id}\x00${d.turn_number}`);
    const command = ['throughline detail', ...(clone ? [`--clone ${clone.cloneId}`] : []),
      `${formatDate(at)}T${formatTime(at)}`, '--full',
      ...(clone && args.includes('--project') ? [`--project ${JSON.stringify(clone.projectPath)}`] : []),
      ...(clone?.botId ? [`--bot ${clone.botId}`] : [])].join(' ');
    const half = LONG_OUTPUT_CHARS / 2;
    return `${text.slice(0, half)}\n…（中略 ${text.length - LONG_OUTPUT_CHARS} 字。全部を出す: ${command}）…\n${text.slice(-half)}`;
  };

  const lines = [];
  lines.push('## Throughline /sc-detail');
  lines.push(`指定時刻: ${label}${dateNote}  対象ターン数: ${turnKeys.size}`);
  lines.push('');

  // L2 を時刻順に出力
  lines.push('### L2 (会話本文)');
  for (const r of bodyRows) {
    lines.push(`[${formatTime(r.created_at)}] [${r.role}]: ${r.text}`);
    lines.push('');
  }

  // 対応する L3 を details から 1 クエリで取得（N+1 回避のため row-value IN）
  const turnTuples = [...turnKeys].map((k) => k.split('\x00'));
  const placeholders = turnTuples.map(() => '(?, ?, ?)').join(', ');
  const params = turnTuples.flatMap(([sid, origin, turn]) => [sid, origin, Number(turn)]);
  const detailRows = db
    .prepare(
      `SELECT id, origin_session_id, turn_number, kind, tool_name, input_text, output_text, created_at
       FROM details
       WHERE (session_id, origin_session_id, turn_number) IN (VALUES ${placeholders})
       ORDER BY id ASC`,
    )
    .all(...params);

  if (detailRows.length > 0) {
    // 単一 pass で kind ごとに振り分け
    const toolRows = [];
    const systemRows = [];
    const imageRows = [];
    const legacyRows = [];
    for (const d of detailRows) {
      if (d.kind === DETAIL_KIND.TOOL_INPUT || d.kind === DETAIL_KIND.TOOL_OUTPUT) toolRows.push(d);
      else if (d.kind === DETAIL_KIND.SYSTEM) systemRows.push(d);
      else if (d.kind === DETAIL_KIND.IMAGE) imageRows.push(d);
      else if (!DETAIL_KIND_VALUES.has(d.kind)) legacyRows.push(d);
    }

    if (toolRows.length > 0) {
      lines.push('### L3 (ツール入出力)');
      for (const d of toolRows) {
        const marker = d.kind === DETAIL_KIND.TOOL_INPUT ? 'IN ' : 'OUT';
        lines.push(`[${formatTime(d.created_at)}] ${marker} ${d.tool_name}`);
        if (d.input_text) {
          lines.push(`  IN:  ${d.input_text.replace(/\n/g, '\n       ')}`);
        }
        if (d.output_text) {
          lines.push(`  OUT: ${shorten(d).replace(/\n/g, '\n       ')}`);
        }
        lines.push('');
      }
    }

    if (systemRows.length > 0) {
      lines.push('### L3 (システムメッセージ / hook 出力)');
      for (const d of systemRows) {
        lines.push(`[${formatTime(d.created_at)}] ${d.tool_name}`);
        if (d.input_text) lines.push(`  CMD: ${d.input_text}`);
        if (d.output_text) lines.push(`  OUT: ${d.output_text.replace(/\n/g, '\n       ')}`);
        lines.push('');
      }
    }

    if (imageRows.length > 0) {
      lines.push('### L3 (画像)');
      for (const d of imageRows) {
        lines.push(`[${formatTime(d.created_at)}] ${d.output_text ?? '[image]'}`);
      }
      lines.push('');
    }

    if (legacyRows.length > 0) {
      lines.push('### L3 (legacy)');
      for (const d of legacyRows) {
        lines.push(`[${formatTime(d.created_at)}] ${d.tool_name}`);
        if (d.input_text) lines.push(`  IN:  ${d.input_text.replace(/\n/g, '\n       ')}`);
        if (d.output_text) lines.push(`  OUT: ${d.output_text.replace(/\n/g, '\n       ')}`);
        lines.push('');
      }
    }
  } else {
    lines.push('### L3');
    lines.push('（該当ターンに L3 レコード無し）');
  }

  // No process.exit here: it cuts a long output that is still being written to a pipe.
  process.stdout.write(lines.join('\n') + '\n');
}
