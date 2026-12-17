# Claude in the cloud

Claude Duet and claude.ai run in Anthropic's cloud, so they can't reach the app on your computer the way Claude Desktop and Claude Code do (`integrations/claude-desktop`). For them there's a hosted connector at:

```
https://collegiapp-connector.vercel.app/mcp
```

It has the same tools as the desktop one (search, read and write notes, search and change items, add events and tasks, make and change projects, list classes), but it works on the list you sync to your Google account, so your computers can be off. The app picks up what Claude changed on its next sync.

Quizzes aren't here. Pocket Quiz has its own connector at `https://pocketquiz-connector.vercel.app/mcp` and syncs its own library.

## Add it to Claude

In Claude, open **Settings › Connectors › Add custom connector**, paste the address above and add it. Claude opens Collegiapp's sign-in page: sign in with the Google account you sync with. Duet uses the connectors on your Claude account.

Two differences from the desktop connector: Claude can only see what has synced (sign in on the desktop first), and when Claude rewrites a note the old text isn't kept in the trash. A deletion still lands in each computer's trash as "Deleted on another device".

To cut Claude off, remove the connector in Claude.

## How it works

`connector/` is one Node function on Vercel's free Hobby plan (`api/index.js`), with `vercel.json` sending `/mcp`, `/oauth/*` and `/.well-known/*` to it. The Firebase project stays on Spark. Past Hobby's limits the connector stops until they reset; nothing is billed.

- **Sign-in** is OAuth 2.1 with PKCE and dynamic client registration. `/oauth/authorize` sends the browser to `link.html` on the web app (Google sign-in only runs there) in `mcp` mode. The page signs in with Google and posts Google's ID token to the connector's `/oauth/done`, and only to an address in `link.js`'s `SVC` list: no `svc` (or `svc=collegiapp`) is this connector, `svc=pocketquiz` is Pocket Quiz's, and anything else is an error on the page. The connector starts its own Firebase session with it, like the desktop app, and gives Claude a code. Clients may only send the browser back to claude.ai, claude.com, anthropic.com or localhost.
- **No database.** Client ids, codes and tokens are records sealed with AES-GCM under the `CONNECTOR_KEY` environment variable (`seal.js`). They carry the Firebase session, and the connector reads and writes Firestore as you, so `firestore.rules` still apply.
- **Data** (`data.js`, `routes.js`) is the sync's own documents. It answers the bridge's `/v1/...` routes, so `server.js` `makeTools` serves the tools unchanged. Searching and quick add go through `ui/js/engine.js`; the notes, items and projects rules are ported from the core's `notes.rs`, `items.rs` and `plans.rs`, so change those together.
- **Time zone** comes from the browser you signed in with and travels in the token. Requests take turns in each instance because each sets `process.env.TZ`.

## Deploy

The Vercel CLI keeps its login in `~/.vercel-cli` (`--global-config`). Once, from `connector/`:

```bash
npx vercel login --global-config ~/.vercel-cli
```

```bash
npx vercel project add collegiapp-connector --global-config ~/.vercel-cli
```

```bash
npx vercel link --yes --project collegiapp-connector --global-config ~/.vercel-cli
```

```bash
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))" | npx vercel env add CONNECTOR_KEY production --global-config ~/.vercel-cli
```

Then for every change:

```bash
npm test && npx vercel deploy --prod --yes --global-config ~/.vercel-cli
```

The connector has two dependencies, which Vercel installs on deploy: `@resvg/resvg-js` paints a note's drawings as PNGs for `read_note`, and `dejavu-fonts-ttf` is the font for their labels. Run `npm install` once before `npm test` to test drawing; without them a drawing is reported as not attached and everything else works.

`npm test` also copies what the function shares with the repo into `connector/ui/`, which the deploy uploads. A change to `firestore.rules` needs a rules deploy: `npx firebase-tools deploy --only firestore:rules --project collegiapp`. A change to `link.js` needs a hosting deploy too (`docs/SYNC.md`). Setting a new `CONNECTOR_KEY` signs every client out. If the project's address isn't `collegiapp-connector.vercel.app`, put the real one in `link.js` `SVC`.
