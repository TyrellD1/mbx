import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { main } from '../src/commands.ts';
import { loadConfig, SCOPES } from '../src/config.ts';
import { parseBuilt } from '../src/mime.ts';
import { memoryStore } from '../src/store.ts';
import { configWith, fakeGoogle, ME, message, storeWith, testDeps } from './helpers.ts';

const rawOf = (body: string | null) => parseBuilt(Buffer.from((JSON.parse(body ?? '{}') as { raw?: string; message?: { raw: string } }).raw ?? JSON.parse(body ?? '{}').message.raw, 'base64url').toString('utf8'));

const LABELS = {
  labels: [
    { id: 'INBOX', name: 'INBOX', type: 'system' },
    { id: 'UNREAD', name: 'UNREAD', type: 'system' },
    { id: 'Label_1', name: 'Receipts', type: 'user' },
  ],
};

const lunchThread = {
  id: 't1',
  messages: [
    message('m1', 't1', { From: 'Alice <alice@x.com>', To: ME, Cc: 'Carol <carol@x.com>', Subject: 'Lunch', 'Message-ID': '<m1@x>' }, { body: 'Lunch on Thursday?' }),
    message('m2', 't1', { From: `Me <${ME}>`, To: 'Alice <alice@x.com>', Subject: 'Re: Lunch', 'Message-ID': '<m2@x>', References: '<m1@x>' }, { labels: ['SENT'], body: 'Yes!\n\nOn Tue, Dec 1, 2026 Alice <alice@x.com> wrote:\n> Lunch on Thursday?' }),
    message('m3', 't1', { From: 'Alice <alice@x.com>', 'Reply-To': 'Alice Work <alice@work.com>', To: `${ME}, Bob <bob@x.com>`, Cc: 'carol@x.com', Subject: 'Re: Lunch', 'Message-ID': '<m3@x>', References: '<m1@x> <m2@x>' }, { labels: ['INBOX', 'UNREAD'], body: 'Great, noon?' }),
  ],
};

describe('help', () => {
  it('prints help with no command, and for one command', async () => {
    const t = testDeps();
    assert.equal(await main([], t.deps), 0);
    assert.match(t.text(), /Usage\n {2}mbx <command>/);
    const one = testDeps();
    assert.equal(await main(['help', 'send'], one.deps), 0);
    assert.match(one.text(), /Usage: mbx send/);
    const flag = testDeps();
    assert.equal(await main(['list', '--help'], flag.deps), 0);
    assert.match(flag.text(), /Usage: mbx list/);
  });

  it('exits 2 for a wrong command or option, with a suggestion', async () => {
    const t = testDeps();
    assert.equal(await main(['lst'], t.deps), 2);
    assert.match(t.err.join('\n'), /Did you mean mbx list\?/);
    const dash = testDeps();
    assert.equal(await main(['list', '-label:spam'], dash.deps), 2);
    assert.match(dash.err.join('\n'), /mbx list -- -label:spam/);
  });

  it('says how to start when there are no accounts, as JSON for agents', async () => {
    const t = testDeps({ config: null });
    assert.equal(await main(['list', '--json'], t.deps), 1);
    assert.deepEqual(t.json(), { error: { code: 'no_accounts', message: 'No accounts yet. Connect one: mbx oauth you@gmail.com' } });
  });
});

