/* Collegiapp — JS mirror of crates/collegiapp-core: quick-add grammar, filter DSL, do-first
   score, time formatting. In the Tauri build these calls go to the Rust core; keep both in sync. */
(function () {
  const CA = (window.CA = window.CA || {});
  const MIN = 60e3, HR = 36e5, DAY = 864e5;

  const bare = (o) => Object.assign(Object.create(null), o); // lookups without Object's prototype ("constructor" is a word)
  const WD = bare({ sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3,
    thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 });
  const MONTHS = bare({ jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5,
    jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11 });
  const KIND_RULES = [
    [/^(hw\d*|homework\d*|pset\d*|assignment|essay|paper|writeup|pa\d*)$/, "assignment"],
    [/^((exam|midterm|final|finals|test)\d*|mt\d+)$/, "exam"],
    [/^quiz\d*$/, "quiz"],
    [/^lab\d*$/, "lab"],
    [/^(read|reading|ch|chapter)$/, "reading"],
    [/^(project|proj)$/, "project"],
    [/^oh$/, "office_hours"],
    [/^(buy|pick|return|renew|call|email|print)$/, "errand"],
    [/^(apply|application|internship)$/, "application"],
    [/^(meeting|mtg|appt|appointment|interview|event)\d*$/, "event"],
  ];
  const KINDS = ["task", "assignment", "exam", "quiz", "lab", "reading", "project", "class", "office_hours", "event", "ticket", "errand", "application", "note", "info"];
  const WORK = ["assignment", "lab", "quiz", "project", "reading"];
  // kind: values beyond the names (filter.rs parse_kind): aliases, the work group, and the two kinds of class
  const KIND_ALIASES = { hw: ["assignment"], homework: ["assignment"], oh: ["office_hours"], officehours: ["office_hours"], "office-hours": ["office_hours"],
    work: WORK, section: ["section"], lecture: ["lecture"], quizzes: ["quiz"], idea: ["note"], jot: ["note"], fyi: ["info"] };
  const kindOne = (v) => KIND_ALIASES[v] || (KINDS.includes(v) ? [v] : null);
  const parseKind = (v) => kindOne(v) || (/s$/.test(v) && kindOne(v.slice(0, -1))) || (/es$/.test(v) && kindOne(v.slice(0, -2))) || null;
  // notes are kept and info read, not done or attended (model.rs is_actionable / is_scheduled)
  const ACTIONABLE = (k) => !["class", "event", "ticket", "office_hours", "note", "info"].includes(k);
  const SCHEDULED = (k) => ["class", "event", "ticket", "office_hours"].includes(k);
  const isSection = (it) => it.kind === "class" && (it.tags || []).some((t) => String(t).toLowerCase() === "section");
  // the words a bare search term also looks in (filter.rs kind_words), so "assignments", "work" or "section" find them
  const KIND_WORDS = { task: "task tasks todo", assignment: "assignment assignments homework hw work", exam: "exam exams test tests",
    quiz: "quiz quizzes work", lab: "lab labs work", reading: "reading readings work", project: "project projects work",
    office_hours: "office hours oh", event: "event events", ticket: "ticket tickets", errand: "errand errands", application: "application applications apply",
    note: "note notes idea ideas", info: "info fyi" };
  const kindWords = (it) => (it.kind === "class" ? (isSection(it) ? "class classes section sections" : "class classes lecture lectures") : KIND_WORDS[it.kind] || "");

  const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");
  const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const endOfDay = (t) => { const d = new Date(t); d.setHours(23, 59, 59, 999); return d.getTime(); };
  const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
  function nextWeekday(now, wd, skipWeek) {
    const d = new Date(startOfDay(now)); let diff = (wd - d.getDay() + 7) % 7; if (skipWeek) diff += 7;
    d.setDate(d.getDate() + diff); return d.getTime();
  }
  function courseKeys(c) {
    const num = ((c.code.match(/\d+[a-z]*/i) || [""])[0]).toLowerCase();
    const keys = new Set([norm(c.code), norm(c.tag), ...c.aliases.map(norm)]);
    if (num) { keys.add(num); keys.add("cs" + num); }
    return keys;
  }
  function findCourse(word, courses, includeExcluded) {
    const w = norm(word); if (!w) return null;
    for (const c of courses) if ((includeExcluded || c.included !== false) && courseKeys(c).has(w)) return c;
    return null;
  }
  // clock readings (quickadd.rs clock): mer is am, pm, colon (2:30, 17:00: as written on its own), fixed (noon,
  // midnight) or bare (5: only a range places it)
  function clock(w) {
    if (w === "noon") return { h: 12, m: 0, mer: "fixed" };
    if (w === "midnight") return { h: 23, m: 59, mer: "fixed" };
    const x = String(w).match(/^(\d{1,2})(?::(\d{2}))?(p\.m\.|pm|p|a\.m\.|am|a)?$/);
    if (!x) return null;
    const h = +x[1], m = +(x[2] || 0), mer = x[3] ? (x[3][0] === "p" ? "pm" : "am") : x[2] != null ? "colon" : "bare";
    if (m > 59 || (mer === "colon" ? h > 23 : h < 1 || h > 12)) return null;
    return { h, m, mer };
  }
  const ckTime = (c) => ({ h: c.mer === "am" ? c.h % 12 : c.mer === "pm" ? c.h % 12 + 12 : c.h, m: c.m });
  const ckLoose = (c) => (c.mer === "bare" || c.mer === "colon") && c.h >= 1 && c.h <= 12; // the other end picks its half of the day
  const ckHalf = (c, pm) => ({ h: (c.h % 12) + (pm ? 12 : 0), m: c.m });
  const ckPm = (c) => ckTime(c).h >= 12;
  const hmin = (t) => t.h * 60 + t.m;
  function parseTime(w) { const c = clock(w); return c && c.mer !== "bare" ? ckTime(c) : null; }
  // a range's start and end (quickadd.rs range): 2-3pm, 11-1pm (11 AM), 9:00-5 (9 to 5 PM); two bare numbers are none
  function range(a, b) {
    if (!a || !b) return null;
    const after = (start, pm) => { const e = ckHalf(b, pm); return hmin(e) <= hmin(start) ? ckHalf(b, !pm) : e; };
    const la = ckLoose(a), lb = ckLoose(b);
    if (la && lb) return a.mer === "bare" && b.mer === "bare" ? null : [ckTime(a), after(ckTime(a), false)];
    if (la) { const end = ckTime(b), st = ckHalf(a, ckPm(b)); return [hmin(st) > hmin(end) ? ckHalf(a, !ckPm(b)) : st, end]; }
    if (lb) return [ckTime(a), after(ckTime(a), ckPm(a))];
    return [ckTime(a), ckTime(b)];
  }
  const rangeWord = (w) => { const i = w.search(/[-\u2013\u2014]/); return i < 0 ? null : range(clock(w.slice(0, i)), clock(w.slice(i + 1))); };
  const RANGE_WORDS = ["-", "\u2013", "\u2014", "to", "till", "til", "until", "thru", "through"];
  const LEADS = ["at", "by", "on", "due", "from", "this"]; // they go with the date or time after them
  const UNITS = bare({ m: 1, min: 1, mins: 1, minute: 1, minutes: 1, h: 60, hr: 60, hrs: 60, hour: 60, hours: 60 });
  const num = (w) => (/^(?=.*\d)\d*\.?\d*$/.test(w) ? parseFloat(w) : null);
  // a length for "in" and "for": 2h 30m 1.5h 90min 2hrs, or 2 hours, 45 min, an hour → [minutes, words used]
  function length(ws) {
    const a = ws[0]; if (a == null) return null;
    let mins = parseEst(a), used = 1;
    if (mins == null) { const x = a.match(/^([\d.]+)([a-z]+)$/); if (x && num(x[1]) != null && UNITS[x[2]]) mins = Math.round(num(x[1]) * UNITS[x[2]]); }
    if (mins == null) {
      const n = a === "a" || a === "an" ? 1 : num(a);
      if (n == null || !UNITS[ws[1]]) return null;
      mins = Math.round(n * UNITS[ws[1]]); used = 2;
    }
    return mins > 0 ? [mins, used] : null;
  }
  function parseEst(s) {
    let m = s.match(/^(\d+(?:\.\d+)?)h(?:(\d+)m?)?$/); if (m) return Math.round(+m[1] * 60 + +(m[2] || 0));
    m = s.match(/^(\d+)m(?:in)?$/); if (m) return +m[1];
    return null;
  }
  function kindFromWord(w) { const c = w.replace(/[^a-z0-9]/g, ""); for (const [re, k] of KIND_RULES) if (re.test(c)) return k; return null; }

  /* links ─ rule 1 (quickadd.rs link_in) and the name a link shows (model.rs link_label) */
  const WEB_ENDINGS = /^(com|org|net|edu|gov|io|dev|app|ai|co|me|us|uk|ca|gle|be|so|site|ly|gg|xyz|info|tv|sh|page|to)$/;
  const SITES = [["zoom.us", "Zoom"], ["drive.google.com", "Google Drive"], ["meet.google.com", "Google Meet"], ["forms.gle", "Google Forms"], ["colab.research.google.com", "Colab"],
    ["instructure.com", "Canvas"], ["gradescope.com", "Gradescope"], ["piazza.com", "Piazza"], ["edstem.org", "Ed"], ["prairielearn.com", "PrairieLearn"], ["github.com", "GitHub"],
    ["youtube.com", "YouTube"], ["youtu.be", "YouTube"], ["overleaf.com", "Overleaf"], ["notion.so", "Notion"], ["notion.site", "Notion"]];
  function trimLinkEnd(s) {
    for (;;) {
      const c = s.slice(-1), cut = /[.,;:!?"'>\]}]/.test(c) || (c === ")" && (s.match(/\)/g) || []).length > (s.match(/\(/g) || []).length);
      if (!c || !cut) return s;
      s = s.slice(0, -1);
    }
  }
  // the link a word holds, or null; loose (a field that only takes links) also takes a bare host like example.com
  function linkIn(w, loose) {
    const at = w.search(/https?:\/\//i);
    if (at >= 0) { const s = trimLinkEnd(w.slice(at)); return /^https?:\/\/[\p{L}\p{N}]/iu.test(s) ? s : null; }
    const s = trimLinkEnd(w.replace(/^[(<[{"']+/, "")), end = s.search(/[/?#]|$/), host = s.slice(0, end), labels = host.split("."), tld = labels[labels.length - 1].toLowerCase();
    const ok = labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/i.test(l)) && /^[a-z]{2,}$/.test(tld)
      && (/^www\./i.test(host) || loose || (WEB_ENDINGS.test(tld) && s[end] === "/"));
    return ok ? "https://" + s : null;
  }
  const linksIn = (text, loose) => [...new Set((String(text).match(/\S+/g) || []).map((w) => linkIn(w, loose)).filter(Boolean))];
  function linkLabel(url) {
    const i = url.indexOf("://"), rest = i >= 0 ? url.slice(i + 3) : url, end = rest.search(/[/?#]|$/);
    const host = rest.slice(0, end).split("@").pop().split(":")[0].toLowerCase().replace(/^www\./, ""), path = rest.slice(end).toLowerCase();
    const on = (d) => host === d || host.endsWith("." + d), site = SITES.find(([d]) => on(d));
    if (host === "docs.google.com") return path.startsWith("/spreadsheets") ? "Google Sheets" : path.startsWith("/presentation") ? "Google Slides" : path.startsWith("/forms") ? "Google Forms" : "Google Docs";
    if (path.includes("/webwork2/")) return "WeBWorK";
    if (host.startsWith("canvas.")) return "Canvas";
    return site ? site[1] : host || url;
  }

  /* quick add ─ returns a Draft with typed token spans for highlighting (quickadd.rs has the rules) */
  const DAY_END = { h: 23, m: 59 };
  const dayNum = (w) => { const x = w.match(/^(\d{1,2})(st|nd|rd|th)?$/); return x && +x[1] >= 1 && +x[1] <= 31 ? +x[1] : null; };
  const weekendOf = (now) => (new Date(now).getDay() === 0 ? startOfDay(now) : nextWeekday(now, 6, false)); // Sunday counts
  const ymd = (y, mo, da) => { const d = new Date(y, mo, da); return d.getMonth() === mo && d.getDate() === da ? d.getTime() : null; };
  function slashDate(w, now) {
    const x = w.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/); if (!x) return null;
    if (x[3] == null) return monthDay(+x[1] - 1, +x[2], now);
    return ymd(+x[3] < 100 ? 2000 + +x[3] : +x[3], +x[1] - 1, +x[2]);
  }
  const isoDate = (w) => { const x = w.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); return x ? ymd(+x[1], +x[2] - 1, +x[3]) : null; };
  // a when is { day, dt } (a day and the time it means alone), { time }, { range: [start, end] } or { at } (in 2h)
  function whenMulti(ws, now) {
    const today = startOfDay(now), day = (t, used) => (t == null ? null : [{ day: t, dt: DAY_END }, used]);
    const [a, b, c] = ws; if (a == null || b == null) return null;
    if (a === "next") {
      if (WD[b] != null) return day(nextWeekday(now, WD[b], true), 2);
      if (b === "week") return day(addDays(today, 7 - ((new Date(today).getDay() + 6) % 7)), 2);
      if (b === "weekend") return day(nextWeekday(addDays(weekendOf(now), 1), 6, false), 2);
    }
    if (a === "in") {
      const x = b.match(/^(\d{1,4})([dw])$/); if (x) return day(addDays(today, +x[1] * (x[2] === "w" ? 7 : 1)), 2);
      if (/^\d{1,4}$/.test(b) && /^(days?|weeks?)$/.test(c || "")) return day(addDays(today, +b * (c[0] === "w" ? 7 : 1)), 3);
      const l = length(ws.slice(1)); if (l) return [{ at: now + l[0] * MIN }, 1 + l[1]];
    }
    if (MONTHS[a] != null && dayNum(b) != null) { const t = monthDay(MONTHS[a], dayNum(b), now); if (t != null) return day(t, 2); }
    if (dayNum(a) != null && MONTHS[b] != null) { const t = monthDay(MONTHS[b], dayNum(a), now); if (t != null) return day(t, 2); }
    if (RANGE_WORDS.includes(b)) { const r = range(clock(a), c != null ? clock(c) : null); if (r) return [{ range: r }, 3]; }
    return null;
  }
  function whenSingle(w, now) {
    const today = startOfDay(now), day = (t) => (t == null ? null : { day: t, dt: DAY_END });
    switch (w) {
      case "today": case "tod": case "eod": return day(today);
      case "tonight": return { day: today, dt: { h: 21, m: 0 } };
      case "tomorrow": case "tmr": case "tmrw": return day(addDays(today, 1));
      case "eow": return day(nextWeekday(now, 5, false));
      case "weekend": return day(weekendOf(now));
      case "morning": return { time: { h: 9, m: 0 } };
      case "afternoon": return { time: { h: 14, m: 0 } };
      case "evening": return { time: { h: 18, m: 0 } };
    }
    if (WD[w] != null) return day(nextWeekday(now, WD[w], false));
    const dt = slashDate(w, now); if (dt != null) return day(dt);
    const iso = isoDate(w); if (iso != null) return day(iso);
    const r = rangeWord(w); if (r) return { range: r };
    const t = parseTime(w); return t ? { time: t } : null;
  }
  function parseQuick(input, now, courses) {
    const toks = []; const re = /\S+/g; let m;
    while ((m = re.exec(input))) {
      const prev = toks[toks.length - 1];
      // "5 pm" and "2-3 p.m." read as one word
      if (prev && /^(am|pm|a\.m\.|p\.m\.)$/i.test(m[0]) && /\d$/.test(prev.t)) { prev.e = m.index + m[0].length; prev.t = input.slice(prev.s, prev.e); continue; }
      toks.push({ t: m[0], s: m.index, e: m.index + m[0].length, type: "text" });
    }
    const low = toks.map((t) => t.t.replace(/\s+/g, "").toLowerCase());
    const d = { title: "", kind: null, course: null, due: null, end: null, est: null, pri: 0, tags: [], location: null, links: [], tokens: toks, whenFree: false, moved: 0 };
    let date = null, time = null, span = null;
    const apply = (w) => {
      if (w.day != null) date = w;
      else if (w.time) time = w.time;
      else if (w.range) { time = w.range[0]; span = { until: w.range[1] }; }
      else { const x = new Date(w.at), t = { h: x.getHours(), m: x.getMinutes() }; date = { day: startOfDay(w.at), dt: t }; time = t; }
    };
    const wtype = (w) => (w.day != null ? "date" : "time");
    const mark = (i, n, type) => { for (let k = i; k < i + n; k++) toks[k].type = type; };
    const addTag = (t) => { if (!d.tags.some((x) => x.toLowerCase() === t.toLowerCase())) d.tags.push(t); };
    // rule 0: "note:" "idea:" "jot:" first makes a note, which keeps every word but links, priority, tags and the course
    const note = !!toks[0] && /^(note|idea|jot):$/i.test(toks[0].t);
    if (note) { d.kind = "note"; toks[0].type = "note"; }
    for (let i = note ? 1 : 0; i < toks.length; i++) {
      const tk = toks[i], w = low[i];
      const url = linkIn(tk.t); if (url) { d.links.push(url); tk.type = "url"; continue; }
      if (/^!{1,3}$/.test(w)) { d.pri = w.length; tk.type = "priority"; continue; }
      if (!note && w === "whenfree") { d.whenFree = true; tk.type = "whenfree"; continue; }
      if (note) {
        const c = !d.course && findCourse(w, courses);
        if (c) { d.course = c.id; tk.type = "course"; } else if (/^#[\w-]+$/.test(tk.t)) { addTag(tk.t.slice(1)); tk.type = "tag"; }
        continue;
      }
      if (w === "asap") { d.pri = 3; tk.type = "priority"; continue; }
      if (w[0] === "~") { const e = parseEst(w.slice(1)); if (e != null) { d.est = e; tk.type = "estimate"; continue; } }
      if (/^#[\w-]+$/.test(tk.t)) { addTag(tk.t.slice(1)); tk.type = "tag"; continue; }
      if (/^@\S+$/.test(tk.t)) { d.location = tk.t.slice(1); tk.type = "location"; continue; }
      if (LEADS.includes(w)) {
        // "due by fri", "on this fri"
        let j = i + 1;
        if (w === "due" && /^(by|on|at)$/.test(low[j] || "")) j++;
        if (w !== "this" && low[j] === "this") j++;
        const rest = low.slice(j), one = rest[0] != null && whenSingle(rest[0], now), f = whenMulti(rest, now) || (one ? [one, 1] : null);
        if (f) { apply(f[0]); mark(i, j - i + f[1], wtype(f[0])); i = j + f[1] - 1; continue; }
      }
      const mw = whenMulti(low.slice(i), now); if (mw) { apply(mw[0]); mark(i, mw[1], wtype(mw[0])); i += mw[1] - 1; continue; }
      if (w === "for") { const l = length(low.slice(i + 1)); if (l) { span = { for: l[0] }; mark(i, 1 + l[1], "estimate"); i += l[1]; continue; } }
      const c = findCourse(w, courses); if (c) { d.course = c.id; tk.type = "course"; continue; }
      const sw = whenSingle(w, now); if (sw) { apply(sw); tk.type = wtype(sw); continue; }
      const k = kindFromWord(w); if (k) { if (!d.kind) d.kind = k; tk.type = "kindhint"; }
    }
    if (date) {
      const x = new Date(date.day), t = time || (d.whenFree ? { h: 9, m: 0 } : date.dt);
      x.setHours(t.h, t.m, 0, 0); d.due = x.getTime();
    } else if (time) {
      const x = new Date(now); x.setHours(time.h, time.m, 0, 0); if (x.getTime() <= now) x.setDate(x.getDate() + 1); d.due = x.getTime();
    }
    // a range's end, or "for" from a start time (one given, or the day came with one: tonight, in 2h)
    const timed = !!time || (!!date && hmin(date.dt) !== hmin(DAY_END));
    if (d.due != null && span && span.until) { const e = new Date(d.due); e.setHours(span.until.h, span.until.m, 0, 0); if (e.getTime() <= d.due) e.setDate(e.getDate() + 1); d.end = e.getTime(); }
    else if (d.due != null && span && timed) d.end = d.due + span.for * MIN;
    if (span && span.for != null && d.end == null && d.est == null) d.est = span.for;
    d.title = toks.filter((t) => t.type === "text" || t.type === "kindhint").map((t) => t.t).join(" ").trim();
    d.kind = d.kind || (d.end != null && !d.whenFree ? "event" : "task");
    return d;
  }
  // whenfree: the nearest slot clear of what holds time (quickadd.rs fit_free / free_slot have the rules)
  const FIVE = 5 * MIN;
  const round5 = (t, up) => (up ? Math.ceil(t / FIVE) : Math.floor(t / FIVE)) * FIVE;
  function busyBlocks(items) {
    return items.filter((it) => !it.deleted && it.status !== "done" && it.status !== "dropped" && it.due != null).map((it) => {
      if (it.end && it.end > it.due) return { s: it.due, e: it.end, it };
      if (SCHEDULED(it.kind) || it.kind === "exam") return { s: it.due, e: it.due + Math.max(5, it.est || 60) * MIN, it };
      return null;
    }).filter(Boolean);
  }
  const dayAt = (t, days, h) => { const x = new Date(t); x.setDate(x.getDate() + days); x.setHours(h, 0, 0, 0); return x.getTime(); };
  function freeSlot(target, len, busy, now) {
    const clashes = (s) => busy.filter((b) => b.s < s + len && b.e > s);
    if (!clashes(target).length) return { start: target, moved: 0 };
    let later = null, t = round5(target, true);
    for (let n = 0; n < 400 && t - target <= 14 * DAY; n++) {
      if (t < dayAt(t, 0, 8)) t = dayAt(t, 0, 8);
      if (t + len > dayAt(t, 0, 23)) { t = dayAt(t, 1, 8); continue; }
      const c = clashes(t); if (!c.length) { later = t; break; }
      t = round5(Math.max(...c.map((b) => b.e)), true);
    }
    let earlier = null; t = round5(target, false);
    for (let n = 0; n < 400; n++) {
      if (t + len > dayAt(t, 0, 23)) t = round5(dayAt(t, 0, 23) - len, false);
      if (t < dayAt(t, 0, 8)) { t = round5(dayAt(t, -1, 23) - len, false); continue; }
      if (t < now) break;
      const c = clashes(t); if (!c.length) { earlier = t; break; }
      t = round5(Math.min(...c.map((b) => b.s)) - len, false);
    }
    if (earlier != null && (later == null || target - earlier <= later - target)) return { start: earlier, moved: -1 };
    if (later != null) return { start: later, moved: 1 };
    return { start: target, moved: 0 };
  }
  // a parsed draft with whenfree, placed: due = the slot's start, end = its end, moved -1 / 0 / 1, and what was in the way
  function fitFree(d, items, now) {
    if (!d.whenFree) return d;
    // a range or "for" with a time gave the length; else the estimate, an hour without one
    const len = d.due != null && d.end > d.due ? d.end - d.due : Math.min(720, Math.max(5, d.est || 60)) * MIN, target = d.due != null && d.due > now ? d.due : round5(now, true);
    const busy = busyBlocks(items), r = freeSlot(target, len, busy, now);
    return Object.assign(d, { due: r.start, end: r.start + len, moved: r.moved, target, clash: r.moved ? busy.filter((b) => b.s < target + len && b.e > target).map((b) => b.it) : [] });
  }
  // this year, or next year when that's more than a week ago; null for a day the month doesn't have
  function monthDay(mo, da, now) {
    const y = new Date(now).getFullYear(), t = ymd(y, mo, da);
    return t != null && t < startOfDay(now) - 7 * DAY ? ymd(y + 1, mo, da) : t;
  }

  /* a picture's text → a quick-add line. The app reads the text with Windows' own OCR on this computer (src-tauri/src/
     ocr.rs); `lines` are { text, h } in reading order, h the letter height. The title is a Subject: or What: line, else
     the biggest line that isn't only a date, a time or a label (with the big line under it, for a two-line heading).
     Then the first upcoming date (one with a time first), its time (a range if a line has one), the place, the class
     and the links. Returns { line, event } (event: a time but no kind word, so make it an event), or null. */
  const PIC_LABEL = /^(subject|re|fwd?|what|event|title|topic|when|date|day|time|where|location|room|place|venue|from|to|cc|sent)\s*:\s*/i;
  const PLACE_WORD = /\b(room|rm|hall|bldg|building|library|center|centre|auditorium|lounge|lobby|cafe|theater|theatre|gym|field|commons|plaza)\b/i;
  const STUB = /^(to|at|on|by|from|until|till|in|for|is|are|the|and|of|-|–|—)$/i;
  // "Nov 12, 2027" and "12 November 2027" → 11/12/2027, so the year counts
  function picYears(t) {
    const m = (w) => MONTHS[w.toLowerCase()];
    return t.replace(/\b([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/gi, (x, mo, d, y) => (m(mo) != null ? `${m(mo) + 1}/${d}/${y}` : x))
      .replace(/\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?,?\s+(\d{4})\b/gi, (x, d, mo, y) => (m(mo) != null ? `${m(mo) + 1}/${d}/${y}` : x));
  }
  // OCR punctuation off the words: "Thursday," "Dec." "(1" "ago)"; a.m./p.m., dashes and links stay, and
  // "11:30 AM-12:00 PM" opens up so its ends read as times
  function picWords(t) {
    return t.replace(/\b([ap]\.?m\.?)([-–—])(?=\d)/gi, "$1 $2 ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').split(/\s+/).map((w) => {
      if (/^(https?:\/\/|www\.)/i.test(w)) return w;
      w = w.replace(/^[(\[{"'«]+/, "").replace(/[,;:)\]}"'»!?]+$/, "");
      return /(^|\d)[ap]\.m\.$/i.test(w) ? w : w.replace(/\.+$/, "");
    }).filter((w) => w && !/^[^\p{L}\p{N}@\-–—]+$/u.test(w)).join(" ");
  }
  function fromPicture(lines, now, courses) {
    courses = courses || [];
    const rows = [];
    (lines || []).forEach((l, i) => {
      let text = String((l && l.text) || "").trim(), label = "";
      const lm = text.match(PIC_LABEL); if (lm) { label = lm[1].toLowerCase(); text = text.slice(lm[0].length); }
      // "Thu, Nov 12 · 2-3:15pm · Phelps 1260": each part is a row of its own
      const parts = text.split(/\s+[·•|]\s+/);
      parts.forEach((part, k) => {
        let t = picWords(picYears(part)), at = "";
        const ai = t.search(/(^|\s)@\s/); if (ai >= 0) { at = t.slice(ai).replace(/^\s*@\s*/, ""); t = t.slice(0, ai); }
        const d = parseQuick(t, now, courses), ts = d.tokens;
        const run = (types) => { const a = ts.findIndex((x) => types.includes(x.type)); if (a < 0) return ""; let b = a; while (ts[b + 1] && types.includes(ts[b + 1].type)) b++; return ts.slice(a, b + 1).map((x) => x.t).join(" "); };
        const words = ts.filter((x) => x.type === "text" || x.type === "kindhint").map((x) => x.t);
        const atWords = at ? parseQuick(at, now, courses).tokens.filter((x) => x.type === "text").map((x) => x.t) : [];
        rows.push({ i, whole: parts.length === 1, h: +(l && l.h) || 0, label: k ? "" : label, raw: part, d, date: run(["date"]), time: run(["time", "estimate"]), words, at: atWords.join(" ") });
      });
    });
    const use = rows.filter((r) => !/^(from|to|cc|sent)$/.test(r.label));
    const letters = (r) => r.words.join("").replace(/[^\p{L}]/gu, "").length;
    const today = startOfDay(now), upcoming = (r) => { const t = parseQuick(r.date, now, courses).due; return t != null && t >= today; };
    const dated = use.filter((r) => r.date);
    const dateRow = dated.find((r) => r.time && upcoming(r)) || dated.find(upcoming) || dated.find((r) => r.time) || dated[0] || null;
    const timed = use.filter((r) => r.time);
    const timeRow = (dateRow && dateRow.time && dateRow) || timed.find((r) => parseQuick(r.time, now, courses).end != null) || timed[0] || null;
    // the title
    const isWhen = (r) => /^(when|date|day|time|where|location|room|place|venue)$/.test(r.label);
    let titleRow = use.find((r) => /^(subject|re|fwd?|what|event|title|topic)$/.test(r.label) && letters(r) >= 2), title = "";
    if (!titleRow) {
      const cands = use.filter((r) => !isWhen(r) && letters(r) >= 2 && r.words.length <= 14);
      titleRow = cands.reduce((b, r) => (!b || r.h > b.h * 1.1 ? r : b), null);
    }
    if (titleRow) {
      const ws = [...titleRow.words];
      // a heading on two lines: the next whole line, nearly as big, with no date or time
      for (let k = 1; k <= 2 && titleRow.whole; k++) {
        const nx = use.find((r) => r.i === titleRow.i + k && r.whole);
        if (!nx || isWhen(nx) || nx.date || nx.time || !letters(nx) || nx.h < titleRow.h * 0.75 || (ws.join(" ") + nx.words.join(" ")).length > 70) break;
        ws.push(...nx.words); nx.inTitle = true;
      }
      while (ws.length > 1 && STUB.test(ws[ws.length - 1])) ws.pop();
      title = ws.join(" ");
      if (title.length > 80) title = title.slice(0, 80).replace(/\s+\S*$/, "");
    }
    if (!title && !dateRow && !timeRow) return null;
    // the place: a Where: line, an "@ place", a short line naming a hall or room, or "in South Hall 6431" in a sentence
    const isPlace = (t) => PLACE_WORD.test(t) || /^[\p{Lu}][\p{L}-]*(\s+[\p{Lu}][\p{L}-]*)*\s+\d{3,5}[a-z]?$/iu.test(t);
    let place = (use.find((r) => /^(where|location|room|place|venue)$/.test(r.label) && r.words.length) || {}).words;
    place = place ? place.join(" ") : (use.find((r) => r.at) || {}).at || "";
    if (!place) { const r = use.find((x) => x !== titleRow && !x.inTitle && !x.date && !x.time && x.words.length <= 6 && isPlace(x.words.join(" "))); if (r) place = r.words.join(" "); }
    if (!place) {
      for (const r of use) {
        const m = r.raw.match(/\b(?:in|at)\s+((?:\p{Lu}[\p{L}.-]*|\d{2,5}[a-z]?)(?:\s+(?:\p{Lu}[\p{L}.-]*|\d{2,5}[a-z]?)){0,4})/u);
        if (m && isPlace(m[1])) { place = m[1]; break; }
      }
    }
    const cr = use.find((r) => r.d.course), c = cr && courses.find((x) => x.id === cr.d.course);
    const links = [...new Set(use.flatMap((r) => r.d.links))].slice(0, 3);
    const line = [title, c && c.code.replace(/\s+/g, ""), dateRow && dateRow.date, timeRow && timeRow.time, place && "@" + place.replace(/[\s@]+/g, "-"), ...links].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    const d = parseQuick(line, now, courses);
    return { line, event: d.kind === "task" && !!timeRow };
  }

  /* lifecycle */
  function isOpen(it, now) {
    if (it.deleted || it.status === "done" || it.status === "dropped") return false;
    if (SCHEDULED(it.kind) && (it.end || it.due) && (it.end || it.due) < now) return false;
    return true;
  }

  /* do-first score — identical formula to collegiapp-core::score */
  const KIND_BONUS = { exam: 0.75, project: 0.5, assignment: 0.3, quiz: 0.3, lab: 0.3, reading: 0.1 };
  function score(it, now) {
    if (!isOpen(it, now) || !ACTIONABLE(it.kind)) return null;
    if (it.snoozed && it.snoozed > now) return null;
    const reasons = [];
    let urgency, hoursLeft = null;
    if (it.due == null) { urgency = 0.15; reasons.push("no due date"); }
    else {
      hoursLeft = (it.due - now) / HR;
      if (hoursLeft <= 0) { urgency = 1.5; reasons.push("overdue " + fmtDur(-hoursLeft * HR)); }
      else { urgency = 1 / (1 + hoursLeft / 24); reasons.push("due in " + fmtDur(hoursLeft * HR)); }
    }
    const importance = 1 + 0.5 * (it.pri || 0) + (KIND_BONUS[it.kind] || 0) + (it.weight || 0) / 20;
    if (it.pri) reasons.push("!".repeat(it.pri) + " priority");
    if (it.weight) reasons.push("worth " + it.weight + "% of grade");
    if (it.kind === "exam") reasons.push("exam");
    let crunch = 1;
    if (it.est && hoursLeft != null && hoursLeft > 0) {
      const r = it.est / 60 / hoursLeft;
      crunch = r >= 0.25 ? 1.5 : r >= 0.1 ? 1.2 : 1;
      if (crunch > 1) reasons.push(fmtDur(it.est * MIN) + " of work vs " + fmtDur(hoursLeft * HR) + " left");
    }
    const momentum = it.status === "doing" ? 1.15 : 1;
    if (momentum > 1) reasons.push("already in progress");
    return { total: urgency * importance * crunch * momentum, urgency, importance, crunch, momentum, reasons, hoursLeft };
  }
  function rank(items, now) {
    return items.map((it) => ({ it, sc: score(it, now) })).filter((x) => x.sc).sort((a, b) => b.sc.total - a.sc.total);
  }
  function scoreCells(total) { if (!total) return 0; return Math.max(1, Math.min(5, Math.ceil(Math.log2(total * 8)))); }

  /* filter DSL — AND of terms; "-" negates; key:a,b is OR; due ops : < <= > >=. A known key with a value it can't read
     is kept with valid: false and ignored (matches everything), as filter.rs does; the filter bar marks its chip. */
  const KEYS = { kind: "kind", course: "course", status: "status", src: "src", source: "src", tag: "tag", pri: "pri", priority: "pri", is: "is", due: "due" };
  const STATUSES = ["inbox", "todo", "doing", "done", "dropped"];
  const IS_FLAGS = ["open", "done", "actionable", "scheduled", "overdue", "snoozed", "excluded", "step", "project"];
  const okPri = (v) => /^[0-3]$/.test(v);
  const okDue = (v) => v === "overdue" || v === "none" || ["today", "tomorrow", "tmr", "week"].includes(v) || WD[v] != null || /^\d{1,4}d$/.test(v);
  function parseFilter(q) {
    const terms = []; const re = /(-?)(?:"([^"]*)"|(\S+))/g; let m;
    while ((m = re.exec(q || ""))) {
      const neg = !!m[1], raw = (m[1] || "") + (m[2] != null ? '"' + m[2] + '"' : m[3]);
      if (m[2] != null) { terms.push({ neg, key: "text", op: ":", vals: [m[2].toLowerCase()], raw, valid: !!m[2] }); continue; }
      const s = m[3];
      if (/^#[\w-]+$/.test(s)) { terms.push({ neg, key: "tag", op: ":", vals: [s.slice(1).toLowerCase()], raw, valid: true }); continue; }
      if (/^!{1,3}$/.test(s)) { terms.push({ neg, key: "pri", op: ">=", vals: [String(s.length)], raw, valid: true }); continue; }
      if (/^!\d$/.test(s) && okPri(s.slice(1))) { terms.push({ neg, key: "pri", op: ">=", vals: [s.slice(1)], raw, valid: true }); continue; }
      const km = s.match(/^([a-z]+)(:|=|<=|>=|<|>)(.*)$/i), key = km && KEYS[km[1].toLowerCase()];
      if (key) {
        const op = km[2] === "=" ? ":" : km[2], vals = km[3].toLowerCase().split(",").map((v) => (key === "tag" ? v.replace(/^#/, "") : v)).filter(Boolean);
        const ok = { kind: (v) => !!parseKind(v), status: (v) => STATUSES.includes(v), is: (v) => IS_FLAGS.includes(v), pri: okPri, due: okDue }[key] || (() => true);
        const ranged = key === "pri" || key === "due";
        const valid = vals.length > 0 && vals.every(ok) && (ranged ? op === ":" || vals.length === 1 : op === ":");
        terms.push({ neg, key, op, vals, raw, valid }); continue;
      }
      terms.push({ neg, key: "text", op: ":", vals: [s.toLowerCase()], raw, valid: true });
    }
    return terms;
  }
  // the local day a due value names (filter.rs due_matches): weekday = next one (today counts), week = the coming Sunday
  function dueDay(v, now) {
    if (v === "today") return startOfDay(now);
    if (v === "tomorrow" || v === "tmr") return startOfDay(addDays(now, 1));
    if (v === "week") return startOfDay(addDays(now, (7 - new Date(now).getDay()) % 7));
    if (WD[v] != null) return nextWeekday(now, WD[v], false);
    const m = v.match(/^(\d+)d$/); if (m) return startOfDay(addDays(now, +m[1]));
    return null;
  }
  const isOverdue = (it, now) => ACTIONABLE(it.kind) && isOpen(it, now) && it.due != null && it.due < now;
  // a note's drawings count by their alt text, never their base64 address (filter.rs search_notes)
  const searchNotes = (s) => (s.includes("](data:") ? s.replace(/\]\(data:[^)]*/g, "](") : s);
  function termMatch(it, t, ctx) {
    if (t.valid === false) return null;
    const { now, courses } = ctx, course = it.course && courses.find((c) => c.id === it.course);
    const any = (f) => t.vals.some(f);
    switch (t.key) {
      case "kind": return any((v) => parseKind(v).some((k) => k === "section" ? isSection(it) : k === "lecture" ? it.kind === "class" && !isSection(it) : k === it.kind));
      case "course": return any((v) => v === "none" ? !it.course : !!course && (!!findCourse(v, [course], true) || norm(course.code).includes(norm(v))));
      case "status": return any((v) => v === it.status);
      case "src": return any((v) => v === String(it.src).toLowerCase());
      case "tag": return any((v) => it.tags.map((x) => x.toLowerCase()).includes(v));
      case "pri": { const n = +t.vals[0]; return t.op === "<" ? it.pri < n : t.op === "<=" ? it.pri <= n : t.op === ">" ? it.pri > n : t.op === ":" ? t.vals.some((v) => it.pri === +v) : it.pri >= n; }
      case "is": return any((v) => v === "open" ? isOpen(it, now) : v === "done" ? it.status === "done" : v === "actionable" ? ACTIONABLE(it.kind)
        : v === "overdue" ? isOverdue(it, now) : v === "snoozed" ? !!(it.snoozed && it.snoozed > now)
        : v === "excluded" ? !!course && course.included === false : v === "scheduled" ? SCHEDULED(it.kind) : v === "step" ? !!it.plan && it.plan.role !== "project" : v === "project" ? !!it.plan && it.plan.role === "project" : false);
      case "due": return any((v) => {
        if (v === "none") return it.due == null;
        if (v === "overdue") return isOverdue(it, now);
        if (it.due == null) return false;
        const day = dueDay(v, now); if (day == null) return false;
        const next = addDays(day, 1);
        if (t.op === ":") return v === "week" || /d$/.test(v) ? it.due >= startOfDay(now) && it.due < next : it.due >= day && it.due < next;
        return t.op === "<" ? it.due < day : t.op === "<=" ? it.due < next : t.op === ">" ? it.due >= next : it.due >= day;
      });
      case "text": {
        const hay = [it.title, searchNotes(it.notes || ""), it.location || "", it.tags.join(" "), kindWords(it), course ? course.code + " " + course.tag + " " + (course.title || "") : ""].join(" ").toLowerCase();
        return any((v) => hay.includes(v) || (!!course && !!findCourse(v, [course], true)));
      }
    }
    return true;
  }
  function matchItem(it, terms, ctx) {
    const course = it.course && ctx.courses.find((c) => c.id === it.course);
    const wantsExcluded = terms.some((t) => t.key === "is" && t.valid !== false && t.vals.includes("excluded") && !t.neg);
    if (course && course.included === false && !wantsExcluded) return false;
    if (it.deleted) return false;
    for (const t of terms) { const m = termMatch(it, t, ctx); if (m != null && m === t.neg) return false; }
    return true;
  }

  /* formatting */
  function fmtDur(ms) {
    ms = Math.abs(ms); const m = Math.round(ms / MIN);
    if (m < 60) return m + "m";
    const h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return mm && h < 10 ? h + "h " + mm + "m" : h + "h";
    const d = Math.floor(h / 24), hh = h % 24;
    return hh && d < 4 ? d + "d " + hh + "h" : d + "d";
  }
  function fmtClock(ms) {
    ms = Math.max(0, ms); const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return h ? h + ":" + p(m) + ":" + p(ss) : p(m) + ":" + p(ss);
  }
  function fmtTime(t) { const d = new Date(t); let h = d.getHours(); const m = d.getMinutes(); const ap = h >= 12 ? "P" : "A"; h = h % 12 || 12; return h + ":" + String(m).padStart(2, "0") + ap; }
  function fmtTime24(t) { const d = new Date(t); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); }
  const DN = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"], MN = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
  function fmtDay(t, now) {
    const diff = Math.round((startOfDay(t) - startOfDay(now)) / DAY);
    if (diff === 0) return "TODAY"; if (diff === 1) return "TMRW"; if (diff === -1) return "YDAY";
    const d = new Date(t); return diff > 0 && diff < 7 ? DN[d.getDay()] : DN[d.getDay()] + " " + (d.getMonth() + 1) + "/" + d.getDate();
  }
  function fmtDue(t, now) { return fmtDay(t, now) + " " + fmtTime(t); }
  function fmtRel(t, now) { const d = t - now; return d >= 0 ? "in " + fmtDur(d) : fmtDur(d) + " ago"; }
  // The list's due-date groups, in this order (BUCKETS). Overdue is open work only; finished work and classes or events
  // that are over go to Past, at the end, so a filter without is:open never calls a class overdue.
  const BUCKETS = ["Overdue", "Today", "Tomorrow", "This week", "Later", "No date", "Past"];
  function bucket(it, now) {
    if (!isOpen(it, now) && it.due != null && (SCHEDULED(it.kind) ? (it.end || it.due) : it.due) < now) return "Past";
    if (it.due == null) return "No date";
    if (it.due < now && ACTIONABLE(it.kind)) return "Overdue";
    const diff = Math.round((startOfDay(it.due) - startOfDay(now)) / DAY);
    if (diff <= 0) return "Today"; if (diff === 1) return "Tomorrow"; if (diff < 7) return "This week"; return "Later";
  }

  /* palette fuzzy match */
  function fuzzy(q, s) {
    q = q.toLowerCase(); s = s.toLowerCase(); if (!q) return 1;
    const direct = s.indexOf(q); if (direct >= 0) return 100 - direct + (direct === 0 || s[direct - 1] === " " ? 20 : 0);
    let i = 0, sc = 0, last = -2;
    for (let j = 0; j < s.length && i < q.length; j++) if (s[j] === q[i]) { sc += j === last + 1 ? 3 : 1; if (j === 0 || s[j - 1] === " ") sc += 2; last = j; i++; }
    return i === q.length ? sc : 0;
  }

  /* Projects (plans.rs): a project, its checkpoints and its steps are items tied by `plan` { id, role, checkpoint }.
     parts: a project's live checkpoints and steps in day order. stats: the counts a project shows. behind: every open
     step or checkpoint of a project in progress whose day has passed. */
  const plans = (() => {
    const live = (it) => !it.deleted && it.status !== "done" && it.status !== "dropped";
    const isProject = (it) => !it.deleted && !!it.plan && it.plan.role === "project";
    const parts = (items, id) => items.filter((it) => !it.deleted && it.status !== "dropped" && it.plan && it.plan.id === id && it.plan.role !== "project")
      .sort((a, b) => (a.due == null) - (b.due == null) || (a.due || 0) - (b.due || 0) || (a.created || 0) - (b.created || 0) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
    function stats(root, items, now) {
      const ps = parts(items, root.id), archived = !live(root), open = archived ? [] : ps.filter(live), t0 = startOfDay(now), dues = ps.filter((it) => it.due != null).map((it) => it.due);
      return { parts: ps, archived, done: ps.filter((it) => it.status === "done").length, total: ps.length, behind: open.filter((it) => it.due != null && it.due < now).length,
        today: open.filter((it) => it.due != null && it.due >= Math.max(now, t0) && it.due < addDays(t0, 1)).length,
        start: dues.length ? Math.min(...dues) : null, end: dues.length ? Math.max(...dues) : null, next: ps.find((it) => it.plan.role === "checkpoint" && live(it)) || null };
    }
    const behind = (items, now) => { const on = new Set(items.filter((it) => isProject(it) && live(it)).map((it) => it.id));
      return items.filter((it) => it.plan && it.plan.role !== "project" && on.has(it.plan.id) && live(it) && it.due != null && it.due < now); };
    return { isProject, parts, stats, behind, live };
  })();

  CA.E = { plans, MIN, HR, DAY, parseQuick, fromPicture, linkIn, linksIn, linkLabel, fitFree, freeSlot, busyBlocks, parseFilter, matchItem, score, rank, scoreCells, isOpen, isOverdue, isSection, ACTIONABLE, SCHEDULED, findCourse,
    fmtDur, fmtClock, fmtTime, fmtTime24, fmtDay, fmtDue, fmtRel, bucket, BUCKETS, fuzzy, startOfDay, endOfDay, addDays, DN, MN };
})();
