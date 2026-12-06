import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultStore, fileStore, readToken, saveToken, secretToolStore } from '../src/store.ts';

describe('secret stores', () => {
  it('keeps the file store private (0600)', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mbx-store-')), 'secrets.json');
    const store = fileStore(file);
    await saveToken(store, 'a@x.com', { refreshToken: 'r', scopes: ['s'], client: 'default', connectedAt: 'now' });
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal((await readToken(store, 'a@x.com'))?.refreshToken, 'r');
    await store.delete({ kind: 'token', account: 'a@x.com' });
    assert.equal(await readToken(store, 'a@x.com'), null);
  });

  it('says what to install when secret-tool is missing', async () => {
    const store = secretToolStore('/nonexistent/secret-tool');
    await assert.rejects(store.get({ kind: 'client', name: 'default' }), /secret-tool is not installed.*MBX_STORE=file/s);
  });

  it('picks the store by platform, or MBX_STORE', async () => {
    assert.equal(defaultStore({}, 'linux').name, 'secret-tool');
    assert.equal(defaultStore({}, 'darwin').name, 'keychain');
    assert.equal(defaultStore({ MBX_STORE: 'file', MBX_HOME: tmpdir() }, 'linux').name, 'file');
    await assert.rejects(defaultStore({}, 'win32').get({ kind: 'client', name: 'x' }), /MBX_STORE=file/);
    assert.throws(() => defaultStore({ MBX_STORE: 'vault' }, 'linux'), /MBX_STORE must be/);
  });
});