describe('list and read', () => {
  const routes = {
    'GET /labels': LABELS,
    'GET /threads?': { threads: [{ id: 't1' }], nextPageToken: 'p2' },
    'GET /threads/t1?': lunchThread,
  };

  it('lists the inbox by default, with who wrote and the next page', async () => {
    const google = fakeGoogle(routes);
    const t = testDeps({ fetch: google.fetch });
    assert.equal(await main(['list', '-n', '1'], t.deps), 0);
    assert.match(google.gmailCalls().find((c) => c.url.includes('/threads?'))!.url, /maxResults=1&q=in%3Ainbox/);
    assert.match(t.text(), /\* t1 +Dec 5 +Alice, me \(3\) +Lunch/);
    assert.match(t.text(), /More: add --page p2/);
  });

  it('gives agents JSON', async () => {
    const t = testDeps({ fetch: fakeGoogle(routes).fetch });
    assert.equal(await main(['list', '--unread', '--json'], t.deps), 0);
    const out = t.json();
    assert.equal(out.query, 'is:unread');
    assert.equal(out.items[0].id, 't1');
    assert.equal(out.items[0].unread, true);
    assert.deepEqual(out.items[0].participants, ['Alice', 'me']);
    assert.equal(out.next, 'p2');
  });

  it('reads a thread oldest first, cutting quoted text', async () => {
    const t = testDeps({ fetch: fakeGoogle(routes).fetch });
    assert.equal(await main(['read', 't1', '--json'], t.deps), 0);
    const view = t.json();
    assert.equal(view.subject, 'Lunch');
    assert.deepEqual(
      view.messages.map((m: { id: string; sent: boolean; body: string }) => [m.id, m.sent, m.body]),
      [
        ['m1', false, 'Lunch on Thursday?'],
        ['m2', true, 'Yes!'],
        ['m3', false, 'Great, noon?'],
      ],
    );
    assert.equal(view.messages[1].quotedCut, true);
    const last = testDeps({ fetch: fakeGoogle(routes).fetch });
    assert.equal(await main(['read', 't1', '--last', '1'], last.deps), 0);
    assert.match(last.text(), /3 messages \(showing the last 1\)/);
    assert.match(last.text(), /── 3 of 3 · unread/);
  });

  it('reads a message id when there is no thread by that id', async () => {
    const t = testDeps({ fetch: fakeGoogle({ 'GET /labels': LABELS, 'GET /messages/m3?': lunchThread.messages[2] }).fetch });
    assert.equal(await main(['read', 'm3', '--json'], t.deps), 0);
    assert.equal(t.json().id, 't1');
    assert.equal(t.json().messages.length, 1);
  });

  it('waits and tries again when Gmail says to slow down', async () => {
    let tries = 0;
    const google = fakeGoogle({
      ...routes,
      'GET /threads?': () => (++tries < 3 ? Response.json({ error: { message: 'slow down', errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 }) : Response.json({ threads: [] })),
    });
    const t = testDeps({ fetch: google.fetch });
    assert.equal(await main(['list'], t.deps), 0);
    assert.equal(tries, 3);
    assert.match(t.text(), /No threads match in:inbox/);
  });

  it('asks to reconnect when Google no longer takes the token', async () => {
    const impl = (async (input: string | URL | Request) =>
      String(input).includes('oauth2.googleapis.com/token') ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : Response.json({})) as typeof fetch;
    const t = testDeps({ fetch: impl });
    assert.equal(await main(['list', '--json'], t.deps), 1);
    assert.equal(t.json().error.code, 'reconnect');
    assert.match(t.json().error.message, /mbx oauth me@example.com/);
  });
});

describe('send, reply and drafts', () => {
  const replyRoutes = (sent: { body: string | null }[]) => ({
    'GET /threads/t1?': lunchThread,
    'POST /messages/send': (call: { body: string | null }) => {
      sent.push(call);
      return Response.json({ id: 'm4', threadId: 't1' });
    },
  });

  it('replies in the thread, to Reply-To, with the threading headers', async () => {
    const sent: { body: string | null }[] = [];
    const t = testDeps({ fetch: fakeGoogle(replyRoutes(sent)).fetch });
    assert.equal(await main(['send', '--reply', 't1', '--body', 'Noon works.', '--json'], t.deps), 0);
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0].body!).threadId, 't1');
    const m = rawOf(sent[0].body);
    assert.equal(m.headers.to, '"Alice Work" <alice@work.com>');
    assert.equal(m.headers.subject, 'Re: Lunch');
    assert.equal(m.headers['in-reply-to'], '<m3@x>');
    assert.equal(m.headers.references, '<m1@x> <m2@x> <m3@x>');
    assert.equal(m.body, 'Noon works.\n');
    assert.equal(m.headers.cc, undefined);
    assert.equal(t.json().sent, true);
  });

  it('copies everyone else with --reply-all, never yourself', async () => {
    const sent: { body: string | null }[] = [];
    const t = testDeps({ fetch: fakeGoogle(replyRoutes(sent)).fetch });
    assert.equal(await main(['send', '--reply', 't1', '--reply-all', '--body', 'Noon works.'], t.deps), 0);
    assert.equal(rawOf(sent[0].body).headers.cc, '"Bob" <bob@x.com>, carol@x.com');
  });

  it('shows the message and sends nothing with --dry-run', async () => {
    const sent: { body: string | null }[] = [];
    const t = testDeps({ fetch: fakeGoogle(replyRoutes(sent)).fetch });
    assert.equal(await main(['send', '--reply', 't1', '--body-file', '-'], { ...t.deps, io: { ...t.deps.io, stdin: async () => 'From stdin.' } }), 0);
    assert.equal(sent.length, 1);
    const dry = testDeps({ fetch: fakeGoogle(replyRoutes(sent)).fetch });
    assert.equal(await main(['send', '--to', 'a@x.com', '-s', 'Hi', '--body', 'Hello', '--dry-run'], dry.deps), 0);
    assert.equal(sent.length, 1, 'the dry run sent nothing');
    assert.match(dry.text(), /Not sent \(--dry-run\)/);
    assert.equal(rawOf(sent[0].body).body, 'From stdin.\n');
  });

  it('never sends twice after a server error', async () => {
    let posts = 0;
    const google = fakeGoogle({
      'POST /messages/send': () => {
        posts++;
        return Response.json({ error: { message: 'backend error' } }, { status: 503 });
      },
    });
    const t = testDeps({ fetch: google.fetch });
    assert.equal(await main(['send', '--to', 'a@x.com', '-s', 'Hi', '--body', 'Hello'], t.deps), 1);
    assert.equal(posts, 1);
    assert.match(t.err.join('\n'), /503/);
  });

  it('needs a recipient, a subject and a body', async () => {
    for (const args of [['send', '-s', 'Hi', '--body', 'x'], ['send', '--to', 'a@x.com', '--body', 'x'], ['send', '--to', 'a@x.com', '-s', 'Hi'], ['send', '--to', 'nobody', '-s', 'Hi', '--body', 'x']]) {
      const t = testDeps();
      assert.equal(await main(args, t.deps), 2, args.join(' '));
    }
  });

  it('saves a draft with attachments, and sends a saved draft', async () => {
    const posted: { body: string | null }[] = [];
    const google = fakeGoogle({
      'POST /drafts/send': (call) => {
        posted.push(call);
        return Response.json({ id: 'm9', threadId: 't9' });
      },
      'POST /drafts': (call) => {
        posted.push(call);
        return Response.json({ id: 'r1', message: { id: 'm8', threadId: 't8' } });
      },
    });
    const t = testDeps({ fetch: google.fetch });
    writeFileSync(join(t.home, 'notes.txt'), 'hello');
    assert.equal(await main(['draft', '--to', 'a@x.com', '-s', 'Notes', '--body', 'Attached.', '--attach', 'notes.txt'], t.deps), 0);
    assert.match(t.text(), /Saved draft r1 .*Nothing was sent\.\nSend it: {2}mbx send --draft r1/s);
    assert.deepEqual(rawOf(posted[0].body).attachments.map((a) => [a.name, a.data.toString()]), [['notes.txt', 'hello']]);
    const s = testDeps({ fetch: google.fetch });
    assert.equal(await main(['send', '--draft', 'r1'], s.deps), 0);
    assert.deepEqual(JSON.parse(posted[1].body!), { id: 'r1' });
    const mixed = testDeps({ fetch: google.fetch });
    assert.equal(await main(['send', '--draft', 'r1', '--body', 'x'], mixed.deps), 2);
  });
});

