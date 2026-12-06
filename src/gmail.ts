import { allows, clientOf, scopesFor, scopeUrls, type Capability, type Config } from './config.ts';
import { MbxError, usageError } from './errors.ts';
import {
  addressOf,
  attachmentsOf,
  bodies,
  buildMessage,
  cutQuoted,
  header,
  htmlToText,
  nameOf,
  replySubject,
  splitAddresses,
  toRaw,
  type Header,
  type OutgoingAttachment,
  type OutgoingMessage,
  type Part,
} from './mime.ts';
import { refreshAccessToken, type Fetch } from './oauth.ts';
import { readClient, readToken, type SecretStore } from './store.ts';

/** One process's view of your Gmail accounts through the Gmail API (users/me, per account token). */

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
/** Waits between tries when Gmail says to slow down: about a minute in all, the quota's window. */
const RETRY_WAITS_MS = [2_000, 4_000, 8_000, 16_000, 30_000];
/** The most the Gmail API takes for one message (attachments are base64, so about 25 MB of files). */
const MAX_MESSAGE_BYTES = 35 * 1024 * 1024;

/** Gmail web's link to a thread in a given account (`authuser` picks the account). */
export const threadUrl = (account: string, id: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${id}`;
export const draftsUrl = (account: string) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#drafts`;

const VERBS: Record<Capability, string> = { read: 'read mail', draft: 'save drafts', send: 'send mail', modify: 'change labels' };

interface RawMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
  raw?: string;
}

export interface Label {
  id: string;
  name: string;
  type: 'system' | 'user';
}

export interface ThreadSummary {
  account: string;
  id: string;
  /** Time of the latest message, ISO 8601. */
  date: string;
  subject: string;
  snippet: string;
  /** The latest message's sender. */
  from: string;
  /** Who wrote in the thread, by name; "me" for this account. */
  participants: string[];
  messages: number;
  unread: boolean;
  starred: boolean;
  labels: string[];
  url: string;
}

export interface MessageSummary {
  account: string;
  id: string;
  threadId: string;
  date: string;
  from: string;
  to: string;
  subject: string;
  snippet: string;
  unread: boolean;
  starred: boolean;
  labels: string[];
  url: string;
}

export interface MessageView {
  id: string;
  threadId: string;
  /** The RFC 822 Message-ID header. */
  messageId: string | null;
  date: string;
  from: string;
  to: string | null;
  cc: string | null;
  replyTo: string | null;
  subject: string;
  labels: string[];
  unread: boolean;
  /** Sent from this account. */
  sent: boolean;
  attachments: { name: string; type: string; size: number }[];
  body: string;
  /** Earlier messages quoted at the end were cut (--full keeps them). */
  quotedCut?: boolean;
  html?: string | null;
  headers?: Header[];
}

export interface ThreadView {
  account: string;
  id: string;
  url: string;
  subject: string;
  messages: MessageView[];
}

export interface ReadOptions {
  full?: boolean;
  html?: boolean;
  headers?: boolean;
  maxChars?: number;
}

export interface ComposeInput {
  from?: string | null;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string | null;
  body: string;
  /** A thread (or message) id to reply to: its last message, in the same thread. */
  reply?: string | null;
  replyAll?: boolean;
  attachments?: OutgoingAttachment[];
}

export interface Composed {
  message: OutgoingMessage;
  threadId: string | null;
  rfc822: string;
}

export interface DraftSummary {
  id: string;
  threadId: string;
  messageId: string;
  date: string;
  to: string;
  subject: string;
  snippet: string;
}

export interface AttachmentRef {
  messageId: string;
  name: string;
  type: string;
  size: number;
  attachmentId?: string;
  data?: string;
}

export interface LabelChange {
  add?: string[];
  remove?: string[];
  trash?: boolean;
  untrash?: boolean;
}

export interface GmailOptions {
  store: SecretStore;
  config: Config;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** MBX_READ_ONLY: refuse anything but reading. */
  readOnly?: boolean;
}

const iso = (internalDate: string | undefined) => (internalDate ? new Date(Number(internalDate)).toISOString() : '');
const enc = encodeURIComponent;
const notDraft = (m: RawMessage) => !m.labelIds?.includes('DRAFT');

