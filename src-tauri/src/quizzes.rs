//! Pocket Quiz, a sibling app: each quiz is a `.pquiz` JSON file in its library folder,
//! `~/Documents/Pocket Quiz` (`POCKETQUIZ_LIBRARY` overrides it), whose top folders are usually
//! class codes. The format is Pocket Quiz's `docs/FORMAT.md`. The sidebar lists the quizzes under
//! their classes (`list_quizzes`, read again when the window gets the focus), a click opens one
//! with the system's handler for `.pquiz`, which is Pocket Quiz (`open_quiz`). Pocket Quiz syncs
//! its own library. A file that can't be read or isn't a quiz is skipped.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

const EXT: &str = "pquiz";
/// Bigger files aren't quizzes.
const MAX_BYTES: u64 = 900_000;
const MAX_FILES: usize = 2000;
const MAX_DEPTH: usize = 8;

/// The library folder, whether or not it exists.
pub fn library(app: &AppHandle) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("POCKETQUIZ_LIBRARY").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    app.path()
        .document_dir()
        .ok()
        .map(|d| d.join("Pocket Quiz"))
}

/// A `.pquiz` file in the library.
#[derive(Debug, Clone)]
pub struct Found {
    pub path: PathBuf,
    /// Relative to the library, with `/` between folders.
    pub rel: String,
    /// Last change, in ms since 1970.
    pub mtime: i64,
}

fn mtime(p: &Path) -> Option<i64> {
    let t = fs::metadata(p).ok()?.modified().ok()?;
    Some(t.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64)
}

fn is_quiz_file(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(EXT))
}

/// Every `.pquiz` file under `root`, skipping hidden folders and links.
pub fn scan(root: &Path) -> Vec<Found> {
    let mut out = Vec::new();
    walk(root, root, 0, &mut out);
    out.sort_by(|a, b| a.rel.to_lowercase().cmp(&b.rel.to_lowercase()));
    out
}

fn walk(root: &Path, dir: &Path, depth: usize, out: &mut Vec<Found>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let Ok(ft) = e.file_type() else { continue };
        let p = e.path();
        if ft.is_dir() {
            if depth < MAX_DEPTH {
                walk(root, &p, depth + 1, out);
            }
        } else if ft.is_file() && is_quiz_file(&p) {
            let Ok(rel) = p.strip_prefix(root) else { continue };
            let rel: Vec<String> = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy().into_owned())
                .collect();
            if let Some(m) = mtime(&p) {
                out.push(Found {
                    path: p.clone(),
                    rel: rel.join("/"),
                    mtime: m,
                });
            }
        }
    }
}

/// What the sidebar shows for one quiz.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QuizInfo {
    pub path: String,
    pub rel: String,
    pub title: String,
    pub course: Option<String>,
    pub topic: Option<String>,
    pub questions: usize,
    /// Questions with a result in the current attempt.
    pub answered: usize,
    /// Total points, and the points scored so far (each result's 0–1 score × its points).
    pub points: f64,
    pub got: f64,
    /// `got / points`, 0 to 1.
    pub score: f64,
    /// When the current attempt was finished (ISO 8601), if it was.
    pub finished: Option<String>,
    pub mtime: i64,
}

fn text(v: &Value, k: &str) -> Option<String> {
    v.get(k)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A quiz file's summary; None if it isn't a quiz (no `questions` list).
pub fn summarize(v: &Value, f: &Found) -> Option<QuizInfo> {
    let qs = v.get("questions")?.as_array()?;
    let attempt = v.get("attempt").filter(|a| a.is_object());
    let results = attempt.and_then(|a| a.get("results")).and_then(Value::as_object);
    let (mut points, mut got, mut answered) = (0.0, 0.0, 0);
    for q in qs {
        let pts = q
            .get("points")
            .and_then(Value::as_f64)
            .filter(|p| p.is_finite() && *p > 0.0)
            .unwrap_or(1.0);
        points += pts;
        let r = q
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| results.and_then(|rs| rs.get(id)));
        if let Some(s) = r.and_then(|r| r.get("score")).and_then(Value::as_f64) {
            answered += 1;
            got += s.clamp(0.0, 1.0) * pts;
        }
    }
    let stem = Path::new(&f.rel)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    Some(QuizInfo {
        path: f.path.display().to_string(),
        rel: f.rel.clone(),
        title: text(v, "title").unwrap_or(stem),
        course: text(v, "course"),
        topic: text(v, "topic"),
        questions: qs.len(),
        answered,
        points,
        got,
        score: if points > 0.0 { got / points } else { 0.0 },
        finished: attempt.and_then(|a| text(a, "finished")),
        mtime: f.mtime,
    })
}