describe('permissions', () => {
  it('says which scopes to connect with when an account may not send', async () => {
    const t = testDeps({ store: storeWith(['readonly']), config: configWith(['readonly']) });
    assert.equal(await main(['send', '--to', 'a@x.com', '-s', 'Hi', '--body', 'x', '--json'], t.deps), 1);
    assert.equal(t.json().error.code, 'scope');
    assert.match(t.json().error.message, /mbx oauth me@example.com --scopes readonly,compose/);
  });

  it('refuses to send, draft or change anything under MBX_READ_ONLY, and still reads', async () => {
    const google = fakeGoogle({ 'GET /labels': LABELS, 'GET /threads?': { threads: [] } });
    for (const args of [['send', '--to', 'a@x.com', '-s', 'Hi', '--body', 'x'], ['draft', '--to', 'a@x.com', '-s', 'Hi', '--body', 'x'], ['mark', 't1', '--read'], ['drafts', 'delete', 'r1']]) {
      const t = testDeps({ fetch: google.fetch, store: storeWith(['modify']), config: configWith(['modify']), env: { MBX_READ_ONLY: '1' } });
      assert.equal(await main([...args, '--json'], t.deps), 1, args.join(' '));
      assert.equal(t.json().error.code, 'read_only');
    }
    assert.equal(google.gmailCalls().length, 0);
    const reads = testDeps({ fetch: google.fetch, env: { MBX_READ_ONLY: '1' } });
    assert.equal(await main(['list'], reads.deps), 0);
  });
});