export class Gmail {
  readonly config: Config;
  private readonly store: SecretStore;
  private readonly fetchImpl: Fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly readOnly: boolean;
  private readonly tokens = new Map<string, { accessToken: string; expiresAt: number }>();
  private readonly labelCache = new Map<string, Label[]>();

  constructor(options: GmailOptions) {
    this.config = options.config;
    this.store = options.store;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.readOnly = options.readOnly ?? false;
  }

  /** A fresh access token for the account, refreshed with its stored refresh token. */
  async accessToken(email: string): Promise<string> {
    const cached = this.tokens.get(email);
    if (cached && cached.expiresAt > Date.now()) return cached.accessToken;
    const token = await readToken(this.store, email);
    if (!token) throw new MbxError('not_connected', `${email} has no token in the ${this.store.name} store. Connect it: mbx oauth ${email}`);
    const clientName = token.client ?? clientOf(this.config, email);
    const client = await readClient(this.store, clientName);
    if (!client) throw new MbxError('no_client', `The OAuth client "${clientName}" that connected ${email} is not in the ${this.store.name} store. Store it: mbx client add <file>${clientName === 'default' ? '' : ` --name ${clientName}`}`);
    const fresh = await refreshAccessToken(this.fetchImpl, client, token.refreshToken, email);
    this.tokens.set(email, fresh);
    return fresh.accessToken;
  }

  /** Checks the account may do one of these things before any call: config, lock, scopes, token. */
  async require(email: string, ...capabilities: Capability[]): Promise<void> {
    const account = this.config.accounts[email];
    if (!account) throw new MbxError('unknown_account', `${email} is not connected. Connect it: mbx oauth ${email}`);
    const capability = capabilities.find((c) => allows(scopeUrls(account.scopes), c)) ?? capabilities[0];
    if (this.readOnly && capability !== 'read') throw new MbxError('read_only', `MBX_READ_ONLY is set, so mbx won't ${VERBS[capability]}.`);
    if (!allows(scopeUrls(account.scopes), capability)) {
      const wanted = [...new Set([...account.scopes, ...scopesFor(capability)])].join(',');
      throw new MbxError('scope', `${email} is connected with ${account.scopes.join(', ')}, which can't ${VERBS[capability]}. Connect it again with more: mbx oauth ${email} --scopes ${wanted}`);
    }
    const token = await readToken(this.store, email);
    if (!token) throw new MbxError('not_connected', `${email} has no token in the ${this.store.name} store. Connect it: mbx oauth ${email}`);
    if (!allows(token.scopes, capability)) {
      throw new MbxError('scope', `Google didn't grant ${email} the scope to ${VERBS[capability]}. Run mbx oauth ${email} again and tick every box on the consent page.`);
    }
  }

