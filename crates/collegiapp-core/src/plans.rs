//! Projects: long-term plans made of small dated steps under checkpoints (milestones).
//!
//! A project is not a store of its own. The project, each checkpoint and each step is an
//! [`Item`] carrying a [`PlanRef`]: the project is an `info` item (title, description, links),
//! and checkpoints and steps are tasks with a due date, so Today, Do first, overdue and sync
//! treat them like everything else. A step you miss keeps its date and counts as **behind**
//! until you do it, drop it or move it.
//!
//! This is the door an assistant uses over the bridge (`/v1/projects`, src-tauri/src/bridge.rs;
//! the client is `integrations/claude-desktop`): list projects, read one, make one, and change
//! one with a batch of small operations. An operation names the steps it touches by id, so a
//! change never undoes what was checked off. `connector/routes.js` ports these rules for the
//! hosted connector and `ui/js/engine.js` mirrors the counts; change them together.

use chrono::{DateTime, Duration, FixedOffset, NaiveDate, NaiveTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::items::parse_time;
use crate::model::{Course, Item, ItemKind, Link, PlanRef, PlanRole, Status};
use crate::notes::class_id;

/// A step to add. `due` is a day (`2026-12-14`, the end of that day) or a time.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NewStep {
    pub title: String,
    pub due: Option<String>,
    pub notes: Option<String>,
    pub est_minutes: Option<u32>,
    pub links: Vec<String>,
}

/// A checkpoint to add, with the steps that lead to it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NewCheckpoint {
    pub title: String,
    pub due: Option<String>,
    pub notes: Option<String>,
    pub steps: Vec<NewStep>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct NewProject {
    pub title: String,
    pub notes: Option<String>,
    pub class: Option<String>,
    pub links: Vec<String>,
    pub tags: Vec<String>,
    pub checkpoints: Vec<NewCheckpoint>,
    /// Steps under no checkpoint.
    pub steps: Vec<NewStep>,
}

/// One change to a project. `op` is `add_step`, `add_checkpoint`, `edit`, `adopt`, `drop` or
/// `shift`;
/// each reads the fields it needs and ignores the rest.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Op {
    pub op: String,
    /// `edit`, `drop`: the step or checkpoint. `adopt`: an item on the list that isn't in a
    /// project, which becomes a step and keeps its own state.
    pub id: Option<String>,
    pub title: Option<String>,
    pub due: Option<String>,
    pub notes: Option<String>,
    pub append_notes: Option<String>,
    pub est_minutes: Option<u32>,
    pub links: Vec<String>,
    /// `edit`: todo, doing, done or dropped.
    pub status: Option<String>,
    /// `add_step`, `edit`: the checkpoint the step goes under (empty takes it out of one).
    /// `shift`: move only this checkpoint and its steps.
    pub checkpoint: Option<String>,
    /// `add_checkpoint`: its steps.
    pub steps: Vec<NewStep>,
    /// `shift`: how many days later (negative is earlier).
    pub days: Option<i64>,
    /// `shift`: only what is due on or after this day.
    pub from: Option<String>,
}

/// A change to a project: only what is set changes, then `ops` run in order. All of it
/// happens or none of it does.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Update {
    pub title: Option<String>,
    pub notes: Option<String>,
    pub append_notes: Option<String>,
    pub class: Option<String>,
    pub add_links: Vec<String>,
    /// Archive a finished or abandoned project (steps still open are dropped, so they leave
    /// the lists), or bring it back.
    pub archived: Option<bool>,
    pub ops: Vec<Op>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StepRow {
    pub id: Uuid,
    pub title: String,
    pub status: Status,
    pub due: Option<DateTime<Utc>>,
    pub behind: bool,
    pub est_minutes: Option<u32>,
    pub notes: String,
    pub links: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CheckpointRow {
    #[serde(flatten)]
    pub row: StepRow,
    pub steps: Vec<StepRow>,
}

/// A project as a list shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Summary {
    pub id: Uuid,
    pub title: String,
    pub class: Option<String>,
    pub archived: bool,
    pub notes: String,
    pub links: Vec<String>,
    /// Steps and checkpoints checked off, and how many there are (dropped ones aside).
    pub done: usize,
    pub total: usize,
    /// Open steps and checkpoints whose day has passed.
    pub behind: usize,
    /// Open ones due today.
    pub today: usize,
    pub start: Option<DateTime<Utc>>,
    pub end: Option<DateTime<Utc>>,
    /// The next checkpoint not yet reached: its title and day.
    pub next_checkpoint: Option<(String, Option<DateTime<Utc>>)>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Detail {
    #[serde(flatten)]
    pub summary: Summary,
    pub checkpoints: Vec<CheckpointRow>,
    /// Steps under no checkpoint.
    pub steps: Vec<StepRow>,
}

/// What an [`update`] or [`create`] did: the items to save (new or changed, whole), the
/// versions they replace (for the trash) and how many of each thing happened.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Outcome {
    pub save: Vec<Item>,
    pub before: Vec<Item>,
    pub added: usize,
    pub changed: usize,
    pub dropped: usize,
}

