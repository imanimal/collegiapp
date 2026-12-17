# Projects

A project is a long plan cut into small steps, one day at a time. It exists so nothing piles up quietly: each day shows its few steps, and a step you miss stays on the list as **behind** until you do it or move it.

Projects are made to be written and changed by an AI. Ask Claude to make one, and to replan it when things change. The app shows it, reminds you, and keeps score.

## What a project holds

- **The project:** a title, a short description, and links (for example, the document with the full plan).
- **Checkpoints:** dated milestones that are plainly true or not, like "first commit is on GitHub". You check one off when you reach it.
- **Steps:** small tasks, each for one day, under the checkpoint they lead to. A day off has no step.

Each of these is an ordinary item on your list, so steps show in Today, Do first, and the calendar with everything else, and they sync, undo, and go to the trash the same way. Several projects can run at once, and their steps for a day show together.

## In the app

- **Projects** in the sidebar (under Plan) opens every project in progress: a progress bar, how many steps are done, what is due today, the next checkpoint, then each checkpoint with its steps. The red number beside it counts the steps you are behind on, across all projects.
- **Today** and **Do first** show project steps beside your other work, each with its project's name. Missed steps sit in the Overdue group at the top of Today and rank first in Do first.
- **The top bar** shows "N behind" whenever you are behind. Click it to open Projects.
- **Open a step** by clicking it in Projects (or `Enter` on the selected one; from other views, select it and press **Open step**). You see its instructions, its day, its checkpoint, where it sits in the project, and its links plus the project's. **Previous** and **Next** walk the project in day order.
- **Ask about a step** in the chat under it. The AI already has the step and the whole project, so "what do I type first?" needs no explaining. **Break it down** writes a checklist you can save as the step's instructions with Apply, and links it suggests attach with Apply too. The chat starts on Sonnet, and the model chips in the chat change it. See `docs/AI.md`.
- **Check a step off** like any item: click its circle or press `X`, or use **Done** in the open step. **Edit** there changes its title, day, or notes.
- **Archive** a finished or abandoned project from its head. The steps still open are dropped so they leave your lists, and what you finished stays as the record. Undo brings everything back.

## Reminders

The desktop app sends two system notifications a day while it runs, even from the tray:

- **Morning, 9:00:** today's steps and how many you are behind. If you start the app later, it arrives then.
- **Evening, 8:00 PM:** only if today's steps are still open.

The phone web app cannot notify while it is closed. It shows the count when you open it.

## With Claude

Both connectors (Claude Desktop and Claude Code on this computer, and the hosted one for claude.ai) have four tools:

| tool | does |
|---|---|
| `list_projects` | every project with its progress, steps behind, and next checkpoint |
| `read_project` | one project with every checkpoint and step, each with its id |
| `create_project` | a whole project in one call: title, description, links, checkpoints, and steps |
| `update_project` | a batch of changes, all or nothing |

`update_project` takes these operations:

| op | does |
|---|---|
| `add_step` | a new step, under a checkpoint or loose |
| `add_checkpoint` | a new checkpoint, with its steps |
| `edit` | rename a step or checkpoint, move it to another day, change its notes, finish or reopen it, or move a step to another checkpoint |
| `adopt` | make an item already on your list a step of the project |
| `drop` | remove a step or checkpoint (it goes to the trash on this computer; a dropped checkpoint leaves its steps) |
| `shift` | move everything still open by a number of days, from a day on, or for one checkpoint |

Changes name steps by id, so a replan never undoes what you checked off, and a shift never moves a finished step. To split a step, Claude edits it into the first half and adds the rest.

Things to ask:

- "Make a project from this plan."
- "I lost two days. Push everything still open back by two days."
- "Split Thursday's step in two and move the second half to Saturday."
- "What am I behind on?"

## How it is stored

Nothing has its own store. The project, each checkpoint, and each step is an `Item` with a `plan` record:

```json
{ "id": "<the project's item id>", "role": "project | checkpoint | step", "checkpoint": "<a step's checkpoint id>" }
```

- The project is an `info` item, so nothing ranks or schedules it. Checkpoints and steps are tasks due at 23:59 on their day.
- Each item is its own synced document, so checking a step off on one device never collides with Claude moving another.
- A build from before projects drops `plan` when it saves an item. The merge keeps it from the other version (`sync.rs`), and `adopt` puts a step back if it was lost. Update every device before you rely on projects.

The rules live in `crates/collegiapp-core/src/plans.rs`. `connector/routes.js` ports them for the hosted connector, and `ui/js/engine.js` (`E.plans`) mirrors the counts for the UI. Change them together. The filter takes `is:step` (a step or checkpoint) and `is:project`.
