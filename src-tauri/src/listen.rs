//! Remote changes arrive on a Firestore Listen stream (gRPC, `google.firestore.v1.Firestore/Listen`)
//! while the app is signed in, the way the mobile SDKs get them. Nothing here asks for changes on a
//! timer.
//!
//! The stream has two targets: a query on `users/{uid}/items` and the one document
//! `users/{uid}/meta/settings` (PocketCanvas's `meta/pocketcanvas` isn't asked for). It sends
//! `authorization: Bearer <Firebase ID token>`, so the security rules apply as the signed-in user.
//!
//! Reads cost (the Spark plan's are the whole project's), so a stream never asks for more than it
//! needs. The items query only matches documents written after `since`: the newest write time this
//! device had seen when the target started (none on a new sign-in, so the first snapshot is
//! everything). A reconnect sends the saved resume tokens with that same query, so Firestore only
//! sends what changed. Firestore bills a resume after more than 30 minutes as a new query, so a
//! token that old is dropped and the target starts again from the newest write time, which reads the
//! same documents a resume would.
//!
//! When a consistent snapshot is complete (a global target change with a read time, after both
//! targets are CURRENT), the buffered documents go into the store through cloud.rs and the tokens
//! are saved in `cloud.json`.
//!
//! The stream ends when the ID token expires (about an hour), the network drops or the PC sleeps
//! (HTTP/2 keepalive notices a dead connection). It then reconnects with a fresh ID token and the
//! saved tokens, right away after a stream that was live, and with a growing wait after failures in
//! a row. A permission error waits for Sync now. Sign-out and signing into another account stop it
//! (the era counter).
//!
//! An item delete is a tombstone document (`deleted` in its JSON), so `DocumentDelete`,
//! `DocumentRemove` and existence filters (which only report deletes) change nothing here.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use futures_util::StreamExt;
use tauri::{AppHandle, Manager};
use tonic::codegen::http::uri::PathAndQuery;
use tonic::metadata::AsciiMetadataValue;
use tonic::transport::{ClientTlsConfig, Endpoint};
use tonic::{Code, Status, Streaming};

use crate::cloud::{self, Cloud, Remote};

const HOST: &str = "https://firestore.googleapis.com:443";
const LISTEN: &str = "/google.firestore.v1.Firestore/Listen";
/// The items query.
pub const ITEMS: i32 = 1;
/// The settings document.
pub const SETTINGS: i32 = 2;
const TARGETS: [i32; 2] = [ITEMS, SETTINGS];
/// A stream that stayed live this long ended normally (token expiry, a dropped connection), so the
/// reconnect goes right away.
const STEADY: Duration = Duration::from_secs(30);
const MAX_WAIT: Duration = Duration::from_secs(60);

// ---- the messages (the parts of google/firestore/v1 this uses) ---------------------------
//
// Fields not listed are skipped when decoding. A oneof with one variant used is written as a plain
// optional field, which is the same on the wire.