pub fn role(it: &Item) -> Option<PlanRole> {
    it.plan.as_ref().map(|p| p.role)
}

/// The project item itself.
pub fn is_project(it: &Item) -> bool {
    !it.deleted && role(it) == Some(PlanRole::Project)
}

fn open(it: &Item) -> bool {
    !it.deleted && !matches!(it.status, Status::Done | Status::Dropped)
}

/// The live parts of project `id` (checkpoints and steps), in day order.
fn parts(items: &[Item], id: Uuid) -> Vec<&Item> {
    let mut v: Vec<&Item> = items
        .iter()
        .filter(|it| {
            !it.deleted
                && it.status != Status::Dropped
                && it.plan.as_ref().is_some_and(|p| p.id == id && p.role != PlanRole::Project)
        })
        .collect();
    v.sort_by(|a, b| {
        (a.due.is_none(), a.due, a.created_at, &a.title).cmp(&(b.due.is_none(), b.due, b.created_at, &b.title))
    });
    v
}

fn day_bounds(now: DateTime<FixedOffset>) -> (DateTime<Utc>, DateTime<Utc>) {
    let start = now
        .timezone()
        .from_local_datetime(&now.date_naive().and_time(NaiveTime::MIN))
        .earliest()
        .map(|t| t.with_timezone(&Utc))
        .unwrap_or_else(|| now.with_timezone(&Utc));
    (start, start + Duration::days(1))
}

fn step_row(it: &Item, now: DateTime<Utc>) -> StepRow {
    StepRow {
        id: it.id,
        title: it.title.clone(),
        status: it.status,
        due: it.due,
        behind: open(it) && it.due.is_some_and(|d| d < now),
        est_minutes: it.est_minutes,
        notes: it.notes.clone(),
        links: it.links.iter().map(|l| l.url.clone()).collect(),
    }
}

pub fn summary(root: &Item, items: &[Item], courses: &[Course], now: DateTime<FixedOffset>) -> Summary {
    let (utc, (t0, t1)) = (now.with_timezone(&Utc), day_bounds(now));
    let ps = parts(items, root.id);
    let archived = !open(root);
    let live = |it: &&&Item| open(it) && !archived;
    Summary {
        id: root.id,
        title: root.title.clone(),
        class: root
            .course_id
            .as_deref()
            .and_then(|id| courses.iter().find(|c| c.id == id))
            .map(|c| c.code.clone()),
        archived,
        notes: root.notes.clone(),
        links: root.links.iter().map(|l| l.url.clone()).collect(),
        done: ps.iter().filter(|it| it.status == Status::Done).count(),
        total: ps.len(),
        behind: ps.iter().filter(live).filter(|it| it.due.is_some_and(|d| d < utc)).count(),
        today: ps
            .iter()
            .filter(live)
            .filter(|it| it.due.is_some_and(|d| d >= utc.max(t0) && d < t1))
            .count(),
        start: ps.iter().filter_map(|it| it.due).min(),
        end: ps.iter().filter_map(|it| it.due).max(),
        next_checkpoint: ps
            .iter()
            .find(|it| role(it) == Some(PlanRole::Checkpoint) && open(it))
            .map(|it| (it.title.clone(), it.due)),
    }
}

