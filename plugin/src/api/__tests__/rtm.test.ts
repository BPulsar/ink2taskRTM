/**
 * The RTM client end to end against an in-memory fake of RTM's REST API.
 * The fake checks every request's api_sig exactly as RTM does, so a signing
 * mistake fails here instead of on the device.
 */
import {md5} from 'js-md5';

jest.mock('../../utils/permissions', () => ({
  requireInternet: async () => {},
  requireFileRead: async () => {},
}));

let RNFS: any;

type Task = {list: string; series: string; id: string; name: string; due: string; completed: string; parent?: string};

function fakeRtm() {
  const state = {
    approved: false,
    tasks: [] as Task[],
    nextId: 100,
    timelines: 0,
    tx: new Map<string, () => void>(),
    calls: [] as string[],
  };
  state.tasks.push({list: '1', series: '11', id: '111', name: 'Existing', due: '', completed: ''});

  const ok = (body: object) => ({ok: true, status: 200, json: async () => ({rsp: {stat: 'ok', ...body}})});
  const fail = (code: string, msg: string) => ({
    ok: true,
    status: 200,
    json: async () => ({rsp: {stat: 'fail', err: {code, msg}}}),
  });

  const fetchImpl = async (url: string) => {
    const q = Object.fromEntries((new URL(url) as any).searchParams.entries()) as Record<string, string>;
    const {api_sig, ...rest} = q;
    const expected = md5('testsecret' + Object.keys(rest).sort().map(k => k + rest[k]).join(''));
    if (api_sig !== expected) return fail('96', 'Invalid signature');
    if (q.format !== 'json' || q.v !== '2') return fail('112', 'bad format');
    state.calls.push(q.method);
    const needsAuth = !['rtm.auth.getFrob', 'rtm.auth.getToken'].includes(q.method);
    if (needsAuth && q.auth_token !== 'TOKEN') return fail('98', 'Login failed / Invalid auth token');
    const find = () => state.tasks.find(t => t.list === q.list_id && t.series === q.taskseries_id && t.id === q.task_id);
    const txOk = (undo: () => void) => {
      const id = String(state.nextId++);
      state.tx.set(id, undo);
      return {id, undoable: '1'};
    };
    switch (q.method) {
      case 'rtm.auth.getFrob':
        return ok({frob: 'FROB1'});
      case 'rtm.auth.getToken':
        return state.approved && q.frob === 'FROB1'
          ? ok({auth: {token: 'TOKEN', perms: 'delete', user: {id: '1', username: 'noel', fullname: 'Noel'}}})
          : fail('101', 'Invalid frob - did you authenticate?');
      case 'rtm.auth.checkToken':
        return ok({auth: {token: 'TOKEN'}});
      case 'rtm.lists.getList':
        return ok({lists: {list: [{id: '1', name: 'Inbox', deleted: '0', locked: '1', archived: '0', smart: '0'}]}});
      case 'rtm.timelines.create':
        state.timelines++;
        return ok({timeline: `TL${state.timelines}`});
      case 'rtm.tasks.getList': {
        const open = state.tasks.filter(t => t.list === q.list_id && !t.completed);
        return ok({
          tasks: {
            list: {
              id: q.list_id,
              taskseries: open.map(t => ({
                id: t.series,
                name: t.name,
                ...(t.parent ? {parent_task_id: t.parent} : {}),
                task: {id: t.id, due: t.due, has_due_time: '0', priority: 'N', completed: '', deleted: ''},
              })),
            },
          },
        });
      }
      case 'rtm.tasks.add': {
        if (!q.timeline) return fail('300', 'Timeline invalid or not provided');
        const id = String(state.nextId++);
        // Smart Add: strip a trailing "^tomorrow" like RTM would.
        const name = q.parse === '1' ? q.name.replace(/\s*\^\S+/, '') : q.name;
        const t: Task = {list: q.list_id, series: `s${id}`, id, name, due: '', completed: '', parent: q.parent_task_id};
        state.tasks.push(t);
        return ok({
          transaction: txOk(() => (state.tasks = state.tasks.filter(x => x !== t))),
          list: {id: t.list, taskseries: {id: t.series, name: t.name, task: {id: t.id}}},
        });
      }
      case 'rtm.tasks.setDueDate': {
        const t = find();
        if (!t) return fail('340', 'task not found');
        const old = t.due;
        t.due = new Date(`${q.due}T00:00:00`).toISOString();
        return ok({transaction: txOk(() => (t.due = old))});
      }
      case 'rtm.tasks.complete': {
        const t = find();
        if (!t) return fail('340', 'task not found');
        t.completed = 'yes';
        return ok({transaction: txOk(() => (t.completed = ''))});
      }
      case 'rtm.tasks.uncomplete': {
        const t = find();
        if (!t) return fail('340', 'task not found');
        t.completed = '';
        return ok({transaction: {id: String(state.nextId++), undoable: '0'}});
      }
      case 'rtm.transactions.undo': {
        const undo = state.tx.get(q.transaction_id);
        if (!undo) return fail('360', 'Transaction invalid');
        undo();
        state.tx.delete(q.transaction_id);
        return ok({});
      }
    }
    return fail('112', `Method "${q.method}" not found`);
  };
  return {state, fetchImpl};
}

