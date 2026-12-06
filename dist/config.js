import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MbxError, usageError } from './errors.js';
/** The Gmail scopes an account can be connected with, by short name. */
export const SCOPES = {
    readonly: 'https://www.googleapis.com/auth/gmail.readonly',
    compose: 'https://www.googleapis.com/auth/gmail.compose',
    send: 'https://www.googleapis.com/auth/gmail.send',
    modify: 'https://www.googleapis.com/auth/gmail.modify',
};
export const SCOPE_NAMES = Object.keys(SCOPES);
export const SCOPE_HELP = {
    readonly: 'search and read mail, labels and attachments',
    compose: 'create drafts and send',
    send: 'send only: no reading, no drafts',
    modify: 'read, draft and send, plus labels, archive, read/unread and trash (never permanent delete)',
};
export const CAPABILITIES = ['read', 'draft', 'send', 'modify'];
const NEEDS = {
    read: ['readonly', 'modify'],
    draft: ['compose', 'modify'],
    send: ['compose', 'send', 'modify'],
    modify: ['modify'],
};
/** Whether these scopes (full URLs) allow a capability. */
export const allows = (granted, capability) => NEEDS[capability].some((s) => granted.includes(SCOPES[s]));
export const scopeUrls = (names) => names.map((n) => SCOPES[n]);
/** The scopes to ask for to do something, for error messages. */
export const scopesFor = (capability) => (capability === 'read' ? ['readonly'] : capability === 'modify' ? ['modify'] : ['readonly', 'compose']);
export const DEFAULT_CLIENT = 'default';
export const normalizeEmail = (email) => email.trim().toLowerCase();
const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;
export const isEmail = (value) => EMAIL.test(value.trim());
export function configDir(env = process.env) {
    if (env.MBX_HOME)
        return env.MBX_HOME;
    return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'mbx');
}
export const configPath = (env = process.env) => join(configDir(env), 'config.json');
export function parseScopes(value) {
    const names = value
        .split(/[\s,]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
    if (!names.length)
        throw usageError(`Give at least one scope: ${SCOPE_NAMES.join(', ')}.`);
    for (const name of names) {
        if (!SCOPE_NAMES.includes(name))
            throw usageError(`Unknown scope "${name}". Scopes: ${SCOPE_NAMES.join(', ')}.`);
    }
    return [...new Set(names)];
}
export function loadConfig(env = process.env) {
    const file = configPath(env);
    if (!existsSync(file))
        return { accounts: {}, clients: {} };
    let raw;
    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    }
    catch (e) {
        throw new MbxError('usage', `${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
    const accounts = {};
    for (const [email, account] of Object.entries(raw.accounts ?? {})) {
        if (!isEmail(email))
            throw usageError(`${file}: "${email}" is not an email address.`);
        const scopes = (account?.scopes ?? ['readonly']).map((s) => String(s).toLowerCase());
        for (const s of scopes) {
            if (!SCOPE_NAMES.includes(s))
                throw usageError(`${file}: ${email} has an unknown scope "${s}" (scopes: ${SCOPE_NAMES.join(', ')}).`);
        }
        accounts[normalizeEmail(email)] = { ...account, scopes: scopes };
    }
    const config = { accounts, clients: raw.clients ?? {} };
    if (raw.default)
        config.default = normalizeEmail(raw.default);
    return config;
}
export function saveConfig(config, env = process.env) {
    const dir = configDir(env);
    mkdirSync(dir, { recursive: true });
    const file = configPath(env);
    const tmp = `${file}.${process.pid}.tmp`;
    const out = { ...(config.default ? { default: config.default } : {}), accounts: config.accounts, clients: config.clients };
    writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`);
    renameSync(tmp, file);
}
export const clientOf = (config, email) => config.accounts[email]?.client ?? DEFAULT_CLIENT;
/**
 * The account a command runs as: --account, then $MBX_ACCOUNT, then the config's default, then
 * the only account there is.
 */
export function resolveAccount(config, requested, env = process.env) {
    const known = Object.keys(config.accounts);
    const pick = requested ?? env.MBX_ACCOUNT;
    if (pick) {
        const email = normalizeEmail(pick);
        if (config.accounts[email])
            return email;
        throw new MbxError('unknown_account', known.length ? `${pick} is not connected. Accounts: ${known.join(', ')}. Connect it: mbx oauth ${pick}` : `${pick} is not connected. Connect it: mbx oauth ${pick}`);
    }
    if (config.default && config.accounts[config.default])
        return config.default;
    if (known.length === 1)
        return known[0];
    if (!known.length)
        throw new MbxError('no_accounts', 'No accounts yet. Connect one: mbx oauth you@gmail.com');
    throw new MbxError('usage', `Pick an account with -a (${known.join(', ')}), or set a default: mbx accounts --default <email>`);
}
