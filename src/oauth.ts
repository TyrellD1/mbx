import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MbxError } from './errors.ts';
import type { OAuthClient } from './store.ts';

/** Google's OAuth 2.0 for an installed (Desktop) app: a loopback redirect with PKCE. */

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const PROFILE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';

export type Fetch = typeof fetch;

export const reconnectHint = (email: string) =>
  `Connect it again: mbx oauth ${email}. (A token stops working when it goes unused for 6 months, when the password changes, when access is removed in the Google account's security settings, or after 7 days while the Google Cloud app is in Testing.)`;

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function authUrl(options: { clientId: string; redirectUri: string; scopes: string[]; email?: string; state: string; challenge: string }): string {
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: options.scopes.join(' '),
    // Always a refresh token: offline access, and the consent page every time.
    access_type: 'offline',
    prompt: 'consent',
    state: options.state,
    code_challenge: options.challenge,
    code_challenge_method: 'S256',
  });
  if (options.email) params.set('login_hint', options.email);
  return `${AUTH_URL}?${params}`;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenCall(fetchImpl: Fetch, body: Record<string, string>): Promise<TokenResponse & { status: number }> {
  const res = await fetchImpl(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  return { ...json, status: res.status };
}

export interface Grant {
  refreshToken: string;
  accessToken: string;
  scopes: string[];
}

export async function exchangeCode(fetchImpl: Fetch, client: OAuthClient, code: string, verifier: string, redirectUri: string): Promise<Grant> {
  const res = await tokenCall(fetchImpl, {
    code,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  });
  if (!res.access_token || !res.refresh_token) {
    throw new MbxError('google', `Google refused the sign-in: ${res.error_description ?? res.error ?? `HTTP ${res.status}`}`, res.status);
  }
  return { refreshToken: res.refresh_token, accessToken: res.access_token, scopes: (res.scope ?? '').split(' ').filter(Boolean) };
}

export async function refreshAccessToken(fetchImpl: Fetch, client: OAuthClient, refreshToken: string, email: string): Promise<{ accessToken: string; expiresAt: number }> {
  const res = await tokenCall(fetchImpl, {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  if (res.error === 'invalid_grant') throw new MbxError('reconnect', `Google no longer accepts the token for ${email}. ${reconnectHint(email)}`, res.status);
  if (res.error === 'invalid_client' || res.error === 'unauthorized_client') {
    throw new MbxError('no_client', `Google rejected the OAuth client for ${email} (${res.error}). Was it deleted in Google Cloud? Store a new one (mbx client add <file>), then connect again.`, res.status);
  }
  if (!res.access_token) throw new MbxError('google', `Could not refresh the token for ${email}: ${res.error_description ?? res.error ?? `HTTP ${res.status}`}`, res.status);
  // A minute's margin, so a token never expires mid-call.
  return { accessToken: res.access_token, expiresAt: Date.now() + ((res.expires_in ?? 3600) - 60) * 1000 };
}

export async function revoke(fetchImpl: Fetch, token: string): Promise<void> {
  await fetchImpl(REVOKE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  }).catch(() => undefined);
}

/** The address of the account a token belongs to. */
export async function profileEmail(fetchImpl: Fetch, accessToken: string): Promise<string> {
  const res = await fetchImpl(PROFILE_URL, { headers: { authorization: `Bearer ${accessToken}` } });
  const json = (await res.json().catch(() => ({}))) as { emailAddress?: string; error?: { message?: string } };
  if (!res.ok || !json.emailAddress) {
    throw new MbxError('google', `Could not read the account's address from Gmail: ${json.error?.message ?? `HTTP ${res.status}`}. Is the Gmail API enabled in the Google Cloud project?`, res.status);
  }
  return json.emailAddress.toLowerCase();
}

/** Opens a URL in the default browser: $BROWSER, else the platform's opener. */
export function openBrowser(url: string, env: Record<string, string | undefined> = process.env): void {
  const [cmd, args] = env.BROWSER
    ? [env.BROWSER, [url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '""', url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
  } catch {
    // The link is printed too.
  }
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 24px;color:#1b1b1b;background:#f4efe4">` +
  `<p style="font:700 28px ui-monospace,monospace;margin:0 0 12px">mbx</p><p>${text}</p></body>`;

export interface AuthorizeOptions {
  client: OAuthClient;
  scopes: string[];
  email?: string;
  /** The loopback port; any free one when left out. Fix it to tunnel the redirect over SSH. */
  port?: number;
  open: boolean;
  openUrl: (url: string) => void;
  log: (line: string) => void;
  fetch: Fetch;
  timeoutMs?: number;
}

/**
 * The whole browser sign-in: listen on 127.0.0.1, send the person to Google's consent page,
 * take the code from the redirect, and trade it for tokens.
 */
export async function authorize(options: AuthorizeOptions): Promise<Grant> {
  const state = randomBytes(16).toString('base64url');
  const { verifier, challenge } = pkce();
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;

  const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
    let redirectUri = '';
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/') return void res.writeHead(404).end();
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const ok = !error && !!code && url.searchParams.get('state') === state;
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ok ? page('mbx: connected', 'Signed in. You can close this tab and go back to the terminal.') : page('mbx: not connected', `That didn't work (${error ?? 'the state did not match'}). Run mbx oauth again.`));
      clearTimeout(timer);
      server.close();
      if (ok) resolve({ code: code!, redirectUri });
      else reject(new MbxError('google', `The Google sign-in did not finish: ${error ?? 'the state did not match'}.`));
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new MbxError('google', 'Timed out waiting for the Google sign-in.'));
    }, timeoutMs);
    timer.unref();
    server.on('error', (e) => {
      clearTimeout(timer);
      reject(new MbxError('usage', `Could not listen on 127.0.0.1:${options.port ?? 0}: ${e.message}`));
    });
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const link = authUrl({ clientId: options.client.clientId, redirectUri, scopes: options.scopes, email: options.email, state, challenge });
      options.log(options.open ? 'Opening Google sign-in in your browser. If it does not open, use this link:' : 'Open this link in a browser on this machine:');
      options.log(`\n${link}\n`);
      options.log("Google may warn that the app isn't verified. It is your own Google Cloud app: choose Advanced, then Go to <your app>.");
      options.log('Waiting for the sign-in (10 minutes at most)...');
      if (options.open) options.openUrl(link);
    });
  });

  return exchangeCode(options.fetch, options.client, code, verifier, redirectUri);
}
