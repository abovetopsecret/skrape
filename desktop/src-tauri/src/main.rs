// The skrape library as a desktop app: the same page as `skrape library`, served from a
// custom `skrape://` protocol that reads the sync database directly, so no server has to run.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use regex::Regex;
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{WebviewUrl, WebviewWindowBuilder};
use unicode_normalization::UnicodeNormalization;

/// The page is shared with the CLI's `skrape library`, so both stay identical.
const PAGE: &str = include_str!("../../../src/library/page.html");
/// Largest slice of a video sent per range request; the player asks for more as it plays.
const VIDEO_CHUNK: u64 = 4 * 1024 * 1024;

fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
}

/// Same locations the CLI uses (src/auth/session.ts).
fn db_file() -> PathBuf {
    home().join(".skool-skrape").join("skool.db")
}

fn default_out_root() -> PathBuf {
    home().join("skrape")
}

/// Port of slugify in src/store/markdown.ts; video file names depend on matching it exactly.
pub fn slugify(text: &str) -> String {
    let kept: String = text
        .nfkd()
        .filter(|c| c.is_alphabetic() || c.is_numeric() || c.is_whitespace() || *c == '-')
        .collect();
    let lowered = kept.trim().to_lowercase();
    let mut dashed = String::new();
    for c in lowered.chars() {
        if c.is_whitespace() || c == '_' || c == '-' {
            if !dashed.ends_with('-') {
                dashed.push('-');
            }
        } else {
            dashed.push(c);
        }
    }
    let cut: String = dashed.trim_matches('-').chars().take(60).collect();
    let cut = cut.trim_end_matches('-');
    if cut.is_empty() { "untitled".into() } else { cut.into() }
}

/// Every file under `root`, as `/`-separated paths relative to it.
fn list_files(root: &Path) -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                walk(&entry.path(), &rel, out);
            } else {
                out.push(rel);
            }
        }
    }
    let mut out = vec![];
    walk(root, "", &mut out);
    out
}

/// Port of findLessonFile in src/library/server.ts: the lesson's `NN-title.ext` inside its course folder,
/// in the classroom layout (NN-course/NN-module/NN-lesson) or the pre-0.5 flat one.
#[allow(clippy::too_many_arguments)]
fn find_lesson_file(listing: &mut dyn FnMut(&Path) -> Vec<String>, dirs: &[PathBuf], kind: &str, ext: &str, course: Option<&str>, section: Option<&str>, position: i64, title: &str) -> Option<PathBuf> {
    let file = Regex::new(&format!(r"(^|/)\d+-{}\.{}$", slugify(title), ext)).ok()?;
    let in_course = Regex::new(&format!(r"^(\d+-)?{}/", slugify(course.unwrap_or("uncategorized")))).ok()?;
    let exact = Regex::new(&format!(r"^0*{position}-")).ok()?;
    let numbered = Regex::new(r"^\d+-").ok()?;
    // In the classroom layout the module folder tells apart two lessons with the same title in one course.
    let module = slugify(section.unwrap_or(""));
    let in_module = |rel: &str| {
        let parts: Vec<&str> = rel.split('/').collect();
        parts.len() < 3 || numbered.replace(parts[1], "") == module
    };
    for dir in dirs {
        let root = dir.join(kind);
        let hits: Vec<String> = listing(&root).into_iter().filter(|rel| file.is_match(rel) && in_course.is_match(rel) && in_module(rel)).collect();
        // Two lessons can share a title; the one at this position wins.
        let best = hits.iter().find(|rel| exact.is_match(rel.rsplit('/').next().unwrap_or(""))).or(hits.first());
        if let Some(rel) = best {
            return Some(root.join(rel));
        }
    }
    None
}

/// Port of playbookText in src/library/server.ts: every string in a playbook, to search.
pub fn playbook_text(json: &str) -> String {
    fn walk(v: &Value, out: &mut Vec<String>) {
        match v {
            Value::String(s) => out.push(s.clone()),
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            Value::Object(o) => o.iter().filter(|(k, _)| *k != "type" && *k != "tone").for_each(|(_, x)| walk(x, out)),
            _ => {}
        }
    }
    let mut out = vec![];
    if let Ok(v) = serde_json::from_str::<Value>(json) {
        walk(&v, &mut out);
    }
    out.join(" ")
}

