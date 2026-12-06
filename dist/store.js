import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from './config.js';
import { MbxError } from './errors.js';
const SERVICE = 'mbx';
const keyId = (key) => (key.kind === 'client' ? key.name : key.account);
const keyLabel = (key) => (key.kind === 'client' ? `mbx OAuth client ${key.name}` : `mbx token for ${key.account}`);
/** A locked keyring can open an unlock prompt; don't let that hang a headless run forever. */
const TIMEOUT_MS = 30_000;
function run(bin, args, input) {
    return new Promise((resolve) => {
        const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => child.kill('SIGTERM'), TIMEOUT_MS);
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ code: null, out, err: e.message, missing: e.code === 'ENOENT' });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, out, err });
        });
        child.stdin.on('error', () => undefined);
        child.stdin.end(input ?? '');
    });
}
const missingTool = (tool, how) => new MbxError('store', `${tool} is not installed, so there is no keyring to keep tokens in. ${how} Or set MBX_STORE=file to keep them in a private file.`);
/** Linux: the Secret Service (GNOME Keyring, KWallet) through libsecret's `secret-tool`. */
export function secretToolStore(bin = 'secret-tool') {
    const attributes = (key) => ['service', SERVICE, 'kind', key.kind, 'id', keyId(key)];
    const missing = () => missingTool('secret-tool', 'Install libsecret (Debian/Ubuntu: libsecret-tools; Arch and Fedora: libsecret).');
    return {
        name: 'secret-tool',
        async get(key) {
            const r = await run(bin, ['lookup', ...attributes(key)]);
            if (r.missing)
                throw missing();
            return r.code === 0 && r.out ? r.out : null;
        },
        async set(key, value) {
            const r = await run(bin, ['store', `--label=${keyLabel(key)}`, ...attributes(key)], value);
            if (r.missing)
                throw missing();
            if (r.code !== 0)
                throw new MbxError('store', `secret-tool could not store the secret: ${r.err.trim() || `exit ${r.code}`}`);
        },
        async delete(key) {
            const r = await run(bin, ['clear', ...attributes(key)]);
            if (r.missing)
                throw missing();
        },
    };
}
/**
 * macOS: the login Keychain through `security`. The secret goes in through `security -i` on
 * stdin, base64 encoded, so it never appears in a process list.
 */
export function keychainStore(bin = 'security') {
    const account = (key) => `${key.kind}:${keyId(key)}`;
    const missing = () => missingTool('security', 'It ships with macOS.');
    return {
        name: 'keychain',
        async get(key) {
            const r = await run(bin, ['find-generic-password', '-s', SERVICE, '-a', account(key), '-w']);
            if (r.missing)
                throw missing();
            if (r.code !== 0 || !r.out.trim())
                return null;
            return Buffer.from(r.out.trim(), 'base64').toString('utf8');
        },
        async set(key, value) {
            const b64 = Buffer.from(value, 'utf8').toString('base64');
            const command = `add-generic-password -U -s ${SERVICE} -a "${account(key)}" -l "${keyLabel(key)}" -w "${b64}"\n`;
            const r = await run(bin, ['-i'], command);
            if (r.missing)
                throw missing();
            if (r.code !== 0 || /error/i.test(r.err))
                throw new MbxError('store', `The Keychain could not store the secret: ${r.err.trim() || `exit ${r.code}`}`);
        },
        async delete(key) {
            const r = await run(bin, ['delete-generic-password', '-s', SERVICE, '-a', account(key)]);
            if (r.missing)
                throw missing();
        },
    };
}
/** A JSON file only you can read (0600), for servers and containers with no keyring. */
export function fileStore(file) {
    const id = (key) => `${key.kind}:${keyId(key)}`;
    const read = () => {
        if (!existsSync(file))
            return {};
        try {
            return JSON.parse(readFileSync(file, 'utf8'));
        }
        catch {
            throw new MbxError('store', `${file} is not valid JSON.`);
        }
    };
    const write = (data) => {
        mkdirSync(join(file, '..'), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
    };
    return {
        name: 'file',
        async get(key) {
            return read()[id(key)] ?? null;
        },
        async set(key, value) {
            write({ ...read(), [id(key)]: value });
        },
        async delete(key) {
            const data = read();
            if (!(id(key) in data))
                return;
            delete data[id(key)];
            write(data);
        },
    };
}
/** Secrets in memory, for tests. */
export function memoryStore(entries = {}) {
    const id = (key) => `${key.kind}:${keyId(key)}`;
    return {
        name: 'memory',
        entries,
        async get(key) {
            return entries[id(key)] ?? null;
        },
        async set(key, value) {
            entries[id(key)] = value;
        },
        async delete(key) {
            delete entries[id(key)];
        },
    };
}
/** The store for this machine, or the one MBX_STORE names (secret-tool, keychain or file). */
export function defaultStore(env = process.env, platform = process.platform) {
    const choice = env.MBX_STORE || (platform === 'darwin' ? 'keychain' : platform === 'win32' ? 'windows' : 'secret-tool');
    switch (choice) {
        case 'secret-tool':
            return secretToolStore(env.MBX_SECRET_TOOL || 'secret-tool');
        case 'keychain':
            return keychainStore();
        case 'file':
            return fileStore(join(configDir(env), 'secrets.json'));
        case 'windows': {
            const fail = async () => {
                throw new MbxError('store', 'mbx has no Windows keyring support yet. Set MBX_STORE=file to keep tokens in a private file.');
            };
            return { name: 'none', get: fail, set: fail, delete: fail };
        }
        default:
            throw new MbxError('usage', `MBX_STORE must be secret-tool, keychain or file (it is "${choice}").`);
    }
}
function parse(text, valid) {
    if (!text)
        return null;
    try {
        const value = JSON.parse(text);
        return value && typeof value === 'object' && valid(value) ? value : null;
    }
    catch {
        return null;
    }
}
export const readClient = async (store, name) => parse(await store.get({ kind: 'client', name }), (c) => !!c.clientId && !!c.clientSecret);
export const saveClient = (store, name, client) => store.set({ kind: 'client', name }, JSON.stringify(client));
export const deleteClient = (store, name) => store.delete({ kind: 'client', name });
export const readToken = async (store, account) => parse(await store.get({ kind: 'token', account }), (t) => !!t.refreshToken && Array.isArray(t.scopes));
export const saveToken = (store, account, token) => store.set({ kind: 'token', account }, JSON.stringify(token));
export const deleteToken = (store, account) => store.delete({ kind: 'token', account });