/// Every project, the ones in progress first (archived ones only with `all`), by first day.
pub fn list(items: &[Item], courses: &[Course], all: bool, now: DateTime<FixedOffset>) -> Vec<Summary> {
    let mut v: Vec<Summary> = items
        .iter()
        .filter(|it| is_project(it))
        .map(|it| summary(it, items, courses, now))
        .filter(|s| all || !s.archived)
        .collect();
    v.sort_by(|a, b| (a.archived, a.start.is_none(), a.start, &a.title).cmp(&(b.archived, b.start.is_none(), b.start, &b.title)));
    v
}

fn find(items: &[Item], id: Uuid) -> Result<&Item, String> {
    items
        .iter()
        .find(|it| it.id == id && is_project(it))
        .ok_or_else(|| "no such project (list_projects shows their ids)".to_string())
}

pub fn read(items: &[Item], courses: &[Course], id: Uuid, now: DateTime<FixedOffset>) -> Result<Detail, String> {
    let root = find(items, id)?;
    let utc = now.with_timezone(&Utc);
    let ps = parts(items, id);
    let under = |cp: Option<Uuid>| -> Vec<StepRow> {
        ps.iter()
            .filter(|it| role(it) == Some(PlanRole::Step))
            .filter(|it| {
                let c = it.plan.as_ref().and_then(|p| p.checkpoint);
                // a step whose checkpoint is gone shows with the loose ones
                let c = c.filter(|c| ps.iter().any(|x| x.id == *c));
                c == cp
            })
            .map(|it| step_row(it, utc))
            .collect()
    };
    Ok(Detail {
        summary: summary(root, items, courses, now),
        checkpoints: ps
            .iter()
            .filter(|it| role(it) == Some(PlanRole::Checkpoint))
            .map(|it| CheckpointRow { row: step_row(it, utc), steps: under(Some(it.id)) })
            .collect(),
        steps: under(None),
    })
}

fn text(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn add_links(links: &mut Vec<Link>, urls: &[String]) -> bool {
    let mut any = false;
    for u in urls.iter().map(|u| u.trim()).filter(|u| !u.is_empty()) {
        if !links.iter().any(|l| l.url == u) {
            links.push(Link::from_url(u));
            any = true;
        }
    }
    any
}

/// Makes the items of one part of a project, each a millisecond after the last so those on
/// the same day keep the order they were given in.
struct Maker<'a, Tz: TimeZone> {
    project: Uuid,
    course: Option<String>,
    tz: &'a Tz,
    now: DateTime<Utc>,
    device: &'a str,
    n: i64,
}

impl<Tz: TimeZone> Maker<'_, Tz> {
    fn make(&mut self, title: &str, role: PlanRole, checkpoint: Option<Uuid>) -> Result<Item, String> {
        let title = title.trim();
        if title.is_empty() {
            return Err(match role {
                PlanRole::Checkpoint => "a checkpoint needs a title".into(),
                _ => "a step needs a title".into(),
            });
        }
        self.n += 1;
        let kind = if role == PlanRole::Project { ItemKind::Info } else { ItemKind::Task };
        let mut it = Item::new(title, kind, self.now + Duration::milliseconds(self.n), self.device);
        it.updated_at = self.now;
        it.course_id.clone_from(&self.course);
        it.plan = Some(PlanRef { id: self.project, role, checkpoint });
        Ok(it)
    }

    fn step(&mut self, s: &NewStep, checkpoint: Option<Uuid>) -> Result<Item, String> {
        let mut it = self.make(&s.title, PlanRole::Step, checkpoint)?;
        it.due = s.due.as_deref().map(|t| parse_time(t, self.tz)).transpose()?.flatten();
        it.notes = s.notes.clone().unwrap_or_default();
        it.est_minutes = s.est_minutes.filter(|m| *m > 0);
        add_links(&mut it.links, &s.links);
        Ok(it)
    }

    fn checkpoint(&mut self, c: &NewCheckpoint, out: &mut Vec<Item>) -> Result<(), String> {
        let mut it = self.make(&c.title, PlanRole::Checkpoint, None)?;
        it.due = c.due.as_deref().map(|t| parse_time(t, self.tz)).transpose()?.flatten();
        it.notes = c.notes.clone().unwrap_or_default();
        let id = it.id;
        // made after its steps, so on its own day the checkpoint comes last
        let mut steps = Vec::new();
        for s in &c.steps {
            steps.push(self.step(s, Some(id))?);
        }
        it.created_at = self.now + Duration::milliseconds(self.n + 1);
        self.n += 1;
        out.extend(steps);
        out.push(it);
        Ok(())
    }
}

