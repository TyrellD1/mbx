<p align="center">
  <img src="assets/banner.webp" alt="mbx: Gmail from the command line, for you and your agents" width="100%">
</p>

**mbx** is a small command line client for Gmail. It lists, searches, reads, sends and drafts mail, downloads attachments and changes labels, across as many Gmail accounts as you connect.

It is made for agents as much as for people. Every command takes `--json`, errors come with a stable code, and one environment variable makes it read-only. An agent that can run a shell command can use your mail, with no MCP server to run.

It talks to the Gmail API straight from your machine, through an OAuth client you create in your own Google Cloud project. Tokens stay in your system keyring. There is no server, no telemetry, and no runtime dependencies.

```sh
mbx list --unread --after 2d                    # what came in
mbx read 19c3f0a2b4d5e6f7                       # a whole thread, as plain text
mbx send --reply 19c3f0a2b4d5e6f7 --body-file reply.txt
```

## Install

Needs Node 20 or newer.

```sh
npm install -g https://github.com/TyrellD1/mbx/archive/refs/heads/main.tar.gz
```

Or from a checkout:

```sh
git clone https://github.com/TyrellD1/mbx && cd mbx
npm install && npm link
```

On Linux, tokens are kept by the Secret Service (GNOME Keyring or KWallet) through `secret-tool`. If you don't have it, install `libsecret-tools` (Debian, Ubuntu) or `libsecret` (Arch, Fedora). On macOS they go in the login Keychain. See [Where secrets live](#where-secrets-live) for machines with no keyring.

## Set up Google Cloud (once)

mbx doesn't ship an OAuth client. You make your own, so your mail only ever goes between your machine and Google. It takes about five minutes in the [Google Cloud console](https://console.cloud.google.com/):

1. **Create a project**, or pick one you have.
2. **Turn on the Gmail API**: APIs & Services, then Library, then Gmail API, then Enable.
3. **Set up the consent screen** (Google Auth Platform). Give the app a name, such as "mbx", and your email as the support and contact address. For Audience, choose **External** for a gmail.com account. In a Google Workspace organization, **Internal** is simpler: no warning screen and no token expiry.
4. **Add yourself as a test user** (Audience, then Test users) while the app is in Testing.
5. **Create the client**: Clients, then Create client, Application type **Desktop app**. Download its JSON.
6. **Store it in mbx**, then delete the file:

   ```sh
   mbx client add ~/Downloads/client_secret_1234-abc.apps.googleusercontent.com.json
   ```

> [!IMPORTANT]
> **Testing or In production.** While the app's publishing status is *Testing*, Google expires its refresh tokens after 7 days, so you would reconnect every week. To keep them, publish the app (Audience, then Publish app). You don't need Google's verification for your own use. An unverified app shows a warning on the consent page ("Google hasn't verified this app": choose Advanced, then Go to *your app*), and up to 100 people can use it. Before the Publish button works, Google may ask for a home page, a privacy policy link and an authorized domain under Branding.

## Connect accounts

```sh
mbx oauth you@gmail.com                            # read only
mbx oauth you@gmail.com --scopes readonly,compose  # read, draft and send
mbx oauth work@company.com --scopes modify         # also labels, archive, trash
mbx accounts                                       # what each account can do
```

`mbx oauth` opens Google's consent page, waits for you to sign in, checks you picked the account you named, and keeps the refresh token in your keyring. Run it again to reconnect, or with `--scopes` to change what an account may do.

The first account becomes the default. Pick another for one command with `-a you@other.com`, for a shell with `MBX_ACCOUNT`, or for good with `mbx accounts --default <email>`. `mbx list -a all` lists every account at once.

| Scope | What mbx can do with it |
| --- | --- |
| `readonly` | List, search and read mail, download attachments, list labels |
| `compose` | Save drafts and send (with `readonly`, reply in a thread too) |
| `send` | Send only: no reading, no drafts |
| `modify` | Everything above, plus read/unread, archive, star, labels and trash. Never permanent deletion. |

Ask for the least an account needs. Google enforces the scopes, so an account connected with `readonly` can't send no matter what runs mbx.