/// Port of snippet in src/library/server.ts.
pub fn snippet(text: &str, query: &str, radius: usize) -> String {
    let stamps = Regex::new(r"\[\d+:\d{2}\] ").unwrap();
    let chars: Vec<char> = text.chars().collect();
    let lower: Vec<char> = chars.iter().map(|c| c.to_lowercase().next().unwrap_or(*c)).collect();
    let needle: Vec<char> = query.chars().map(|c| c.to_lowercase().next().unwrap_or(c)).collect();
    let at = (!needle.is_empty())
        .then(|| lower.windows(needle.len()).position(|w| w == needle.as_slice()))
        .flatten();
    let Some(at) = at else {
        let head: String = chars.iter().take(radius * 2).collect();
        return stamps.replace_all(&head, "").into_owned();
    };
    let start = at.saturating_sub(radius);
    let end = (at + needle.len() + radius).min(chars.len());
    let body: String = chars[start..end].iter().collect();
    format!("{}{}…", if start > 0 { "…" } else { "" }, stamps.replace_all(&body, ""))
}

struct Library {
    db: Option<Connection>,
    /// Folder listings, kept for this one request so a long lesson list doesn't re-read the disk per lesson.
    listings: std::cell::RefCell<std::collections::HashMap<PathBuf, Vec<String>>>,
}

impl Library {
    fn open() -> Self {
        // Read-only, and reopened per request, so a sync running in the terminal is picked up live.
        let db = Connection::open_with_flags(db_file(), OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).ok();
        Library { db, listings: Default::default() }
    }

    fn rows(&self, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Vec<Map<String, Value>> {
        let Some(db) = &self.db else { return vec![] };
        let Ok(mut stmt) = db.prepare(sql) else { return vec![] };
        let names: Vec<String> = stmt.column_names().iter().map(|n| n.to_string()).collect();
        let Ok(mapped) = stmt.query_map(params, |row| {
            let mut map = Map::new();
            for (i, name) in names.iter().enumerate() {
                let value = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!(n),
                    ValueRef::Real(f) => json!(f),
                    ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                    ValueRef::Blob(_) => Value::Null,
                };
                map.insert(name.clone(), value);
            }
            Ok(map)
        }) else { return vec![] };
        mapped.filter_map(Result::ok).collect()
    }

    /// Where the last sync wrote (recorded since 0.3.0), then the default folder for older syncs.
    fn dirs_for(&self, slug: &str) -> Vec<PathBuf> {
        let has_out_dir = self.rows("PRAGMA table_info(communities)", &[]).iter().any(|c| c["name"] == "out_dir");
        let mut dirs = vec![];
        if has_out_dir {
            if let Some(Value::String(dir)) = self.rows("SELECT out_dir FROM communities WHERE slug = ?1", &[&slug]).first().and_then(|r| r.get("out_dir")) {
                dirs.push(PathBuf::from(dir));
            }
        }
        let fallback = default_out_root().join(slug);
        if !dirs.contains(&fallback) {
            dirs.push(fallback);
        }
        dirs
    }

    fn file_for(&self, row: &Map<String, Value>, kind: &str, ext: &str) -> Option<PathBuf> {
        let community = row.get("community")?.as_str()?;
        let mut listing = |root: &Path| self.listings.borrow_mut().entry(root.to_path_buf()).or_insert_with(|| list_files(root)).clone();
        find_lesson_file(
            &mut listing,
            &self.dirs_for(community),
            kind,
            ext,
            row.get("course").and_then(Value::as_str),
            row.get("section").and_then(Value::as_str),
            row.get("position").and_then(Value::as_i64).unwrap_or(0),
            row.get("title").and_then(Value::as_str).unwrap_or(""),
        )
    }

    fn video_for(&self, row: &Map<String, Value>) -> Option<PathBuf> {
        self.file_for(row, "videos", "mp4")
    }

