import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Deps } from '../src/commands.ts';
import { saveConfig, SCOPES, type Config, type ScopeName } from '../src/config.ts';
import { memoryStore } from '../src/store.ts';

export const ME = 'me@example.com';

export interface Call {
  method: string;
  url: string;
  body: string | null;
}

type Handler = (call: Call) => Response | Promise<Response> | undefined;

/**
 * A stand-in for Google: the token endpoint always hands out an access token, and `routes`
 * answer Gmail API calls by "METHOD /path" prefix (the part after /users/me).
 */
export function fakeGoogle(routes: Record<string, Handler | object> = {}) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call: Call = { method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : null };
    calls.push(call);
    if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'access', expires_in: 3600 });
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return new Response('');
    const path = url.replace('https://gmail.googleapis.com/gmail/v1/users/me', '');
    const key = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((k) => {
        const [method, prefix] = k.split(' ');
        return method === call.method && path.startsWith(prefix);
      });
    if (!key) return Response.json({ error: { message: `no route for ${call.method} ${path}` } }, { status: 404 });
    const route = routes[key];
    const res = typeof route === 'function' ? await (route as Handler)(call) : Response.json(route);
    return res ?? Response.json({ error: { message: 'not found' } }, { status: 404 });
  }) as typeof fetch;
  return { fetch: impl, calls, gmailCalls: () => calls.filter((c) => c.url.includes('gmail.googleapis.com')) };
}

/** A store holding the default client and a token for ME with these scopes. */
export function storeWith(scopes: ScopeName[] = ['readonly', 'compose']) {
  return memoryStore({
    'client:default': JSON.stringify({ clientId: 'id.apps.googleusercontent.com', clientSecret: 'secret' }),
    [`token:${ME}`]: JSON.stringify({ refreshToken: 'refresh', scopes: scopes.map((s) => SCOPES[s]), client: 'default', connectedAt: '2026-12-01T00:00:00Z' }),
  });
}

export const configWith = (scopes: ScopeName[] = ['readonly', 'compose']): Config => ({
  default: ME,
  accounts: { [ME]: { scopes } },
  clients: { default: { clientId: 'id.apps.googleusercontent.com' } },
});

/** Deps for main() with a temp config folder, captured output and the given fake Google. */
export function testDeps(options: { fetch?: typeof fetch; store?: ReturnType<typeof memoryStore>; config?: Config | null; env?: Record<string, string>; stdin?: string; openUrl?: (url: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mbx-test-'));
  const env: Record<string, string | undefined> = { MBX_HOME: home, ...options.env };
  if (options.config !== null) saveConfig(options.config ?? configWith(), env);
  const out: string[] = [];
  const err: string[] = [];
  const store = options.store ?? storeWith();
  const deps: Deps = {
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      write: (d) => void out.push(typeof d === 'string' ? d : Buffer.from(d).toString('utf8')),
      stdin: async () => options.stdin ?? '',
      isTTY: false,
    },
    env,
    cwd: home,
    store: () => store,
    fetch: options.fetch ?? fakeGoogle().fetch,
    sleep: async () => undefined,
    openUrl: options.openUrl ?? (() => undefined),
  };
  return { deps, out, err, home, env, store, text: () => out.join('\n'), json: () => JSON.parse(out.join('\n')) };
}

/** A Gmail API message with headers, for routes. */
export function message(id: string, threadId: string, headers: Record<string, string>, options: { labels?: string[]; body?: string; date?: number } = {}) {
  return {
    id,
    threadId,
    labelIds: options.labels ?? ['INBOX'],
    snippet: (options.body ?? '').slice(0, 50),
    internalDate: String(options.date ?? Date.UTC(2026, 11, 5, 9, 30)),
    payload: {
      mimeType: 'text/plain',
      headers: Object.entries(headers).map(([name, value]) => ({ name, value })),
      body: { data: Buffer.from(options.body ?? '').toString('base64url'), size: (options.body ?? '').length },
    },
  };
}
