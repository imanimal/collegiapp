# Collegiapp for Firefox

One click from your inbox (or any page) to Collegiapp. It talks to the app running on this computer over the bridge (`127.0.0.1:4747`, `src-tauri/src/bridge.rs`), so your AI is the one Collegiapp already uses: your Claude, ChatGPT or Gemini plan, never an API key.

## In Gmail

Open an email and a bar sits under its subject:

| key | what happens |
|---|---|
| **Set it up** | Collegiapp comes up with the email attached and your AI reads it at once: every deadline, exam, meeting and event as tasks with real dates and classes, plus a note when the email holds details worth keeping. Nothing lands until you click **Apply**, and whatever you apply links back to the email. `Alt+Shift+S` does the same from the keyboard. |
| **Ask AI** | Collegiapp's Ask AI opens with the email attached and email presets: Set it up, Just tasks, Save as note, Summarize, Draft a reply. Or type your own ask. |
| **Add task** | A quick-add line made from the subject, with the class it names ("Re: [CMPSC 130A] PA3 released" becomes `PA3 released 130a`). Add a date, `~2h` or `!!` and press Enter. The task links to the email. |
| **Save note** | The email as a note (sender, date, text, a link back), filed under the class it names and tagged `#email`. |

Quoted replies, hidden preheaders and images are left out; links stay as "text (url)". A thread sends every open message, oldest first.

**Gmail in your theme.** All of Gmail takes your Pocket theme, with a day and a night slot like Collegiapp and PocketCanvas. Gmail sets its colours on thousands of its own class rules, so `src/content/recolor.js` rewrites Gmail's stylesheets in place: each colour becomes the theme colour that plays the same part (white panels the theme's surface, grey text its secondary text, Google blue its accent). `gmail.css` adds the Pocket parts on top: Compose as the orange key, the open folder as a graphite band, a recessed search box. Emails keep their own colours, and in a dark theme each one sits on a paper card. Leave Gmail's own theme on Default; the recolour also handles Gmail's Dark theme, but that's only been checked on Default.

**Focus.** While Collegiapp runs a focus session the inbox list is covered ("Your inbox waits"), with **Show it for 5 minutes**. Search and open emails still work.

## Anywhere else

- **Right-click** a selection or a page: *Set it up in Collegiapp*, *Ask Collegiapp's AI about this…*, *Add to Collegiapp as a task*, *Save to Collegiapp notes*. On a link, *Add to Collegiapp as a task* saves the link.
- **The toolbar button** (`Alt+Shift+C`): quick add in Collegiapp's grammar (`pa3 130a fri 11:59p ~4h !!`, optionally linked to the tab), the same four actions for the tab in front of you, the top of Do first, and the Gmail and theme settings.

## Connecting

Click the toolbar button, then **Connect**. Collegiapp shows a code and asks whether to allow "Collegiapp for Firefox"; check the code and click **Allow**. It's listed in Collegiapp under Connect sources, where **Disconnect** forgets it.

## Trying it

`about:debugging#/runtime/this-firefox` › **Load Temporary Add-on…** › `integrations/firefox/manifest.json`. A temporary add-on goes away when Firefox closes.

For a permanent install, Mozilla signs it as an unlisted add-on (free; not listed on the add-ons site). With an API key from https://addons.mozilla.org/developers/addon/api/key/ in `WEB_EXT_API_KEY` (the JWT issuer) and `WEB_EXT_API_SECRET`:

```bash
python integrations/firefox/tools/build.py --sign
```

It saves `dist/collegiapp-firefox-<version>.xpi`; open it in Firefox (drag it onto a window, or `about:addons` › gear › Install Add-on From File) to install it for good. A version signs once, so bump `version` in `manifest.json` before signing changes.

```bash
python integrations/firefox/tools/build.py
```

```bash
node --test integrations/firefox/tests/util.test.js
```

## How it's built

Buildless, like PocketCanvas: classic scripts on `globalThis.CF`, loaded `util → themes → (bridge in the background) → the context's script`. `src/lib/themes.js` is a copy of PocketCanvas's (the shared theme format, `docs/THEMES.md`); keep the two in step. The bridge only answers extension origins, so Gmail and the popup reach it through the background (`CF.ask`). Gmail re-renders constantly, so `gmail.js` re-checks on DOM changes (throttled) and every node it adds is idempotent; it reads Gmail's own long-lived class names (`h2.hP` subject, `div.adn` message, `.gD` sender, `.g3` date, `.a3s` body).

On the app's side, `POST /v1/ask` emits `ask-ai` to the UI, and `onAskAI` in `ui/js/app.js` opens Ask AI with the source attached (`CA.ai.SOURCE_PRESETS`, `prompt()`'s source block in `ui/js/ai.js`).