    fn playbook_for(&self, row: &Map<String, Value>) -> Option<PathBuf> {
        self.file_for(row, "playbooks", "pdf")
    }

    /// A lesson's templates and attachments as sync last saw them (resources/.lessons.json), each
    /// with its path on disk when it's there. Paths must stay inside the sync folder.
    fn files_for(&self, row: &Map<String, Value>) -> Vec<(Map<String, Value>, Option<PathBuf>)> {
        let (Some(community), Some(id)) = (row.get("community").and_then(Value::as_str), row.get("id").and_then(Value::as_str)) else { return vec![] };
        for dir in self.dirs_for(community) {
            let Ok(text) = std::fs::read_to_string(dir.join("resources").join(".lessons.json")) else { continue };
            let Ok(Value::Object(index)) = serde_json::from_str::<Value>(&text) else { continue };
            let root = dir.canonicalize().unwrap_or(dir.clone());
            return index.get(id).and_then(Value::as_array).into_iter().flatten().filter_map(|f| f.as_object().cloned()).map(|f| {
                let path = f.get("file").and_then(Value::as_str).and_then(|rel| dir.join(rel).canonicalize().ok()).filter(|p| p.starts_with(&root) && p.is_file());
                (f, path)
            }).collect();
        }
        vec![]
    }

    fn lesson(&self, id: &str) -> Option<Map<String, Value>> {
        // `resources` arrived in 0.3.0; an older db just lacks the column.
        let has_resources = self.rows("PRAGMA table_info(items)", &[]).iter().any(|c| c["name"] == "resources");
        let sql = format!(
            "SELECT i.id, i.community, i.course, i.section, i.position, i.title, i.url, i.duration_ms,
                    i.body_text, {} AS resources, t.status, t.reason, t.text, t.word_count, t.source_url
             FROM items i LEFT JOIN transcripts t ON t.item_id = i.id WHERE i.id = ?1",
            if has_resources { "i.resources" } else { "NULL" }
        );
        self.rows(&sql, &[&id]).into_iter().next()
    }

    fn library(&self) -> Value {
        let communities = self.rows("SELECT slug, name, last_synced_at FROM communities ORDER BY last_synced_at DESC", &[]);
        let mut items = self.rows(
            "SELECT i.id, i.community, i.course, i.section, i.position, i.title, i.duration_ms, i.has_access,
                    t.status, t.word_count
             FROM items i LEFT JOIN transcripts t ON t.item_id = i.id
             WHERE i.type = 'lesson' ORDER BY i.community, i.rowid",
            &[],
        );
        for item in items.iter_mut() {
            let has_video = self.video_for(item).is_some();
            let has_playbook = self.playbook_for(item).is_some();
            item.insert("has_video".into(), json!(has_video));
            item.insert("has_playbook".into(), json!(has_playbook));
        }
        let out: Vec<Value> = communities
            .into_iter()
            .filter_map(|mut c| {
                let slug = c.get("slug")?.as_str()?.to_string();
                let mine: Vec<Value> = items.iter().filter(|i| i["community"] == slug.as_str()).cloned().map(Value::Object).collect();
                if mine.is_empty() {
                    return None;
                }
                c.insert("items".into(), Value::Array(mine));
                Some(Value::Object(c))
            })
            .collect();
        Value::Array(out)
    }