/// A new project: its item first, then its checkpoints and steps.
pub fn create<Tz: TimeZone>(
    n: &NewProject,
    courses: &[Course],
    tz: &Tz,
    now: DateTime<Utc>,
    device: &str,
) -> Result<Vec<Item>, String> {
    if n.title.trim().is_empty() {
        return Err("a project needs a title".into());
    }
    let course = text(&n.class).map(|c| class_id(c, courses)).transpose()?;
    let mut m = Maker { project: Uuid::nil(), course, tz, now, device, n: 0 };
    let mut root = m.make(&n.title, PlanRole::Project, None)?;
    root.plan = Some(PlanRef { id: root.id, role: PlanRole::Project, checkpoint: None });
    root.notes = n.notes.clone().unwrap_or_default();
    add_links(&mut root.links, &n.links);
    for t in n.tags.iter().map(|t| t.trim().trim_start_matches('#').replace(char::is_whitespace, "-")) {
        if !t.is_empty() && !root.tags.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
            root.tags.push(t);
        }
    }
    m.project = root.id;
    let mut out = vec![root];
    for c in &n.checkpoints {
        m.checkpoint(c, &mut out)?;
    }
    for s in &n.steps {
        out.push(m.step(s, None)?);
    }
    Ok(out)
}

fn shift_day<Tz: TimeZone>(t: DateTime<Utc>, days: i64, tz: &Tz) -> DateTime<Utc> {
    let local = t.with_timezone(tz).naive_local() + Duration::days(days);
    tz.from_local_datetime(&local)
        .earliest()
        .map(|x| x.with_timezone(&Utc))
        .unwrap_or(t + Duration::days(days))
}

