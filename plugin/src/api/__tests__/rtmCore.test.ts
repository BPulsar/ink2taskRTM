import {md5} from 'js-md5';
import {
  signParams,
  authUrl,
  encodeId,
  decodeId,
  parseLists,
  parseTasks,
  parseAdded,
  rtmDueToLocal,
  undoableTransaction,
  unwrap,
  isRtmAuthError,
  TokenBucket,
} from '../rtmCore';

describe('signing', () => {
  it('matches the worked example in the RTM docs', () => {
    // https://www.rememberthemilk.com/services/api/authentication.rtm
    expect(signParams({yxz: 'foo', feg: 'bar', abc: 'baz'}, 'BANANAS', md5)).toBe(
      md5('BANANASabcbazfegbaryxzfoo'),
    );
    expect(md5('BANANASabcbazfegbaryxzfoo')).toBe('82044aae4dd676094f23f1ec152159ba');
  });

  it('signs raw (not url-encoded) UTF-8 values', () => {
    expect(signParams({name: 'Grüezi & co'}, 's', md5)).toBe(md5('snameGrüezi & co'));
  });

  it('builds an auth URL carrying frob, perms and signature', () => {
    const url = authUrl('KEY', 'SECRET', 'FROB', md5);
    expect(url).toContain('api_key=KEY');
    expect(url).toContain('perms=delete');
    expect(url).toContain('frob=FROB');
    expect(url).toContain(`api_sig=${md5('SECRETapi_keyKEYfrobFROBpermsdelete')}`);
  });
});

describe('ids', () => {
  it('round-trips the three RTM ids', () => {
    expect(decodeId(encodeId('1', '22', '333'))).toEqual({
      list_id: '1',
      taskseries_id: '22',
      task_id: '333',
    });
  });
  it('rejects foreign ids', () => {
    expect(() => decodeId('abc')).toThrow(/Not a Remember The Milk task id/);
  });
});

describe('responses', () => {
  it('throws RTM errors with their code', () => {
    expect(() => unwrap({rsp: {stat: 'fail', err: {code: '98', msg: 'Invalid auth token'}}})).toThrow(
      'Remember The Milk error 98: Invalid auth token',
    );
    expect(isRtmAuthError('Remember The Milk error 98: Invalid auth token')).toBe(true);
    expect(isRtmAuthError('Remember The Milk error 4040: x')).toBe(false);
  });

  it('keeps only lists a task can be added to', () => {
    const rsp = {
      lists: {
        list: [
          {id: '1', name: 'Inbox', deleted: '0', locked: '1', archived: '0', smart: '0'},
          {id: '2', name: 'Sent', deleted: '0', locked: '1', archived: '0', smart: '0'},
          {id: '3', name: 'Work', deleted: '0', locked: '0', archived: '0', smart: '0'},
          {id: '4', name: 'Old', deleted: '0', locked: '0', archived: '1', smart: '0'},
          {id: '5', name: 'This week', deleted: '0', locked: '0', archived: '0', smart: '1'},
          {id: '6', name: 'Gone', deleted: '1', locked: '0', archived: '0', smart: '0'},
        ],
      },
    };
    expect(parseLists(rsp).map(l => l.name)).toEqual(['Inbox', 'Work']);
  });

  it('accepts a single list as a bare object', () => {
    expect(parseLists({lists: {list: {id: '1', name: 'Inbox'}}})).toEqual([{id: '1', name: 'Inbox'}]);
  });

  it('reads date-only dues in local time', () => {
    const local = new Date(2026, 11, 12, 0, 0, 0); // 12 Dec, local midnight
    expect(rtmDueToLocal(local.toISOString(), false)).toBe('2026-12-12');
    const withTime = new Date(2026, 11, 12, 14, 30, 0);
    expect(rtmDueToLocal(withTime.toISOString(), true)).toBe('2026-12-12T14:30');
    expect(rtmDueToLocal('', false)).toBeNull();
  });

  it('parses tasks: skips completed, maps priority, links subtasks, sorts', () => {
    const due = new Date(2026, 11, 12).toISOString();
    const rsp = {
      tasks: {
        list: {
          id: '10',
          taskseries: [
            {id: '100', name: 'Plain', task: {id: '1000', due: '', has_due_time: '0', priority: 'N', completed: '', deleted: ''}},
            {id: '101', name: 'Urgent', task: [{id: '1001', due, has_due_time: '0', priority: '1', completed: '', deleted: ''}]},
            {id: '102', name: 'Done', task: {id: '1002', due: '', priority: 'N', completed: '2026-12-01T10:00:00Z', deleted: ''}},
            {id: '103', name: 'Child', parent_task_id: '1001', task: {id: '1003', due: '', priority: 'N', completed: '', deleted: ''}},
          ],
        },
      },
    };
    const out = parseTasks(rsp);
    expect(out.map(t => t.title)).toEqual(['Urgent', 'Child', 'Plain']);
    expect(out[0]).toEqual({id: '10:101:1001', title: 'Urgent', due: '2026-12-12', priority: 1});
    expect(out[1].parentId).toBe('10:101:1001');
    expect(out.find(t => t.title === 'Done')).toBeUndefined();
  });

  it('returns no tasks for an empty list', () => {
    expect(parseTasks({tasks: {rev: 'x'}})).toEqual([]);
  });

  it('reads the added task and its transaction', () => {
    const rsp = {
      transaction: {id: '555', undoable: '1'},
      list: {id: '10', taskseries: {id: '200', name: 'Call Peyo', task: {id: '2000'}}},
    };
    expect(parseAdded(rsp)).toEqual({id: '10:200:2000', title: 'Call Peyo'});
    expect(undoableTransaction(rsp)).toBe('555');
    expect(undoableTransaction({transaction: {id: '1', undoable: '0'}})).toBeNull();
  });
});

describe('TokenBucket', () => {
  it('allows a burst of 3, then 1 per second', () => {
    let t = 0;
    const b = new TokenBucket(3, 1, () => t);
    expect([b.take(), b.take(), b.take()]).toEqual([0, 0, 0]);
    expect(b.take()).toBe(1000);
    t = 1000;
    expect(b.take()).toBe(1000); // the borrowed token was paid back by this second
    t = 5000;
    expect(b.take()).toBe(0);
  });
});