pub fn read_quiz(f: &Found) -> Option<QuizInfo> {
    if fs::metadata(&f.path).ok()?.len() > MAX_BYTES {
        return None;
    }
    let v: Value = serde_json::from_slice(&fs::read(&f.path).ok()?).ok()?;
    summarize(&v, f)
}

#[derive(Debug, Clone, Serialize)]
pub struct QuizList {
    pub library: String,
    pub exists: bool,
    pub quizzes: Vec<QuizInfo>,
}

/// Every quiz in the library (none when it doesn't exist). Async, so a big folder doesn't hold up
/// the window.
#[tauri::command]
pub async fn list_quizzes(app: AppHandle) -> Result<QuizList, String> {
    let Some(root) = library(&app) else {
        return Ok(QuizList {
            library: String::new(),
            exists: false,
            quizzes: Vec::new(),
        });
    };
    let exists = root.is_dir();
    let quizzes = if exists {
        scan(&root).iter().filter_map(read_quiz).collect()
    } else {
        Vec::new()
    };
    Ok(QuizList {
        library: root.display().to_string(),
        exists,
        quizzes,
    })
}

/// Open a quiz from the library with the system's handler for `.pquiz` (Pocket Quiz).
#[tauri::command]
pub fn open_quiz(app: AppHandle, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    let root = library(&app).ok_or("There's no Pocket Quiz folder.")?;
    let inside = match (p.canonicalize(), root.canonicalize()) {
        (Ok(p), Ok(r)) => p.starts_with(r),
        _ => false,
    };
    if !is_quiz_file(&p) || !p.is_file() || !inside {
        return Err("That quiz isn't in the Pocket Quiz folder anymore.".into());
    }
    #[cfg(desktop)]
    {
        use tauri_plugin_opener::OpenerExt;
        app.opener()
            .open_path(p.display().to_string(), None::<&str>)
            .map_err(|e| format!("Couldn't open it. Is Pocket Quiz installed? ({e})"))
    }
    #[cfg(mobile)]
    {
        Err("Quizzes open in Pocket Quiz on a computer.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_quiz_sums_its_results_by_points() {
        let f = Found {
            path: PathBuf::from("/lib/CMPSC 130A/bst.pquiz"),
            rel: "CMPSC 130A/bst.pquiz".into(),
            mtime: 5,
        };
        let v = json!({
            "pocketQuiz": 1, "id": "bst", "title": "Binary search trees", "course": "CMPSC 130A",
            "questions": [{ "id": "q1" }, { "id": "q2", "points": 3 }, { "id": "q3" }],
            "attempt": { "results": { "q1": { "score": 1 }, "q2": { "score": 0.5 } }, "finished": null },
        });
        let q = summarize(&v, &f).unwrap();
        assert_eq!((q.questions, q.answered), (3, 2));
        assert_eq!((q.points, q.got), (5.0, 2.5));
        assert_eq!(q.score, 0.5);
        assert_eq!(q.finished, None);
        assert_eq!(q.course.as_deref(), Some("CMPSC 130A"));
        let untitled = json!({ "questions": [] });
        assert_eq!(summarize(&untitled, &f).unwrap().title, "bst");
        assert!(summarize(&json!({ "title": "x" }), &f).is_none());
    }

    #[test]
    fn the_scan_finds_quizzes_in_folders() {
        let dir = std::env::temp_dir().join(format!("pq-scan-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(dir.join("CS 16/Loops")).unwrap();
        fs::create_dir_all(dir.join(".trash")).unwrap();
        fs::write(dir.join("CS 16/Loops/for.pquiz"), r#"{"title":"For loops","questions":[{"id":"q1"}]}"#).unwrap();
        fs::write(dir.join("loose.PQUIZ"), "not json").unwrap();
        fs::write(dir.join(".trash/old.pquiz"), "{}").unwrap();
        fs::write(dir.join("notes.txt"), "x").unwrap();
        let found = scan(&dir);
        let rels: Vec<&str> = found.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(rels, ["CS 16/Loops/for.pquiz", "loose.PQUIZ"]);
        let read: Vec<QuizInfo> = found.iter().filter_map(read_quiz).collect();
        assert_eq!(read.len(), 1);
        assert_eq!(read[0].title, "For loops");
        let _ = fs::remove_dir_all(dir);
    }
}
