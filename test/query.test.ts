import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildQuery } from '../src/query.ts';

describe('list filters', () => {
  it('lists the inbox when nothing is asked for', () => {
    assert.deepEqual(buildQuery({}), { q: 'in:inbox', spamTrash: false });
  });

  it('adds every filter to the search, quoting where needed', () => {
    const { q } = buildQuery({
      query: 'invoice',
      from: ['alice@x.com', 'Bob Smith'],
      subject: 'Q3 report',
      after: '2026-12-1',
      before: '30d',
      label: ['To do'],
      category: 'Updates',
      unread: true,
      attachment: true,
      larger: '5m',
    });
    assert.equal(q, 'invoice from:(alice@x.com OR "Bob Smith") subject:"Q3 report" after:2026/12/01 older_than:30d label:"To do" category:updates is:unread has:attachment larger:5M');
  });

  it('turns an age into newer_than', () => {
    assert.equal(buildQuery({ after: '2d' }).q, 'newer_than:2d');
  });

  it('searches spam and trash only when asked', () => {
    assert.deepEqual(buildQuery({ in: 'trash' }), { q: 'in:trash', spamTrash: true });
    assert.deepEqual(buildQuery({ in: 'starred' }), { q: 'is:starred', spamTrash: false });
  });

  it('rejects what Gmail would not understand', () => {
    assert.throws(() => buildQuery({ after: 'last tuesday' }), /date like 2026-12-01/);
    assert.throws(() => buildQuery({ in: 'archive' }), /--in is one of/);
    assert.throws(() => buildQuery({ category: 'work' }), /--category/);
  });
});