  /**
   * One Gmail API call. Over the rate limit (6,000 quota units a minute per account) it waits and
   * tries again, for about a minute. A send or a new draft (`once`) is never retried after a
   * server error, only when Google refused it outright, so nothing goes out twice.
   */
  private async call<T>(email: string, path: string, init: RequestInit = {}, options: { once?: boolean } = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.accessToken(email);
      const res = await this.fetchImpl(`${API}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) },
      });
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : {}) as T;
      const error = (() => {
        try {
          return (JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } }).error;
        } catch {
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
        if (res.status === 404 || (res.status === 400 && /invalid id/i.test(message))) throw new MbxError('not_found', `Gmail found nothing for that id in ${email}.`, res.status);
        if (res.status === 403 && /insufficient/i.test(message)) {
          throw new MbxError('scope', `Gmail refused for lack of a scope (${message}). Check the scopes with mbx accounts, and connect again with more: mbx oauth ${email} --scopes ...`, res.status);
        }
        throw new MbxError('google', `Gmail API ${res.status} for ${email}: ${message}`, res.status);
      }
      const after = Number(res.headers.get('retry-after'));
      await this.sleep(after > 0 ? Math.min(after * 1000, 60_000) : RETRY_WAITS_MS[attempt]);
    }
  }

  async labels(email: string): Promise<Label[]> {
    const cached = this.labelCache.get(email);
    if (cached) return cached;
    await this.require(email, 'read', 'modify');
    const res = await this.call<{ labels?: Label[] }>(email, '/labels');
    const labels = (res.labels ?? []).map((l) => ({ id: l.id, name: l.name, type: l.type === 'user' ? ('user' as const) : ('system' as const) }));
    labels.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'system' ? -1 : 1));
    this.labelCache.set(email, labels);
    return labels;
  }

  private async labelNames(email: string): Promise<Map<string, string>> {
    return new Map((await this.labels(email)).map((l) => [l.id, l.name]));
  }

  /** Threads matching a Gmail search, newest first. */
  async listThreads(email: string, q: string, options: { limit: number; page?: string; spamTrash?: boolean }): Promise<{ items: ThreadSummary[]; next: string | null }> {
    await this.require(email, 'read');
    const { refs, next } = await this.page<{ id: string; snippet?: string }>(email, '/threads', 'threads', q, options);
    const names = await this.labelNames(email);
    const items = await mapLimit(refs, 5, (ref) => this.threadSummary(email, ref, names));
    return { items, next };
  }

  /** Single messages matching a Gmail search, newest first. */
  async listMessages(email: string, q: string, options: { limit: number; page?: string; spamTrash?: boolean }): Promise<{ items: MessageSummary[]; next: string | null }> {
    await this.require(email, 'read');
    const { refs, next } = await this.page<{ id: string }>(email, '/messages', 'messages', q, options);
    const names = await this.labelNames(email);
    const items = await mapLimit(refs, 5, async (ref): Promise<MessageSummary> => {
      const params = new URLSearchParams({ format: 'metadata' });
      for (const h of ['From', 'To', 'Subject']) params.append('metadataHeaders', h);
      const m = await this.call<RawMessage>(email, `/messages/${enc(ref.id)}?${params}`);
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
  private async page<R>(email: string, path: string, key: string, q: string, options: { limit: number; page?: string; spamTrash?: boolean }) {
    const refs: R[] = [];
    let pageToken = options.page;
    while (refs.length < options.limit) {
      const params = new URLSearchParams({ maxResults: String(Math.min(options.limit - refs.length, 500)) });
      if (q) params.set('q', q);
      if (pageToken) params.set('pageToken', pageToken);
      if (options.spamTrash) params.set('includeSpamTrash', 'true');
      const res = await this.call<Record<string, unknown> & { nextPageToken?: string }>(email, `${path}?${params}`);
      refs.push(...((res[key] as R[] | undefined) ?? []));
      pageToken = res.nextPageToken;
      if (!pageToken) break;
    }
    return { refs: refs.slice(0, options.limit), next: pageToken ?? null };
  }

  private async threadSummary(email: string, ref: { id: string; snippet?: string }, names: Map<string, string>): Promise<ThreadSummary> {
    const params = new URLSearchParams({ format: 'metadata' });
    for (const h of ['From', 'To', 'Subject']) params.append('metadataHeaders', h);
    const thread = await this.call<{ messages?: RawMessage[] }>(email, `/threads/${enc(ref.id)}?${params}`);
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
  private async messagesOf(email: string, id: string, format: 'full' | 'metadata', extra = ''): Promise<{ threadId: string; messages: RawMessage[] }> {
    try {
      const thread = await this.call<{ id: string; messages?: RawMessage[] }>(email, `/threads/${enc(id)}?format=${format}${extra}`);
      const all = thread.messages ?? [];
      const sent = all.filter(notDraft);
      return { threadId: thread.id ?? id, messages: sent.length ? sent : all };
    } catch (e) {
      if (!(e instanceof MbxError && e.code === 'not_found')) throw e;
      const message = await this.call<RawMessage>(email, `/messages/${enc(id)}?format=${format}${extra}`);
      return { threadId: message.threadId, messages: [message] };
    }
  }

  /** A whole thread, oldest first (or the one message, given a message id). */
  async read(email: string, id: string, options: ReadOptions = {}): Promise<ThreadView> {
    await this.require(email, 'read');
    const { threadId, messages } = await this.messagesOf(email, id, 'full');
    const names = await this.labelNames(email);
    const views = messages.map((m) => this.view(m, options, names));
    return { account: email, id: threadId, url: threadUrl(email, threadId), subject: views[0]?.subject ?? '', messages: views };
  }

  private view(m: RawMessage, options: ReadOptions, names: Map<string, string>): MessageView {
    const h = m.payload?.headers;
    const { text, html } = bodies(m.payload);
    const whole = (text ?? (html ? htmlToText(html) : '')).trim();
    const quoted = options.full ? { text: whole, cut: false } : cutQuoted(whole);
    let body = quoted.text;
    if (options.maxChars && body.length > options.maxChars) body = `${body.slice(0, options.maxChars)}\n[cut at ${options.maxChars} characters]`;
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
  async raw(email: string, messageId: string): Promise<Buffer> {
    await this.require(email, 'read');
    const m = await this.call<RawMessage>(email, `/messages/${enc(messageId)}?format=raw`);
    return Buffer.from(m.raw ?? '', 'base64url');
  }

  async attachments(email: string, id: string): Promise<AttachmentRef[]> {
    await this.require(email, 'read');
    const { messages } = await this.messagesOf(email, id, 'full');
    return messages.flatMap((m) => attachmentsOf(m.payload).map((a) => ({ messageId: m.id, ...a })));
  }

  async download(email: string, attachment: AttachmentRef): Promise<Buffer> {
    if (attachment.data) return Buffer.from(attachment.data, 'base64url');
    const res = await this.call<{ data?: string }>(email, `/messages/${enc(attachment.messageId)}/attachments/${enc(attachment.attachmentId ?? '')}`);
    return Buffer.from(res.data ?? '', 'base64url');
  }

  /** Who to answer, and the headers that keep a reply in its thread. */
  private async replyContext(email: string, id: string, fromAlias?: string | null) {
    const params = new URLSearchParams();
    for (const h of ['From', 'To', 'Cc', 'Reply-To', 'Subject', 'Message-ID', 'References']) params.append('metadataHeaders', h);
    const { messages } = await this.messagesOf(email, id, 'metadata', `&${params}`);
    const target = messages.at(-1);
    if (!target) throw new MbxError('not_found', `Thread ${id} has no messages in ${email}.`);
    const h = target.payload?.headers;
    const mine = target.labelIds?.includes('SENT') ?? false;
    const self = new Set([email, fromAlias ? addressOf(fromAlias) : ''].filter(Boolean));
    const to = (mine ? header(h, 'To') : (header(h, 'Reply-To') ?? header(h, 'From'))) ?? '';
    const seen = new Set(splitAddresses(to).map(addressOf));
    const others = mine ? splitAddresses(header(h, 'Cc') ?? '') : [...splitAddresses(header(h, 'To') ?? ''), ...splitAddresses(header(h, 'Cc') ?? '')];
    const cc = others.filter((one) => {
      const address = addressOf(one);
      if (self.has(address) || seen.has(address)) return false;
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
  async compose(email: string, input: ComposeInput): Promise<Composed> {
    let to = (input.to ?? []).join(', ');
    let cc = (input.cc ?? []).join(', ');
    let subject = input.subject?.trim() || null;
    let inReplyTo: string | null = null;
    let references: string | null = null;
    let threadId: string | null = null;
    if (input.reply) {
      const reply = await this.replyContext(email, input.reply, input.from);
      threadId = reply.threadId;
      if (!to) to = reply.to;
      if (input.replyAll && reply.cc) cc = [cc, reply.cc].filter(Boolean).join(', ');
      subject ??= reply.subject;
      inReplyTo = reply.messageId;
      references = reply.references;
    }
    const bcc = (input.bcc ?? []).join(', ');
    if (!to && !cc && !bcc) throw usageError('Say who it goes to: --to (or --reply <thread-id> to answer a thread).');
    if (!subject) throw usageError('A new message needs a --subject.');
    const message: OutgoingMessage = { from: input.from ?? null, to, cc: cc || null, bcc: bcc || null, subject, body: input.body, inReplyTo, references, attachments: input.attachments ?? [] };
    const rfc822 = buildMessage(message);
    if (Buffer.byteLength(rfc822) > MAX_MESSAGE_BYTES) throw usageError(`That message is ${(Buffer.byteLength(rfc822) / 1024 / 1024).toFixed(1)} MB encoded. Gmail takes about 25 MB of attachments at most.`);
    return { message, threadId, rfc822 };
  }

  async saveDraft(email: string, input: ComposeInput, replace?: string | null) {
    await this.require(email, 'draft');
    const composed = await this.compose(email, input);
    const body = JSON.stringify({ message: { raw: toRaw(composed.rfc822), ...(composed.threadId ? { threadId: composed.threadId } : {}) } });
    const draft = replace
      ? await this.call<{ id: string; message: { id: string; threadId: string } }>(email, `/drafts/${enc(replace)}`, { method: 'PUT', body }, { once: true })
      : await this.call<{ id: string; message: { id: string; threadId: string } }>(email, '/drafts', { method: 'POST', body }, { once: true });
    return { account: email, id: draft.id, messageId: draft.message.id, threadId: draft.message.threadId, url: draftsUrl(email), message: composed.message };
  }

  async send(email: string, input: ComposeInput | { draft: string }) {
    await this.require(email, 'send');
    if ('draft' in input) {
      const sent = await this.call<{ id: string; threadId: string }>(email, '/drafts/send', { method: 'POST', body: JSON.stringify({ id: input.draft }) }, { once: true });
      return { account: email, id: sent.id, threadId: sent.threadId, url: threadUrl(email, sent.threadId), message: null };
    }
    const composed = await this.compose(email, input);
    const sent = await this.call<{ id: string; threadId: string }>(
      email,
      '/messages/send',
      { method: 'POST', body: JSON.stringify({ raw: toRaw(composed.rfc822), ...(composed.threadId ? { threadId: composed.threadId } : {}) }) },
      { once: true },
    );
    return { account: email, id: sent.id, threadId: sent.threadId, url: threadUrl(email, sent.threadId), message: composed.message };
  }

  async drafts(email: string, limit: number): Promise<DraftSummary[]> {
    await this.require(email, 'read', 'draft');
    const res = await this.call<{ drafts?: { id: string }[] }>(email, `/drafts?maxResults=${Math.min(Math.max(limit, 1), 500)}`);
    return mapLimit(res.drafts ?? [], 5, async (d): Promise<DraftSummary> => {
      const draft = await this.call<{ id: string; message: RawMessage }>(email, `/drafts/${enc(d.id)}?format=metadata`);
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

  async deleteDraft(email: string, id: string): Promise<void> {
    await this.require(email, 'draft');
    await this.call(email, `/drafts/${enc(id)}`, { method: 'DELETE' });
  }

  /** A label's id from its name (any case) or id. */
  async labelId(email: string, nameOrId: string): Promise<string> {
    const labels = await this.labels(email);
    const found = labels.find((l) => l.id === nameOrId) ?? labels.find((l) => l.name.toLowerCase() === nameOrId.toLowerCase());
    if (!found) {
      const user = labels.filter((l) => l.type === 'user').map((l) => l.name);
      throw new MbxError('not_found', `${email} has no label "${nameOrId}".${user.length ? ` Labels: ${user.slice(0, 20).join(', ')}${user.length > 20 ? ', ...' : ''}` : ''}`);
    }
    return found.id;
  }

  /** Adds and removes labels, or moves to or from the trash, for threads (or messages). */
  async modify(email: string, ids: string[], change: LabelChange, kind: 'threads' | 'messages' = 'threads'): Promise<void> {
    await this.require(email, 'modify');
    const add = await Promise.all((change.add ?? []).map((l) => this.labelId(email, l)));
    const remove = await Promise.all((change.remove ?? []).map((l) => this.labelId(email, l)));
    for (const id of ids) {
      if (change.trash) await this.call(email, `/${kind}/${enc(id)}/trash`, { method: 'POST' });
      if (change.untrash) await this.call(email, `/${kind}/${enc(id)}/untrash`, { method: 'POST' });
      if (add.length || remove.length) {
        await this.call(email, `/${kind}/${enc(id)}/modify`, { method: 'POST', body: JSON.stringify({ addLabelIds: add, removeLabelIds: remove }) });
      }
    }
  }
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}