/// Change project `id`. Nothing in `items` is touched: the answer holds what to save.
pub fn update<Tz: TimeZone>(
    items: &[Item],
    id: Uuid,
    u: &Update,
    courses: &[Course],
    tz: &Tz,
    now: DateTime<Utc>,
    device: &str,
) -> Result<Outcome, String> {
    let root0 = find(items, id)?;
    // the project's items, worked on as copies
    let mut work: Vec<Item> = items
        .iter()
        .filter(|it| !it.deleted && it.plan.as_ref().is_some_and(|p| p.id == id))
        .cloned()
        .collect();
    let mut old = work.clone();
    let mut out = Outcome::default();
    let mut m = Maker { project: id, course: root0.course_id.clone(), tz, now, device, n: 0 };

    {
        let root = work.iter_mut().find(|it| it.id == id).expect("the project");
        if let Some(t) = u.title.as_deref() {
            if t.trim().is_empty() {
                return Err("the title can't be empty".into());
            }
            root.title = t.trim().to_string();
        }
        if let Some(n) = &u.notes {
            root.notes.clone_from(n);
        }
        if let Some(a) = text(&u.append_notes) {
            if !root.notes.is_empty() {
                root.notes.push_str("\n\n");
            }
            root.notes.push_str(a);
        }
        if let Some(c) = u.class.as_deref() {
            root.course_id = if c.trim().is_empty() { None } else { Some(class_id(c, courses)?) };
        }
        add_links(&mut root.links, &u.add_links);
        match u.archived {
            Some(true) => root.status = Status::Done,
            Some(false) => root.status = Status::Todo,
            None => {}
        }
    }
    if u.archived == Some(true) {
        // what was still open is dropped; what was done stays as the record
        for it in work.iter_mut().filter(|it| it.id != id && open(it)) {
            it.status = Status::Dropped;
        }
    }
    if let Some(c) = u.class.as_deref() {
        let course = if c.trim().is_empty() { None } else { Some(class_id(c, courses)?) };
        for it in work.iter_mut() {
            it.course_id.clone_from(&course);
        }
        m.course = course;
    }

    let part = |work: &[Item], s: &Option<String>, what: &str| -> Result<usize, String> {
        let raw = text(s).ok_or_else(|| format!("{what} needs an id (read_project shows them)"))?;
        let pid = Uuid::parse_str(raw).ok();
        work.iter()
            .position(|it| Some(it.id) == pid && it.id != id)
            .ok_or_else(|| format!("no step or checkpoint with the id {raw} in this project"))
    };
    let checkpoint_of = |work: &[Item], s: &str| -> Result<Uuid, String> {
        let cid = Uuid::parse_str(s.trim()).ok();
        work.iter()
            .find(|it| Some(it.id) == cid && role(it) == Some(PlanRole::Checkpoint))
            .map(|it| it.id)
            .ok_or_else(|| format!("no checkpoint with the id {} in this project", s.trim()))
    };

    for op in &u.ops {
        match op.op.trim() {
            "add_step" => {
                let cp = text(&op.checkpoint).map(|c| checkpoint_of(&work, c)).transpose()?;
                let s = NewStep {
                    title: op.title.clone().unwrap_or_default(),
                    due: op.due.clone(),
                    notes: op.notes.clone(),
                    est_minutes: op.est_minutes,
                    links: op.links.clone(),
                };
                work.push(m.step(&s, cp)?);
                out.added += 1;
            }
            "add_checkpoint" => {
                let c = NewCheckpoint {
                    title: op.title.clone().unwrap_or_default(),
                    due: op.due.clone(),
                    notes: op.notes.clone(),
                    steps: op.steps.clone(),
                };
                let before = work.len();
                m.checkpoint(&c, &mut work)?;
                out.added += work.len() - before;
            }
            "edit" => {
                let i = part(&work, &op.id, "edit")?;
                let cp = match op.checkpoint.as_deref() {
                    Some(c) if c.trim().is_empty() => Some(None),
                    Some(c) => Some(Some(checkpoint_of(&work, c)?)),
                    None => None,
                };
                let it = &mut work[i];
                if let Some(t) = op.title.as_deref() {
                    if t.trim().is_empty() {
                        return Err("the title can't be empty".into());
                    }
                    it.title = t.trim().to_string();
                }
                if let Some(t) = op.due.as_deref() {
                    it.due = parse_time(t, tz)?;
                }
                if let Some(n) = &op.notes {
                    it.notes.clone_from(n);
                }
                if let Some(a) = text(&op.append_notes) {
                    if !it.notes.is_empty() {
                        it.notes.push_str("\n\n");
                    }
                    it.notes.push_str(a);
                }
                if let Some(mins) = op.est_minutes {
                    it.est_minutes = Some(mins).filter(|x| *x > 0);
                }
                add_links(&mut it.links, &op.links);
                if let Some(s) = op.status.as_deref() {
                    it.status = Status::from_name(s)
                        .filter(|s| *s != Status::Inbox)
                        .ok_or_else(|| format!("no status called \"{s}\" (todo, doing, done, dropped)"))?;
                }
                if let Some(cp) = cp {
                    if role(it) != Some(PlanRole::Step) {
                        return Err("only a step goes under a checkpoint".into());
                    }
                    if let Some(p) = it.plan.as_mut() {
                        p.checkpoint = cp;
                    }
                }
            }
            "adopt" => {
                let raw = text(&op.id).ok_or("adopt needs the id of an item on the list (search_items shows them)")?;
                let aid = Uuid::parse_str(raw).ok();
                let it = items
                    .iter()
                    .find(|it| Some(it.id) == aid && !it.deleted && it.kind != ItemKind::Note)
                    .ok_or_else(|| format!("no item with the id {raw} on the list"))?;
                if it.plan.is_some() {
                    return Err(format!("\"{}\" is already part of a project", it.title));
                }
                let cp = text(&op.checkpoint).map(|c| checkpoint_of(&work, c)).transpose()?;
                let mut mine = it.clone();
                mine.plan = Some(PlanRef { id, role: PlanRole::Step, checkpoint: cp });
                old.push(it.clone());
                work.push(mine);
            }
            "drop" => {
                let i = part(&work, &op.id, "drop")?;
                let gone = work[i].id;
                work[i].deleted = true;
                // its steps stay, loose
                for it in work.iter_mut() {
                    if let Some(p) = it.plan.as_mut().filter(|p| p.checkpoint == Some(gone)) {
                        p.checkpoint = None;
                    }
                }
            }
            "shift" => {
                let days = op.days.filter(|d| *d != 0).ok_or("shift needs days, like 2 or -1")?;
                let from = match text(&op.from) {
                    Some(f) => match NaiveDate::parse_from_str(f, "%Y-%m-%d") {
                        Ok(d) => tz
                            .from_local_datetime(&d.and_time(NaiveTime::MIN))
                            .earliest()
                            .map(|t| t.with_timezone(&Utc)),
                        Err(_) => parse_time(f, tz)?,
                    },
                    None => None,
                };
                let cp = text(&op.checkpoint).map(|c| checkpoint_of(&work, c)).transpose()?;
                for it in work.iter_mut().filter(|it| it.id != id && open(it)) {
                    let mine = cp.is_none_or(|c| it.id == c || it.plan.as_ref().is_some_and(|p| p.checkpoint == Some(c)));
                    if let Some(d) = it.due.filter(|d| mine && from.is_none_or(|f| *d >= f)) {
                        it.due = Some(shift_day(d, days, tz));
                    }
                }
            }
            other => {
                return Err(format!(
                    "no operation called \"{other}\" (add_step, add_checkpoint, edit, adopt, drop, shift)"
                ))
            }
        }
    }

    for mut it in work {
        match old.iter().find(|o| o.id == it.id) {
            Some(o) if *o == it => {}
            Some(o) => {
                if it.deleted {
                    out.dropped += 1;
                } else {
                    out.changed += 1;
                }
                it.touch(now, device);
                out.before.push(o.clone());
                out.save.push(it);
            }
            None if it.deleted => out.added -= 1, // added and dropped in one go
            None => out.save.push(it),
        }
    }
    Ok(out)
}