    fn search(&self, term: &str) -> Value {
        let term = term.trim();
        if term.chars().count() < 2 {
            return json!([]);
        }
        let escaped: String = term.chars().flat_map(|c| if matches!(c, '\\' | '%' | '_') { vec!['\\', c] } else { vec![c] }).collect();
        let like = format!("%{escaped}%");
        let rows = self.rows(
            "SELECT i.id, i.community, i.course, i.title, t.text
             FROM items i LEFT JOIN transcripts t ON t.item_id = i.id
             WHERE i.type = 'lesson' AND (i.title LIKE ?1 ESCAPE '\\' OR t.text LIKE ?1 ESCAPE '\\')
             LIMIT 60",
            &[&like],
        );
        let mut hits: Vec<Map<String, Value>> = rows
            .into_iter()
            .map(|mut r| {
                let text = r.remove("text").and_then(|t| t.as_str().map(String::from)).unwrap_or_default();
                r.insert("snippet".into(), json!(snippet(&text, term, 90)));
                r
            })
            .collect();
        // Playbooks live on disk, not in the db: match their text too, so a takeaway or step is findable.
        let needle = term.to_lowercase();
        for row in self.rows("SELECT id, community, course, section, position, title FROM items WHERE type = 'lesson' ORDER BY community, rowid", &[]) {
            if hits.len() >= 60 {
                break;
            }
            if hits.iter().any(|h| h.get("id") == row.get("id")) {
                continue;
            }
            let Some(path) = self.file_for(&row, ".playbooks", "json") else { continue };
            let text = playbook_text(&std::fs::read_to_string(path).unwrap_or_default());
            if text.to_lowercase().contains(&needle) {
                let mut hit = Map::new();
                for key in ["id", "community", "course", "title"] {
                    hit.insert(key.into(), row.get(key).cloned().unwrap_or(Value::Null));
                }
                hit.insert("snippet".into(), json!(snippet(&text, term, 90)));
                hits.push(hit);
            }
        }
        Value::Array(hits.into_iter().map(Value::Object).collect())
    }
}

fn query_param(uri: &tauri::http::Uri, key: &str) -> String {
    uri.query()
        .unwrap_or("")
        .split('&')
        .filter_map(|pair| pair.split_once('='))
        .find(|(k, _)| *k == key)
        .map(|(_, v)| percent_encoding::percent_decode_str(&v.replace('+', " ")).decode_utf8_lossy().into_owned())
        .unwrap_or_default()
}

fn respond(status: StatusCode, content_type: &str, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder().status(status).header(header::CONTENT_TYPE, content_type).body(body).unwrap()
}

fn json_response(value: Value) -> Response<Vec<u8>> {
    respond(StatusCode::OK, "application/json", value.to_string().into_bytes())
}

/// Byte-range video responses, which is what lets the player seek when a timestamp is clicked.
fn video_response(path: &Path, range: Option<&str>) -> Response<Vec<u8>> {
    let Ok(mut file) = File::open(path) else { return respond(StatusCode::NOT_FOUND, "text/plain", vec![]) };
    let size = file.metadata().map(|m| m.len()).unwrap_or(0);
    let parsed = range.and_then(|r| r.strip_prefix("bytes=")).and_then(|r| r.split_once('-'));
    let (start, end) = match parsed {
        Some(("", suffix)) => (size.saturating_sub(suffix.parse().unwrap_or(0)), size.saturating_sub(1)),
        Some((s, e)) => {
            let start: u64 = s.parse().unwrap_or(0);
            let end = e.parse().unwrap_or(u64::MAX).min(start + VIDEO_CHUNK - 1).min(size.saturating_sub(1));
            (start, end)
        }
        None => (0, (VIDEO_CHUNK - 1).min(size.saturating_sub(1))),
    };
    if size == 0 || start >= size || start > end {
        return Response::builder().status(StatusCode::RANGE_NOT_SATISFIABLE).header(header::CONTENT_RANGE, format!("bytes */{size}")).body(vec![]).unwrap();
    }
    let mut buf = vec![0; (end - start + 1) as usize];
    if file.seek(SeekFrom::Start(start)).and_then(|_| file.read_exact(&mut buf)).is_err() {
        return respond(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", vec![]);
    }
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
        .header(header::CONTENT_LENGTH, buf.len().to_string())
        .body(buf)
        .unwrap()
}

fn handle(request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let uri = request.uri();
    let library = Library::open();
    match uri.path() {
        "/" => respond(StatusCode::OK, "text/html; charset=utf-8", PAGE.as_bytes().to_vec()),
        "/api/library" => json_response(library.library()),
        "/api/item" => {
            let Some(mut row) = library.lesson(&query_param(uri, "id")) else { return json_response(Value::Null) };
            let has_video = library.video_for(&row).is_some();
            let has_playbook = library.playbook_for(&row).is_some();
            row.insert("has_video".into(), json!(has_video));
            row.insert("has_playbook".into(), json!(has_playbook));
            let files: Vec<Value> = library.files_for(&row).into_iter().map(|(mut f, path)| {
                f.remove("file");
                f.insert("saved".into(), json!(path.is_some()));
                f.insert("name".into(), json!(path.as_ref().and_then(|p| p.file_name()).map(|n| n.to_string_lossy().into_owned())));
                Value::Object(f)
            }).collect();
            row.insert("files".into(), Value::Array(files));
            json_response(Value::Object(row))
        }
        "/api/search" => json_response(library.search(&query_param(uri, "q"))),
        "/playbook" => match library.lesson(&query_param(uri, "id")).and_then(|row| library.playbook_for(&row)).and_then(|p| std::fs::read(p).ok()) {
            Some(bytes) => respond(StatusCode::OK, "application/pdf", bytes),
            None => respond(StatusCode::NOT_FOUND, "text/plain", vec![]),
        },
        "/video" => {
            let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
            match library.lesson(&query_param(uri, "id")).and_then(|row| library.video_for(&row)) {
                Some(path) => video_response(&path, range),
                None => respond(StatusCode::NOT_FOUND, "text/plain", vec![]),
            }
        }
        _ => respond(StatusCode::NOT_FOUND, "text/plain", vec![]),
    }
}

/// Links out of the library (Skool, resource docs) open in the person's own browser.
fn open_external(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).spawn();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("cmd").args(["/C", "start", "", url]).spawn();
}

