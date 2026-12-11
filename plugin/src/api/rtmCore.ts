/**
 * Remember The Milk: pure logic (signing, id encoding, response parsing).
 *
 * Kept free of React Native / sn-plugin-lib imports so Jest can test it -- see
 * the note in serverFeatures.ts about the SDK's ESM. The network half lives in
 * rtm.ts.
 *
 * API reference: https://www.rememberthemilk.com/services/api/
 * - Every signed call carries api_sig = md5(shared_secret + k1v1k2v2...) with
 *   the keys sorted alphabetically and the values NOT url-encoded.
 * - We ask for format=json and v=2 (v2 adds parent_task_id for subtasks).
 */
import type {RemoteReminder} from './macServer';

export const RTM_REST = 'https://api.rememberthemilk.com/services/rest/';
export const RTM_AUTH = 'https://www.rememberthemilk.com/services/auth/';

export type Params = Record<string, string>;
export type Md5 = (s: string) => string;

/** api_sig for a parameter set (keys sorted, values raw, secret first). */
export function signParams(params: Params, secret: string, md5: Md5): string {
  const keys = Object.keys(params).sort();
  let s = secret;
  for (const k of keys) s += k + params[k];
  return md5(s);
}

/** Query string with the signature appended. */
export function signedQuery(params: Params, secret: string, md5: Md5): string {
  const sig = signParams(params, secret, md5);
  const all: Params = {...params, api_sig: sig};
  return Object.keys(all)
    .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(all[k])}`)
    .join('&');
}

/** The URL the user opens (via QR code) to approve this plugin for a frob. */
export function authUrl(apiKey: string, secret: string, frob: string, md5: Md5): string {
  return `${RTM_AUTH}?${signedQuery({api_key: apiKey, perms: 'delete', frob}, secret, md5)}`;
}

/**
 * RTM identifies a task by THREE ids (list, task series, task). The rest of the
 * plugin wants one string, so they travel together as "list:series:task".
 */
export function encodeId(listId: string, seriesId: string, taskId: string): string {
  return `${listId}:${seriesId}:${taskId}`;
}

export function decodeId(id: string): {list_id: string; taskseries_id: string; task_id: string} {
  const [list_id, taskseries_id, task_id] = id.split(':');
  if (!list_id || !taskseries_id || !task_id) {
    throw new Error(`Not a Remember The Milk task id: "${id}"`);
  }
  return {list_id, taskseries_id, task_id};
}

/**
 * RTM's JSON is converted from XML, so a child that occurs once may arrive as a
 * bare object instead of a one-item array, and an empty one may be missing.
 */
export function arr<T>(x: T | T[] | undefined | null): T[] {
  if (x === undefined || x === null || (x as any) === '') return [];
  return Array.isArray(x) ? x : [x];
}

/** Throws on stat="fail" with RTM's own code and message. */
export function unwrap(json: any): any {
  const rsp = json?.rsp;
  if (!rsp) throw new Error('Remember The Milk sent an unreadable response');
  if (rsp.stat !== 'ok') {
    const code = rsp.err?.code ?? '?';
    const msg = rsp.err?.msg ?? 'unknown error';
    throw new Error(`Remember The Milk error ${code}: ${msg}`);
  }
  return rsp;
}

/** True for RTM's "Login failed / Invalid auth token" (code 98). */
export function isRtmAuthError(message: string): boolean {
  return /Remember The Milk error 98\b/.test(message) || /Remember The Milk is not connected/.test(message);
}

export type RtmList = {id: string; name: string};

/**
 * Lists a task can be added to: not deleted, not archived, not smart lists
 * (smart lists are saved searches and refuse new tasks), and not the locked
 * "Sent" list.
 */
export function parseLists(rsp: any): RtmList[] {
  return arr<any>(rsp?.lists?.list)
    .filter(
      l =>
        l &&
        l.deleted !== '1' &&
        l.archived !== '1' &&
        l.smart !== '1' &&
        !(l.locked === '1' && l.name === 'Sent'),
    )
    .map(l => ({id: String(l.id), name: String(l.name)}));
}

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * RTM sends dues in UTC. A date-only due is midnight in the account's time
 * zone, expressed in UTC (Zurich's 12 Dec arrives as "2026-12-11T23:00:00Z"),
 * so it must be read back in LOCAL time or every date lands a day early.
 */
export function rtmDueToLocal(due: string, hasTime: boolean): string | null {
  if (!due) return null;
  const d = new Date(due);
  if (isNaN(d.getTime())) return null;
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return hasTime ? `${date}T${pad(d.getHours())}:${pad(d.getMinutes())}` : date;
}

/**
 * Open tasks from rtm.tasks.getList, in the plugin's RemoteReminder shape.
 *
 * RTM has no manual order, so tasks are sorted the way its own default view
 * does: priority, then due date (undated last), then name.
 */
export function parseTasks(rsp: any): RemoteReminder[] {
  type Row = RemoteReminder & {_taskId: string; _parentTaskId?: string};
  const rows: Row[] = [];
  for (const list of arr<any>(rsp?.tasks?.list)) {
    for (const series of arr<any>(list?.taskseries)) {
      for (const task of arr<any>(series?.task)) {
        if (!task || task.completed || task.deleted) continue;
        const row: Row = {
          id: encodeId(String(list.id), String(series.id), String(task.id)),
          title: String(series.name ?? '').trim() || '(untitled)',
          _taskId: String(task.id),
        };
        const due = rtmDueToLocal(task.due || '', task.has_due_time === '1');
        if (due) row.due = due;
        if (task.priority === '1' || task.priority === '2' || task.priority === '3') {
          row.priority = Number(task.priority) as 1 | 2 | 3;
        }
        if (series.parent_task_id) row._parentTaskId = String(series.parent_task_id);
        rows.push(row);
      }
    }
  }
  // parent_task_id names the parent's TASK id; the page needs the parent's full id.
  const byTaskId = new Map(rows.map(r => [r._taskId, r.id]));
  for (const r of rows) {
    const parent = r._parentTaskId ? byTaskId.get(r._parentTaskId) : undefined;
    if (parent) r.parentId = parent;
  }
  rows.sort((a, b) => {
    const pa = a.priority ?? 9;
    const pb = b.priority ?? 9;
    if (pa !== pb) return pa - pb;
    const da = a.due ?? '9999';
    const db = b.due ?? '9999';
    if (da !== db) return da < db ? -1 : 1;
    return a.title.localeCompare(b.title);
  });
  return rows.map(({_taskId, _parentTaskId, ...r}) => r);
}

/** The new task from rtm.tasks.add (list/series/task ids + RTM's stored name). */
export function parseAdded(rsp: any): {id: string; title: string} {
  const list = rsp?.list;
  const series = arr<any>(list?.taskseries)[0];
  const task = arr<any>(series?.task)[0];
  if (!list?.id || !series?.id || !task?.id) {
    throw new Error('Remember The Milk did not return the new task');
  }
  return {id: encodeId(String(list.id), String(series.id), String(task.id)), title: String(series.name ?? '')};
}

/** The undoable transaction id of a write call, if RTM says it can be undone. */
export function undoableTransaction(rsp: any): string | null {
  const t = rsp?.transaction;
  return t?.id && t.undoable === '1' ? String(t.id) : null;
}

/**
 * Token bucket for RTM's rate limit: 1 request/second on average, bursts of 3
 * (https://www.rememberthemilk.com/services/api/ratelimit.rtm). Going well over
 * gets HTTP 503, so every call waits for a token first.
 */
export class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly capacity = 3,
    private readonly perSecond = 1,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.tokens = capacity;
    this.last = now();
  }
  /** Milliseconds to wait before the next request may go (0 = now); takes the token. */
  take(): number {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.perSecond);
    this.last = t;
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 0;
    }
    const wait = ((1 - this.tokens) / this.perSecond) * 1000;
    this.tokens -= 1; // borrowed against the wait
    return Math.ceil(wait);
  }
}
