import { randomBytes } from 'node:crypto';
import { basename, extname } from 'node:path';

/** Reading Gmail API message payloads as text, and writing RFC 822 messages to send. */

export interface Header {
  name: string;
  value: string;
}

export interface Part {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: Part[];
}

export const header = (headers: Header[] | undefined, name: string): string | null =>
  headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;

function decode(data: string, contentType: string | null): string {
  const bytes = Buffer.from(data, 'base64url');
  const charset = /charset="?([^";\s]+)"?/i.exec(contentType ?? '')?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Enough HTML to text for mail that has no plain part. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, text: string) => {
      const label = text.replace(/<[^>]+>/g, '').trim();
      return label && label !== href && !href.startsWith('mailto:') ? `${label} (${href})` : label || href;
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z0-9]+);/gi, (m, e: string) => {
      if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(parseInt(e.slice(2), 16));
      if (e.startsWith('#')) return String.fromCodePoint(Number(e.slice(1)));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const isAttachment = (part: Part) => !!part.filename || !!part.body?.attachmentId;

/** The text and HTML bodies of a message (not its attachments). */
export function bodies(payload: Part | undefined): { text: string | null; html: string | null } {
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (part: Part) => {
    const type = (part.mimeType ?? '').toLowerCase();
    if (!isAttachment(part) && part.body?.data) {
      const text = decode(part.body.data, header(part.headers, 'content-type'));
      if (type === 'text/plain') plain.push(text);
      else if (type === 'text/html') html.push(text);
    }
    part.parts?.forEach(walk);
  };
  if (payload) walk(payload);
  return { text: plain.length ? plain.join('\n').replace(/\r\n/g, '\n') : null, html: html.length ? html.join('\n') : null };
}

/** The message as plain text: the text part when there is one, else the HTML part as text. */
export function bodyText(payload: Part | undefined): string {
  const { text, html } = bodies(payload);
  return (text ?? (html ? htmlToText(html) : '')).replace(/\r\n/g, '\n').trim();
}

export interface AttachmentInfo {
  name: string;
  type: string;
  size: number;
  attachmentId?: string;
  /** Small attachments come inline in the payload instead of by id. */
  data?: string;
}

export function attachmentsOf(payload: Part | undefined): AttachmentInfo[] {
  const found: AttachmentInfo[] = [];
  const walk = (part: Part) => {
    if (part.filename) {
      found.push({
        name: part.filename,
        type: (part.mimeType ?? 'application/octet-stream').toLowerCase(),
        size: part.body?.size ?? 0,
        ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
        ...(part.body?.data ? { data: part.body.data } : {}),
      });
    }
    part.parts?.forEach(walk);
  };
  if (payload) walk(payload);
  return found;
}

/**
 * The message without the earlier messages it quotes ("On ... wrote:" and the `>` lines after
 * it), which are in the thread already. Only cuts when everything after the marker is quoted.
 */
export function cutQuoted(text: string): { text: string; cut: boolean } {
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const one = lines[i].trim();
    const two = `${one} ${(lines[i + 1] ?? '').trim()}`;
    const marker = /^On .+ wrote:$/.test(one) ? 1 : /^On .+ wrote:$/.test(two) && !/wrote:$/.test(one) ? 2 : 0;
    if (!marker) continue;
    const rest = lines.slice(i + marker).filter((l) => l.trim());
    if (rest.length && rest.every((l) => l.trimStart().startsWith('>'))) {
      return { text: lines.slice(0, i).join('\n').trimEnd(), cut: true };
    }
  }
  return { text, cut: false };
}

/** Splits "A <a@x.com>, \"B, Jr\" <b@y.com>" into addresses, keeping quoted commas. */
export function splitAddresses(list: string): string[] {
  return list
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((one) => one.trim())
    .filter(Boolean);
}

/** The bare address in "Name <a@b.c>", lowercased. */
export const addressOf = (one: string) => (/<([^<>]+)>\s*$/.exec(one)?.[1] ?? one).trim().replace(/^"|"$/g, '').toLowerCase();

/** The display name in "Name <a@b.c>", or the address when there is none. */
export function nameOf(one: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/.exec(one);
  return (m?.[1]?.trim() || m?.[2] || one).trim();
}

const hasNonAscii = (value: string) => /[^\x20-\x7e]/.test(value);

