import { allows, clientOf, scopesFor, scopeUrls } from './config.js';
import { MbxError, usageError } from './errors.js';
import { addressOf, attachmentsOf, bodies, buildMessage, cutQuoted, header, htmlToText, nameOf, replySubject, splitAddresses, toRaw, } from './mime.js';
import { refreshAccessToken } from './oauth.js';
import { readClient, readToken } from './store.js';
/** One process's view of your Gmail accounts through the Gmail API (users/me, per account token). */
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Waits between tries when Gmail says to slow down: about a minute in all, the quota's window. */
const RETRY_WAITS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
/** The most the Gmail API takes for one message (attachments are base64, so about 25 MB of files). */
const MAX_MESSAGE_BYTES = 35 * 1024 * 1024;
/** Gmail web's link to a thread in a given account (`authuser` picks the account). */
export const threadUrl = (account, id) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${id}`;
export const draftsUrl = (account) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#drafts`;
const VERBS = { read: 'read mail', draft: 'save drafts', send: 'send mail', modify: 'change labels' };
const iso = (internalDate) => (internalDate ? new Date(Number(internalDate)).toISOString() : '');
const enc = encodeURIComponent;
const notDraft = (m) => !m.labelIds?.includes('DRAFT');
export class Gmail {
    config;
    store;
    fetchImpl;
    sleep;
    readOnly;
    tokens = new Map();
    labelCache = new Map();
    constructor(options) {
        this.config = options.config;
        this.store = options.store;
        this.fetchImpl = options.fetch ?? fetch;
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.readOnly = options.readOnly ?? false;
    }
    /** A fresh access token for the account, refreshed with its stored refresh token. */
    async accessToken(email) {
        const cached = this.tokens.get(email);
        if (cached && cached.expiresAt > Date.now())
            return cached.accessToken;
        const token = await readToken(this.store, email);
        if (!token)
            throw new MbxError('not_connected', `${email} has no token in the ${this.store.name} store. Connect it: mbx oauth ${email}`);
        const clientName = token.client ?? clientOf(this.config, email);
        const client = await readClient(this.store, clientName);
        if (!client)
            throw new MbxError('no_client', `The OAuth client "${clientName}" that connected ${email} is not in the ${this.store.name} store. Store it: mbx client add <file>${clientName === 'default' ? '' : ` --name ${clientName}`}`);
        const fresh = await refreshAccessToken(this.fetchImpl, client, token.refreshToken, email);
        this.tokens.set(email, fresh);
        return fresh.accessToken;
    }
    /** Checks the account may do one of these things before any call: config, lock, scopes, token. */
    async require(email, ...capabilities) {
        const account = this.config.accounts[email];
        if (!account)
            throw new MbxError('unknown_account', `${email} is not connected. Connect it: mbx oauth ${email}`);
        const capability = capabilities.find((c) => allows(scopeUrls(account.scopes), c)) ?? capabilities[0];
        if (this.readOnly && capability !== 'read')
            throw new MbxError('read_only', `MBX_READ_ONLY is set, so mbx won't ${VERBS[capability]}.`);
        if (!allows(scopeUrls(account.scopes), capability)) {
            const wanted = [...new Set([...account.scopes, ...scopesFor(capability)])].join(',');
            throw new MbxError('scope', `${email} is connected with ${account.scopes.join(', ')}, which can't ${VERBS[capability]}. Connect it again with more: mbx oauth ${email} --scopes ${wanted}`);
        }
        const token = await readToken(this.store, email);
        if (!token)
            throw new MbxError('not_connected', `${email} has no token in the ${this.store.name} store. Connect it: mbx oauth ${email}`);
        if (!allows(token.scopes, capability)) {
            throw new MbxError('scope', `Google didn't grant ${email} the scope to ${VERBS[capability]}. Run mbx oauth ${email} again and tick every box on the consent page.`);
        }
    }
    /**
     * One Gmail API call. Over the rate limit (6,000 quota units a minute per account) it waits and
     * tries again, for about a minute. A send or a new draft (`once`) is never retried after a
     * server error, only when Google refused it outright, so nothing goes out twice.
     */
    async call(email, path, init = {}, options = {}) {
        for (let attempt = 0;; attempt++) {
            const token = await this.accessToken(email);
            const res = await this.fetchImpl(`${API}${path}`, {
                ...init,
                headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
            });
            const text = await res.text();
            if (res.ok)
                return (text ? JSON.parse(text) : {});
            const error = (() => {
                try {
                    return JSON.parse(text).error;
                }
                catch {
                    return undefined;
                }
            })();
            const message = error?.message ?? (text.slice(0, 200) || res.statusText);
            if (res.status === 401 && attempt === 0) {
                // The access token was revoked or expired early: refresh once and try again.
                this.tokens.delete(email);
                continue;
            }
            const rateLimited = res.status === 429 || (res.status === 403 && (error?.errors ?? []).some((e) => /rateLimitExceeded/i.test(e.reason ?? '')));
            const retry = attempt < RETRY_WAITS_MS.length && (rateLimited || (!options.once && res.status >= 500));
            if (!retry) {
                if (res.status === 404 || (res.status === 400 && /invalid id/i.test(message)))
                    throw new MbxError('not_found', `Gmail found nothing for that id in ${email}.`, res.status);
                if (res.status === 403 && /insufficient/i.test(message)) {
                    throw new MbxError('scope', `Gmail refused for lack of a scope (${message}). Check the scopes with mbx accounts, and connect again with more: mbx oauth ${email} --scopes ...`, res.status);
                }
                throw new MbxError('google', `Gmail API ${res.status} for ${email}: ${message}`, res.status);
            }
            const after = Number(res.headers.get('retry-after'));
            await this.sleep(after > 0 ? Math.min(after * 1000, 60_000) : RETRY_WAITS_MS[attempt]);
        }
    }
    async labels(email) {
        const cached = this.labelCache.get(email);
        if (cached)
            return cached;
        await this.require(email, 'read', 'modify');
        const res = await this.call(email, '/labels');
        const labels = (res.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type === 'user' ? 'user' : 'system' }));
        labels.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'system' ? -1 : 1));
        this.labelCache.set(email, labels);
        return labels;
    }
    async labelNames(email) {
        return new Map((await this.labels(email)).map((l) => [l.id, l.name]));
    }
    /** Threads matching a Gmail search, newest first. */
    async listThreads(email, q, options) {
        await this.require(email, 'read');
        const { refs, next } = await this.page(email, '/threads', 'threads', q, options);
        const names = await this.labelNames(email);
        const items = await mapLimit(refs, 5, (ref) => this.threadSummary(email, ref, names));
        return { items, next };
    }
    /** Single messages matching a Gmail search, newest first. */
    async listMessages(email, q, options) {
        await this.require(email, 'read');
        const { refs, next } = await this.page(email, '/messages', 'messages', q, options);
        const names = await this.labelNames(email);
        const items = await mapLimit(refs, 5, async (ref) => {
            const params = new URLSearchParams({ format: 'metadata' });
            for (const h of ['From', 'To', 'Subject'])
                params.append('metadataHeaders', h);
            const m = await this.call(email, `/messages/${enc(ref.id)}?${params}`);
            const h = m.payload?.headers;
            const labels = m.labelIds ?? [];
            return {
                account: email,
                id: m.id,
                threadId: m.threadId,
                date: iso(m.internalDate),
                from: header(h, 'From') ?? '',
                to: header(h, 'To') ?? '',
                subject: header(h, 'Subject') ?? '',
                snippet: htmlToText(m.snippet ?? ''),
                unread: labels.includes('UNREAD'),
                starred: labels.includes('STARRED'),
                labels: labels.map((id) => names.get(id) ?? id),
                url: threadUrl(email, m.threadId),
            };
        });
        return { items, next };
    }
    /** Pages through a list call until `limit` results. */
    async page(email, path, key, q, options) {
        const refs = [];
        let pageToken = options.page;
        while (refs.length < options.limit) {
            const params = new URLSearchParams({ maxResults: String(Math.min(options.limit - refs.length, 500)) });
            if (q)
                params.set('q', q);
            if (pageToken)
                params.set('pageToken', pageToken);
            if (options.spamTrash)
                params.set('includeSpamTrash', 'true');
            const res = await this.call(email, `${path}?${params}`);
            refs.push(...(res[key] ?? []));
            pageToken = res.nextPageToken;
            if (!pageToken)
                break;
        }
        return { refs: refs.slice(0, options.limit), next: pageToken ?? null };
    }
    async threadSummary(email, ref, names) {
        const params = new URLSearchParams({ format: 'metadata' });
        for (const h of ['From', 'To', 'Subject'])
            params.append('metadataHeaders', h);
        const thread = await this.call(email, `/threads/${enc(ref.id)}?${params}`);
        const all = thread.messages ?? [];
        const sent = all.filter(notDraft);
        const list = sent.length ? sent : all;
        const first = list[0];
        const last = list.at(-1);
        const labelIds = new Set(list.flatMap((m) => m.labelIds ?? []));
        const participants = [...new Set(list.map((m) => (m.labelIds?.includes('SENT') ? 'me' : nameOf(header(m.payload?.headers, 'From') ?? ''))))].filter(Boolean);
        return {
            account: email,
            id: ref.id,
            date: iso(last?.internalDate),
            subject: header(first?.payload?.headers, 'Subject') ?? '',
            snippet: htmlToText(last?.snippet ?? ref.snippet ?? ''),
            from: header(last?.payload?.headers, 'From') ?? '',
            participants,
            messages: sent.length,
            unread: labelIds.has('UNREAD'),
            starred: labelIds.has('STARRED'),
            labels: [...labelIds].map((id) => names.get(id) ?? id),
            url: threadUrl(email, ref.id),
        };
    }
    /** The messages of a thread id, or the one message of a message id. */
    async messagesOf(email, id, format, extra = '') {
        try {
            const thread = await this.call(email, `/threads/${enc(id)}?format=${format}${extra}`);
            const all = thread.messages ?? [];
            const sent = all.filter(notDraft);
            return { threadId: thread.id ?? id, messages: sent.length ? sent : all };
        }
        catch (e) {
            if (!(e instanceof MbxError && e.code === 'not_found'))
                throw e;
            const message = await this.call(email, `/messages/${enc(id)}?format=${format}${extra}`);
            return { threadId: message.threadId, messages: [message] };
        }
    }
    /** A whole thread, oldest first (or the one message, given a message id). */
    async read(email, id, options = {}) {
        await this.require(email, 'read');
        const { threadId, messages } = await this.messagesOf(email, id, 'full');
        const names = await this.labelNames(email);
        const views = messages.map((m) => this.view(m, options, names));
        return { account: email, id: threadId, url: threadUrl(email, threadId), subject: views[0]?.subject ?? '', messages: views };
    }
    view(m, options, names) {
        const h = m.payload?.headers;
        const { text, html } = bodies(m.payload);
        const whole = (text ?? (html ? htmlToText(html) : '')).trim();
        const quoted = options.full ? { text: whole, cut: false } : cutQuoted(whole);
        let body = quoted.text;
        if (options.maxChars && body.length > options.maxChars)
            body = `${body.slice(0, options.maxChars)}\n[cut at ${options.maxChars} characters]`;
        const labels = m.labelIds ?? [];
        return {
            id: m.id,
            threadId: m.threadId,
            messageId: header(h, 'Message-ID'),
            date: iso(m.internalDate) || (header(h, 'Date') ?? ''),
            from: header(h, 'From') ?? '',
            to: header(h, 'To'),
            cc: header(h, 'Cc'),
            replyTo: header(h, 'Reply-To'),
            subject: header(h, 'Subject') ?? '',
            labels: labels.map((id) => names.get(id) ?? id),
            unread: labels.includes('UNREAD'),
            sent: labels.includes('SENT'),
            attachments: attachmentsOf(m.payload).map(({ name, type, size }) => ({ name, type, size })),
            body,
            ...(quoted.cut ? { quotedCut: true } : {}),
            ...(options.html ? { html } : {}),
            ...(options.headers ? { headers: h ?? [] } : {}),
        };
    }
    /** The original message, as Gmail stores it (RFC 822). Takes a message id. */
    async raw(email, messageId) {
        await this.require(email, 'read');
        const m = await this.call(email, `/messages/${enc(messageId)}?format=raw`);
        return Buffer.from(m.raw ?? '', 'base64url');
    }
    async attachments(email, id) {
        await this.require(email, 'read');
        const { messages } = await this.messagesOf(email, id, 'full');
        return messages.flatMap((m) => attachmentsOf(m.payload).map((a) => ({ messageId: m.id, ...a })));
    }
    async download(email, attachment) {
        if (attachment.data)
            return Buffer.from(attachment.data, 'base64url');
        const res = await this.call(email, `/messages/${enc(attachment.messageId)}/attachments/${enc(attachment.attachmentId ?? '')}`);
        return Buffer.from(res.data ?? '', 'base64url');
    }
    /** Who to answer, and the headers that keep a reply in its thread. */
    async replyContext(email, id, fromAlias) {
        const params = new URLSearchParams();
        for (const h of ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Message-ID', 'References'])
            params.append('metadataHeaders', h);
        const { messages } = await this.messagesOf(email, id, 'metadata', `&${params}`);
        const target = messages.at(-1);
        if (!target)
            throw new MbxError('not_found', `Thread ${id} has no messages in ${email}.`);
        const h = target.payload?.headers;
        const mine = target.labelIds?.includes('SENT') ?? false;
        const self = new Set([email, fromAlias ? addressOf(fromAlias) : ''].filter(Boolean));
        const to = (mine ? header(h, 'To') : (header(h, 'Reply-To') ?? header(h, 'From'))) ?? '';
        const seen = new Set(splitAddresses(to).map(addressOf));
        const others = mine ? splitAddresses(header(h, 'Cc') ?? '') : [...splitAddresses(header(h, 'To') ?? ''), ...splitAddresses(header(h, 'Cc') ?? '')];
        const cc = others.filter((one) => {
            const address = addressOf(one);
            if (self.has(address) || seen.has(address))
                return false;
            seen.add(address);
            return true;
        });
        const messageId = header(h, 'Message-ID');
        return {
            threadId: target.threadId,
            to,
            cc: cc.join(', '),
            subject: replySubject(header(h, 'Subject')),
            messageId,
            references: [header(h, 'References'), messageId].filter(Boolean).join(' ') || null,
        };
    }
    /** The message to send or save, worked out from the input (and the thread, for a reply). */
    async compose(email, input) {
        let to = (input.to ?? []).join(', ');
        let cc = (input.cc ?? []).join(', ');
        let subject = input.subject?.trim() || null;
        let inReplyTo = null;
        let references = null;
        let threadId = null;
        if (input.reply) {
            const reply = await this.replyContext(email, input.reply, input.from);
            threadId = reply.threadId;
            if (!to)
                to = reply.to;
            if (input.replyAll && reply.cc)
                cc = [cc, reply.cc].filter(Boolean).join(', ');
            subject ??= reply.subject;
            inReplyTo = reply.messageId;
            references = reply.references;
        }
        const bcc = (input.bcc ?? []).join(', ');
        if (!to && !cc && !bcc)
            throw usageError('Say who it goes to: --to (or --reply <thread-id> to answer a thread).');
        if (!subject)
            throw usageError('A new message needs a --subject.');
        const message = { from: input.from ?? null, to, cc: cc || null, bcc: bcc || null, subject, body: input.body, inReplyTo, references, attachments: input.attachments ?? [] };
        const rfc822 = buildMessage(message);
        if (Buffer.byteLength(rfc822) > MAX_MESSAGE_BYTES)
            throw usageError(`That message is ${(Buffer.byteLength(rfc822) / 1024 / 1024).toFixed(1)} MB encoded. Gmail takes about 25 MB of attachments at most.`);
        return { message, threadId, rfc822 };
    }
    async saveDraft(email, input, replace) {
        await this.require(email, 'draft');
        const composed = await this.compose(email, input);
        const body = JSON.stringify({ message: { raw: toRaw(composed.rfc822), ...(composed.threadId ? { threadId: composed.threadId } : {}) } });
        const draft = replace
            ? await this.call(email, `/drafts/${enc(replace)}`, { method: 'PUT', body }, { once: true })
            : await this.call(email, '/drafts', { method: 'POST', body }, { once: true });
        return { account: email, id: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, url: draftsUrl(email), message: composed.message };
    }
    async send(email, input) {
        await this.require(email, 'send');
        if ('draft' in input) {
            const sent = await this.call(email, '/drafts/send', { method: 'POST', body: JSON.stringify({ id: input.draft }) }, { once: true });
            return { account: email, id: sent.id, threadId: sent.threadId, url: threadUrl(email, sent.threadId), message: null };
        }
        const composed = await this.compose(email, input);
        const sent = await this.call(email, '/messages/send', { method: 'POST', body: JSON.stringify({ raw: toRaw(composed.rfc822), ...(composed.threadId ? { threadId: composed.threadId } : {}) }) }, { once: true });
        return { account: email, id: sent.id, threadId: sent.threadId, url: threadUrl(email, sent.threadId), message: composed.message };
    }
    async drafts(email, limit) {
        await this.require(email, 'read', 'draft');
        const res = await this.call(email, `/drafts?maxResults=${Math.min(Math.max(limit, 1), 500)}`);
        return mapLimit(res.drafts ?? [], 5, async (d) => {
            const draft = await this.call(email, `/drafts/${enc(d.id)}?format=metadata`);
            const h = draft.message.payload?.headers;
            return {
                id: draft.id,
                threadId: draft.message.threadId,
                messageId: draft.message.id,
                date: iso(draft.message.internalDate),
                to: header(h, 'To') ?? '',
                subject: header(h, 'Subject') ?? '',
                snippet: htmlToText(draft.message.snippet ?? ''),
            };
        });
    }
    async deleteDraft(email, id) {
        await this.require(email, 'draft');
        await this.call(email, `/drafts/${enc(id)}`, { method: 'DELETE' });
    }
    /** A label's id from its name (any case) or id. */
    async labelId(email, nameOrId) {
        const labels = await this.labels(email);
        const found = labels.find((l) => l.id === nameOrId) ?? labels.find((l) => l.name.toLowerCase() === nameOrId.toLowerCase());
        if (!found) {
            const user = labels.filter((l) => l.type === 'user').map((l) => l.name);
            throw new MbxError('not_found', `${email} has no label "${nameOrId}".${user.length ? ` Labels: ${user.slice(0, 20).join(', ')}${user.length > 20 ? ', ...' : ''}` : ''}`);
        }
        return found.id;
    }
    /** Adds and removes labels, or moves to or from the trash, for threads (or messages). */
    async modify(email, ids, change, kind = 'threads') {
        await this.require(email, 'modify');
        const add = await Promise.all((change.add ?? []).map((l) => this.labelId(email, l)));
        const remove = await Promise.all((change.remove ?? []).map((l) => this.labelId(email, l)));
        for (const id of ids) {
            if (change.trash)
                await this.call(email, `/${kind}/${enc(id)}/trash`, { method: 'POST' });
            if (change.untrash)
                await this.call(email, `/${kind}/${enc(id)}/untrash`, { method: 'POST' });
            if (add.length || remove.length) {
                await this.call(email, `/${kind}/${enc(id)}/modify`, { method: 'POST', body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) });
            }
        }
    }
}
export async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i]);
        }
    }));
    return out;
}