/// What a reminder says: today's open steps across every project in progress (by day, then
/// title) and how many are behind. `None` when there's nothing to say.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Digest {
    pub today: Vec<String>,
    pub behind: usize,
}

pub fn digest(items: &[Item], now: DateTime<FixedOffset>) -> Option<Digest> {
    let (utc, (t0, t1)) = (now.with_timezone(&Utc), day_bounds(now));
    let mut d = Digest { today: Vec::new(), behind: 0 };
    for root in items.iter().filter(|it| is_project(it) && open(it)) {
        for it in parts(items, root.id).into_iter().filter(|it| open(it)) {
            match it.due {
                Some(due) if due < utc => d.behind += 1,
                Some(due) if due >= t0 && due < t1 => d.today.push(it.title.clone()),
                _ => {}
            }
        }
    }
    (!d.today.is_empty() || d.behind > 0).then_some(d)
}

impl Digest {
    /// The notification's two lines. `evening` is the second reminder of the day.
    pub fn words(&self, evening: bool) -> (String, String) {
        let n = self.today.len();
        let title = match (n, evening) {
            (0, _) => format!("{} behind on your projects", count(self.behind, "step")),
            (_, false) => format!("Today: {}", count(n, "project step")),
            (_, true) => format!("Still open today: {}", count(n, "project step")),
        };
        let mut body = self.today.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
        if n > 3 {
            body.push_str(&format!(", and {} more", n - 3));
        }
        if self.behind > 0 && n > 0 {
            body.push_str(&format!(". {} behind.", count(self.behind, "step")));
        } else if n == 0 {
            body = "Open Projects to catch up or move them.".into();
        }
        (title, body)
    }
}