/** RFC 2047: a header value with non-ASCII text, as UTF-8 base64 encoded-words. */
export function encodeWord(value: string): string {
  if (!hasNonAscii(value)) return value;
  // Encoded-words stay under 75 characters, so split the text into small UTF-8 chunks.
  const words: string[] = [];
  let chunk = '';
  for (const char of value) {
    if (Buffer.byteLength(chunk + char) > 45) {
      words.push(chunk);
      chunk = '';
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w).toString('base64')}?=`).join(' ');
}

/** A list of addresses for a header, with non-ASCII display names encoded. */
export function encodeAddresses(list: string): string {
  return splitAddresses(list)
    .map((one) => {
      const m = /^(.*?)\s*<([^<>]+)>$/.exec(one);
      if (!m || !m[1]) return one;
      const name = m[1].replace(/^"|"$/g, '');
      return `${hasNonAscii(name) ? encodeWord(name) : `"${name.replace(/["\\]/g, '')}"`} <${m[2]}>`;
    })
    .join(', ');
}

export const replySubject = (subject: string | null | undefined): string => {
  const s = (subject ?? '').trim();
  return /^re:/i.test(s) ? s : `Re: ${s}`.trim();
};

const TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ics': 'text/calendar',
};

export const mimeTypeOf = (file: string) => TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';

export interface OutgoingAttachment {
  name: string;
  type: string;
  data: Buffer;
}

export interface OutgoingMessage {
  /** A send-as alias set up in Gmail. Left out, Gmail sends from the account's own address. */
  from?: string | null;
  to: string;
  cc?: string | null;
  bcc?: string | null;
  subject: string;
  body: string;
  inReplyTo?: string | null;
  references?: string | null;
  attachments?: OutgoingAttachment[];
}

const base64Lines = (data: Buffer) => data.toString('base64').replace(/.{76}/g, '$&\r\n');

/** A filename parameter: plain when ASCII, RFC 2231 (filename*=UTF-8''...) when not. */
function fileParam(param: 'name' | 'filename', name: string): string {
  const safe = basename(name).replace(/[\r\n"\\]/g, '_');
  if (!hasNonAscii(safe)) return `${param}="${safe}"`;
  return `${param}*=UTF-8''${encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;
}

/** The RFC 822 text of a message (CRLF line ends), plain text with any attachments. */
export function buildMessage(message: OutgoingMessage, boundary = `mbx_${randomBytes(12).toString('hex')}`): string {
  const raw = { From: message.from, To: message.to, Cc: message.cc, Bcc: message.bcc, Subject: message.subject, 'In-Reply-To': message.inReplyTo, References: message.references };
  for (const [name, value] of Object.entries(raw)) {
    if (value && /[\r\n]/.test(value)) throw new Error(`${name} cannot contain a line break`);
  }
  const headers: [string, string | null | undefined][] = [
    ['From', message.from ? encodeAddresses(message.from) : null],
    ['To', encodeAddresses(message.to)],
    ['Cc', message.cc ? encodeAddresses(message.cc) : null],
    ['Bcc', message.bcc ? encodeAddresses(message.bcc) : null],
    ['Subject', encodeWord(message.subject)],
    ['In-Reply-To', message.inReplyTo],
    ['References', message.references],
    ['MIME-Version', '1.0'],
  ];
  const head = headers
    .filter(([, v]) => v)
    .map(([n, v]) => `${n}: ${v}`)
    .join('\r\n');
  const text = Buffer.from(message.body.replace(/\r?\n/g, '\r\n'), 'utf8');
  const textHeaders = 'Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64';
  if (!message.attachments?.length) return `${head}\r\n${textHeaders}\r\n\r\n${base64Lines(text)}\r\n`;

  const parts = [
    `--${boundary}\r\n${textHeaders}\r\n\r\n${base64Lines(text)}\r\n`,
    ...message.attachments.map(
      (a) =>
        `--${boundary}\r\nContent-Type: ${a.type}; ${fileParam('name', a.name)}\r\nContent-Disposition: attachment; ${fileParam('filename', a.name)}\r\n` +
        `Content-Transfer-Encoding: base64\r\n\r\n${base64Lines(a.data)}\r\n`,
    ),
  ];
  return `${head}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join('')}--${boundary}--\r\n`;
}

export const toRaw = (rfc822: string) => Buffer.from(rfc822, 'utf8').toString('base64url');

/** Reads a message built above back into headers, text and attachments (for tests and --dry-run checks). */
export function parseBuilt(rfc822: string): { headers: Record<string, string>; body: string; attachments: { name: string; type: string; data: Buffer }[] } {
  const split = (block: string) => {
    const at = block.indexOf('\r\n\r\n');
    const head = block.slice(0, at);
    const rest = block.slice(at + 4);
    const headers = Object.fromEntries(
      head
        .split('\r\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]),
    );
    return { headers, rest };
  };
  const top = split(rfc822);
  const unb64 = (s: string) => Buffer.from(s.replace(/\r\n/g, ''), 'base64');
  const boundary = /boundary="([^"]+)"/.exec(top.headers['content-type'] ?? '')?.[1];
  if (!boundary) return { headers: top.headers, body: unb64(top.rest).toString('utf8').replace(/\r\n/g, '\n'), attachments: [] };
  const chunks = top.rest
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((c) => split(c.replace(/^\r\n/, '')));
  const [first, ...files] = chunks;
  return {
    headers: top.headers,
    body: unb64(first.rest).toString('utf8').replace(/\r\n/g, '\n'),
    attachments: files.map((f) => ({
      name: /filename="([^"]+)"/.exec(f.headers['content-disposition'] ?? '')?.[1] ?? decodeURIComponent(/filename\*=UTF-8''(\S+)/.exec(f.headers['content-disposition'] ?? '')?.[1] ?? ''),
      type: (f.headers['content-type'] ?? '').split(';')[0],
      data: unb64(f.rest),
    })),
  };
}
