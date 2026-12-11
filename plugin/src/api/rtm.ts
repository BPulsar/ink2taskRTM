/**
 * Direct-to-Remember-The-Milk client (no companion server).
 *
 * Same idea as todoist.ts: the plugin calls RTM's REST API straight from the
 * tablet with React Native's fetch. Differences from Todoist:
 *
 * - Login uses RTM's desktop flow instead of a typed token: get a frob, show
 *   the approval URL as a QR code, the user approves on their phone, then
 *   rtm.auth.getToken. Nothing has to be typed on the Supernote.
 * - The login token is kept in the plugin's PRIVATE directory (no permission
 *   needed, not synced to Supernote Cloud), not in MyStyle/Ink2Task/config.json.
 *   config.json only gets a "connected" marker so the sync checks stay
 *   synchronous.
 * - Every write needs a timeline, and returns a transaction id. We keep the
 *   undoable ones of the most recent sync so "Undo last sync" can revert it.
 * - Rate limit 1 req/s (burst 3): every call goes through a token bucket.
 */
import RNFS from 'react-native-fs';
import {md5} from 'js-md5';
import type {RemoteReminder} from './macServer';
import {requireInternet} from '../utils/permissions';
import {loadRtmKeys, RTM_KEYS_HELP} from './rtmKeys';
import {requireFileRead} from '../utils/permissions';
import {
  RTM_REST,
  TokenBucket,
  authUrl,
  decodeId,
  parseAdded,
  parseLists,
  parseTasks,
  signedQuery,
  undoableTransaction,
  unwrap,
  type Params,
  type RtmList,
} from './rtmCore';

const TIMEOUT_MS = 12000;
/** Writes further apart than this belong to different syncs (one sync < 60 s). */
const BATCH_GAP_MS = 90_000;

// Plugin-private storage. The SDK docs give this exact path as the one place a
// plugin may read and write without asking for a permission. If it turns out
// not to be writable on some firmware, fall back to the config folder.
const PRIVATE_DIR = '/data/data/com.ratta.supernote.pluginhost/files/plugins/ink2task001';
const FALLBACK_DIR = '/storage/emulated/0/MyStyle/Ink2Task';
const AUTH_FILE = 'rtm-auth.json';
const JOURNAL_FILE = 'rtm-journal.json';

export type RtmAuth = {token: string; username: string; fullname?: string};
type Journal = {timeline: string; lastWriteAt: number; transactions: string[]};

const md5hex = (s: string) => md5(s);
const bucket = new TokenBucket(3, 1);
let queue: Promise<unknown> = Promise.resolve();

// ---------------------------------------------------------------- storage

async function writeJson(name: string, data: unknown): Promise<void> {
  const json = JSON.stringify(data);
  try {
    if (!(await RNFS.exists(PRIVATE_DIR))) await RNFS.mkdir(PRIVATE_DIR);
    await RNFS.writeFile(`${PRIVATE_DIR}/${name}`, json, 'utf8');
    return;
  } catch (e) {
    console.log(`[Ink2Task] RTM: private dir not writable, using MyStyle: ${(e as Error)?.message}`);
  }
  if (!(await RNFS.exists(FALLBACK_DIR))) await RNFS.mkdir(FALLBACK_DIR);
  await RNFS.writeFile(`${FALLBACK_DIR}/${name}`, json, 'utf8');
}

async function readJson<T>(name: string): Promise<T | null> {
  for (const dir of [PRIVATE_DIR, FALLBACK_DIR]) {
    try {
      const p = `${dir}/${name}`;
      if (await RNFS.exists(p)) return JSON.parse(await RNFS.readFile(p, 'utf8')) as T;
    } catch {
      // try the next place
    }
  }
  return null;
}

async function deleteJson(name: string): Promise<void> {
  for (const dir of [PRIVATE_DIR, FALLBACK_DIR]) {
    try {
      const p = `${dir}/${name}`;
      if (await RNFS.exists(p)) await RNFS.unlink(p);
    } catch {
      // nothing to clean up there
    }
  }
}

let authCache: RtmAuth | null | undefined;

export async function loadRtmAuth(): Promise<RtmAuth | null> {
  if (authCache !== undefined) return authCache;
  authCache = await readJson<RtmAuth>(AUTH_FILE);
  return authCache;
}

async function token(): Promise<string> {
  const auth = await loadRtmAuth();
  if (!auth?.token) {
    throw new Error(
      'Remember The Milk is not connected. Open Settings and tap CONNECT REMEMBER THE MILK.',
    );
  }
  return auth.token;
}