describe('mark, labels and attachments', () => {
  it('maps flags and label names to one modify call', async () => {
    const google = fakeGoogle({ 'GET /labels': LABELS, 'POST /threads/t1/modify': {} });
    const t = testDeps({ fetch: google.fetch, store: storeWith(['modify']), config: configWith(['modify']) });
    assert.equal(await main(['mark', 't1', '--read', '--archive', '--label', 'receipts'], t.deps), 0);
    const call = google.gmailCalls().find((c) => c.url.endsWith('/threads/t1/modify'))!;
    assert.deepEqual(JSON.parse(call.body!), { addLabelIds: ['Label_1'], removeLabelIds: ['UNREAD', 'INBOX'] });
    assert.equal(t.text(), '1 thread read, archived, +receipts.');
    const unknown = testDeps({ fetch: google.fetch, store: storeWith(['modify']), config: configWith(['modify']) });
    assert.equal(await main(['mark', 't1', '--label', 'Nope'], unknown.deps), 1);
    assert.match(unknown.err.join(), /no label "Nope"\. Labels: Receipts/);
  });

  it('downloads attachments without overwriting', async () => {
    const withFile = {
      id: 't1',
      messages: [
        {
          ...message('m1', 't1', { From: 'a@x.com', Subject: 'Invoice' }),
          payload: {
            mimeType: 'multipart/mixed',
            headers: [{ name: 'Subject', value: 'Invoice' }],
            parts: [
              { mimeType: 'text/plain', body: { data: Buffer.from('See attached').toString('base64url') } },
              { mimeType: 'application/pdf', filename: '../invoice.pdf', body: { attachmentId: 'a1', size: 3 } },
            ],
          },
        },
      ],
    };
    const google = fakeGoogle({ 'GET /threads/t1?': withFile, 'GET /messages/m1/attachments/a1': { data: Buffer.from('PDF').toString('base64url'), size: 3 } });
    const t = testDeps({ fetch: google.fetch });
    assert.equal(await main(['attachments', 't1', '-o', 'out'], t.deps), 0);
    assert.equal(await main(['attachments', 't1', '-o', 'out'], t.deps), 0);
    assert.equal(readFileSync(join(t.home, 'out', 'invoice.pdf'), 'utf8'), 'PDF');
    assert.ok(existsSync(join(t.home, 'out', 'invoice (1).pdf')));
    assert.ok(!existsSync(join(t.home, 'invoice.pdf')), 'the ../ in the name was dropped');
  });
});