describe('RTM client against a fake RTM', () => {
  let fake: ReturnType<typeof fakeRtm>;
  let rtm: typeof import('../rtm');

  beforeEach(() => {
    jest.resetModules();
    RNFS = require('react-native-fs');
    RNFS.__reset();
    RNFS.writeFile(
      '/storage/emulated/0/MyStyle/Ink2Task/rtm-keys.json',
      JSON.stringify({apiKey: 'testkey', sharedSecret: ' testsecret\n'}),
    );
    fake = fakeRtm();
    (global as any).fetch = jest.fn(fake.fetchImpl);
    jest.useFakeTimers({doNotFake: ['nextTick', 'setImmediate']});
    rtm = require('../rtm');
  });

  afterEach(() => jest.useRealTimers());

  /** Runs a promise while fast-forwarding the rate limiter's sleeps. */
  async function run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    let value: T;
    let error: unknown;
    p.then(v => ((value = v), (done = true)), e => ((error = e), (done = true)));
    while (!done) {
      await jest.advanceTimersByTimeAsync(500);
    }
    if (error) throw error;
    return value!;
  }

  it('logs in with frob -> approval -> token, and stores it privately', async () => {
    const {frob, url} = await run(rtm.rtmStartLogin());
    expect(frob).toBe('FROB1');
    expect(url).toMatch(/^https:\/\/www\.rememberthemilk\.com\/services\/auth\/\?/);
    await expect(run(rtm.rtmFinishLogin(frob))).rejects.toThrow(/Not approved yet/);
    fake.state.approved = true;
    const auth = await run(rtm.rtmFinishLogin(frob));
    expect(auth).toEqual({token: 'TOKEN', username: 'noel', fullname: 'Noel'});
    const stored = Object.keys(RNFS.__dump());
    expect(stored).toContain('/data/data/com.ratta.supernote.pluginhost/files/plugins/ink2task001/rtm-auth.json');
  });

  async function login() {
    fake.state.approved = true;
    await run(rtm.rtmFinishLogin('FROB1'));
  }

  it('explains a missing rtm-keys.json', async () => {
    RNFS.__reset();
    await expect(run(rtm.rtmStartLogin())).rejects.toThrow(/rtm-keys\.json/);
  });

  it('says "not connected" before login', async () => {
    await expect(run(rtm.rtmReminders('Inbox'))).rejects.toThrow(/not connected/);
  });

  it('lists, reads, adds (Smart Add + due), completes, and undoes a sync', async () => {
    await login();
    expect(await run(rtm.rtmLists())).toEqual(['Inbox']);
    const before = await run(rtm.rtmReminders('inbox')); // case-insensitive list match
    expect(before.map(t => t.title)).toEqual(['Existing']);

    const added = await run(rtm.rtmCreate('Inbox', 'Call Peyo ^tomorrow', '2026-12-14'));
    expect(added.title).toBe('Call Peyo');
    const child = await run(rtm.rtmCreate('Inbox', 'Bring cables', null, added.id));
    const done = await run(rtm.rtmComplete([before[0].id]));
    expect(done).toEqual({completed: [before[0].id], failed: []});

    const after = await run(rtm.rtmReminders('Inbox'));
    expect(after.map(t => t.title).sort()).toEqual(['Bring cables', 'Call Peyo']);
    expect(after.find(t => t.title === 'Call Peyo')?.due).toBe('2026-12-14');
    expect(after.find(t => t.id === child.id)?.parentId).toBe(added.id);

    // All writes were one sync: one timeline, 4 undoable changes (add, due, add, complete).
    expect(fake.state.timelines).toBe(1);
    expect(await rtm.rtmUndoableCount()).toBe(4);
    const undo = await run(rtm.rtmUndoLastSync());
    expect(undo).toEqual({undone: 4, failed: 0});
    expect((await run(rtm.rtmReminders('Inbox'))).map(t => t.title)).toEqual(['Existing']);
    expect(await rtm.rtmUndoableCount()).toBe(0);
  });

  it('starts a new timeline for a write after a long gap', async () => {
    await login();
    await run(rtm.rtmCreate('Inbox', 'A'));
    await jest.advanceTimersByTimeAsync(120_000);
    await run(rtm.rtmCreate('Inbox', 'B'));
    expect(fake.state.timelines).toBe(2);
    expect(await rtm.rtmUndoableCount()).toBe(1); // only B belongs to the last sync
  });

  it('reports a missing list in the wording the plugin recognises', async () => {
    await login();
    await expect(run(rtm.rtmReminders('Errands'))).rejects.toThrow(
      'No Remember The Milk list named "Errands" was found',
    );
    const {isListMissingError} = require('../../utils/listMatch');
    expect(isListMissingError('No Remember The Milk list named "Errands" was found')).toBe(true);
  });

  it('keeps requests within the rate limit', async () => {
    await login();
    const t0 = Date.now();
    const stamps: number[] = [];
    (global as any).fetch = jest.fn(async (url: string) => {
      stamps.push(Date.now() - t0);
      return fake.fetchImpl(url);
    });
    await run(Promise.all([1, 2, 3, 4, 5, 6].map(() => rtm.rtmCheck())));
    // burst of 3 (login used 1), then about 1 per second
    expect(stamps.length).toBe(6);
    expect(stamps[5] - stamps[0]).toBeGreaterThanOrEqual(3000);
  });

  it('logout forgets the token', async () => {
    await login();
    await rtm.rtmLogout();
    await expect(run(rtm.rtmCheck())).rejects.toThrow(/not connected/);
  });
});