#[derive(Clone, PartialEq, prost::Message)]
pub struct ListenRequest {
    #[prost(string, tag = "1")]
    pub database: String,
    #[prost(message, optional, tag = "2")]
    pub add_target: Option<Target>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Target {
    #[prost(message, optional, tag = "2")]
    pub query: Option<QueryTarget>,
    #[prost(message, optional, tag = "3")]
    pub documents: Option<DocumentsTarget>,
    #[prost(bytes = "vec", tag = "4")]
    pub resume_token: Vec<u8>,
    #[prost(int32, tag = "5")]
    pub target_id: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct QueryTarget {
    #[prost(string, tag = "1")]
    pub parent: String,
    #[prost(message, optional, tag = "2")]
    pub structured_query: Option<StructuredQuery>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct DocumentsTarget {
    #[prost(string, repeated, tag = "2")]
    pub documents: Vec<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct StructuredQuery {
    #[prost(message, repeated, tag = "2")]
    pub from: Vec<CollectionSelector>,
    #[prost(message, optional, tag = "3")]
    pub r#where: Option<Filter>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct CollectionSelector {
    #[prost(string, tag = "2")]
    pub collection_id: String,
}

/// `Filter` with only its `field_filter`.
#[derive(Clone, PartialEq, prost::Message)]
pub struct Filter {
    #[prost(message, optional, tag = "2")]
    pub field_filter: Option<FieldFilter>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct FieldFilter {
    #[prost(message, optional, tag = "1")]
    pub field: Option<FieldReference>,
    #[prost(int32, tag = "2")]
    pub op: i32,
    #[prost(message, optional, tag = "3")]
    pub value: Option<FsValue>,
}

/// `FieldFilter.Operator.GREATER_THAN`.
const GREATER_THAN: i32 = 3;

#[derive(Clone, PartialEq, prost::Message)]
pub struct FieldReference {
    #[prost(string, tag = "2")]
    pub field_path: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct ListenResponse {
    #[prost(message, optional, tag = "2")]
    pub target_change: Option<TargetChange>,
    #[prost(message, optional, tag = "3")]
    pub document_change: Option<DocumentChange>,
    #[prost(message, optional, tag = "4")]
    pub document_delete: Option<DocumentGone>,
    #[prost(message, optional, tag = "5")]
    pub filter: Option<ExistenceFilter>,
    #[prost(message, optional, tag = "6")]
    pub document_remove: Option<DocumentGone>,
}

/// `TargetChange.target_change_type`.
pub const NO_CHANGE: i32 = 0;
pub const REMOVE: i32 = 2;
pub const CURRENT: i32 = 3;
pub const RESET: i32 = 4;

#[derive(Clone, PartialEq, prost::Message)]
pub struct TargetChange {
    #[prost(int32, tag = "1")]
    pub target_change_type: i32,
    #[prost(int32, repeated, tag = "2")]
    pub target_ids: Vec<i32>,
    #[prost(message, optional, tag = "3")]
    pub cause: Option<RpcStatus>,
    #[prost(bytes = "vec", tag = "4")]
    pub resume_token: Vec<u8>,
    #[prost(message, optional, tag = "6")]
    pub read_time: Option<Timestamp>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct RpcStatus {
    #[prost(int32, tag = "1")]
    pub code: i32,
    #[prost(string, tag = "2")]
    pub message: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct DocumentChange {
    #[prost(message, optional, tag = "1")]
    pub document: Option<Document>,
    #[prost(int32, repeated, tag = "5")]
    pub target_ids: Vec<i32>,
}

/// `DocumentDelete` and `DocumentRemove` (both have the name at 1).
#[derive(Clone, PartialEq, prost::Message)]
pub struct DocumentGone {
    #[prost(string, tag = "1")]
    pub document: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct ExistenceFilter {
    #[prost(int32, tag = "1")]
    pub target_id: i32,
    #[prost(int32, tag = "2")]
    pub count: i32,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct Document {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(map = "string, message", tag = "2")]
    pub fields: HashMap<String, FsValue>,
}

/// A Firestore `Value`: only strings and timestamps are read.
#[derive(Clone, PartialEq, prost::Message)]
pub struct FsValue {
    #[prost(oneof = "Kind", tags = "10, 17")]
    pub kind: Option<Kind>,
}

#[derive(Clone, PartialEq, prost::Oneof)]
pub enum Kind {
    #[prost(message, tag = "10")]
    Timestamp(Timestamp),
    #[prost(string, tag = "17")]
    String(String),
}

#[derive(Clone, Copy, PartialEq, prost::Message)]
pub struct Timestamp {
    #[prost(int64, tag = "1")]
    pub seconds: i64,
    #[prost(int32, tag = "2")]
    pub nanos: i32,
}

// ---- reading the stream ----------------------------------------------------------------

fn database(project: &str) -> String {
    format!("projects/{project}/databases/(default)")
}

/// Where a stream starts: the account, the project and each target's resume token.
#[derive(Debug, Clone, Default)]
pub struct Start {
    pub project: String,
    pub uid: String,
    /// The items query matches documents written after this.
    pub since: Option<DateTime<Utc>>,
    pub items: Vec<u8>,
    pub settings: Vec<u8>,
}

/// The two requests that add the targets.
pub fn listen_requests(s: &Start) -> [ListenRequest; 2] {
    let db = database(&s.project);
    let user = format!("{db}/documents/users/{}", s.uid);
    let r#where = s.since.map(|t| Filter {
        field_filter: Some(FieldFilter {
            field: Some(FieldReference {
                field_path: "s".into(),
            }),
            op: GREATER_THAN,
            value: Some(FsValue {
                kind: Some(Kind::Timestamp(Timestamp {
                    seconds: t.timestamp(),
                    nanos: t.timestamp_subsec_nanos() as i32,
                })),
            }),
        }),
    });
    let items = Target {
        query: Some(QueryTarget {
            parent: user.clone(),
            structured_query: Some(StructuredQuery {
                from: vec![CollectionSelector {
                    collection_id: "items".into(),
                }],
                r#where,
            }),
        }),
        resume_token: s.items.clone(),
        target_id: ITEMS,
        ..Default::default()
    };
    let settings = Target {
        documents: Some(DocumentsTarget {
            documents: vec![format!("{user}/meta/settings")],
        }),
        resume_token: s.settings.clone(),
        target_id: SETTINGS,
        ..Default::default()
    };
    [items, settings].map(|t| ListenRequest {
        database: db.clone(),
        add_target: Some(t),
    })
}

fn timestamp(v: Option<&FsValue>) -> Option<DateTime<Utc>> {
    match v?.kind.as_ref()? {
        Kind::Timestamp(t) => DateTime::from_timestamp(t.seconds, t.nanos.max(0) as u32),
        Kind::String(_) => None,
    }
}

fn text<'a>(doc: &'a Document, k: &str) -> Option<&'a str> {
    match doc.fields.get(k)?.kind.as_ref()? {
        Kind::String(s) => Some(s),
        Kind::Timestamp(_) => None,
    }
}

/// An item document as cloud.rs takes it. No `s`: None (the document isn't one of this app's).
pub fn remote_item(doc: &Document) -> Option<Remote> {
    Some(Remote {
        at: timestamp(doc.fields.get("s"))?,
        item: text(doc, "j").and_then(|j| serde_json::from_str(j).ok()),
        course: text(doc, "c").and_then(|j| serde_json::from_str(j).ok()),
    })
}

/// The settings document's `j`: the synced settings as JSON.
pub fn remote_settings(doc: &Document) -> Option<collegiapp_core::SyncedSettings> {
    text(doc, "j").and_then(|j| serde_json::from_str(j).ok())
}

/// One complete snapshot's changes.
#[derive(Debug, Default, PartialEq)]
pub struct Snapshot {
    pub items: Vec<Remote>,
    pub settings: Option<collegiapp_core::SyncedSettings>,
    /// The newest token of each target.
    pub tokens: BTreeMap<i32, Vec<u8>>,
}

/// What a message from the stream asks for.
#[derive(Debug, PartialEq)]
pub enum Step {
    Nothing,
    /// A consistent snapshot is complete: take its documents, then keep its tokens.
    Apply(Snapshot),
    /// Firestore removed a target (a permission error, say). The stream is done.
    Fail(Code, String),
}

/// The state of one stream: documents changed since the last snapshot, the newest tokens and the
/// targets that are CURRENT.
#[derive(Debug, Default)]
pub struct Watch {
    items: Vec<(String, Remote)>,
    settings: Option<collegiapp_core::SyncedSettings>,
    tokens: BTreeMap<i32, Vec<u8>>,
    current: BTreeSet<i32>,
}

impl Watch {
    pub fn on(&mut self, r: ListenResponse) -> Step {
        if let Some(dc) = r.document_change {
            let to = |t: i32| dc.target_ids.is_empty() || dc.target_ids.contains(&t);
            if let Some(doc) = dc.document.as_ref() {
                if to(ITEMS) && !doc.name.ends_with("/meta/settings") {
                    if let Some(it) = remote_item(doc) {
                        // only the newest version of a document in one snapshot
                        self.items.retain(|(n, _)| n != &doc.name);
                        self.items.push((doc.name.clone(), it));
                    }
                } else if to(SETTINGS) {
                    if let Some(s) = remote_settings(doc) {
                        self.settings = Some(s);
                    }
                }
            }
        }
        let Some(tc) = r.target_change else {
            return Step::Nothing;
        };
        let ids: Vec<i32> = if tc.target_ids.is_empty() {
            TARGETS.to_vec()
        } else {
            tc.target_ids.clone()
        };
        match tc.target_change_type {
            REMOVE => {
                let (code, msg) = tc.cause.map_or((Code::Unknown, String::new()), |c| {
                    (Code::from_i32(c.code), c.message)
                });
                return Step::Fail(code, msg);
            }
            CURRENT => self.current.extend(&ids),
            // Firestore sends the target's documents again; until it's CURRENT, nothing is final
            RESET => ids.iter().for_each(|t| {
                self.current.remove(t);
            }),
            _ => {}
        }
        if !tc.resume_token.is_empty() {
            for t in &ids {
                self.tokens.insert(*t, tc.resume_token.clone());
            }
        }
        let global = tc.target_change_type == NO_CHANGE && tc.target_ids.is_empty();
        if global && tc.read_time.is_some() && TARGETS.iter().all(|t| self.current.contains(t)) {
            return Step::Apply(Snapshot {
                items: std::mem::take(&mut self.items)
                    .into_iter()
                    .map(|(_, r)| r)
                    .collect(),
                settings: self.settings.take(),
                tokens: self.tokens.clone(),
            });
        }
        Step::Nothing
    }
}

// ---- the connection --------------------------------------------------------------------

/// Open the stream, add the targets and return the responses.
pub async fn open(id_token: &str, start: &Start) -> Result<Streaming<ListenResponse>, Status> {
    let tls = ClientTlsConfig::new()
        .with_native_roots()
        .domain_name("firestore.googleapis.com");
    let channel = Endpoint::from_static(HOST)
        .tls_config(tls)
        .map_err(|e| Status::unavailable(e.to_string()))?
        .connect_timeout(Duration::from_secs(20))
        .http2_keep_alive_interval(Duration::from_secs(60))
        .keep_alive_timeout(Duration::from_secs(20))
        .keep_alive_while_idle(true)
        .connect()
        .await
        .map_err(|e| Status::unavailable(transport_error(&e)))?;
    let mut grpc = tonic::client::Grpc::new(channel);
    grpc.ready()
        .await
        .map_err(|e| Status::unavailable(e.to_string()))?;
    // the request side stays open: closing it would end the stream
    let out =
        futures_util::stream::iter(listen_requests(start)).chain(futures_util::stream::pending());
    let mut req = tonic::Request::new(out);
    let mut bearer: AsciiMetadataValue = format!("Bearer {id_token}")
        .parse()
        .map_err(|_| Status::unauthenticated("The sign-in token isn't usable."))?;
    bearer.set_sensitive(true);
    let md = req.metadata_mut();
    md.insert("authorization", bearer);
    if let Ok(v) = database(&start.project).parse() {
        md.insert("google-cloud-resource-prefix", v);
    }
    let codec = tonic_prost::ProstCodec::<ListenRequest, ListenResponse>::default();
    let resp = grpc
        .streaming(req, PathAndQuery::from_static(LISTEN), codec)
        .await?;
    Ok(resp.into_inner())
}

/// A transport error with its causes, which say what actually went wrong.
fn transport_error(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut src = e.source();
    while let Some(c) = src {
        s.push_str(": ");
        s.push_str(&c.to_string());
        src = c.source();
    }
    s
}

/// Start the stream for the signed-in account (stopping any older one).
pub fn start(app: &AppHandle) {
    let cloud = app.state::<Cloud>();
    let Some(era) = cloud.signed_in_era() else {
        stop(app);
        return;
    };
    let a = app.clone();
    let task = tauri::async_runtime::spawn(async move { run(a, era).await });
    let old = cloud
        .task
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(task);
    if let Some(old) = old {
        old.abort();
    }
}

/// Stop the stream (sign-out).
pub fn stop(app: &AppHandle) {
    let cloud = app.state::<Cloud>();
    let old = cloud.task.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(old) = old {
        old.abort();
    }
}

/// How one stream ended.
struct Ended {
    /// Shown when the reconnects keep failing; None for a normal end.
    error: Option<String>,
    code: Code,
    /// When it caught up, if it did.
    live_at: Option<Instant>,
}

async fn run(app: AppHandle, era: u64) {
    let mut fails = 0u32;
    loop {
        let ended = match session(&app, era).await {
            Ok(e) => e,
            Err(()) => return, // the account changed
        };
        let steady = ended.live_at.is_some_and(|t| t.elapsed() >= STEADY);
        fails = if steady { 0 } else { fails + 1 };
        let denied = ended.code == Code::PermissionDenied;
        let show = match &ended.error {
            Some(_) if denied => {
                Some("Firestore turned the sync down: publish the rules in firestore.rules (docs/SYNC.md), then Sync now.".to_string())
            }
            Some(e) if fails >= 2 => Some(format!("Can't reach Firestore ({e}). Reconnecting.")),
            _ => None,
        };
        {
            let cloud = app.state::<Cloud>();
            if !cloud.lost(era, show, ended.code == Code::Unauthenticated) {
                return;
            }
        }
        cloud::emit(&app);
        let wait = if fails == 0 {
            Duration::from_secs(1)
        } else {
            (Duration::from_secs(1) * 2u32.saturating_pow(fails.min(7))).min(MAX_WAIT)
        };
        let cloud = app.state::<Cloud>();
        if denied {
            cloud.kick.notified().await; // waits for Sync now, or a new sign-in
        } else {
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = cloud.kick.notified() => {}
            }
        }
    }
}

/// One stream, from connecting to its end. Err when the account changed.
async fn session(app: &AppHandle, era: u64) -> Result<Ended, ()> {
    let ended = |e: String, code: Code, live_at| {
        Ok(Ended {
            error: Some(e),
            code,
            live_at,
        })
    };
    let Some(start) = app.state::<Cloud>().listen_start(era) else {
        return Err(());
    };
    let a = app.clone();
    let token = match tokio::task::spawn_blocking(move || cloud::fresh_token(&a, era)).await {
        Ok(Ok(t)) => t,
        Ok(Err(e)) if e == cloud::STALE || e == cloud::SIGNED_OUT => return Err(()),
        Ok(Err(e)) => return ended(e, Code::Unavailable, None),
        Err(e) => return ended(e.to_string(), Code::Internal, None),
    };
    let mut stream = match open(&token, &start).await {
        Ok(s) => s,
        Err(s) => return ended(s.message().to_string(), s.code(), None),
    };
    let mut watch = Watch::default();
    let mut live_at = None;
    loop {
        let msg = match stream.message().await {
            Ok(Some(m)) => m,
            Ok(None) => {
                return Ok(Ended {
                    error: None,
                    code: Code::Ok,
                    live_at,
                })
            }
            // the token ran out: reconnect with a new one, quietly
            Err(s) if s.code() == Code::Unauthenticated && live_at.is_some() => {
                return Ok(Ended {
                    error: None,
                    code: s.code(),
                    live_at,
                })
            }
            Err(s) => return ended(s.message().to_string(), s.code(), live_at),
        };
        match watch.on(msg) {
            Step::Nothing => {}
            Step::Fail(code, msg) => return ended(msg, code, live_at),
            Step::Apply(snap) => {
                let a = app.clone();
                let since = start.since;
                let r =
                    tokio::task::spawn_blocking(move || cloud::take_snapshot(&a, era, snap, since))
                        .await;
                match r {
                    Ok(Ok(())) => {}
                    Ok(Err(e)) if e == cloud::STALE => return Err(()),
                    Ok(Err(e)) => eprintln!("collegiapp: synced changes not saved ({e})"),
                    Err(e) => return ended(e.to_string(), Code::Internal, live_at),
                }
                live_at.get_or_insert_with(Instant::now);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use prost::Message;

    fn ts(s: &str) -> Timestamp {
        let t = DateTime::parse_from_rfc3339(s).unwrap();
        Timestamp {
            seconds: t.timestamp(),
            nanos: t.timestamp_subsec_nanos() as i32,
        }
    }

    fn fields(pairs: &[(&str, Kind)]) -> HashMap<String, FsValue> {
        pairs
            .iter()
            .map(|(k, v)| {
                (
                    k.to_string(),
                    FsValue {
                        kind: Some(v.clone()),
                    },
                )
            })
            .collect()
    }

    const USER: &str = "projects/p/databases/(default)/documents/users/u";

    fn item_doc(title: &str, s: &str) -> ListenResponse {
        let it = collegiapp_core::Item::new(
            title,
            collegiapp_core::ItemKind::Task,
            chrono::Utc::now(),
            "dev-b",
        );
        let j = serde_json::to_string(&it).unwrap();
        ListenResponse {
            document_change: Some(DocumentChange {
                document: Some(Document {
                    name: format!("{USER}/items/{}", it.id),
                    fields: fields(&[
                        ("j", Kind::String(j)),
                        ("d", Kind::String("dev-b".into())),
                        ("s", Kind::Timestamp(ts(s))),
                    ]),
                }),
                target_ids: vec![ITEMS],
            }),
            ..Default::default()
        }
    }

    fn settings_doc() -> ListenResponse {
        let j = r#"{"look.pal":{"v":"P13","at":"2026-11-02T10:00:00.250Z","by":"web-1"}}"#;
        ListenResponse {
            document_change: Some(DocumentChange {
                document: Some(Document {
                    name: format!("{USER}/meta/settings"),
                    fields: fields(&[
                        ("j", Kind::String(j.into())),
                        ("s", Kind::Timestamp(ts("2026-11-02T10:00:01Z"))),
                    ]),
                }),
                target_ids: vec![SETTINGS],
            }),
            ..Default::default()
        }
    }

    fn change(kind: i32, ids: Vec<i32>, token: &[u8], read: bool) -> ListenResponse {
        ListenResponse {
            target_change: Some(TargetChange {
                target_change_type: kind,
                target_ids: ids,
                cause: None,
                resume_token: token.to_vec(),
                read_time: read.then(|| ts("2026-11-18T10:00:00Z")),
            }),
            ..Default::default()
        }
    }

    #[test]
    fn the_requests_add_the_items_query_and_the_settings_document() {
        let since = DateTime::parse_from_rfc3339("2026-11-01T12:00:00.5Z")
            .unwrap()
            .with_timezone(&Utc);
        let s = Start {
            project: "p".into(),
            uid: "u1".into(),
            since: Some(since),
            items: b"a".to_vec(),
            settings: b"b".to_vec(),
        };
        let [items, settings] = listen_requests(&s);
        for r in [&items, &settings] {
            assert_eq!(
                &ListenRequest::decode(r.encode_to_vec().as_slice()).unwrap(),
                r
            );
            assert_eq!(r.database, "projects/p/databases/(default)");
        }
        let t = items.add_target.unwrap();
        assert_eq!((t.target_id, t.resume_token.as_slice()), (ITEMS, &b"a"[..]));
        let q = t.query.unwrap();
        assert_eq!(
            q.parent,
            "projects/p/databases/(default)/documents/users/u1"
        );
        let sq = q.structured_query.unwrap();
        assert_eq!(sq.from[0].collection_id, "items");
        let f = sq.r#where.unwrap().field_filter.unwrap();
        assert_eq!(
            (f.field.unwrap().field_path.as_str(), f.op),
            ("s", GREATER_THAN)
        );
        assert_eq!(timestamp(f.value.as_ref()), Some(since));
        let t = settings.add_target.unwrap();
        assert_eq!(
            (t.target_id, t.resume_token.as_slice()),
            (SETTINGS, &b"b"[..])
        );
        assert_eq!(
            t.documents.unwrap().documents,
            ["projects/p/databases/(default)/documents/users/u1/meta/settings"]
        );
        // a new sign-in: everything, no filter
        let [fresh, _] = listen_requests(&Start {
            project: "p".into(),
            uid: "u1".into(),
            ..Default::default()
        });
        assert!(fresh
            .add_target
            .unwrap()
            .query
            .unwrap()
            .structured_query
            .unwrap()
            .r#where
            .is_none());
    }

    #[test]
    fn a_snapshot_applies_once_both_targets_are_current() {
        let mut w = Watch::default();
        assert_eq!(
            w.on(change(1, vec![ITEMS, SETTINGS], b"", false)),
            Step::Nothing,
            "ADD"
        );
        w.on(item_doc("a", "2026-11-01T00:00:00Z"));
        w.on(settings_doc());
        assert_eq!(
            w.on(change(CURRENT, vec![ITEMS], b"i1", false)),
            Step::Nothing
        );
        // only one is current: no snapshot yet
        assert_eq!(w.on(change(NO_CHANGE, vec![], b"", true)), Step::Nothing);
        w.on(change(CURRENT, vec![SETTINGS], b"s1", false));
        let Step::Apply(snap) = w.on(change(NO_CHANGE, vec![], b"", true)) else {
            panic!()
        };
        assert_eq!(snap.items.len(), 1);
        assert_eq!(snap.items[0].item.as_ref().unwrap().title, "a");
        assert_eq!(
            snap.settings.unwrap()["look.pal"].v,
            serde_json::json!("P13")
        );
        assert_eq!(snap.tokens[&ITEMS], b"i1");
        assert_eq!(snap.tokens[&SETTINGS], b"s1");
        // a global token is both targets'
        w.on(item_doc("b", "2026-11-01T00:00:05Z"));
        let Step::Apply(snap) = w.on(change(NO_CHANGE, vec![], b"g2", true)) else {
            panic!()
        };
        assert_eq!((snap.items.len(), snap.settings), (1, None));
        assert_eq!(
            (
                snap.tokens[&ITEMS].as_slice(),
                snap.tokens[&SETTINGS].as_slice()
            ),
            (&b"g2"[..], &b"g2"[..])
        );
    }

    #[test]
    fn deletes_resets_and_removed_targets() {
        let mut w = Watch::default();
        w.on(change(CURRENT, vec![], b"t1", false));
        let gone = |n: &str| Some(DocumentGone { document: n.into() });
        assert_eq!(
            w.on(ListenResponse {
                document_delete: gone("x"),
                ..Default::default()
            }),
            Step::Nothing
        );
        assert_eq!(
            w.on(ListenResponse {
                document_remove: gone("x"),
                ..Default::default()
            }),
            Step::Nothing
        );
        let f = Some(ExistenceFilter {
            target_id: ITEMS,
            count: 3,
        });
        assert_eq!(
            w.on(ListenResponse {
                filter: f,
                ..Default::default()
            }),
            Step::Nothing
        );
        // a document without `s` is skipped
        let mut no_s = item_doc("n", "2026-11-01T00:00:00Z");
        no_s.document_change
            .as_mut()
            .unwrap()
            .document
            .as_mut()
            .unwrap()
            .fields
            .remove("s");
        w.on(no_s);
        let Step::Apply(snap) = w.on(change(NO_CHANGE, vec![], b"", true)) else {
            panic!()
        };
        assert!(snap.items.is_empty());
        // a reset waits for CURRENT again
        w.on(change(RESET, vec![ITEMS], b"", false));
        w.on(item_doc("a", "2026-11-01T00:00:00Z"));
        assert_eq!(w.on(change(NO_CHANGE, vec![], b"", true)), Step::Nothing);
        w.on(change(CURRENT, vec![ITEMS], b"", false));
        assert!(
            matches!(w.on(change(NO_CHANGE, vec![], b"", true)), Step::Apply(ref s) if s.items.len() == 1)
        );
        let mut removed = change(REMOVE, vec![SETTINGS], b"", false);
        removed.target_change.as_mut().unwrap().cause = Some(RpcStatus {
            code: Code::PermissionDenied as i32,
            message: "Missing or insufficient permissions.".into(),
        });
        assert_eq!(
            w.on(removed),
            Step::Fail(
                Code::PermissionDenied,
                "Missing or insufficient permissions.".into()
            )
        );
    }

    #[test]
    fn responses_decode_from_the_wire() {
        let r = item_doc("a", "2026-11-01T12:30:00.25Z");
        let back = ListenResponse::decode(r.encode_to_vec().as_slice()).unwrap();
        let it = remote_item(back.document_change.unwrap().document.as_ref().unwrap()).unwrap();
        assert_eq!(it.item.unwrap().title, "a");
        assert_eq!(
            it.at,
            DateTime::parse_from_rfc3339("2026-11-01T12:30:00.25Z").unwrap()
        );
    }

    /// Connects with the session signed in on this PC, opens Listen and counts the documents in
    /// the first snapshot, then resumes with its tokens. Reads only: nothing is written.
    /// `cargo test -p collegiapp -- --ignored --nocapture listen_smoke`
    #[test]
    #[ignore]
    fn listen_smoke() {
        let dir = std::path::PathBuf::from(std::env::var_os("APPDATA").unwrap())
            .join("io.github.imanimal.collegiapp");
        let (mut start, token) = cloud::smoke_start(&dir).expect("no usable session");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let snapshot = |start: Start| {
                let token = token.clone();
                async move {
                    let mut s = open(&token, &start).await.expect("Listen didn't open");
                    let mut w = Watch::default();
                    loop {
                        let m = tokio::time::timeout(Duration::from_secs(60), s.message())
                            .await
                            .expect("no snapshot in a minute")
                            .expect("stream error")
                            .expect("stream ended");
                        match w.on(m) {
                            Step::Apply(snap) => return snap,
                            Step::Fail(c, m) => panic!("target removed: {c:?} {m}"),
                            Step::Nothing => {}
                        }
                    }
                }
            };
            let t = Instant::now();
            let snap = snapshot(start.clone()).await;
            println!(
                "first snapshot (since {:?}): {} items, settings {}, tokens {:?}, {} ms",
                start.since,
                snap.items.len(),
                snap.settings.as_ref().map_or(0, |s| s.len()),
                snap.tokens.values().map(Vec::len).collect::<Vec<_>>(),
                t.elapsed().as_millis()
            );
            assert_eq!(snap.tokens.len(), 2, "a token for each target");
            start.items = snap.tokens[&ITEMS].clone();
            start.settings = snap.tokens[&SETTINGS].clone();
            let t = Instant::now();
            let snap = snapshot(start).await;
            println!(
                "resumed: {} items, settings {}, {} ms",
                snap.items.len(),
                snap.settings.is_some(),
                t.elapsed().as_millis()
            );
        });
    }
}