// ---------------------------------------------------------------- transport

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function keysOrThrow() {
  let keys = await loadRtmKeys();
  if (!keys) {
    // rtm-keys.json lives in MyStyle, which needs the file-read permission.
    await requireFileRead().catch(() => {});
    keys = await loadRtmKeys();
  }
  if (!keys) throw new Error(RTM_KEYS_HELP);
  return keys;
}

async function rawCall(params: Params): Promise<any> {
  const keys = await keysOrThrow();
  await requireInternet();
  const query = signedQuery(
    {...params, api_key: keys.apiKey, format: 'json', v: '2'},
    keys.sharedSecret,
    md5hex,
  );
  for (let attempt = 0; ; attempt++) {
    const wait = bucket.take();
    if (wait > 0) await sleep(wait);
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => ctrl?.abort(), TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${RTM_REST}?${query}`, ctrl ? {signal: ctrl.signal} : {});
    } finally {
      clearTimeout(timer);
    }
    // 503 = over the rate limit. Back off once, then give up loudly.
    if (res.status === 503 && attempt === 0) {
      await sleep(2000);
      continue;
    }
    if (!res.ok) throw new Error(`Remember The Milk HTTP ${res.status}`);
    return unwrap(await res.json());
  }
}

/** All calls run one after another, so the rate limiter sees them in order. */
function call(params: Params): Promise<any> {
  const run = queue.then(() => rawCall(params));
  queue = run.catch(() => {});
  return run;
}

async function authed(method: string, params: Params = {}): Promise<any> {
  return call({method, auth_token: await token(), ...params});
}

// ---------------------------------------------------------------- login

/** Step 1: a fresh frob and the URL to approve it (shown as a QR code). */
export async function rtmStartLogin(): Promise<{frob: string; url: string}> {
  const rsp = await call({method: 'rtm.auth.getFrob'});
  const frob = String(rsp.frob);
  const keys = await keysOrThrow();
  return {frob, url: authUrl(keys.apiKey, keys.sharedSecret, frob, md5hex)};
}

/** Step 2, after the user approved on their phone: trade the frob for a token. */
export async function rtmFinishLogin(frob: string): Promise<RtmAuth> {
  let rsp: any;
  try {
    rsp = await call({method: 'rtm.auth.getToken', frob});
  } catch (e: any) {
    if (/error 101\b/.test(e?.message || '')) {
      throw new Error('Not approved yet. Scan the code, tap "OK, I\'ll allow it" on the RTM page, then try again.');
    }
    throw e;
  }
  const auth: RtmAuth = {
    token: String(rsp.auth?.token),
    username: String(rsp.auth?.user?.username ?? ''),
    fullname: rsp.auth?.user?.fullname ? String(rsp.auth.user.fullname) : undefined,
  };
  if (!auth.token || auth.token === 'undefined') throw new Error('Remember The Milk returned no token');
  await writeJson(AUTH_FILE, auth);
  authCache = auth;
  return auth;
}

export async function rtmLogout(): Promise<void> {
  authCache = null;
  await deleteJson(AUTH_FILE);
  await deleteJson(JOURNAL_FILE);
}

// ---------------------------------------------------------------- timeline + undo

let journal: Journal | null | undefined;

async function loadJournal(): Promise<Journal | null> {
  if (journal === undefined) journal = await readJson<Journal>(JOURNAL_FILE);
  return journal;
}

/**
 * The timeline for this write. A write more than BATCH_GAP_MS after the
 * previous one starts a new timeline, so one timeline = one sync, and "undo
 * last sync" means "undo everything on the newest timeline".
 */
async function timelineForWrite(): Promise<string> {
  const j = await loadJournal();
  if (j && Date.now() - j.lastWriteAt < BATCH_GAP_MS) return j.timeline;
  const rsp = await authed('rtm.timelines.create');
  journal = {timeline: String(rsp.timeline), lastWriteAt: Date.now(), transactions: []};
  await writeJson(JOURNAL_FILE, journal).catch(() => {});
  return journal.timeline;
}

async function write(method: string, params: Params): Promise<any> {
  const timeline = await timelineForWrite();
  const rsp = await authed(method, {timeline, ...params});
  const tx = undoableTransaction(rsp);
  if (journal) {
    journal.lastWriteAt = Date.now();
    if (tx) journal.transactions.push(tx);
    await writeJson(JOURNAL_FILE, journal).catch(() => {});
  }
  return rsp;
}

/** How many changes the last sync made that can still be undone. */
export async function rtmUndoableCount(): Promise<number> {
  return (await loadJournal())?.transactions.length ?? 0;
}

/** Reverts every undoable change of the most recent sync, newest first. */
export async function rtmUndoLastSync(): Promise<{undone: number; failed: number}> {
  const j = await loadJournal();
  if (!j || j.transactions.length === 0) return {undone: 0, failed: 0};
  let undone = 0;
  let failed = 0;
  for (const tx of [...j.transactions].reverse()) {
    try {
      await authed('rtm.transactions.undo', {timeline: j.timeline, transaction_id: tx});
      undone++;
    } catch (e: any) {
      console.log(`[Ink2Task] RTM undo of ${tx} failed: ${e?.message}`);
      failed++;
    }
  }
  // Force the next write onto a fresh timeline, and forget what was undone.
  journal = {timeline: j.timeline, lastWriteAt: 0, transactions: []};
  await writeJson(JOURNAL_FILE, journal).catch(() => {});
  return {undone, failed};
}

// ---------------------------------------------------------------- tasks

let listCache: {at: number; lists: RtmList[]} | null = null;

async function lists(): Promise<RtmList[]> {
  // One sync asks for the list id several times; the 1 req/s limit makes each
  // repeat cost a second, so keep them for a minute.
  if (listCache && Date.now() - listCache.at < 60_000) return listCache.lists;
  const result = parseLists(await authed('rtm.lists.getList'));
  listCache = {at: Date.now(), lists: result};
  return result;
}

async function listId(name: string): Promise<string> {
  const want = name.trim();
  const all = await lists();
  const match =
    all.find(l => l.name === want) ?? all.find(l => l.name.toLowerCase() === want.toLowerCase());
  if (!match) throw new Error(`No Remember The Milk list named "${name}" was found`);
  return match.id;
}

/** List names for the plugin's list picker. */
export async function rtmLists(): Promise<string[]> {
  listCache = null; // the picker should always show the current lists
  return (await lists()).map(l => l.name).sort((a, b) => a.localeCompare(b));
}

/** Open tasks in the named list. */
export async function rtmReminders(listName: string): Promise<RemoteReminder[]> {
  const id = await listId(listName);
  const rsp = await authed('rtm.tasks.getList', {list_id: id, filter: 'status:incomplete'});
  return parseTasks(rsp);
}

/**
 * Creates a task with Smart Add on, so "Call Peyo ^tomorrow !1 #work" gets its
 * date, priority and tag from RTM. A handwritten DUE cell (`due`) wins over a
 * date written in the text.
 */
export async function rtmCreate(
  listName: string,
  title: string,
  due?: string | null,
  parentId?: string,
): Promise<{id: string; title: string}> {
  const list_id = await listId(listName);
  const base: Params = {list_id, name: title, parse: '1'};
  let rsp: any;
  if (parentId) {
    try {
      rsp = await write('rtm.tasks.add', {...base, parent_task_id: decodeId(parentId).task_id});
    } catch (e: any) {
      // Subtasks are an RTM Pro feature. Without Pro, still create the task.
      console.log(`[Ink2Task] RTM subtask refused (${e?.message}); adding as a normal task`);
      rsp = await write('rtm.tasks.add', base);
    }
  } else {
    rsp = await write('rtm.tasks.add', base);
  }
  const added = parseAdded(rsp);
  if (due) await rtmSetDue(added.id, due);
  return {id: added.id, title: added.title || title};
}

/** Sets a due date ("YYYY-MM-DD", or "YYYY-MM-DDTHH:MM"). */
export async function rtmSetDue(id: string, due: string): Promise<void> {
  const hasTime = due.includes('T');
  await write('rtm.tasks.setDueDate', {
    ...decodeId(id),
    due: hasTime ? due.replace('T', ' ') : due,
    has_due_time: hasTime ? '1' : '0',
    parse: '1',
  });
}

export async function rtmComplete(ids: string[]): Promise<{completed: string[]; failed: string[]}> {
  const completed: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await write('rtm.tasks.complete', decodeId(id));
      completed.push(id);
    } catch (e: any) {
      console.log(`[Ink2Task] RTM complete ${id} failed: ${e?.message}`);
      failed.push(id);
    }
  }
  return {completed, failed};
}

export async function rtmUncomplete(ids: string[]): Promise<{uncompleted: string[]; failed: string[]}> {
  const uncompleted: string[] = [];
  const failed: string[] = [];
  for (const id of ids) {
    try {
      await write('rtm.tasks.uncomplete', decodeId(id));
      uncompleted.push(id);
    } catch {
      failed.push(id);
    }
  }
  return {uncompleted, failed};
}

/** Confirms the saved login still works (used by Test connection). */
export async function rtmCheck(): Promise<void> {
  await authed('rtm.auth.checkToken');
}
