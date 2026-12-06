import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { allows, CAPABILITIES, clientOf, configPath, DEFAULT_CLIENT, isEmail, loadConfig, normalizeEmail, parseScopes, resolveAccount, saveConfig, SCOPE_HELP, SCOPE_NAMES, scopeUrls, } from './config.js';
import { MbxError, usageError } from './errors.js';
import { cell, longDate, paint, shortDate, size } from './format.js';
import { Gmail } from './gmail.js';
import { addressOf, mimeTypeOf, nameOf, splitAddresses } from './mime.js';
import { authorize, profileEmail, revoke } from './oauth.js';
import { CATEGORIES, MAILBOXES, buildQuery } from './query.js';
import { deleteClient, deleteToken, readClient, readToken, saveClient, saveToken } from './store.js';
export const VERSION = (() => {
    try {
        return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    }
    catch {
        return '0.0.0';
    }
})();
const SHARED = {
    account: { type: 'string', short: 'a' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
};
const str = (v) => (typeof v === 'string' ? v : undefined);
const many = (v) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
const commaList = (v) => many(v)
    .flatMap((x) => x.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
function int(v, name, fallback, min, max) {
    if (v === undefined)
        return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max)
        throw usageError(`--${name} takes a whole number from ${min} to ${max}.`);
    return n;
}
function addresses(v, flag) {
    const list = many(v).flatMap((x) => splitAddresses(x));
    for (const one of list)
        if (!isEmail(addressOf(one)))
            throw usageError(`--${flag}: "${one}" is not an email address.`);
    return list;
}
const SYSTEM_LABEL = /^(INBOX|UNREAD|STARRED|IMPORTANT|SENT|DRAFT|CHAT|SPAM|TRASH|CATEGORY_\w+)$/;
// ---------------------------------------------------------------- mail
const list = {
    name: 'list',
    aliases: ['ls', 'search'],
    summary: 'List threads: the inbox, or a Gmail search with filters',
    usage: 'mbx list [search] [options]',
    help: `With no search or filters it lists the inbox. A search uses Gmail's own syntax
(from:, to:, subject:, is:unread, has:attachment, label:, OR, -word, "exact phrase"),
and the options below add to it. * marks unread threads.

Options
      --from <who>         From this address or name (repeat for OR)
      --to <who>           To this address or name (repeat for OR)
      --subject <text>     Subject contains
      --after <when>       After a date (2026-12-01) or newer than an age (3d, 2m, 1y)
      --before <when>      Before a date, or older than an age
      --in <box>           ${MAILBOXES.join(', ')}
      --label <name>       Has this label (repeat for each)
      --category <name>    ${CATEGORIES.join(', ')}
      --unread             Unread only
      --starred            Starred only
      --attachment         Has an attachment
      --larger <size>      Bigger than, e.g. 500k or 5M
      --messages           List single messages instead of threads
  -n, --limit <n>          How many (default 20, at most 500)
      --page <token>       The next page, from the last list's "More" line
  -a, --account <email>    The account, or "all" to list every account

A search that starts with a minus (-label:x) goes after --: mbx list -- -label:x

Examples
  mbx list
  mbx list --unread --after 2d
  mbx list "from:stripe.com has:attachment" --after 2026-11-01
  mbx list --from alice@example.com --from bob@example.com --in anywhere
  mbx list --in sent -n 5 --json
  mbx list -a all --unread`,
    options: {
        from: { type: 'string', multiple: true },
        to: { type: 'string', multiple: true },
        subject: { type: 'string' },
        after: { type: 'string' },
        before: { type: 'string' },
        in: { type: 'string' },
        label: { type: 'string', multiple: true },
        category: { type: 'string' },
        unread: { type: 'boolean' },
        starred: { type: 'boolean' },
        attachment: { type: 'boolean' },
        larger: { type: 'string' },
        messages: { type: 'boolean' },
        limit: { type: 'string', short: 'n' },
        page: { type: 'string' },
    },
    async run(ctx) {
        const v = ctx.values;
        const { q, spamTrash } = buildQuery({
            query: ctx.positionals.join(' '),
            from: many(v.from),
            to: many(v.to),
            subject: str(v.subject),
            after: str(v.after),
            before: str(v.before),
            in: str(v.in),
            label: many(v.label),
            category: str(v.category),
            unread: v.unread === true,
            starred: v.starred === true,
            attachment: v.attachment === true,
            larger: str(v.larger),
        });
        const limit = int(v.limit, 'limit', 20, 1, 500);
        const all = str(v.account)?.toLowerCase() === 'all';
        const accounts = all ? Object.keys(ctx.config().accounts) : [ctx.account()];
        if (all && !accounts.length)
            throw new MbxError('no_accounts', 'No accounts yet. Connect one: mbx oauth you@gmail.com');
        const page = str(v.page);
        if (page && accounts.length > 1)
            throw usageError('--page works with one account at a time.');
        const messages = v.messages === true;
        const gmail = ctx.gmail();
        const results = await Promise.all(accounts.map((a) => (messages ? gmail.listMessages(a, q, { limit, page, spamTrash }) : gmail.listThreads(a, q, { limit, page, spamTrash }))));
        const items = results.flatMap((r) => r.items).sort((a, b) => b.date.localeCompare(a.date));
        const next = accounts.length === 1 ? results[0].next : null;
        ctx.emit({ query: q, accounts, kind: messages ? 'messages' : 'threads', items, next }, () => renderList(ctx.p, q, items, { messages, multi: accounts.length > 1, next }));
    },
};
function renderList(p, q, items, options) {
    if (!items.length)
        return [`No ${options.messages ? 'messages' : 'threads'} match ${q}`];
    const now = new Date();
    const dates = items.map((i) => shortDate(i.date, now));
    const width = Math.max(6, ...dates.map((d) => d.length));
    const lines = [p.dim(`  ${'ID'.padEnd(16)}  ${options.multi ? `${cell('ACCOUNT', 24)}  ` : ''}${cell('DATE', width)}  ${cell('FROM', 26)}  SUBJECT`)];
    items.forEach((item, i) => {
        const who = 'participants' in item
            ? `${item.participants.join(', ') || nameOf(item.from)}${item.messages > 1 ? ` (${item.messages})` : ''}`
            : item.labels.includes('SENT')
                ? `→ ${splitAddresses(item.to).map(nameOf).join(', ')}`
                : nameOf(item.from);
        const labels = item.labels.filter((l) => !SYSTEM_LABEL.test(l));
        const tail = `${item.starred ? p.yellow(' ★') : ''}${labels.length ? p.dim(` [${labels.join(', ')}]`) : ''}`;
        const line = `${item.unread ? '*' : ' '} ${item.id.padEnd(16)}  ${options.multi ? `${cell(item.account, 24)}  ` : ''}${cell(dates[i], width)}  ${cell(who, 26)}  ${item.subject || '(no subject)'}`;
        lines.push((item.unread ? p.bold(line) : line) + tail);
    });
    if (options.next)
        lines.push('', p.dim(`More: add --page ${options.next}`));
    return lines;
}
const read = {
    name: 'read',
    aliases: ['show', 'cat'],
    summary: 'Read a thread (or one message) as plain text',
    usage: 'mbx read <id> [options]',
    help: `Takes a thread id or a message id (from mbx list). Messages come oldest first, as
plain text (HTML mail is turned into text), with the earlier messages each reply quotes
cut off, since they are in the thread already.

Options
      --full               Keep the quoted earlier messages
      --last <n>           Only the last n messages
      --max-chars <n>      Cut each body after n characters
      --html               Also print each message's HTML part
      --headers            Also print every header
      --raw                The original message as Gmail stores it (RFC 822); takes a message id

Examples
  mbx read 19c3f0a2b4d5e6f7
  mbx read 19c3f0a2b4d5e6f7 --last 1 --json
  mbx read 19c41a77e0b2c3d4 --raw > message.eml`,
    options: {
        full: { type: 'boolean' },
        last: { type: 'string' },
        'max-chars': { type: 'string' },
        html: { type: 'boolean' },
        headers: { type: 'boolean' },
        raw: { type: 'boolean' },
    },
    async run(ctx) {
        const ids = ctx.positionals;
        if (!ids.length)
            throw usageError('Which thread? mbx read <id> (ids are in mbx list).');
        const account = ctx.account();
        const gmail = ctx.gmail();
        if (ctx.values.raw) {
            for (const id of ids)
                ctx.deps.io.write(await gmail.raw(account, id));
            return;
        }
        const last = int(ctx.values.last, 'last', 0, 1, 10_000);
        const maxChars = int(ctx.values['max-chars'], 'max-chars', 0, 1, 10_000_000);
        const views = [];
        for (const id of ids) {
            const view = await gmail.read(account, id, { full: ctx.values.full === true, html: ctx.values.html === true, headers: ctx.values.headers === true, maxChars });
            const from = last && view.messages.length > last ? view.messages.length - last : 0;
            views.push({ ...view, messages: view.messages.slice(from), from });
        }
        const data = views.map(({ from: _from, ...view }) => view);
        ctx.emit(data.length === 1 ? data[0] : data, () => views.flatMap((v, i) => [...(i ? ['', ''] : []), ...renderThread(ctx.p, v)]));
    },
};
function renderThread(p, view) {
    const total = view.from + view.messages.length;
    const lines = [
        p.bold(view.subject || '(no subject)'),
        p.dim(`${total} message${total === 1 ? '' : 's'}${view.from ? ` (showing the last ${view.messages.length})` : ''} · ${view.account} · thread ${view.id}`),
        p.dim(view.url),
    ];
    const plain = (s) => s.replace(/^(re|fwd?):\s*/gi, '').trim();
    view.messages.forEach((m, i) => {
        const tags = [m.unread ? 'unread' : '', m.sent ? 'sent' : ''].filter(Boolean).join(', ');
        const title = `── ${view.from + i + 1} of ${total}${tags ? ` · ${tags}` : ''} `;
        lines.push('', p.dim(title + '─'.repeat(Math.max(4, 72 - title.length))));
        lines.push(`From:    ${m.from}`);
        if (m.to)
            lines.push(`To:      ${m.to}`);
        if (m.cc)
            lines.push(`Cc:      ${m.cc}`);
        lines.push(`Date:    ${longDate(m.date)}`);
        if (plain(m.subject) !== plain(view.subject))
            lines.push(`Subject: ${m.subject}`);
        if (m.attachments.length)
            lines.push(`Files:   ${m.attachments.map((a) => `${a.name} (${size(a.size)})`).join(', ')}`);
        lines.push(p.dim(`Id:      ${m.id}`));
        for (const h of m.headers ?? [])
            lines.push(p.dim(`${h.name}: ${h.value}`));
        lines.push('', m.body || p.dim('(no text)'));
        if (m.quotedCut)
            lines.push(p.dim('[quoted earlier messages cut; --full shows them]'));
        if (m.html)
            lines.push('', p.dim('── html ──'), m.html);
    });
    return lines;
}
const attachments = {
    name: 'attachments',
    aliases: ['attachment', 'files'],
    summary: "Download a thread's (or message's) attachments",
    usage: 'mbx attachments <id> [options]',
    help: `Saves every attachment in a thread (or one message) to a folder, the current one by
default. Existing files are never overwritten: a new name gets " (1)".

Options
  -o, --out <dir>          Where to save them (made if needed)
      --name <text>        Only files whose name contains this
      --list               List them, download nothing

Examples
  mbx attachments 19c3f0a2b4d5e6f7 --list
  mbx attachments 19c3f0a2b4d5e6f7 -o ~/Downloads/invoices --name .pdf`,
    options: {
        out: { type: 'string', short: 'o' },
        name: { type: 'string' },
        list: { type: 'boolean' },
    },
    async run(ctx) {
        const id = ctx.positionals[0];
        if (!id)
            throw usageError('Which thread? mbx attachments <id>');
        const account = ctx.account();
        const gmail = ctx.gmail();
        const match = str(ctx.values.name)?.toLowerCase();
        const found = (await gmail.attachments(account, id)).filter((a) => !match || a.name.toLowerCase().includes(match));
        if (ctx.values.list) {
            const rows = found.map(({ messageId, name, type, size: bytes }) => ({ messageId, name, type, size: bytes }));
            ctx.emit({ account, id, attachments: rows }, () => (rows.length ? rows.map((a) => `${a.name}  ${size(a.size)}  ${a.type}  ${ctx.p.dim(`message ${a.messageId}`)}`) : ['No attachments.']));
            return;
        }
        const dir = resolve(ctx.deps.cwd, str(ctx.values.out) ?? '.');
        mkdirSync(dir, { recursive: true });
        const saved = [];
        for (const a of found) {
            const data = await gmail.download(account, a);
            const path = freePath(dir, a.name);
            writeFileSync(path, data);
            saved.push({ path, name: a.name, size: data.length, messageId: a.messageId });
        }
        ctx.emit({ account, id, saved }, () => (saved.length ? saved.map((s) => `Saved ${s.path} (${size(s.size)})`) : ['No attachments.']));
    },
};
/** A path in `dir` for `name` that doesn't exist yet: "a.pdf", then "a (1).pdf". */
function freePath(dir, name) {
    const safe = basename(name.replace(/\\/g, '/')).replace(/\0/g, '').replace(/^\.+/, '') || 'attachment';
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    for (let i = 0;; i++) {
        const path = join(dir, i ? `${stem} (${i})${ext}` : safe);
        if (!existsSync(path))
            return path;
    }
}
const COMPOSE_OPTIONS = {
    to: { type: 'string', multiple: true },
    cc: { type: 'string', multiple: true },
    bcc: { type: 'string', multiple: true },
    subject: { type: 'string', short: 's' },
    body: { type: 'string' },
    'body-file': { type: 'string' },
    reply: { type: 'string' },
    'reply-all': { type: 'boolean' },
    attach: { type: 'string', multiple: true },
    from: { type: 'string' },
};
const COMPOSE_HELP = `      --to <address>       Recipient: "Name <a@b.com>" or a@b.com (repeat, or comma separate)
      --cc <address>       Copy (repeatable)
      --bcc <address>      Blind copy (repeatable)
  -s, --subject <text>     Subject (a reply defaults to "Re: <their subject>")
      --body <text>        The message, plain text
      --body-file <file>   The message from a file; - reads stdin
      --reply <id>         Reply in this thread, to the last message: sets To, the subject
                           and the headers that keep it in the thread
      --reply-all          With --reply, copy everyone else on that message too
      --attach <file>      Attach a file (repeatable; about 25 MB in all)
      --from <address>     Send as one of the account's Gmail send-as aliases`;
async function composeInput(ctx) {
    const v = ctx.values;
    const reply = str(v.reply) ?? null;
    if (v['reply-all'] && !reply)
        throw usageError('--reply-all goes with --reply <thread-id>.');
    const file = str(v['body-file']);
    if (file !== undefined && str(v.body) !== undefined)
        throw usageError('Give the text once: --body or --body-file.');
    let body = str(v.body);
    if (file !== undefined) {
        if (file === '-')
            body = await ctx.deps.io.stdin();
        else {
            const path = resolve(ctx.deps.cwd, file);
            if (!existsSync(path))
                throw usageError(`--body-file: ${path} does not exist.`);
            body = readFileSync(path, 'utf8');
        }
    }
    if (body === undefined || !body.trim())
        throw usageError('Give the text with --body "..." or --body-file <file> (--body-file - reads stdin).');
    const files = many(v.attach).map((f) => {
        const path = resolve(ctx.deps.cwd, f);
        if (!existsSync(path))
            throw usageError(`--attach: ${path} does not exist.`);
        return { name: basename(path), type: mimeTypeOf(path), data: readFileSync(path) };
    });
    const from = str(v.from) ?? null;
    if (from && !isEmail(addressOf(from)))
        throw usageError(`--from: "${from}" is not an email address.`);
    return {
        from,
        to: addresses(v.to, 'to'),
        cc: addresses(v.cc, 'cc'),
        bcc: addresses(v.bcc, 'bcc'),
        subject: str(v.subject) ?? null,
        body: body.replace(/\s+$/, '') + '\n',
        reply,
        replyAll: v['reply-all'] === true,
        attachments: files,
    };
}
function renderMessage(p, account, m, threadId) {
    return [
        `From:    ${m.from ?? account}`,
        `To:      ${m.to || p.dim('(none)')}`,
        ...(m.cc ? [`Cc:      ${m.cc}`] : []),
        ...(m.bcc ? [`Bcc:     ${m.bcc}`] : []),
        `Subject: ${m.subject}`,
        ...(threadId ? [p.dim(`Thread:  ${threadId} (in reply to ${m.inReplyTo ?? 'its last message'})`)] : []),
        ...(m.attachments?.length ? [`Files:   ${m.attachments.map((a) => `${a.name} (${size(a.data.length)})`).join(', ')}`] : []),
        '',
        m.body.trimEnd(),
    ];
}
const messageJson = (m) => ({
    from: m.from ?? null,
    to: m.to,
    cc: m.cc ?? null,
    bcc: m.bcc ?? null,
    subject: m.subject,
    inReplyTo: m.inReplyTo ?? null,
    body: m.body,
    attachments: (m.attachments ?? []).map((a) => ({ name: a.name, type: a.type, size: a.data.length })),
});
const send = {
    name: 'send',
    summary: 'Send a new message, a reply, or a saved draft',
    usage: 'mbx send [options]',
    help: `Sends right away; sent mail can't be taken back. --dry-run shows what would go out.
Needs an account connected with the compose (or send) scope.

Options
${COMPOSE_HELP}
      --draft <id>         Send this saved draft as it is (from mbx draft or mbx drafts)
      --dry-run            Show the message and send nothing

Examples
  mbx send --to alice@example.com -s "Lunch?" --body "Free on Thursday?"
  mbx send --reply 19c3f0a2b4d5e6f7 --body-file reply.txt
  mbx send --reply 19c3f0a2b4d5e6f7 --reply-all --body-file - <<'EOF'
  Thanks, all. Thursday works.
  EOF
  mbx send --to bob@example.com -s "Q3 report" --body "Attached." --attach q3.pdf --dry-run
  mbx send --draft r-1234567890123456789`,
    options: { ...COMPOSE_OPTIONS, draft: { type: 'string' }, 'dry-run': { type: 'boolean' } },
    async run(ctx) {
        const account = ctx.account();
        const gmail = ctx.gmail();
        const draft = str(ctx.values.draft);
        if (draft) {
            const extra = Object.keys(COMPOSE_OPTIONS).filter((k) => ctx.values[k] !== undefined);
            if (extra.length)
                throw usageError(`--draft sends the saved draft as it is; leave out --${extra.join(', --')} (or change it first with mbx draft --replace).`);
            if (ctx.values['dry-run'])
                throw usageError('--dry-run does not apply to --draft; read it with mbx drafts.');
            const sent = await gmail.send(account, { draft });
            ctx.emit({ sent: true, account, id: sent.id, threadId: sent.threadId, url: sent.url }, () => [`Sent draft ${draft} from ${account}. Thread ${sent.threadId}`, ctx.p.dim(sent.url)]);
            return;
        }
        const input = await composeInput(ctx);
        if (ctx.values['dry-run']) {
            const composed = await gmail.compose(account, input);
            ctx.emit({ sent: false, dryRun: true, account, threadId: composed.threadId, message: messageJson(composed.message) }, () => [
                ctx.p.yellow('Not sent (--dry-run). This is what would go out:'),
                '',
                ...renderMessage(ctx.p, account, composed.message, composed.threadId),
            ]);
            return;
        }
        const sent = await gmail.send(account, input);
        const to = sent.message ? [sent.message.to, sent.message.cc, sent.message.bcc].filter(Boolean).join(', ') : '';
        ctx.emit({ sent: true, account, id: sent.id, threadId: sent.threadId, url: sent.url, message: sent.message ? messageJson(sent.message) : null }, () => [
            `Sent from ${account} to ${to}. Thread ${sent.threadId}`,
            ctx.p.dim(sent.url),
        ]);
    },
};
const draft = {
    name: 'draft',
    summary: 'Save a draft (or replace one)',
    usage: 'mbx draft [options]',
    help: `Saves a Gmail draft and sends nothing. Open it in Gmail to edit it, or send it with
mbx send --draft <id>. Needs an account connected with the compose scope.

Options
${COMPOSE_HELP}
      --replace <id>       Replace this draft instead of saving a new one

Examples
  mbx draft --reply 19c3f0a2b4d5e6f7 --body-file reply.txt
  mbx draft --to alice@example.com -s "Proposal" --body-file proposal.txt --attach proposal.pdf
  mbx draft --replace r-1234567890123456789 --reply 19c3f0a2b4d5e6f7 --body "Shorter version."`,
    options: { ...COMPOSE_OPTIONS, replace: { type: 'string' } },
    async run(ctx) {
        const account = ctx.account();
        const input = await composeInput(ctx);
        const saved = await ctx.gmail().saveDraft(account, input, str(ctx.values.replace) ?? null);
        ctx.emit({ saved: true, account, id: saved.id, messageId: saved.messageId, threadId: saved.threadId, url: saved.url, message: messageJson(saved.message) }, () => [
            `Saved draft ${saved.id} in ${account}${input.reply ? ` (a reply in thread ${saved.threadId})` : ''}. Nothing was sent.`,
            `Send it:  mbx send${ctx.values.account ? ` -a ${account}` : ''} --draft ${saved.id}`,
            ctx.p.dim(`Edit it:  ${saved.url}`),
        ]);
    },
};
const drafts = {
    name: 'drafts',
    summary: 'List drafts; drafts delete <id> removes one',
    usage: 'mbx drafts [delete <id...>] [options]',
    help: `Lists the account's drafts, newest first. "mbx drafts delete <id>" deletes drafts for
good (they are not sent).

Options
  -n, --limit <n>          How many (default 20)

Examples
  mbx drafts
  mbx drafts delete r-1234567890123456789`,
    options: { limit: { type: 'string', short: 'n' } },
    async run(ctx) {
        const account = ctx.account();
        const gmail = ctx.gmail();
        if (ctx.positionals[0] === 'delete' || ctx.positionals[0] === 'rm') {
            const ids = ctx.positionals.slice(1);
            if (!ids.length)
                throw usageError('Which draft? mbx drafts delete <id>');
            for (const id of ids)
                await gmail.deleteDraft(account, id);
            ctx.emit({ deleted: ids, account }, () => `Deleted ${ids.length === 1 ? `draft ${ids[0]}` : `${ids.length} drafts`} from ${account}.`);
            return;
        }
        if (ctx.positionals.length)
            throw usageError(`Unknown drafts action "${ctx.positionals[0]}". Use: mbx drafts, or mbx drafts delete <id>`);
        const items = await gmail.drafts(account, int(ctx.values.limit, 'limit', 20, 1, 500));
        items.sort((a, b) => b.date.localeCompare(a.date));
        ctx.emit({ account, drafts: items }, () => {
            if (!items.length)
                return 'No drafts.';
            const now = new Date();
            const width = Math.max(6, ...items.map((d) => shortDate(d.date, now).length));
            return [
                ctx.p.dim(`${cell('ID', 22)}  ${cell('DATE', width)}  ${cell('TO', 26)}  SUBJECT`),
                ...items.map((d) => `${cell(d.id, 22)}  ${cell(shortDate(d.date, now), width)}  ${cell(d.to ? splitAddresses(d.to).map(nameOf).join(', ') : '(nobody)', 26)}  ${d.subject || '(no subject)'}`),
            ];
        });
    },
};
const mark = {
    name: 'mark',
    aliases: ['label'],
    summary: 'Read/unread, archive, star, label or trash threads',
    usage: 'mbx mark <id...> [options]',
    help: `Changes threads (or with --messages, single messages). Needs an account connected
with the modify scope. Trash keeps mail for 30 days; mbx never deletes for good.

Options
      --read / --unread
      --archive            Out of the inbox (--inbox puts it back)
      --star / --unstar
      --important / --unimportant
      --spam / --not-spam
      --trash / --untrash
      --label <name>       Add a label (repeatable)
      --unlabel <name>     Remove a label (repeatable)
      --messages           The ids are message ids, not thread ids

Examples
  mbx mark 19c3f0a2b4d5e6f7 --read --archive
  mbx mark 19c3f0a2b4d5e6f7 19c2e1b7a9d8c6e5 --label Receipts --unlabel "To do"`,
    options: {
        read: { type: 'boolean' },
        unread: { type: 'boolean' },
        archive: { type: 'boolean' },
        inbox: { type: 'boolean' },
        star: { type: 'boolean' },
        unstar: { type: 'boolean' },
        important: { type: 'boolean' },
        unimportant: { type: 'boolean' },
        spam: { type: 'boolean' },
        'not-spam': { type: 'boolean' },
        trash: { type: 'boolean' },
        untrash: { type: 'boolean' },
        label: { type: 'string', multiple: true },
        unlabel: { type: 'string', multiple: true },
        messages: { type: 'boolean' },
    },
    async run(ctx) {
        const ids = ctx.positionals;
        if (!ids.length)
            throw usageError('Which threads? mbx mark <id...> --read');
        const v = ctx.values;
        const pairs = [
            ['read', 'read', 'remove', 'UNREAD'],
            ['unread', 'unread', 'add', 'UNREAD'],
            ['archive', 'archived', 'remove', 'INBOX'],
            ['inbox', 'in the inbox', 'add', 'INBOX'],
            ['star', 'starred', 'add', 'STARRED'],
            ['unstar', 'unstarred', 'remove', 'STARRED'],
            ['important', 'important', 'add', 'IMPORTANT'],
            ['unimportant', 'not important', 'remove', 'IMPORTANT'],
            ['spam', 'spam', 'add', 'SPAM'],
            ['not-spam', 'not spam', 'remove', 'SPAM'],
        ];
        const change = { add: [], remove: [], trash: v.trash === true, untrash: v.untrash === true };
        const done = [];
        for (const [flag, word, op, label] of pairs) {
            if (v[flag] !== true)
                continue;
            change[op].push(label);
            done.push(word);
        }
        if (v.spam === true)
            change.remove.push('INBOX');
        if (v['not-spam'] === true)
            change.add.push('INBOX');
        for (const l of many(v.label)) {
            change.add.push(l);
            done.push(`+${l}`);
        }
        for (const l of many(v.unlabel)) {
            change.remove.push(l);
            done.push(`-${l}`);
        }
        if (change.trash)
            done.push('trashed');
        if (change.untrash)
            done.push('out of the trash');
        if (!done.length)
            throw usageError('Say what to change: --read, --unread, --archive, --star, --label <name>, --trash ... (mbx help mark)');
        const kind = v.messages === true ? 'messages' : 'threads';
        await ctx.gmail().modify(ctx.account(), ids, change, kind);
        ctx.emit({ account: ctx.account(), kind, ids, ...change }, () => `${ids.length} ${kind === 'messages' ? 'message' : 'thread'}${ids.length === 1 ? '' : 's'} ${done.join(', ')}.`);
    },
};
const labels = {
    name: 'labels',
    summary: "List the account's labels",
    usage: 'mbx labels [options]',
    help: `Lists system labels (INBOX, UNREAD, ...) and your own, with their ids. Use the names
with mbx list --label and mbx mark --label.`,
    options: {},
    async run(ctx) {
        const account = ctx.account();
        const all = await ctx.gmail().labels(account);
        ctx.emit({ account, labels: all }, () => all.map((l) => `${cell(l.name, 32)}  ${cell(l.type, 6)}  ${ctx.p.dim(l.id)}`));
    },
};
// ---------------------------------------------------------------- accounts
const oauth = {
    name: 'oauth',
    aliases: ['login', 'connect'],
    summary: "Connect a Gmail account (opens Google's consent page)",
    usage: 'mbx oauth [email] [options]',
    help: `Opens Google's consent page in your browser, then keeps the account's refresh token
in your keyring. Run it again to reconnect, or to change scopes. Without an email,
the account is whichever one you sign in with.

Options
      --scopes <list>      What the account may do, comma separated (default: readonly,
                           or what it had before):
${SCOPE_NAMES.map((s) => `                             ${s.padEnd(9)} ${SCOPE_HELP[s]}`).join('\n')}
      --client <name>      Which stored OAuth client to use (default: "default")
      --no-open            Print the link instead of opening a browser
      --port <n>           Listen for Google's redirect on this port (to tunnel it over SSH)

Examples
  mbx oauth you@gmail.com
  mbx oauth you@gmail.com --scopes readonly,compose
  mbx oauth work@company.com --client work --scopes modify`,
    options: {
        scopes: { type: 'string' },
        client: { type: 'string' },
        'no-open': { type: 'boolean' },
        port: { type: 'string' },
    },
    async run(ctx) {
        const requested = ctx.positionals[0] ? normalizeEmail(ctx.positionals[0]) : undefined;
        if (requested && !isEmail(requested))
            throw usageError(`"${ctx.positionals[0]}" is not an email address.`);
        const config = ctx.config();
        const existing = requested ? config.accounts[requested] : undefined;
        const scopes = str(ctx.values.scopes) ? parseScopes(str(ctx.values.scopes)) : (existing?.scopes ?? ['readonly']);
        const clientName = str(ctx.values.client) ?? existing?.client ?? DEFAULT_CLIENT;
        const port = ctx.values.port === undefined ? undefined : int(ctx.values.port, 'port', 0, 1024, 65535);
        const store = ctx.store();
        const client = await readClient(store, clientName);
        if (!client) {
            throw new MbxError('no_client', clientName === DEFAULT_CLIENT
                ? 'No OAuth client yet. Create a Desktop app client in Google Cloud (the README shows how), download its JSON, then: mbx client add <file>'
                : `No OAuth client named "${clientName}". Store it first: mbx client add <file> --name ${clientName}`);
        }
        ctx.deps.io.err(`Connecting ${requested ?? 'a Gmail account'} with: ${scopes.join(', ')}.`);
        const grant = await authorize({
            client,
            scopes: scopeUrls(scopes),
            email: requested,
            port,
            open: ctx.values['no-open'] !== true,
            openUrl: ctx.deps.openUrl,
            log: (line) => ctx.deps.io.err(line),
            fetch: ctx.deps.fetch,
        });
        const email = await profileEmail(ctx.deps.fetch, grant.accessToken).catch(async (e) => {
            await revoke(ctx.deps.fetch, grant.refreshToken);
            throw e;
        });
        if (requested && email !== requested) {
            await revoke(ctx.deps.fetch, grant.refreshToken);
            throw new MbxError('usage', `You signed in as ${email}, not ${requested}. Nothing was saved; run it again and pick ${requested}.`);
        }
        await saveToken(store, email, { refreshToken: grant.refreshToken, scopes: grant.scopes, client: clientName, connectedAt: new Date().toISOString() });
        const fresh = loadConfig(ctx.deps.env);
        fresh.accounts[email] = { ...fresh.accounts[email], scopes, ...(clientName === DEFAULT_CLIENT ? {} : { client: clientName }) };
        if (clientName === DEFAULT_CLIENT)
            delete fresh.accounts[email].client;
        if (!fresh.default || !fresh.accounts[fresh.default])
            fresh.default = email;
        saveConfig(fresh, ctx.deps.env);
        const missing = scopes.filter((s) => !grant.scopes.includes(scopeUrls([s])[0]));
        const can = CAPABILITIES.filter((c) => allows(grant.scopes, c) && allows(scopeUrls(scopes), c));
        ctx.emit({ connected: true, account: email, scopes, can, missing, default: fresh.default === email }, () => [
            `Connected ${email}. It can: ${can.join(', ') || 'nothing'}.${fresh.default === email ? ' It is the default account.' : ''}`,
            ...(missing.length ? [ctx.p.yellow(`Google didn't grant: ${missing.join(', ')}. Run it again and tick every box if you want those.`)] : []),
            ...(!can.includes('send') && !missing.length ? [ctx.p.dim(`To draft and send too: mbx oauth ${email} --scopes readonly,compose`)] : []),
        ]);
    },
};
const accounts = {
    name: 'accounts',
    summary: 'Connected accounts: scopes, what each can do, problems',
    usage: 'mbx accounts [options]',
    help: `Lists every account mbx knows, its scopes, what its token allows, and whether Google
still accepts the token (a quick refresh per account). * marks the default account.

Options
      --default <email>    Make this the default account
      --offline            Skip checking the tokens with Google`,
    options: { default: { type: 'string' }, offline: { type: 'boolean' } },
    async run(ctx) {
        const config = ctx.config();
        const wanted = str(ctx.values.default);
        if (wanted) {
            const email = normalizeEmail(wanted);
            if (!config.accounts[email])
                throw new MbxError('unknown_account', `${wanted} is not connected (accounts: ${Object.keys(config.accounts).join(', ') || 'none'}).`);
            config.default = email;
            saveConfig(config, ctx.deps.env);
            ctx.emit({ default: email }, () => `Default account: ${email}`);
            return;
        }
        const store = ctx.store();
        const rows = await Promise.all(Object.entries(config.accounts).map(async ([email, account]) => {
            let problem;
            let token = null;
            try {
                token = await readToken(store, email);
            }
            catch (e) {
                problem = e instanceof Error ? e.message : String(e);
            }
            if (token && ctx.values.offline !== true) {
                try {
                    await ctx.gmail().accessToken(email);
                }
                catch (e) {
                    problem = e instanceof Error ? e.message : String(e);
                }
            }
            const can = token ? CAPABILITIES.filter((c) => allows(token.scopes, c) && allows(scopeUrls(account.scopes), c)) : [];
            return {
                email,
                default: config.default === email,
                scopes: account.scopes,
                client: clientOf(config, email),
                ...(account.note ? { note: account.note } : {}),
                connected: !!token,
                can,
                ...(problem ? { problem } : {}),
            };
        }));
        ctx.emit({ accounts: rows, store: store.name, config: configPath(ctx.deps.env) }, () => {
            if (!rows.length)
                return ['No accounts yet.', '  1. Store your OAuth client:  mbx client add <file>', '  2. Connect an account:      mbx oauth you@gmail.com'];
            const lines = rows.flatMap((r) => {
                const state = r.problem ? ctx.p.red(`problem: ${r.problem}`) : r.connected ? ctx.p.green(`can ${r.can.join(', ') || 'nothing'}`) : ctx.p.yellow(`not connected: mbx oauth ${r.email}`);
                return [
                    `${r.default ? '*' : ' '} ${cell(r.email, 30)}  ${cell(r.scopes.join(', '), 18)}  ${state}`,
                    ...(r.note ? [ctx.p.dim(`    ${r.note}`)] : []),
                ];
            });
            return [...lines, '', ctx.p.dim(`* default · secrets in ${store.name} · ${configPath(ctx.deps.env)}`)];
        });
    },
};
const logout = {
    name: 'logout',
    aliases: ['disconnect'],
    summary: "Revoke an account's token and forget it",
    usage: 'mbx logout <email>',
    help: `Revokes the account's token with Google, removes it from your keyring, and drops the
account from the config.`,
    options: {},
    async run(ctx) {
        const given = ctx.positionals[0];
        if (!given)
            throw usageError('Which account? mbx logout <email>');
        const email = normalizeEmail(given);
        const store = ctx.store();
        const token = await readToken(store, email);
        if (token)
            await revoke(ctx.deps.fetch, token.refreshToken);
        await deleteToken(store, email);
        const config = ctx.config();
        const known = !!config.accounts[email];
        delete config.accounts[email];
        if (config.default === email) {
            const left = Object.keys(config.accounts);
            if (left.length === 1)
                config.default = left[0];
            else
                delete config.default;
        }
        saveConfig(config, ctx.deps.env);
        if (!token && !known)
            throw new MbxError('unknown_account', `${email} was not connected.`);
        ctx.emit({ loggedOut: true, account: email, revoked: !!token }, () => `${token ? 'Revoked and removed' : 'Removed'} ${email}.`);
    },
};
const client = {
    name: 'client',
    aliases: ['clients'],
    summary: 'Store your Google OAuth client (once); list or remove clients',
    usage: 'mbx client [add <file> | list | remove <name>] [options]',
    help: `mbx uses your own OAuth client from Google Cloud (a "Desktop app" client; the README
walks through it). Store its JSON once; then the file can go. The client secret goes in
your keyring, the client id in the config.

Most people need one client. Add another with --name, for example an Internal client
in a Google Workspace org, and connect accounts with mbx oauth --client <name>.

Options
      --name <name>        The client's name (default: "default")

Examples
  mbx client add ~/Downloads/client_secret_1234-abc.apps.googleusercontent.com.json
  mbx client add work-client.json --name work
  mbx client list
  mbx client remove work`,
    options: { name: { type: 'string' } },
    async run(ctx) {
        const [action = 'list', arg] = ctx.positionals;
        const config = ctx.config();
        const store = ctx.store();
        if (action === 'add') {
            if (!arg)
                throw usageError('Which file? mbx client add <client_secret_....json>');
            const path = resolve(ctx.deps.cwd, arg);
            if (!existsSync(path))
                throw usageError(`${path} does not exist.`);
            let json;
            try {
                json = JSON.parse(readFileSync(path, 'utf8'));
            }
            catch {
                throw usageError(`${path} is not JSON. Download the client's JSON from Google Cloud (Clients, then the download icon).`);
            }
            if (json.web)
                throw usageError('That is a "Web application" client. mbx needs a "Desktop app" client: create one in Google Cloud and download its JSON.');
            const installed = json.installed;
            if (!installed?.client_id || !installed.client_secret)
                throw usageError(`${path} is not a Desktop OAuth client (it needs "installed" with client_id and client_secret).`);
            const name = str(ctx.values.name) ?? DEFAULT_CLIENT;
            await saveClient(store, name, { clientId: installed.client_id, clientSecret: installed.client_secret });
            config.clients[name] = { clientId: installed.client_id };
            saveConfig(config, ctx.deps.env);
            ctx.emit({ stored: true, name, clientId: installed.client_id, store: store.name }, () => [
                `Stored OAuth client "${name}" in ${store.name}. You can delete ${basename(path)} now.`,
                `Next: mbx oauth you@gmail.com${name === DEFAULT_CLIENT ? '' : ` --client ${name}`}`,
            ]);
            return;
        }
        if (action === 'remove' || action === 'rm') {
            const name = arg ?? str(ctx.values.name);
            if (!name)
                throw usageError('Which client? mbx client remove <name>');
            await deleteClient(store, name);
            const using = Object.keys(config.accounts).filter((e) => clientOf(config, e) === name);
            delete config.clients[name];
            saveConfig(config, ctx.deps.env);
            ctx.emit({ removed: name, accountsUsingIt: using }, () => [
                `Removed OAuth client "${name}".`,
                ...(using.length ? [ctx.p.yellow(`These accounts used it and stop working until it is back: ${using.join(', ')}`)] : []),
            ]);
            return;
        }
        if (action !== 'list')
            throw usageError(`Unknown client action "${action}". Use: add <file>, list, remove <name>`);
        const rows = await Promise.all(Object.entries(config.clients).map(async ([name, c]) => ({
            name,
            clientId: c.clientId,
            stored: !!(await readClient(store, name)),
            accounts: Object.keys(config.accounts).filter((e) => clientOf(config, e) === name),
        })));
        ctx.emit({ clients: rows, store: store.name }, () => rows.length
            ? rows.map((r) => `${cell(r.name, 12)}  ${r.clientId.split('.')[0]}  ${r.stored ? '' : ctx.p.red('(secret missing: add it again) ')}${ctx.p.dim(r.accounts.join(', ') || 'no accounts')}`)
            : ['No OAuth client yet. Store one: mbx client add <file>']);
    },
};
// ---------------------------------------------------------------- help and dispatch
const COMMANDS = [list, read, attachments, send, draft, drafts, mark, labels, oauth, accounts, logout, client];
const find = (name) => COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));
export function mainHelp() {
    const row = (c, label = c.name) => `  ${label.padEnd(20)} ${c.summary}`;
    return `mbx ${VERSION}: Gmail from the command line, for you and your agents.

Usage
  mbx <command> [options]

Mail
${row(list, 'list [search]')}
${row(read, 'read <id>')}
${row(attachments, 'attachments <id>')}
${row(send)}
${row(draft)}
${row(drafts)}
${row(mark, 'mark <id...>')}
${row(labels)}

Accounts
${row(oauth, 'oauth [email]')}
${row(accounts)}
${row(logout, 'logout <email>')}
${row(client, 'client add <file>')}

Options for every command
  -a, --account <email>  The account. Default: $MBX_ACCOUNT, then the default account
      --json             JSON output, for scripts and agents
  -h, --help             Help for a command

Environment
  MBX_ACCOUNT            The account to use when -a is left out
  MBX_READ_ONLY=1        Refuse to send, draft or change anything
  MBX_STORE              Where secrets live: secret-tool, keychain or file
  MBX_HOME               The config folder (default ~/.config/mbx)

First time: create a Desktop OAuth client in Google Cloud (see the README), then
  mbx client add ~/Downloads/client_secret_XXXX.json
  mbx oauth you@gmail.com --scopes readonly,compose

Run mbx help <command> for its options and examples.
https://github.com/TyrellD1/mbx`;
}
export function commandHelp(c) {
    return `Usage: ${c.usage}

${c.summary}.

${c.help}

Every command also takes -a/--account <email>, --json and -h/--help.`;
}
function closest(name) {
    const names = COMMANDS.flatMap((c) => [c.name, ...(c.aliases ?? [])]);
    const distance = (a, b) => {
        const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
        for (let j = 1; j <= b.length; j++)
            d[0][j] = j;
        for (let i = 1; i <= a.length; i++)
            for (let j = 1; j <= b.length; j++)
                d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        return d[a.length][b.length];
    };
    const best = names.map((n) => ({ n, d: distance(name, n) })).sort((a, b) => a.d - b.d)[0];
    return best && best.d <= 2 ? find(best.n)?.name : undefined;
}
const isTrue = (v) => !!v && /^(1|true|yes|on)$/i.test(v);
/** Runs one mbx command line. Returns the exit code: 0 ok, 1 failed, 2 used wrongly. */
export async function main(argv, deps) {
    const json = argv.includes('--json');
    const [first, ...rest] = argv;
    try {
        if (!first || first === 'help' || first === '--help' || first === '-h') {
            const topic = rest.find((a) => !a.startsWith('-'));
            const command = topic ? find(topic) : undefined;
            if (topic && !command)
                throw usageError(`No command "${topic}". Run mbx help.`);
            deps.io.out(command ? commandHelp(command) : mainHelp());
            return 0;
        }
        if (first === 'version' || first === '--version' || first === '-v') {
            deps.io.out(json ? JSON.stringify({ version: VERSION }) : VERSION);
            return 0;
        }
        const command = find(first);
        if (!command) {
            const guess = closest(first);
            throw usageError(`Unknown command "${first}".${guess ? ` Did you mean mbx ${guess}?` : ''} Run mbx help.`);
        }
        let parsed;
        try {
            parsed = parseArgs({ args: rest, options: { ...SHARED, ...command.options }, allowPositionals: true, strict: true });
        }
        catch (e) {
            const message = (e instanceof Error ? e.message : String(e)).replace(/\. To specify a positional argument.*$/s, '').replace(/^Option /, 'Option ');
            const dash = rest.find((a) => /^-[^-].*:/.test(a));
            throw usageError(`${message}.${dash ? ` To search for ${dash}, put the search after --: mbx ${command.name} -- ${dash}` : ''} See: mbx help ${command.name}`);
        }
        if (parsed.values.help) {
            deps.io.out(commandHelp(command));
            return 0;
        }
        let config;
        let store;
        let gmail;
        const ctx = {
            deps,
            values: parsed.values,
            positionals: parsed.positionals,
            json,
            p: paint(deps.io.isTTY && !json && !deps.env.NO_COLOR),
            emit(data, text) {
                if (json)
                    deps.io.out(JSON.stringify(data, null, deps.io.isTTY ? 2 : undefined));
                else {
                    const out = text();
                    deps.io.out(Array.isArray(out) ? out.join('\n') : out);
                }
            },
            config: () => (config ??= loadConfig(deps.env)),
            store: () => (store ??= deps.store()),
            gmail: () => (gmail ??= new Gmail({ store: ctx.store(), config: ctx.config(), fetch: deps.fetch, sleep: deps.sleep, readOnly: isTrue(deps.env.MBX_READ_ONLY) })),
            account: () => resolveAccount(ctx.config(), str(parsed.values.account), deps.env),
        };
        await command.run(ctx);
        return 0;
    }
    catch (e) {
        const code = e instanceof MbxError ? e.code : 'error';
        const message = e instanceof Error ? e.message : String(e);
        if (json)
            deps.io.out(JSON.stringify({ error: { code, message } }));
        else
            deps.io.err(`mbx: ${message}`);
        if (!(e instanceof MbxError) && deps.env.MBX_DEBUG && e instanceof Error)
            deps.io.err(e.stack ?? '');
        return code === 'usage' ? 2 : 1;
    }
}