fn count(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pst() -> FixedOffset {
        FixedOffset::west_opt(8 * 3600).unwrap()
    }
    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }
    fn step(title: &str, due: &str) -> NewStep {
        NewStep { title: title.into(), due: Some(due.into()), ..Default::default() }
    }
    fn plan() -> NewProject {
        NewProject {
            title: "Winter break plan".into(),
            links: vec!["https://claude.ai/artifact/x".into()],
            checkpoints: vec![
                NewCheckpoint {
                    title: "First commit on GitHub".into(),
                    due: Some("2026-12-16".into()),
                    steps: vec![step("Setup part 1", "2026-12-14"), step("Terminal basics", "2026-12-15"), step("Setup part 2", "2026-12-16")],
                    ..Default::default()
                },
                NewCheckpoint {
                    title: "Parser makes JSON".into(),
                    due: Some("2026-12-22".into()),
                    steps: vec![step("Python 1", "2026-12-17"), step("Python 2", "2026-12-18")],
                    ..Default::default()
                },
            ],
            ..Default::default()
        }
    }
    fn made() -> Vec<Item> {
        create(&plan(), &[], &pst(), at("2026-12-14T08:00:00-08:00"), "dev").unwrap()
    }
    fn op(name: &str) -> Op {
        Op { op: name.into(), ..Default::default() }
    }
    fn apply(items: &mut Vec<Item>, o: Outcome) {
        for it in o.save {
            match items.iter_mut().find(|x| x.id == it.id) {
                Some(x) => *x = it,
                None => items.push(it),
            }
        }
    }

    #[test]
    fn a_project_is_items_tied_to_it() {
        let items = made();
        assert_eq!(items.len(), 8);
        let root = &items[0];
        assert_eq!(root.kind, ItemKind::Info);
        assert!(is_project(root));
        assert!(items.iter().all(|it| it.plan.as_ref().unwrap().id == root.id));
        // a day means the end of that day
        let s1 = items.iter().find(|it| it.title == "Setup part 1").unwrap();
        assert_eq!(s1.due.unwrap(), at("2026-12-14T23:59:00-08:00"));
        assert_eq!(s1.kind, ItemKind::Task);
        let json = serde_json::to_string(s1).unwrap();
        let back: Item = serde_json::from_str(&json).unwrap();
        assert_eq!(&back, s1);
        assert!(create(&NewProject::default(), &[], &pst(), at("2026-12-14T08:00:00-08:00"), "dev").is_err());
    }

    #[test]
    fn missed_steps_count_as_behind_until_done() {
        let mut items = made();
        let root = items[0].id;
        // Wednesday morning: Monday's and Tuesday's steps were missed
        let now = at("2026-12-16T09:00:00-08:00").with_timezone(&pst());
        let d = read(&items, &[], root, now).unwrap();
        assert_eq!((d.summary.done, d.summary.total, d.summary.behind, d.summary.today), (0, 7, 2, 2));
        assert_eq!(d.checkpoints.len(), 2);
        assert_eq!(d.checkpoints[0].steps.len(), 3);
        assert!(d.checkpoints[0].steps[0].behind && !d.checkpoints[0].steps[2].behind);
        assert_eq!(d.summary.next_checkpoint.as_ref().unwrap().0, "First commit on GitHub");
        let dg = digest(&items, now).unwrap();
        assert_eq!((dg.today.len(), dg.behind), (2, 2));
        assert_eq!(dg.words(false).0, "Today: 2 project steps");

        items.iter_mut().find(|it| it.title == "Setup part 1").unwrap().status = Status::Done;
        let s = &list(&items, &[], false, now)[0];
        assert_eq!((s.done, s.behind), (1, 1));
    }

    #[test]
    fn changes_keep_what_was_checked_off() {
        let mut items = made();
        let root = items[0].id;
        let now = at("2026-12-16T09:00:00-08:00");
        let id_of = |items: &[Item], t: &str| items.iter().find(|it| it.title == t).unwrap().id;
        items.iter_mut().find(|it| it.title == "Setup part 1").unwrap().status = Status::Done;
        let cp2 = id_of(&items, "Parser makes JSON");

        // push everything still open two days later, split a step, drop one, add one
        let u = Update {
            ops: vec![
                Op { days: Some(2), ..op("shift") },
                Op { id: Some(id_of(&items, "Python 1").to_string()), title: Some("Python 1a".into()), ..op("edit") },
                Op { title: Some("Python 1b".into()), due: Some("2026-12-20".into()), checkpoint: Some(cp2.to_string()), ..op("add_step") },
                Op { id: Some(id_of(&items, "Python 2").to_string()), ..op("drop") },
            ],
            ..Default::default()
        };
        let o = update(&items, root, &u, &[], &pst(), now, "claude").unwrap();
        assert_eq!((o.added, o.dropped), (1, 1));
        apply(&mut items, o);

        let done = items.iter().find(|it| it.title == "Setup part 1").unwrap();
        assert_eq!(done.status, Status::Done);
        assert_eq!(done.due.unwrap(), at("2026-12-14T23:59:00-08:00"), "a finished step doesn't move");
        assert_eq!(done.updated_by, "dev", "and isn't written again");
        let moved = items.iter().find(|it| it.title == "Terminal basics").unwrap();
        assert_eq!(moved.due.unwrap(), at("2026-12-17T23:59:00-08:00"));
        assert_eq!(moved.updated_by, "claude");
        let d = read(&items, &[], root, now.with_timezone(&pst())).unwrap();
        let titles: Vec<&str> = d.checkpoints[1].steps.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, vec!["Python 1a", "Python 1b"]);
        assert_eq!(d.summary.total, 7);

        // a task already on the list joins as a step and keeps its state
        let mut loose = Item::new("Read the ROS 2 intro", ItemKind::Task, now, "dev");
        loose.status = Status::Done;
        items.push(loose.clone());
        let u = Update { ops: vec![Op { id: Some(loose.id.to_string()), checkpoint: Some(cp2.to_string()), ..op("adopt") }], ..Default::default() };
        let o = update(&items, root, &u, &[], &pst(), now, "claude").unwrap();
        assert_eq!((o.changed, o.save.len(), o.before.len()), (1, 1, 1));
        apply(&mut items, o);
        let got = items.iter().find(|it| it.id == loose.id).unwrap();
        assert_eq!((got.status, got.plan.as_ref().unwrap().checkpoint), (Status::Done, Some(cp2)));
        assert!(update(&items, root, &u, &[], &pst(), now, "claude").is_err(), "once only");
        let total = read(&items, &[], root, now.with_timezone(&pst())).unwrap().summary.total;
        assert_eq!(total, 8);

        // a bad operation changes nothing
        let bad = Update { ops: vec![Op { days: Some(1), ..op("shift") }, op("explode")], ..Default::default() };
        assert!(update(&items, root, &bad, &[], &pst(), now, "claude").is_err());
        // only from a day on, and only one checkpoint
        let u = Update { ops: vec![Op { days: Some(1), from: Some("2026-12-20".into()), checkpoint: Some(cp2.to_string()), ..op("shift") }], ..Default::default() };
        let o = update(&items, root, &u, &[], &pst(), now, "claude").unwrap();
        let mut moved: Vec<&str> = o.save.iter().map(|it| it.title.as_str()).collect();
        moved.sort();
        assert_eq!(moved, vec!["Parser makes JSON", "Python 1b"]);
    }

    #[test]
    fn dropping_a_checkpoint_keeps_its_steps_and_archiving_quiets_the_project() {
        let mut items = made();
        let root = items[0].id;
        let now = at("2026-12-16T09:00:00-08:00");
        let cp = items.iter().find(|it| it.title == "First commit on GitHub").unwrap().id;
        let u = Update { ops: vec![Op { id: Some(cp.to_string()), ..op("drop") }], ..Default::default() };
        let o = update(&items, root, &u, &[], &pst(), now, "claude").unwrap();
        apply(&mut items, o);
        let d = read(&items, &[], root, now.with_timezone(&pst())).unwrap();
        assert_eq!((d.checkpoints.len(), d.steps.len()), (1, 3));

        let o = update(&items, root, &Update { archived: Some(true), ..Default::default() }, &[], &pst(), now, "claude").unwrap();
        apply(&mut items, o);
        let local = now.with_timezone(&pst());
        assert!(list(&items, &[], false, local).is_empty());
        assert_eq!(list(&items, &[], true, local)[0].behind, 0);
        assert!(digest(&items, local).is_none());
    }

    #[test]
    fn a_merge_keeps_the_place_in_the_project() {
        let items = made();
        let newer = {
            let mut it = items[1].clone();
            it.plan = None; // saved by a build that doesn't know projects
            it.status = Status::Done;
            it.touch(at("2026-12-15T09:00:00-08:00"), "old");
            it
        };
        let m = crate::sync::merge(&items[1], &newer);
        assert_eq!(m.status, Status::Done);
        assert_eq!(m.plan, items[1].plan);
    }
}