## Use it

Ids come from `mbx list`. Commands take thread ids; `read`, `attachments` and `--reply` take a message id too.

### List and search

With no arguments, `mbx list` shows the inbox. Anything you type is a [Gmail search](https://support.google.com/mail/answer/7190), and the options add to it:

```sh
mbx list --unread --after 2d
mbx list "from:stripe.com has:attachment" --after 2026-11-01
mbx list --from alice@example.com --from bob@example.com --in anywhere
mbx list --in sent -n 5
mbx list --messages --label Receipts --larger 1M
mbx list -- -label:newsletters is:unread     # a search starting with "-" goes after --
```

`--from`, `--to`, `--subject`, `--after` and `--before` (a date like `2026-12-01`, or an age like `3d`, `2m`, `1y`), `--in` (inbox, sent, drafts, starred, important, snoozed, scheduled, spam, trash, anywhere), `--label`, `--category`, `--unread`, `--starred`, `--attachment`, `--larger`, `--messages` (single messages instead of threads), `-n/--limit` (up to 500) and `--page` for the next page.

### Read

```sh
mbx read 19c3f0a2b4d5e6f7                 # the thread, oldest first
mbx read 19c3f0a2b4d5e6f7 --last 1        # just the latest message
mbx read 19c3f0a2b4d5e6f7 --full          # keep the quoted replies
mbx read 19c41a77e0b2c3d4 --raw > m.eml   # the original RFC 822 message
```

HTML-only mail is turned into text, links kept. The earlier messages each reply quotes are cut, since they are in the thread already. `--max-chars`, `--html` and `--headers` are there when you need them.

### Send, reply and draft

```sh
mbx send --to alice@example.com -s "Lunch?" --body "Free on Thursday?"
mbx send --reply 19c3f0a2b4d5e6f7 --body-file reply.txt        # To, subject and threading are filled in
mbx send --reply 19c3f0a2b4d5e6f7 --reply-all --body-file - <<'EOF'
Thanks, all. Thursday works.
EOF
mbx send --to bob@example.com -s "Q3" --body "Attached." --attach q3.pdf --dry-run
```

`--reply` answers the last message in the thread: it goes to the Reply-To or sender, keeps the subject, and sets the headers that keep it one conversation. `--dry-run` shows exactly what would go out. `--from` sends as one of your Gmail send-as aliases. Messages are plain text, and Gmail doesn't add your signature to mail sent through the API.

Drafts take the same options and send nothing:

```sh
mbx draft --reply 19c3f0a2b4d5e6f7 --body-file reply.txt     # prints the draft id
mbx drafts                                                    # list them
mbx send --draft r-1234567890123456789                        # send one as it is
mbx draft --replace r-1234567890123456789 --reply 19c3f0a2b4d5e6f7 --body "Shorter."
mbx drafts delete r-1234567890123456789
```

### Attachments

```sh
mbx attachments 19c3f0a2b4d5e6f7 --list
mbx attachments 19c3f0a2b4d5e6f7 -o ~/Downloads/invoices --name .pdf
```

Files are never overwritten. A second copy is saved as `name (1).pdf`.

### Labels, read and unread, archive

These need the `modify` scope.

```sh
mbx mark 19c3f0a2b4d5e6f7 --read --archive
mbx mark 19c3f0a2b4d5e6f7 19c2e1b7a9d8c6e5 --label Receipts --unlabel "To do"
mbx mark 19c3f0a2b4d5e6f7 --trash        # recoverable for 30 days
mbx labels
```

`mbx help <command>` has every option and more examples.

## For agents

mbx is meant to be the only mail tool an agent needs: a shell command it already knows how to run.

- **`--json` on every command.** Lists, threads, drafts and results come back as JSON. An error prints `{"error":{"code":"...","message":"..."}}`.
- **Exit codes:** 0 done, 1 failed, 2 used wrongly (a bad option or a missing argument).
- **Error codes** to branch on: `usage`, `no_accounts`, `unknown_account`, `no_client`, `not_connected`, `reconnect` (run `mbx oauth` again), `scope`, `read_only`, `not_found`, `store`, `google`.
- **Keep it read-only.** `MBX_READ_ONLY=1` makes mbx refuse to send, draft or change anything. For a hard guarantee, connect the account with `readonly` only: Google enforces that.
- **Let the agent read freely and ask before it sends.** In Claude Code, for example:

  ```json
  {
    "permissions": {
      "allow": ["Bash(mbx list:*)", "Bash(mbx read:*)", "Bash(mbx drafts:*)", "Bash(mbx labels:*)", "Bash(mbx accounts:*)"],
      "ask": ["Bash(mbx send:*)", "Bash(mbx draft:*)", "Bash(mbx mark:*)"]
    }
  }
  ```

- **A skill file.** [`skills/mbx/SKILL.md`](skills/mbx/SKILL.md) teaches an agent the commands and the rules (draft first, send only when told). Copy it into `~/.claude/skills/mbx/` or wherever your agent reads skills.
- **Long bodies:** use `--body-file -` with a heredoc instead of escaping newlines in `--body`.
- **Big threads:** `read --last 1` and `--max-chars` keep the context small.

## Where secrets live

| What | Where |
| --- | --- |
| OAuth client secret, refresh tokens | Linux: Secret Service via `secret-tool` (service `mbx`). macOS: login Keychain (service `mbx`). |
| Accounts, scopes, client ids, the default account | `~/.config/mbx/config.json` (or `$MBX_HOME/config.json`). No secrets. |

On a server or in a container with no keyring, `MBX_STORE=file` keeps the secrets in `~/.config/mbx/secrets.json`, readable only by you (0600). Windows has no keyring support yet, so use `MBX_STORE=file` there.

Several OAuth clients are fine. For example, a Workspace account may need an Internal client in its own organization: `mbx client add work.json --name work`, then `mbx oauth you@company.com --client work`.

On a remote machine over SSH, fix the redirect port and forward it: `ssh -L 8765:127.0.0.1:8765 host`, then on the host run `mbx oauth you@gmail.com --port 8765 --no-open`, and open the printed link on your own computer.

## Limits

- **Gmail API quota:** 6,000 quota units per minute for each user, and 1,200,000 per minute for the project ([Google's table](https://developers.google.com/workspace/gmail/api/reference/quota)). What mbx commands cost, and how many fit in one user's minute:

  | Command | Units | Per minute |
  | --- | --- | --- |
  | `mbx list` (20 threads) | about 810 | about 7 |
  | `mbx list --messages` (20 messages) | about 405 | about 14 |
  | `mbx read` (a thread) | about 120 | about 50 |
  | `mbx attachments` | 120, plus 20 a file | |
  | `mbx send` | 100, or 140 with `--reply` | 60, or about 40 |
  | `mbx draft` | 10, or 50 with `--reply` | 600, or 120 |
  | `mbx mark` | 10 a thread | 600 threads |
  | `mbx labels` | 1 | |

  A list is the costly one: each thread on it is a 40-unit lookup, so ask for fewer with `-n`. When Gmail says to slow down, mbx waits and tries again, for up to about a minute. It never retries a send after a server error, so nothing goes out twice.
- **Sending:** Gmail's own limits still apply, about 500 messages a day from a gmail.com account and 2,000 from Workspace. A message can carry about 25 MB of attachments.
- **Tokens stop working** when an account goes unused for 6 months, when its password changes, when you remove the app's access in your Google account's security settings, or after 7 days while the app is in Testing. mbx says so (code `reconnect`). Run `mbx oauth <email>` again.

## Develop

```sh
npm install
npm test             # node --test: no network, no keyring, no real account
npm run typecheck
npm run dev -- list  # runs src/ directly (Node 22.18 or newer)
npm run build        # compiles to dist/
```

`dist/` is committed, so installing from GitHub needs no build step. Rebuild it with your change (`npm run check` runs everything and fails if `dist/` is stale).

The code is plain TypeScript with no runtime dependencies. `src/commands.ts` has every command, `src/gmail.ts` the API calls, `src/mime.ts` the message parsing and building, `src/oauth.ts` the sign-in, and `src/store.ts` the keyring.

## License

MIT
