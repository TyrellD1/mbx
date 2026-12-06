#!/usr/bin/env node
import { main } from './commands.ts';
import { openBrowser } from './oauth.ts';
import { defaultStore } from './store.ts';

/** The mbx command. Everything it does is in commands.ts; this wires it to the real world. */

const code = await main(process.argv.slice(2), {
  io: {
    out: (text) => void process.stdout.write(`${text}\n`),
    err: (text) => void process.stderr.write(`${text}\n`),
    write: (data) => void process.stdout.write(data),
    stdin: async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
    isTTY: !!process.stdout.isTTY,
  },
  env: process.env,
  cwd: process.cwd(),
  store: () => defaultStore(process.env),
  fetch,
  openUrl: (url) => openBrowser(url, process.env),
});

process.exitCode = code;