fn main() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("skrape", |_ctx, request| handle(&request))
        .setup(|app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol("skrape://localhost/".parse().unwrap()))
                .title("skrape library")
                .inner_size(1280.0, 820.0)
                .min_inner_size(420.0, 520.0)
                .background_color(tauri::webview::Color(4, 6, 4, 255))
                .on_navigation(|url| {
                    // A saved lesson file opens in its own app (Numbers, Preview, ...), and the library stays put.
                    if url.path() == "/file" {
                        let param = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned()).unwrap_or_default();
                        let library = Library::open();
                        let path = library.lesson(&param("id")).and_then(|row| param("n").parse::<usize>().ok().and_then(|n| library.files_for(&row).into_iter().nth(n)).and_then(|(_, p)| p));
                        if let Some(path) = path {
                            open_external(&path.to_string_lossy());
                        }
                        return false;
                    }
                    if matches!(url.scheme(), "http" | "https") {
                        open_external(url.as_str());
                        return false;
                    }
                    true
                })
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running skrape library");
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Expected values come from running the TypeScript slugify, so video paths match sync's.
    #[test]
    fn slugify_matches_the_cli() {
        for (input, expected) in [
            ("How To Create a FB Ad Account!", "how-to-create-a-fb-ad-account"),
            ("🚀ROAD TO 8-FIGURES🚀", "road-to-8-figures"),
            ("Café  --  Déjà_vu", "cafe-dejavu"),
            ("(NEW) Install Static Skill", "new-install-static-skill"),
            ("!!!", "untitled"),
            ("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bcd", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-b"),
            ("Step 9-  How To Launch Ads", "step-9-how-to-launch-ads"),
        ] {
            assert_eq!(slugify(input), expected, "{input}");
        }
    }

    #[test]
    fn snippet_matches_the_cli() {
        assert_eq!(snippet("[0:00] aaa needle bbb", "needle", 4), "…aaa needle bbb…");
    }

    #[test]
    fn finds_lesson_files_in_both_layouts() {
        let root = std::env::temp_dir().join(format!("skrape-find-{}", std::process::id()));
        let new = root.join("playbooks/01-offers/02-module/03-pricing-100.pdf");
        let twin = root.join("playbooks/01-offers/03-other-module/01-pricing-100.pdf");
        let old = root.join("videos/offers/01-pricing-100.mp4");
        for path in [&new, &twin, &old] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"x").unwrap();
        }
        let dirs = [root.clone()];
        let mut listing = |p: &Path| list_files(p);
        assert_eq!(find_lesson_file(&mut listing, &dirs, "playbooks", "pdf", Some("Offers"), Some("Module"), 9, "Pricing 100%"), Some(new));
        assert_eq!(find_lesson_file(&mut listing, &dirs, "playbooks", "pdf", Some("Offers"), Some("Other Module"), 9, "Pricing 100%"), Some(twin));
        assert_eq!(find_lesson_file(&mut listing, &dirs, "videos", "mp4", Some("Offers"), Some("Module"), 1, "Pricing 100%"), Some(old));
        assert_eq!(find_lesson_file(&mut listing, &dirs, "videos", "mp4", Some("Other"), None, 1, "Pricing 100%"), None);
        std::fs::remove_dir_all(root).ok();
    }

    #[test]
    fn playbook_text_matches_the_cli() {
        assert_eq!(playbook_text(r#"{"type":"x","takeaways":["Anchor the price"],"n":{"tone":"warn","text":"b"}}"#), "Anchor the price b");
    }

    #[test]
    fn lists_lesson_files_and_keeps_them_inside_the_sync_folder() {
        let home = std::env::temp_dir().join(format!("skrape-files-test-{}", std::process::id()));
        let out = home.join("skrape").join("demo");
        std::fs::create_dir_all(home.join(".skool-skrape")).unwrap();
        std::fs::create_dir_all(out.join("resources").join("offers")).unwrap();
        std::fs::write(out.join("resources").join("offers").join("Pricing.xlsx"), b"x").unwrap();
        std::fs::write(home.join("secret.txt"), b"nope").unwrap();
        std::fs::write(out.join("resources").join(".lessons.json"), json!({ "demo:lesson:l1": [
            { "title": "Template", "kind": "Google Sheet", "url": "https://docs.google.com/x", "file": "resources/offers/Pricing.xlsx", "reason": null },
            { "title": "Plan", "kind": "Notion", "url": "https://www.notion.so/x", "file": null, "reason": "open and duplicate manually" },
            { "title": "Sneaky", "kind": "Direct file", "url": null, "file": "../../secret.txt", "reason": null },
        ] }).to_string()).unwrap();
        let db = Connection::open(home.join(".skool-skrape").join("skool.db")).unwrap();
        db.execute_batch("CREATE TABLE communities (slug TEXT, name TEXT, out_dir TEXT);
            CREATE TABLE items (id TEXT, community TEXT, type TEXT, course TEXT, section TEXT, position INT, title TEXT, url TEXT, duration_ms INT, body_text TEXT, resources TEXT);
            CREATE TABLE transcripts (item_id TEXT, status TEXT, reason TEXT, text TEXT, word_count INT, source_url TEXT);
            INSERT INTO communities VALUES ('demo', 'demo', NULL);
            INSERT INTO items VALUES ('demo:lesson:l1', 'demo', 'lesson', 'Offers', NULL, 0, 'Pricing', 'https://www.skool.com/demo', 0, NULL, NULL);").unwrap();
        drop(db);
        std::env::set_var("HOME", &home);

        let res = handle(&Request::builder().uri("skrape://localhost/api/item?id=demo%3Alesson%3Al1").body(vec![]).unwrap());
        let item: Value = serde_json::from_slice(res.body()).unwrap();
        let files = item["files"].as_array().unwrap();
        let got: Vec<(&str, bool)> = files.iter().map(|f| (f["title"].as_str().unwrap(), f["saved"].as_bool().unwrap())).collect();
        assert_eq!(got, [("Template", true), ("Plan", false), ("Sneaky", false)]);
        assert_eq!(files[0]["name"], "Pricing.xlsx");
        assert!(files[0].get("file").is_none());
        std::fs::remove_dir_all(&home).ok();
    }

    #[test]
    fn video_ranges_are_capped_and_seekable() {
        let path = std::env::temp_dir().join("skrape-range-test.mp4");
        std::fs::write(&path, b"0123456789").unwrap();
        let res = video_response(&path, Some("bytes=2-4"));
        assert_eq!(res.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(res.body(), b"234");
        assert_eq!(video_response(&path, Some("bytes=-3")).body(), b"789");
        assert_eq!(video_response(&path, Some("bytes=20-")).status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }
}