describe('accounts and clients', () => {
  it('stores a Desktop client, and refuses a Web one', async () => {
    const t = testDeps({ config: null, store: memoryStore() });
    writeFileSync(join(t.home, 'client.json'), JSON.stringify({ installed: { client_id: '123-abc.apps.googleusercontent.com', client_secret: 's3cret' } }));
    assert.equal(await main(['client', 'add', 'client.json'], t.deps), 0);
    assert.deepEqual(JSON.parse(t.store.entries['client:default']), { clientId: '123-abc.apps.googleusercontent.com', clientSecret: 's3cret' });
    assert.deepEqual(loadConfig(t.env).clients, { default: { clientId: '123-abc.apps.googleusercontent.com' } });
    assert.ok(!readFileSync(join(t.home, 'config.json'), 'utf8').includes('s3cret'), 'the secret stays out of the config');
    writeFileSync(join(t.home, 'web.json'), JSON.stringify({ web: { client_id: 'x' } }));
    assert.equal(await main(['client', 'add', 'web.json'], t.deps), 2);
  });

  it('connects an account through the browser sign-in', async () => {
    const google = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        assert.match(String(init?.body), /grant_type=authorization_code/);
        assert.match(String(init?.body), /code_verifier=/);
        return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: `${SCOPES.readonly} ${SCOPES.compose}` });
      }
      if (url.includes('/profile')) return Response.json({ emailAddress: 'New@Example.com' });
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    let opened = '';
    const store = memoryStore({ 'client:default': JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }) });
    const t = testDeps({
      config: null,
      store,
      fetch: google,
      openUrl: (link) => {
        opened = link;
        const u = new URL(link);
        // Google sends the browser back to the loopback server with a code.
        void fetch(`${u.searchParams.get('redirect_uri')}/?code=c0de&state=${u.searchParams.get('state')}`);
      },
    });
    assert.equal(await main(['oauth', 'new@example.com', '--scopes', 'readonly,compose', '--json'], t.deps), 0);
    const u = new URL(opened);
    assert.equal(u.searchParams.get('login_hint'), 'new@example.com');
    assert.equal(u.searchParams.get('access_type'), 'offline');
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(u.searchParams.get('scope'), `${SCOPES.readonly} ${SCOPES.compose}`);
    assert.deepEqual(t.json(), { connected: true, account: 'new@example.com', scopes: ['readonly', 'compose'], can: ['read', 'draft', 'send'], missing: [], default: true });
    assert.equal(JSON.parse(store.entries['token:new@example.com']).refreshToken, 'r');
    assert.deepEqual(loadConfig(t.env), { default: 'new@example.com', accounts: { 'new@example.com': { scopes: ['readonly', 'compose'] } }, clients: {} });
  });

  it('saves nothing when you sign in as someone else', async () => {
    let revoked = false;
    const google = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/token')) return Response.json({ access_token: 'a', refresh_token: 'r', scope: SCOPES.readonly });
      if (url.includes('/revoke')) {
        revoked = true;
        return new Response('');
      }
      return Response.json({ emailAddress: 'other@example.com' });
    }) as typeof fetch;
    const store = memoryStore({ 'client:default': JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }) });
    const t = testDeps({
      config: null,
      store,
      fetch: google,
      openUrl: (link) => {
        const u = new URL(link);
        void fetch(`${u.searchParams.get('redirect_uri')}/?code=c&state=${u.searchParams.get('state')}`);
      },
    });
    assert.equal(await main(['oauth', 'me@example.com'], t.deps), 2);
    assert.match(t.err.join('\n'), /You signed in as other@example.com, not me@example.com/);
    assert.ok(revoked);
    assert.equal(store.entries['token:other@example.com'], undefined);
  });

  it('lists accounts, sets the default, and logs out', async () => {
    const google = fakeGoogle();
    const t = testDeps({ fetch: google.fetch });
    assert.equal(await main(['accounts', '--json'], t.deps), 0);
    assert.deepEqual(t.json().accounts, [{ email: ME, default: true, scopes: ['readonly', 'compose'], client: 'default', connected: true, can: ['read', 'draft', 'send'] }]);
    const out = testDeps({ fetch: google.fetch, store: t.store, config: loadConfig(t.env) });
    assert.equal(await main(['logout', ME], out.deps), 0);
    assert.equal(t.store.entries[`token:${ME}`], undefined);
    assert.ok(google.calls.some((c) => c.url.includes('/revoke')));
    assert.deepEqual(loadConfig(out.env).accounts, {});
  });

  it('picks the account: -a, then MBX_ACCOUNT, then the default', async () => {
    const config = { ...configWith(), accounts: { [ME]: { scopes: ['readonly' as const] }, 'two@example.com': { scopes: ['readonly' as const] } } };
    const google = fakeGoogle({ 'GET /labels': LABELS, 'GET /threads?': { threads: [] } });
    const t = testDeps({ fetch: google.fetch, config, env: { MBX_ACCOUNT: 'nobody@example.com' } });
    assert.equal(await main(['list', '--json'], t.deps), 1);
    assert.equal(t.json().error.code, 'unknown_account');
    const pick = testDeps({ fetch: google.fetch, config, env: { MBX_ACCOUNT: 'nobody@example.com' } });
    assert.equal(await main(['list', '-a', ME, '--json'], pick.deps), 0);
  });
});
