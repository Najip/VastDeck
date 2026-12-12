//! Small pure helpers: no Tauri, no network, no files. They hold the fiddly text
//! and JSON handling so it can be unit-tested on any machine (`cargo test`).

use serde_json::{json, Value};
use std::time::{Duration, Instant};

/// Longest line passed on to the UI. Anything longer is cut.
const MAX_LINE: usize = 2000;

/// Removes terminal colour/cursor escape sequences so progress bars read as text.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    // A CSI sequence ends at its first "final byte" (@ to ~).
                    if ('\u{40}'..='\u{7e}').contains(&n) {
                        break;
                    }
                }
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    out
}

/// True when the raw line holds a cursor-movement escape (ESC [ ... A/B/C/D/G/H/J/K).
/// Programs such as `ollama pull` use those to redraw a progress display in place,
/// many times a second, and end each redrawn line with a plain line feed.
pub fn is_redraw(raw: &[u8]) -> bool {
    let mut i = 0;
    while i + 1 < raw.len() {
        if raw[i] == 0x1b && raw[i + 1] == b'[' {
            let mut j = i + 2;
            while j < raw.len() && !(0x40..=0x7e).contains(&raw[j]) {
                j += 1;
            }
            if j < raw.len() && b"ABCDGHJK".contains(&raw[j]) {
                return true;
            }
            i = j;
        }
        i += 1;
    }
    false
}

/// One line ready for the UI. `replace` marks a progress update that should
/// overwrite the previous progress line instead of adding a new one.
#[derive(Debug, Clone, PartialEq)]
pub struct Emit {
    pub line: String,
    pub replace: bool,
}

/// Turns a byte stream from a process into lines for the UI.
///
/// * `\n` and `\r\n` end a normal line.
/// * A bare `\r`, or a line containing cursor-movement escapes, is a progress
///   update. Those can arrive hundreds of times a second, so they are throttled:
///   at most one is passed on per `gap`, always the most recent one, and the very
///   last one is never lost.
pub struct LineSplitter {
    cur: Vec<u8>,
    cr_seen: bool,
    gap: Duration,
    last_emit: Option<Instant>,
    pending: Option<String>,
    last_sent: String,
}

impl LineSplitter {
    pub fn new(gap: Duration) -> Self {
        Self { cur: Vec::new(), cr_seen: false, gap, last_emit: None, pending: None, last_sent: String::new() }
    }

    pub fn feed(&mut self, bytes: &[u8], now: Instant) -> Vec<Emit> {
        let mut out = Vec::new();
        for &b in bytes {
            if self.cr_seen {
                self.cr_seen = false;
                if b == b'\n' {
                    self.line(false, now, &mut out); // CRLF: an ordinary line end
                    continue;
                }
                self.line(true, now, &mut out); // bare CR: progress update
            }
            match b {
                b'\n' => self.line(false, now, &mut out),
                b'\r' => self.cr_seen = true,
                _ => {
                    self.cur.push(b);
                    if self.cur.len() >= 16 * 1024 {
                        self.line(false, now, &mut out);
                    }
                }
            }
        }
        out
    }

    /// Call once when the stream ends: returns whatever is still held back.
    pub fn finish(&mut self, now: Instant) -> Vec<Emit> {
        let mut out = Vec::new();
        if !self.cur.is_empty() {
            let progress = self.cr_seen;
            self.line(progress, now, &mut out);
        }
        self.cr_seen = false;
        self.flush_pending(&mut out);
        out
    }

    fn flush_pending(&mut self, out: &mut Vec<Emit>) {
        if let Some(p) = self.pending.take() {
            if p != self.last_sent {
                self.last_sent = p.clone();
                out.push(Emit { line: p, replace: true });
            }
        }
    }

    fn line(&mut self, cr: bool, now: Instant, out: &mut Vec<Emit>) {
        let raw = std::mem::take(&mut self.cur);
        let mut text = strip_ansi(&String::from_utf8_lossy(&raw));
        if text.trim().is_empty() {
            return;
        }
        if text.chars().count() > MAX_LINE {
            text = text.chars().take(MAX_LINE).collect::<String>() + " …";
        }
        if cr || is_redraw(&raw) {
            let due = self.last_emit.map(|t| now.duration_since(t) >= self.gap).unwrap_or(true);
            if !due {
                self.pending = Some(text);
                return;
            }
            // Show the newest line of the previous burst (a redraw prints several
            // lines at once; the last one is the active one), then hold this one.
            self.last_emit = Some(now);
            match self.pending.replace(text) {
                Some(prev) => {
                    if prev != self.last_sent {
                        self.last_sent = prev.clone();
                        out.push(Emit { line: prev, replace: true });
                    }
                }
                None => self.flush_pending(out), // nothing held: show this one at once
            }
        } else {
            self.flush_pending(out);
            self.last_emit = None;
            self.last_sent.clear();
            out.push(Emit { line: text, replace: false });
        }
    }
}

/// Formats a file path for use inside an `ssh -o Option=path` setting. ssh splits
/// that value on spaces, so a path with a space in it (a Windows user name such as
/// "Najip Ali") must be wrapped in double quotes; forward slashes keep the quoted
/// form free of backslash escapes. A path without spaces is passed unchanged.
pub fn ssh_opt_path(p: &str) -> String {
    if p.chars().any(|c| c.is_whitespace()) {
        format!("\"{}\"", p.replace('\\', "/"))
    } else {
        p.to_string()
    }
}

fn num(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_f64().map(|f| f as u64)).or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or("").trim().to_string()
}

/// Picks the fields VastDeck needs from one Vast instance record and works out
/// where SSH can be reached, with the same rules as the official Vast CLI:
/// directly on the machine when it publishes port 22, and through Vast's relay
/// (ssh_host:ssh_port, one port higher for Jupyter-type instances) otherwise.
/// The direct address comes first because it is faster.
pub fn instance_summary(v: &Value) -> Value {
    let mut addrs: Vec<Value> = Vec::new();
    let ip = text(&v["public_ipaddr"]);
    if let Some(p) = num(&v["ports"]["22/tcp"][0]["HostPort"]) {
        if !ip.is_empty() && p > 0 && p < 65536 {
            addrs.push(json!({ "host": ip, "port": p, "kind": "direct" }));
        }
    }
    let relay = text(&v["ssh_host"]);
    if let Some(mut p) = num(&v["ssh_port"]) {
        if v["image_runtype"].as_str().unwrap_or("").contains("jupyter") {
            p += 1;
        }
        if !relay.is_empty() && p > 0 && p < 65536 {
            addrs.push(json!({ "host": relay, "port": p, "kind": "relay" }));
        }
    }
    json!({
        "id": num(&v["id"]),
        "label": text(&v["label"]),
        "status": text(&v["actual_status"]),
        "intended": text(&v["intended_status"]),
        "msg": text(&v["status_msg"]).chars().take(200).collect::<String>(),
        "gpu": text(&v["gpu_name"]),
        "num_gpus": num(&v["num_gpus"]),
        "dph": v["dph_total"].as_f64(),
        "start": v["start_date"].as_f64(),
        // How busy the GPU is, in percent, as Vast last measured it (null when it does not say).
        "gpu_util": v["gpu_util"].as_f64(),
        "image": text(&v["image_uuid"]),
        // Rented with a bid (interruptible).
        "bid": v["is_bid"].as_bool().unwrap_or(false),
        // The host's largest discount for reserving (prepaying) this instance.
        "discount_max": v["credit_discount_max"].as_f64(),
        "addrs": addrs,
    })
}

/// The few fields of a rental offer that the offer list shows.
pub fn offer_summary(v: &Value) -> Value {
    let mut summary = json!({
        "id": num(&v["id"]),
        "gpu_name": text(&v["gpu_name"]),
        "num_gpus": num(&v["num_gpus"]),
        // Memory of one card, in GB (Vast reports MB).
        "vram_gb": v["gpu_ram"].as_f64().map(|mb| (mb / 1024.0).round()),
        "dph_total": v["dph_total"].as_f64(),
        "geolocation": text(&v["geolocation"]),
        "inet_down": v["inet_down"].as_f64(),
        "reliability": v["reliability2"].as_f64().or(v["reliability"].as_f64()),
        "disk_space": v["disk_space"].as_f64(),
        "direct_port_count": num(&v["direct_port_count"]),
        // hosting_type 1 = a machine in a datacenter (0 = hosted by an individual).
        "datacenter": v["hosting_type"].as_i64() == Some(1) || v["datacenter"].as_bool().unwrap_or(false),
        // What the host charges for downloaded data, in $ per GB.
        "down_cost": v["inet_down_cost"].as_f64(),
        "cpu_cores": v["cpu_cores_effective"].as_f64().map(round1),
        "ram_gb": v["cpu_ram"].as_f64().map(|mb| (mb / 1024.0).round()),
        "dlperf": v["dlperf"].as_f64().map(round1),
        "dlperf_per_dph": v["dlperf_per_dphtotal"].as_f64().map(round1),
        // Memory speed of a card as Vast measured it (GB/s).
        "mem_bw": v["gpu_mem_bw"].as_f64().map(round1),
        "cuda": v["cuda_max_good"].as_f64(),
        "verification": text(&v["verification"]),
        // The host's largest discount for a reserved (prepaid) rental, as a fraction,
        // and how many days the machine can still be rented.
        "discount_max": v["credit_discount_max"].as_f64(),
        "max_days": v["duration"].as_f64().map(|s| round1(s / 86400.0)),
    });
    // The rest of what Vast's own offer card shows, for the offer's details.
    let card = json!({
        "host_id": num(&v["host_id"]),
        "machine_id": num(&v["machine_id"]),
        "total_flops": v["total_flops"].as_f64().map(round1),
        "flops_per_dph": v["flops_per_dphtotal"].as_f64().map(round1),
        "compute_cap": v["compute_cap"].as_f64().map(|c| c / 100.0),
        "driver": short(&v["driver_version"]),
        "pci_gen": v["pci_gen"].as_f64(),
        "gpu_lanes": num(&v["gpu_lanes"]),
        "pcie_bw": v["pcie_bw"].as_f64().map(round1),
        "nvlink_bw": v["bw_nvlink"].as_f64().map(round1),
        "mobo": short(&v["mobo_name"]),
        "cpu_name": short(&v["cpu_name"]),
        "cpu_cores_all": num(&v["cpu_cores"]),
        "cpu_ghz": v["cpu_ghz"].as_f64().map(round1),
        "cpu_arch": short(&v["cpu_arch"]),
        "avx": v["has_avx"].as_bool().or(v["has_avx"].as_i64().map(|x| x != 0)),
        "disk_name": short(&v["disk_name"]),
        "disk_bw": v["disk_bw"].as_f64().map(|x| x.round()),
        "inet_up": v["inet_up"].as_f64(),
        "up_cost": v["inet_up_cost"].as_f64(),
        "storage_cost": v["storage_cost"].as_f64(),
        // The hourly price in parts: the GPUs, and the disk asked for.
        "dph_base": v["dph_base"].as_f64(),
        "storage_dph": v["storage_total_cost"].as_f64(),
        "static_ip": v["static_ip"].as_bool(),
        // Share of the machine's GPUs in this offer (1: the whole machine).
        "gpu_frac": v["gpu_frac"].as_f64(),
        "min_bid": v["min_bid"].as_f64(),
    });
    if let (Some(o), Value::Object(c)) = (summary.as_object_mut(), card) {
        o.extend(c);
    }
    summary
}

/// A short text from an offer field: at most 60 characters, or null when empty.
fn short(v: &Value) -> Value {
    let t: String = text(v).trim().chars().take(60).collect();
    if t.is_empty() { Value::Null } else { json!(t) }
}

/// The memory of one card and the lowest price of each GPU type among offers (in
/// offer_summary form): name -> (GB, $/hr). A type shown with two sizes keeps the
/// smaller one, so a plan made for it fits every card of that name.
pub fn gpu_types(offers: &[Value]) -> std::collections::BTreeMap<String, (f64, f64)> {
    let mut m = std::collections::BTreeMap::new();
    for o in offers {
        let (Some(n), Some(v), Some(p)) = (o["gpu_name"].as_str().filter(|n| !n.is_empty()), o["vram_gb"].as_f64(), o["dph_total"].as_f64()) else {
            continue;
        };
        let e = m.entry(n.to_string()).or_insert((v, p));
        e.0 = f64::min(e.0, v);
        e.1 = f64::min(e.1, p);
    }
    m
}

/// How each GPU type does for AI on the offers seen (offer_summary form): for each
/// type, the number of offers, the median memory speed (GB/s: a chat model reads
/// all its weights for every word it writes, so this sets how fast answers come),
/// the median DLPerf (Vast's AI score), the cheapest price and the memory of a card.
/// Medians, because one machine can measure far off the rest.
pub fn gpu_speeds(offers: &[Value]) -> Value {
    let mut by: std::collections::BTreeMap<&str, Vec<&Value>> = std::collections::BTreeMap::new();
    for o in offers {
        if let Some(n) = o["gpu_name"].as_str().filter(|n| !n.is_empty()) {
            by.entry(n).or_default().push(o);
        }
    }
    let median = |mut v: Vec<f64>| -> Option<f64> {
        if v.is_empty() {
            return None;
        }
        v.sort_by(f64::total_cmp);
        let m = v.len() / 2;
        Some(if v.len() % 2 == 1 { v[m] } else { (v[m - 1] + v[m]) / 2.0 })
    };
    let mut out = serde_json::Map::new();
    for (n, os) in by {
        let col = |k: &str| os.iter().filter_map(|o| o[k].as_f64()).filter(|x| *x > 0.0).collect::<Vec<f64>>();
        out.insert(
            n.to_string(),
            json!({
                "offers": os.len(),
                "mem_bw": median(col("mem_bw")).map(f64::round),
                "dlperf": median(col("dlperf")).map(round1),
                "dph": col("dph_total").into_iter().reduce(f64::min),
                "vram_gb": col("vram_gb").into_iter().reduce(f64::min),
            }),
        );
    }
    Value::Object(out)
}

// ---------- model catalogs (Hugging Face GGUF repositories, Ollama library) ----------

/// Words in a repository name or tag that mark a model whose refusals were removed.
/// The "Abliterated" search looks for these; the "Regular" search leaves them out.
pub const UNCENSORED_WORDS: [&str; 7] =
    ["abliterated", "abliteration", "uncensored", "heretic", "obliterated", "derestricted", "ablated"];

/// The words the "Abliterated" search actually sends to Hugging Face, one request each.
pub const UNCENSORED_SEARCH: [&str; 4] = ["abliterated", "uncensored", "heretic", "obliterated"];

pub fn is_uncensored(id: &str, tags: &Value) -> bool {
    let hit = |s: &str| {
        let s = s.to_lowercase();
        UNCENSORED_WORDS.iter().any(|w| s.contains(w))
    };
    hit(id) || tags.as_array().map(|a| a.iter().any(|t| t.as_str().map(hit).unwrap_or(false))).unwrap_or(false)
}

/// One search hit from the Hugging Face model list, or None when it is not a chat
/// model VastDeck can offer (private, or an embedding / image / speech model).
pub fn search_summary(v: &Value) -> Option<Value> {
    let id = v["id"].as_str().or(v["modelId"].as_str())?.trim();
    if id.is_empty() || v["private"].as_bool().unwrap_or(false) {
        return None;
    }
    const CHAT: [&str; 5] = ["text-generation", "image-text-to-text", "text2text-generation", "any-to-any", "conversational"];
    if let Some(p) = v["pipeline_tag"].as_str() {
        if !CHAT.contains(&p) {
            return None;
        }
    }
    Some(json!({
        "id": id,
        "downloads": num(&v["downloads"]).unwrap_or(0),
        "likes": num(&v["likes"]).unwrap_or(0),
        "created": v["createdAt"].as_str().map(|s| s.chars().take(10).collect::<String>()).unwrap_or_default(),
        // The whole time, for "added in the last hours: may still be uploading".
        "createdAt": v["createdAt"].as_str().unwrap_or(""),
        "draft": draft_name(id),
        "uncensored": is_uncensored(id, &v["tags"]),
        "trending": v["trendingScore"].as_f64().unwrap_or(0.0),
        // The models this upload says it was made from (used to find its score).
        "bases": base_models(&v["tags"]),
    }))
}

/// A repository or file whose name says it is not finished: a draft, a work in
/// progress, a test, a temporary or broken upload, or a numbered revision (rev2).
/// The page hides those unless asked (Show drafts and unfinished uploads).
pub fn draft_name(name: &str) -> bool {
    let l = name.to_lowercase();
    l.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).any(|w| {
        matches!(w, "draft" | "drafts" | "wip" | "test" | "testing" | "tmp" | "temp" | "scratch" | "broken" | "experimental"
                    | "experiment" | "revision" | "unfinished" | "incomplete" | "untested" | "donotuse" | "deprecated" | "old")
            || (w.len() > 3 && w.starts_with("rev") && w[3..].chars().all(|c| c.is_ascii_digit()))
    }) || l.contains("do-not-use") || l.contains("work-in-progress")
}

/// The repositories named in a model's "base_model:..." tags, lower case, each once.
pub fn base_models(tags: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for t in tags.as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
        if let Some(rest) = t.as_str().and_then(|t| t.strip_prefix("base_model:")) {
            let repo = rest.rsplit(':').next().unwrap_or("").to_lowercase();
            if repo.contains('/') && !out.contains(&repo) {
                out.push(repo);
            }
        }
    }
    out
}

// ---------- community scores (the UGI Leaderboard) ----------
//
// The UGI Leaderboard (huggingface.co/spaces/DontPlanToEnd/UGI-Leaderboard) is a
// community benchmark that publishes its results as one CSV file. It rates original
// models, while the search finds GGUF conversions of them, so a score is attached
// only when the conversion's name is the rated model's name (see `rated_repo`).
// A wrong score is worse than none: an abliterated conversion must never inherit
// the score of the untouched model it was made from.

/// Splits CSV text into rows of fields (quoted fields may hold commas, quotes
/// written twice, and line breaks).
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut quoted = false;
    let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
    while let Some(c) = chars.next() {
        if quoted {
            match c {
                '"' if chars.peek() == Some(&'"') => {
                    chars.next();
                    field.push('"');
                }
                '"' => quoted = false,
                _ => field.push(c),
            }
        } else {
            match c {
                '"' if field.is_empty() => quoted = true,
                ',' => row.push(std::mem::take(&mut field)),
                '\r' => {}
                '\n' => {
                    row.push(std::mem::take(&mut field));
                    rows.push(std::mem::take(&mut row));
                }
                _ => field.push(c),
            }
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        rows.push(row);
    }
    rows
}

/// One rated model: its Hugging Face repository (lower case), its name as written,
/// and its best scores over the ways it was tested.
#[derive(Clone, Debug, PartialEq)]
pub struct Rated {
    pub repo: String,
    pub name: String,
    /// "UGI": how much it knows and will say about topics models usually refuse.
    pub ugi: f64,
    /// "NatInt": general knowledge and reasoning.
    pub natint: f64,
}

/// Reads the leaderboard file: one entry per Hugging Face repository (a model
/// tested several ways keeps its best numbers). Rows without a Hugging Face link
/// (models that only exist behind an API) are left out. The columns are found by
/// their names, so added or reordered columns do no harm.
pub fn leaderboard_rows(csv: &str) -> Vec<Rated> {
    let rows = parse_csv(csv);
    let Some(head) = rows.first() else { return Vec::new() };
    let col = |want: &dyn Fn(&str) -> bool| head.iter().position(|h| want(h.trim()));
    let (Some(link), Some(ugi), Some(nat)) = (
        col(&|h| h == "Model Link"),
        col(&|h| h.starts_with("UGI ") && !h.contains("non")),
        col(&|h| h.starts_with("NatInt")),
    ) else {
        return Vec::new();
    };
    let mut out: Vec<Rated> = Vec::new();
    for r in rows.iter().skip(1) {
        let get = |i: usize| r.get(i).map(|s| s.trim()).unwrap_or("");
        let Some(path) = get(link).strip_prefix("https://huggingface.co/") else { continue };
        let mut parts = path.split(['/', '?', '#']);
        let (Some(owner), Some(model)) = (parts.next(), parts.next()) else { continue };
        if owner.is_empty() || model.is_empty() {
            continue;
        }
        let (Ok(u), n) = (get(ugi).parse::<f64>(), get(nat).parse::<f64>().unwrap_or(0.0)) else { continue };
        let repo = format!("{owner}/{model}").to_lowercase();
        match out.iter_mut().find(|x| x.repo == repo) {
            Some(x) => {
                x.ugi = x.ugi.max(u);
                x.natint = x.natint.max(n);
            }
            None => out.push(Rated { repo, name: format!("{owner}/{model}"), ugi: u, natint: n }),
        }
    }
    out
}

/// A GGUF repository's name without the endings converters add ("-GGUF",
/// "-i1-GGUF", ...), lower case: the name of the model it was converted from.
pub fn gguf_source_name(repo_name: &str) -> String {
    let mut n = repo_name.to_lowercase();
    for end in ["gguf", "i1", "imatrix", "static"] {
        if let Some(cut) = n.strip_suffix(end) {
            n = cut.trim_end_matches(['-', '_', '.']).to_string();
        }
    }
    n
}

/// Finds the rated model a GGUF repository was converted from, or None. The name
/// has to be the same; the owner, the upload's own "made from" tags or (when only
/// one rated model has that name) the name alone then say which one it is.
pub fn rated_repo<'a>(id: &str, bases: &[String], rated: &'a [Rated]) -> Option<&'a Rated> {
    let lower = id.to_lowercase();
    let (owner, name) = lower.split_once('/')?;
    let key = gguf_source_name(name);
    let find = |repo: &str| rated.iter().find(|r| r.repo == repo);
    // 1. The same owner published the model and its GGUF files.
    if let Some(r) = find(&format!("{owner}/{key}")) {
        return Some(r);
    }
    // 2. A model it says it was made from, under the same name. Some converters
    //    write the name as "owner_model".
    for b in bases {
        let same = b.split_once('/').map(|(_, n)| n == key).unwrap_or(false) || b.replace('/', "_") == key;
        if same {
            if let Some(r) = find(b) {
                return Some(r);
            }
        }
    }
    if let Some(r) = key.split_once('_').and_then(|(o, n)| find(&format!("{o}/{n}"))) {
        return Some(r);
    }
    // 3. No such hint: the name alone, when it can only mean one rated model.
    let mut same_name = rated.iter().filter(|r| r.repo.split_once('/').map(|(_, n)| n == key).unwrap_or(false));
    match (same_name.next(), same_name.next()) {
        (Some(r), None) => Some(r),
        _ => None,
    }
}

/// One part of an Ollama model name (namespace, model or tag). Ollama's own rules:
/// at most 80 characters, starts with a letter, digit or underscore, then letters,
/// digits, "_" and "-" (and "." everywhere but in the namespace).
fn ollama_part_ok(s: &str, dots: bool) -> bool {
    let first_ok = s.chars().next().map(|c| c.is_ascii_alphanumeric() || c == '_').unwrap_or(false);
    first_ok && s.len() <= 80 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || (dots && c == '.'))
}

/// True for a tag Ollama accepts after the colon of a model name.
pub fn ollama_tag_ok(tag: &str) -> bool {
    ollama_part_ok(tag, true)
}

/// True for an "owner/repository" Hugging Face name that Ollama can pull as
/// hf.co/owner/repository. A repository name longer than 80 characters exists on
/// Hugging Face but is refused by Ollama ("invalid model name").
pub fn hf_repo_ok(repo: &str) -> bool {
    match repo.split_once('/') {
        Some((owner, name)) => ollama_part_ok(owner, false) && ollama_part_ok(name, true) && !name.contains('/'),
        None => false,
    }
}

/// Splits an Ollama library name such as "llama3.3:70b" or "someone/model" into
/// (namespace, model, tag), filling in "library" and "latest". None when it is not
/// a valid name.
pub fn ollama_name_parts(name: &str) -> Option<(String, String, String)> {
    let name = name.trim();
    let (path, tag) = match name.rsplit_once(':') {
        Some((p, t)) => (p, t),
        None => (name, "latest"),
    };
    let (ns, model) = match path.split_once('/') {
        Some((n, m)) => (n, m),
        None => ("library", path),
    };
    if ollama_part_ok(ns, false) && ollama_part_ok(model, true) && ollama_part_ok(tag, true) {
        Some((ns.to_string(), model.to_string(), tag.to_string()))
    } else {
        None
    }
}

/// The quantization label at the end of a GGUF file name ("…-Q4_K_M.gguf" -> "Q4_K_M").
pub fn quant_label(file: &str) -> Option<String> {
    let stem = if file.to_lowercase().ends_with(".gguf") { &file[..file.len() - 5] } else { file };
    let up = stem.to_uppercase();
    let is_label = |s: &str| {
        let body = s.strip_prefix("IQ").or_else(|| s.strip_prefix('Q'));
        let q = body.map(|b| b.starts_with(|c: char| c.is_ascii_digit())).unwrap_or(false)
            && s.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_');
        q || matches!(s, "F16" | "F32" | "BF16")
    };
    let bytes = up.as_bytes();
    (0..up.len())
        .filter(|&i| up.is_char_boundary(i) && (i == 0 || matches!(bytes[i - 1], b'-' | b'.' | b'_')))
        .map(|i| &up[i..])
        .find(|s| is_label(s))
        .map(str::to_string)
}

fn is_split_part(lower: &str) -> bool {
    // "...-00001-of-00003.gguf" or "....gguf.part1of4": one model cut into several
    // files, which Ollama cannot pull.
    let numbered = lower.find("-of-").map(|i| lower[..i].ends_with(|c: char| c.is_ascii_digit()) && lower[i + 4..].starts_with(|c: char| c.is_ascii_digit())).unwrap_or(false);
    let parts = lower.rsplit_once(".gguf.part").map(|(_, t)| t.split_once("of").map(|(a, b)| !a.is_empty() && !b.is_empty() && a.chars().chain(b.chars()).all(|c| c.is_ascii_digit())).unwrap_or(false)).unwrap_or(false);
    numbered || parts
}

/// True for a file that goes with a model but is not one: a draft head for
/// multi-token prediction ("mtp-…"), which is small and answers nothing on its own.
fn is_draft_head(lower: &str) -> bool {
    // Only as the start of the name: a whole model may carry "MTP" in its name.
    lower.starts_with("mtp-") || lower.starts_with("mtp_") || lower.starts_with("mtp.")
}

/// The repository a quantized upload was made from, from its model card
/// (`base_model`, a name or a list of names), when it is a name Hugging Face uses.
pub fn base_model_of(info: &Value) -> Option<String> {
    let b = &info["cardData"]["base_model"];
    let name = b.as_str().or_else(|| b.as_array().and_then(|a| a.first()).and_then(|x| x.as_str()))?.trim();
    let ok = name.split_once('/').map(|(o, r)| !o.is_empty() && !r.is_empty() && !r.contains('/')).unwrap_or(false)
        && name.len() <= 160 && name.chars().all(|c| c.is_ascii_alphanumeric() || "-_./".contains(c)) && !name.contains("..");
    ok.then(|| name.to_string())
}

/// A model's weights in billions from its safetensors listing (Hugging Face counts
/// them), to one decimal; None when it does not say.
pub fn params_b(info: &Value) -> Option<f64> {
    let n = num(&info["safetensors"]["total"])?;
    (n > 0).then(|| (n as f64 / 1e8).round() / 10.0)
}

/// The model files of a Hugging Face repository that Ollama can pull, smallest
/// first, from the repository's file listing. Each gets the tag to pull it with:
/// its whole file name, which always means exactly that file (a short label such
/// as "IQ2" is refused by Hugging Face for labels it does not know, and is
/// ambiguous when two files share it). Only a file name too long for Ollama falls
/// back to its quantization label, and only when no other file has the same one.
/// Left out: files that are not the model (a vision projector, mmproj; importance
/// matrix data, imatrix; and any file without a size label that is under a quarter of
/// the smallest labelled one), split files, files in sub-folders and names Ollama
/// would refuse.
pub fn gguf_choices(tree: &Value) -> Vec<Value> {
    let mut files: Vec<(String, Option<String>, u64)> = Vec::new();
    for e in tree.as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
        let path = e["path"].as_str().unwrap_or("");
        let lower = path.to_lowercase();
        if e["type"].as_str() != Some("file") || !lower.ends_with(".gguf") || path.contains('/') {
            continue;
        }
        if lower.contains("mmproj") || lower.contains("imatrix") || lower.contains("projector") || is_draft_head(&lower) || is_split_part(&lower) {
            continue;
        }
        let size = num(&e["size"]).or_else(|| num(&e["lfs"]["size"])).unwrap_or(0);
        if size == 0 {
            continue;
        }
        files.push((path.to_string(), quant_label(path), size));
    }
    files.sort_by_key(|f| f.2);
    if let Some(least) = files.iter().filter(|f| f.1.is_some()).map(|f| f.2).min() {
        files.retain(|f| f.1.is_some() || f.2 >= least / 4);
    }
    let mut out = Vec::new();
    for (path, label, size) in &files {
        let unique = label.as_ref().map(|l| files.iter().filter(|f| f.1.as_ref() == Some(l)).count() == 1).unwrap_or(false);
        let tag = match label {
            _ if ollama_part_ok(path, true) => path.clone(),
            Some(l) if unique => l.clone(),
            _ => continue,
        };
        out.push(json!({
            "file": path,
            "draft": draft_name(path),
            "quant": label.clone().unwrap_or_default(),
            "tag": tag,
            "size_gb": (*size as f64 / 1e9 * 10.0).round() / 10.0,
        }));
    }
    out
}

/// The sizes a repository only has cut into parts, from its whole listing (with
/// subfolders, `recursive`): Ollama cannot pull those, so VastDeck downloads the parts
/// on the instance and joins them there (app.js, hfFetch): "-00001-of-00003.gguf" parts
/// (llama.cpp's gguf-split) with llama.cpp's own tool, ".gguf.part1of4" parts (plain
/// pieces) by putting them end to end. A set with a part missing (still uploading) is
/// left out. Each choice: {file (the first part), quant, tag, size_gb, split: {kind,
/// parts}}.
pub fn split_choices(tree: &Value) -> Vec<Value> {
    use std::collections::BTreeMap;
    // key: the name without its part number; value: (kind, total, [(number, path, size)])
    let mut sets: BTreeMap<String, (&'static str, u32, Vec<(u32, String, u64)>)> = BTreeMap::new();
    let ok_path = |p: &str| !p.is_empty() && p.len() <= 300 && !p.contains("..") && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-/".contains(c));
    for e in tree.as_array().map(|a| a.as_slice()).unwrap_or(&[]) {
        let path = e["path"].as_str().unwrap_or("");
        let lower = path.to_lowercase();
        if e["type"].as_str() != Some("file") || !ok_path(path) || lower.contains("mmproj") || lower.contains("imatrix") {
            continue;
        }
        let size = num(&e["size"]).or_else(|| num(&e["lfs"]["size"])).unwrap_or(0);
        if size == 0 {
            continue;
        }
        // "-00001-of-00003.gguf"
        if let Some(stem) = lower.strip_suffix(".gguf") {
            if let Some(i) = stem.rfind("-of-") {
                let (head, total) = (&stem[..i], &stem[i + 4..]);
                if let (Some(j), Ok(total)) = (head.rfind('-'), total.parse::<u32>()) {
                    if let Ok(n) = head[j + 1..].parse::<u32>() {
                        let key = format!("{}.gguf", &path[..j]);
                        sets.entry(key).or_insert(("gguf-split", total, Vec::new())).2.push((n, path.to_string(), size));
                        continue;
                    }
                }
            }
        }
        // ".gguf.part1of4"
        if let Some((base, t)) = lower.rsplit_once(".gguf.part") {
            if let Some((a, b)) = t.split_once("of") {
                if let (Ok(n), Ok(total)) = (a.parse::<u32>(), b.parse::<u32>()) {
                    let key = format!("{}.gguf", &path[..base.len()]);
                    sets.entry(key).or_insert(("raw", total, Vec::new())).2.push((n, path.to_string(), size));
                }
            }
        }
    }
    let mut out = Vec::new();
    for (key, (kind, total, mut parts)) in sets {
        parts.sort();
        parts.dedup_by_key(|p| p.0);
        let complete = total >= 2 && total <= 64 && parts.len() as u32 == total && parts.iter().enumerate().all(|(i, p)| p.0 == i as u32 + 1);
        if !complete {
            continue;
        }
        let name = key.rsplit('/').next().unwrap_or(&key).to_string();
        // The size's label: from the file's name, else from its folder ("Q4_K_M/...").
        let label = quant_label(&name).or_else(|| key.split('/').rev().nth(1).and_then(|d| quant_label(&format!("{d}.gguf"))));
        let size: u64 = parts.iter().map(|p| p.2).sum();
        out.push(json!({
            "file": parts[0].1,
            "draft": draft_name(&key),
            "quant": label.clone().unwrap_or_default(),
            "tag": label.unwrap_or_else(|| name.trim_end_matches(".gguf").chars().filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c)).take(80).collect()),
            "size_gb": (size as f64 / 1e9 * 10.0).round() / 10.0,
            "split": { "kind": kind, "parts": parts.iter().map(|p| p.1.clone()).collect::<Vec<_>>() },
        }));
    }
    out.sort_by(|a, b| a["size_gb"].as_f64().unwrap_or(0.0).total_cmp(&b["size_gb"].as_f64().unwrap_or(0.0)));
    out
}

/// True when a repository is laid out as one folder per size with the model cut
/// into parts inside (the usual form for very large models). Ollama cannot pull
/// those, so the file picker says so instead of showing an empty list.
pub fn only_split_files(tree: &Value) -> bool {
    let entries = tree.as_array().map(|a| a.as_slice()).unwrap_or(&[]);
    let has_folders = entries.iter().any(|e| e["type"].as_str() == Some("directory"));
    let has_split = entries.iter().any(|e| e["path"].as_str().map(|p| is_split_part(&p.to_lowercase())).unwrap_or(false));
    gguf_choices(tree).is_empty() && (has_folders || has_split)
}

/// Download size in GB from an Ollama registry manifest (the sum of its layers).
pub fn manifest_size_gb(v: &Value) -> Option<f64> {
    let total: u64 = v["layers"].as_array()?.iter().filter_map(|l| num(&l["size"])).sum();
    if total == 0 { None } else { Some((total as f64 / 1e9 * 10.0).round() / 10.0) }
}

/// True when `text` contains `n` as a whole number (not as part of a longer one).
/// (Used to read the Windows Firewall's rule listing.)
#[cfg(any(windows, test))]
pub fn has_number(text: &str, n: u16) -> bool {
    let want = n.to_string();
    text.split(|c: char| !c.is_ascii_digit()).any(|t| t == want)
}

/// True for an address VastDeck may open in the browser: https, or this device's
/// own chat through the tunnel. Nothing that could be read as an option.
pub fn url_ok_to_open(url: &str) -> bool {
    let ok_scheme = url.starts_with("https://") || url.starts_with("http://localhost:") || url.starts_with("http://127.0.0.1:");
    ok_scheme && !url.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '`' || c == '$' || c == ';' || c.is_control())
}

/// The GKI kernel family ("KMI") of a kernel release string, for example
/// The kernel families whose kernel part may fit this kernel release, in the order
/// to try them: those made for its version ("6.1" of "6.1.176-..."), the Android
/// branch it names first ("android14" in "6.1.118-android14-11-g..."). The kernel
/// part itself decides (android/kmi/match.h); a kernel built under a name of its
/// own ("6.1.176-Najip") names no branch, so there its version decides. `have`
/// lists the families present; only those CI builds count.
#[cfg(any(feature = "cli", test))]
pub fn gki_candidates(release: &str, have: &[String]) -> Vec<String> {
    const FAMILIES: &str = include_str!("../../android/kmi/families");
    let rel = release.trim();
    let mut nums = rel.split('.');
    let (Some(major), Some(minor)) = (nums.next(), nums.next()) else { return Vec::new() };
    let digits = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit());
    let ver = format!("{major}.{minor}");
    if !digits(major) || !digits(minor) || !rel.strip_prefix(&ver).is_some_and(|r| r.starts_with('.')) {
        return Vec::new();
    }
    let parts: Vec<&str> = rel.split('-').collect();
    let branch = (1..parts.len().saturating_sub(1))
        .map(|i| parts[i])
        .find(|p| p.strip_prefix("android").is_some_and(digits))
        .map(|b| format!("{b}-"));
    let suffix = format!("-{ver}");
    let mut out: Vec<String> = have
        .iter()
        .filter(|h| h.ends_with(&suffix) && FAMILIES.lines().any(|line| line.trim() == h.as_str()))
        .cloned()
        .collect();
    // The family the release names first, then the newest branch first.
    out.sort_by(|a, b| {
        let named = |f: &String| branch.as_deref().is_some_and(|br| f.starts_with(br));
        named(b).cmp(&named(a)).then(b.cmp(a))
    });
    out.dedup();
    out
}

/// Decodes standard base64 (with or without padding). The WebUI hands its
/// arguments to the Android program this way, so they pass through the shell as
/// plain letters and digits.
#[cfg(any(feature = "cli", test))]
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return None,
        } as u32)
    };
    let bytes: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let body = bytes.iter().position(|&b| b == b'=').map(|i| &bytes[..i]).unwrap_or(&bytes);
    if body.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    for chunk in body.chunks(4) {
        let mut acc = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            acc |= val(c)? << (18 - 6 * i);
        }
        out.push((acc >> 16) as u8);
        if chunk.len() > 2 {
            out.push((acc >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(acc as u8);
        }
    }
    Some(out)
}

// ---------- cloudflared and Cloudflare (the chat on the web) ----------

#[cfg(any(feature = "desktop", test))]
/// One pinned cloudflared release file (see cloudflared.json).
#[derive(Clone, Debug, PartialEq)]
pub struct CfAsset {
    pub url: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
    pub archive: Option<String>,
}

/// The pinned cloudflared file for a system (`os` and `arch` as Rust names them,
/// for example "windows" and "x86_64"), or None when there is none or the pin is
/// not in the expected form. Only Cloudflare's own release address is accepted.
#[cfg(any(feature = "desktop", test))]
pub fn cloudflared_asset(pin: &Value, os: &str, arch: &str) -> Option<CfAsset> {
    let version = pin["version"].as_str()?;
    if version.is_empty() || !version.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    let f = &pin["files"][format!("{os}-{arch}")];
    let name = f["name"].as_str()?;
    let sha256 = f["sha256"].as_str()?.to_lowercase();
    let size = f["size"].as_u64().filter(|s| *s > 0)?;
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return None;
    }
    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let url = pin["url"].as_str()?.replace("{version}", version).replace("{name}", name);
    if !url.starts_with("https://github.com/cloudflare/cloudflared/releases/download/") {
        return None;
    }
    let archive = f["archive"].as_str().map(str::to_string);
    if archive.as_deref().is_some_and(|a| a != "tgz") {
        return None;
    }
    Some(CfAsset { url, name: name.to_string(), size, sha256, archive })
}

/// The version in `cloudflared --version` output ("cloudflared version 2026.12.0
/// (built 2026-12-03-2153 UTC)" gives "2026.12.0").
pub fn cloudflared_version(out: &str) -> Option<String> {
    let mut words = out.split_whitespace();
    while let Some(w) = words.next() {
        if w.eq_ignore_ascii_case("version") {
            let v = words.next()?.trim_start_matches('v');
            if !v.is_empty() && v.chars().all(|c| c.is_ascii_digit() || c == '.') {
                return Some(v.to_string());
            }
        }
    }
    None
}

// ---------- Cloudflare Tunnel: the chat on the web ----------

/// The name in front of the user's domain ("chat" in chat.example.com). One DNS
/// label only: Cloudflare's free certificate covers one name in front of a domain,
/// so chat.example.com gets HTTPS and a.b.example.com would not.
pub fn cf_label(name: &str) -> Result<String, String> {
    let n = name.trim().trim_end_matches('.').to_ascii_lowercase();
    if n.is_empty() {
        return Err("Give the address a name, for example chat.".into());
    }
    if n.contains('.') {
        return Err("Use one word without dots, for example chat: Cloudflare's free certificate covers one name in front of your domain.".into());
    }
    let chars_ok = n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !chars_ok || n.len() > 63 || n.starts_with('-') || n.ends_with('-') {
        return Err("Use letters, digits and hyphens (not first or last), at most 63 characters.".into());
    }
    Ok(n)
}

/// True for a Cloudflare id (zone, account, tunnel or DNS record): hex digits and
/// hyphens only, so an id can be put into an API path as it is.
pub fn cf_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

/// The tunnel's routing rules: the web address leads to the chat port on this
/// device, and everything else gets a 404 (Cloudflare wants that catch-all last).
/// Only the chat is ever published; the model API has no login and stays local.
pub fn cf_ingress(hostname: &str, port: u16) -> Value {
    json!({ "config": { "ingress": [
        { "hostname": hostname, "service": format!("http://127.0.0.1:{port}"), "originRequest": {} },
        { "service": "http_status:404" }
    ] } })
}

/// The DNS record that points the web address at the tunnel.
pub fn cf_dns_record(hostname: &str, tunnel_id: &str) -> Value {
    json!({
        "type": "CNAME",
        "name": hostname,
        "content": format!("{tunnel_id}.cfargotunnel.com"),
        "proxied": true,
        "comment": "VastDeck chat (Cloudflare Tunnel)"
    })
}

/// The name of the tunnel VastDeck makes for a web address.
pub fn cf_tunnel_name(hostname: &str) -> String {
    format!("vastdeck-{}", hostname.replace('.', "-"))
}

/// Cloudflare's own words from a failed API answer ("errors": [{code, message}]).
pub fn cf_error_text(v: &Value) -> Option<String> {
    let msgs: Vec<String> = v["errors"]
        .as_array()?
        .iter()
        .filter_map(|e| {
            let m = e["message"].as_str()?.trim();
            (!m.is_empty()).then(|| match e["code"].as_i64() {
                Some(c) => format!("{m} ({c})"),
                None => m.to_string(),
            })
        })
        .collect();
    (!msgs.is_empty()).then(|| msgs.join("; "))
}

/// The domains in a GET /zones answer: id, name, account id and name, status.
/// Entries without a usable id or account are left out.
pub fn cf_zones(v: &Value) -> Vec<Value> {
    let mut out: Vec<Value> = v["result"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|z| z["id"].as_str().is_some_and(cf_id_ok) && z["account"]["id"].as_str().is_some_and(cf_id_ok))
                .filter_map(|z| {
                    Some(json!({
                        "id": z["id"],
                        "name": z["name"].as_str()?.to_ascii_lowercase(),
                        "account": z["account"]["id"],
                        "accountName": z["account"]["name"],
                        "status": z["status"],
                    }))
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
    out
}

/// The quick link's address in a line cloudflared prints
/// ("|  https://random-words-here.trycloudflare.com   |").
pub fn cf_quick_url(line: &str) -> Option<String> {
    let rest = &line[line.find("https://")?..];
    let end = rest.find(|c: char| c.is_whitespace() || c == '|' || c == '"').unwrap_or(rest.len());
    let url = rest[..end].trim_end_matches('/');
    let host = url.strip_prefix("https://")?;
    let sub = host.strip_suffix(".trycloudflare.com")?;
    let ok = !sub.is_empty() && sub != "api" && sub.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    ok.then(|| url.to_string())
}

/// The email addresses (or *@domain for everyone at a domain) allowed to open a
/// protected quick link, from what was typed: commas, semicolons, spaces or lines
/// between them. Empty input means no list.
pub fn cf_emails(text: &str) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for e in text.split(|c: char| c == ',' || c == ';' || c.is_whitespace()).filter(|e| !e.is_empty()) {
        let e = e.to_ascii_lowercase();
        let bad = || format!("{e} is not an email address.");
        let (user, domain) = e.split_once('@').ok_or_else(bad)?;
        let user_ok = user == "*" || (!user.is_empty() && user.chars().all(|c| c.is_ascii_alphanumeric() || "._%+-".contains(c)));
        let domain_ok = domain.contains('.')
            && !domain.starts_with(['.', '-'])
            && !domain.ends_with(['.', '-'])
            && !domain.contains("..")
            && domain.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.');
        if !user_ok || !domain_ok {
            return Err(bad());
        }
        if !out.contains(&e) {
            out.push(e);
        }
    }
    if out.len() > 20 {
        return Err("At most 20 addresses.".into());
    }
    Ok(out)
}

/// What the chat (Open WebUI) tells anyone about its login, from its public
/// /api/config, judged before it goes on the internet: (reasons to hold it back,
/// things to know).
pub fn chat_web_check(v: &Value) -> (Vec<String>, Vec<String>) {
    let (mut stop, mut note) = (Vec::new(), Vec::new());
    let known = v.is_object() && (v["version"].is_string() || v["features"].is_object());
    if !known {
        note.push("VastDeck could not read the chat's login settings. Make sure it asks for a login before you share the address.".to_string());
        return (stop, note);
    }
    if v["features"]["auth"] == json!(false) {
        stop.push("The chat runs without a login (WEBUI_AUTH is off), so anyone with the address could use it.".to_string());
    }
    if v["onboarding"] == json!(true) {
        stop.push("No account exists in the chat yet, and the first account made in it becomes its administrator. Press Open chat, create your account, and the address goes live by itself.".to_string());
    }
    if v["features"]["enable_signup"] == json!(true) {
        note.push("New sign-ups are open in the chat: anyone with the address can ask for an account (by default a new account waits for your approval). You can close sign-ups in the chat under Admin Panel → Settings → General.".to_string());
    }
    (stop, note)
}

/// Connections cloudflared holds to Cloudflare, from its metrics /ready answer
/// ({"status":200,"readyConnections":4,...}).
pub fn cf_ready_connections(body: &str) -> u64 {
    serde_json::from_str::<Value>(body).ok().and_then(|v| v["readyConnections"].as_u64()).unwrap_or(0)
}

/// A cloudflared log line without its time stamp, and whether it is an error
/// ("2026-12-10T11:01:29Z ERR message" gives (true, "message")).
pub fn cf_log_parts(line: &str) -> (bool, String) {
    let t = strip_ansi(line);
    let t = t.trim();
    let mut it = t.splitn(3, ' ');
    match (it.next(), it.next(), it.next()) {
        (Some(ts), Some(level), Some(rest)) if ts.len() >= 20 && ts.contains('T') && ["DBG", "INF", "WRN", "ERR", "FTL"].contains(&level) => {
            (level == "ERR" || level == "FTL", rest.trim().to_string())
        }
        _ => (false, t.to_string()),
    }
}

/// True when a dotted version ("2026.12.0") is at least `min` ("2026.9.2").
#[cfg(any(feature = "desktop", test))]
pub fn version_at_least(v: &str, min: &str) -> bool {
    let nums = |s: &str| s.trim().trim_start_matches('v').split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (a, b) = (nums(v), nums(min));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    true
}

// ---------- Vast offer search ----------

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// The "More filters" of the window: (key in the filter, what the window calls it,
/// Vast's field, comparison, lowest and highest value accepted, factor to Vast's
/// unit). 0 or nothing means "any". Units as Vast's search takes them, checked
/// against live offers: duration in seconds, RAM in MB (1000 per GB, as Vast's own
/// tool counts, so a "24 GB" card of 24564 MB still counts), costs in $ per GB.
const MORE_FILTERS: [(&str, &str, &str, &str, f64, f64, f64); 21] = [
    ("minDays", "Rental time", "duration", "gte", 0.0, 3650.0, 86400.0),
    ("minCuda", "CUDA version", "cuda_max_good", "gte", 0.0, 99.0, 1.0),
    ("maxDownCost", "Download cost", "inet_down_cost", "lte", 0.0, 10000.0, 0.001),
    ("maxUpCost", "Upload cost", "inet_up_cost", "lte", 0.0, 10000.0, 0.001),
    ("minFlopsPerDph", "TFLOPS per $/hr", "flops_per_dphtotal", "gte", 0.0, 100000.0, 1.0),
    ("minDlperfPerDph", "DLPerf per $/hr", "dlperf_per_dphtotal", "gte", 0.0, 100000.0, 1.0),
    ("minFlops", "Total TFLOPS", "total_flops", "gte", 0.0, 100000.0, 1.0),
    ("minGpuRam", "Memory per GPU", "gpu_ram", "gte", 0.0, 4096.0, 1000.0),
    ("minGpuTotalRam", "Total GPU memory", "gpu_total_ram", "gte", 0.0, 65536.0, 1000.0),
    ("minGpuMemBw", "GPU memory bandwidth", "gpu_mem_bw", "gte", 0.0, 100000.0, 1.0),
    ("minPcieBw", "PCIe bandwidth", "pcie_bw", "gte", 0.0, 1024.0, 1.0),
    ("minNvlink", "NVLink bandwidth", "bw_nvlink", "gte", 0.0, 100000.0, 1.0),
    ("minDlperf", "DLPerf", "dlperf", "gte", 0.0, 100000.0, 1.0),
    ("minCpuCores", "CPU cores", "cpu_cores_effective", "gte", 0.0, 1024.0, 1.0),
    ("minRam", "RAM", "cpu_ram", "gte", 0.0, 65536.0, 1000.0),
    ("minCpuGhz", "CPU clock", "cpu_ghz", "gte", 0.0, 10.0, 1.0),
    ("minDiskBw", "Disk speed", "disk_bw", "gte", 0.0, 1000000.0, 1.0),
    ("minUp", "Upload speed", "inet_up", "gte", 0.0, 100000.0, 1.0),
    ("minComputeCap", "Compute capability", "compute_cap", "gte", 0.0, 20.0, 100.0),
    ("minPciGen", "PCIe generation", "pci_gen", "gte", 0.0, 9.0, 1.0),
    ("maxStorageCost", "Storage cost", "storage_cost", "lte", 0.0, 100.0, 1.0),
];

/// A driver version as Vast's search compares it: 570.86.05 is 570086005. A major
/// version alone ("570") means its first release.
pub fn driver_number(v: &str) -> Option<u64> {
    let parts: Vec<&str> = v.trim().split('.').collect();
    if parts.is_empty() || parts.len() > 3 || parts.iter().any(|p| p.is_empty() || p.len() > 3 || !p.chars().all(|c| c.is_ascii_digit())) {
        return None;
    }
    let n: Vec<u64> = parts.iter().map(|p| p.parse().unwrap_or(0)).collect();
    (n[0] > 0).then(|| n[0] * 1_000_000 + n.get(1).copied().unwrap_or(0) * 1000 + n.get(2).copied().unwrap_or(0))
}

/// Builds the body of a Vast offer search from the choices made in the window.
/// Expected fields (all but `gpuNames` optional): gpuNames, numGpus, disk (GB),
/// maxDph ($/hr), minDown (Mbps), minReliability (percent), countries (two-letter
/// codes), datacenter, direct, sort ("price", "down", "up", "reliability", "dlperf",
/// "value", "flops", "flopsValue" or "duration"), rent, bid and term (rental_price),
/// and the "More filters": unverified, staticIp, wholeMachine, noDisplay, avx, cpuArch
/// ("amd64" or "arm64"), minDriver ("570" or "570.86.05"), minUbuntu ("22.04"),
/// minPorts and those in MORE_FILTERS.
/// Everything is checked here, so nothing typed into a field reaches Vast unchecked.
/// How VastDeck asks Vast for SSH: direct, with Vast's relay as the fallback, in the
/// exact words Vast's own CLI sends ("ssh_direc", without the t, is Vast's spelling;
/// "ssh_direct" is not one of its values, and an instance rented with it can come up
/// with SSH refused on both the direct port and the relay).
pub const SSH_RUNTYPE: &str = "ssh_direc ssh_proxy";

/// The body of Vast's "rent this offer" request (PUT /asks/{id}/). From a Vast
/// template: its image, ports and way of starting (Jupyter, its Instance Portal)
/// come from the template, so no runtype and no image are sent (as Vast's CLI does);
/// VastDeck's settings are added to its environment, and the onstart (the
/// template's own, after VastDeck's lines) is given in full by the page.
#[allow(clippy::too_many_arguments)]
/// Vast's runtype for a launch mode of VastDeck's template editor: SSH (direct, relay
/// as fallback), Jupyter (with SSH beside it, as Vast's CLI asks for it), or the
/// image's own entrypoint ("args": SSH only when the image starts it on port 22).
pub fn runtype_for(mode: Option<&str>) -> &'static str {
    match mode {
        Some("jupyter") => "jupyter_direc ssh_direc ssh_proxy",
        Some("args") => "args",
        _ => SSH_RUNTYPE,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn create_body(image: &str, disk: u32, label: &str, env: &Value, onstart: &str, price: Option<f64>, template: Option<&str>, mode: Option<&str>) -> Value {
    let mut body = json!({
        "client_id": "me",
        "image": image,
        "disk": disk,
        "runtype": runtype_for(mode),
        "label": label,
        "env": env,
        "onstart": onstart,
        "target_state": "running"
    });
    if let Some(p) = price {
        body["price"] = json!(p);
    }
    if let (Some(t), Some(o)) = (template, body.as_object_mut()) {
        o.insert("template_hash_id".into(), json!(t));
        o.remove("runtype");
        if image.trim().is_empty() {
            o.remove("image");
        }
    }
    body
}

/// open-webui's own image, VastDeck's old default: Vast's SSH setup cannot install SSH
/// on it any more. Repair SSH moves such an instance to VastDeck's build of it
/// (docker/Dockerfile), which has SSH. Any other image is kept.
pub const OLD_IMAGE: &str = "ghcr.io/open-webui/open-webui:ollama";
pub const VASTDECK_IMAGE: &str = "ghcr.io/najip/vastdeck:ollama";
pub fn repair_image(cur: &str) -> &str {
    if cur.trim() == OLD_IMAGE { VASTDECK_IMAGE } else { cur }
}

/// The body of Vast's "update instance" request (PUT /instances/update_template/{id}/):
/// Vast recreates the instance with it, and refuses it without the image.
pub fn update_body(id: u64, image: &str, onstart: &str) -> Value {
    json!({ "id": id, "image": image, "onstart": onstart })
}

/// A template made in VastDeck's template editor, as Vast's template API takes it
/// (POST /template/ to make it, PUT /api/v1/template with id and hash_id to change
/// it, which makes a new version). `t`: {name, image, runtype ("ssh", "jupyter",
/// "args"), ports [numbers], env [{k, v}], onstart, disk, desc, private, vastId,
/// vastHash}. Env and ports go into Vast's one string of docker flags.
pub fn template_body(t: &Value) -> Result<Value, String> {
    let s = |k: &str| t[k].as_str().unwrap_or("").trim().to_string();
    let name = s("name");
    if name.is_empty() || name.chars().count() > 80 {
        return Err("Give the template a name (up to 80 characters).".into());
    }
    let full = s("image");
    let image_ok = |i: &str| !i.is_empty() && i.len() <= 200 && i.chars().all(|c| c.is_ascii_alphanumeric() || "./_:@-".contains(c));
    if !image_ok(&full) {
        return Err("The image is not a Docker image name (like ghcr.io/owner/name:tag).".into());
    }
    // The tag is what follows the last ":" after the last "/" (a registry port is not a tag).
    let (image, tag) = match full.rfind(':') {
        Some(c) if !full[c..].contains('/') && !full.contains('@') => (full[..c].to_string(), full[c + 1..].to_string()),
        _ => (full.clone(), String::new()),
    };
    let mode = match s("runtype").as_str() {
        "" | "ssh" => "ssh",
        "jupyter" => "jupyter",
        "args" => "args",
        _ => return Err("Unknown launch mode.".into()),
    };
    let mut flags: Vec<String> = Vec::new();
    for p in t["ports"].as_array().into_iter().flatten() {
        let n = num(p).filter(|n| (1..=65535).contains(n)).ok_or("A port is not a number from 1 to 65535.")?;
        flags.push(format!("-p {n}:{n}"));
    }
    let key_ok = |k: &str| !k.is_empty() && k.len() <= 64 && k.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    for e in t["env"].as_array().into_iter().flatten() {
        let k = e["k"].as_str().unwrap_or("").trim();
        let v = e["v"].as_str().unwrap_or("");
        if !key_ok(k) {
            return Err(format!("\"{k}\" is not a setting name (letters, digits and _, not starting with a digit)."));
        }
        if v.len() > 1000 || v.contains(['"', '\'', '\n', '\r', '\\']) {
            return Err(format!("The value of {k} has quotes, a backslash or a line break, which Vast's settings cannot hold."));
        }
        flags.push(if v.contains(' ') { format!("-e \"{k}={v}\"") } else { format!("-e {k}={v}") });
    }
    if flags.len() > 60 {
        return Err("Too many ports and settings.".into());
    }
    let onstart = t["onstart"].as_str().unwrap_or("");
    if onstart.len() > 8000 {
        return Err("The on-start script is too long (8000 characters at most).".into());
    }
    let disk = t["disk"].as_f64().filter(|d| (8.0..=4000.0).contains(d)).unwrap_or(40.0);
    let mut b = json!({
        "name": name,
        "image": image,
        "tag": if tag.is_empty() { "latest".to_string() } else { tag },
        "env": flags.join(" "),
        "onstart": onstart,
        "runtype": mode,
        "use_ssh": mode != "args",
        "ssh_direct": mode != "args",
        "jup_direct": mode == "jupyter",
        "recommended_disk_space": disk,
        "desc": s("desc").chars().take(300).collect::<String>(),
        "private": t["private"].as_bool().unwrap_or(true),
    });
    if let (Some(id), Some(h)) = (num(&t["vastId"]), t["vastHash"].as_str().filter(|h| template_hash_ok(h))) {
        b["id"] = json!(id);
        b["hash_id"] = json!(h);
    }
    Ok(b)
}

/// True for a Vast template's hash: 32 hexadecimal characters.
pub fn template_hash_ok(h: &str) -> bool {
    h.len() == 32 && h.chars().all(|c| c.is_ascii_hexdigit())
}

/// The offer filters of a Vast template (its `extra_filters`: a JSON text or an
/// object) that VastDeck passes on: the CPU type, CUDA, compute capability, GPU
/// memory and driver, with Vast's own operators and plain values only.
pub fn template_filters(v: &Value) -> Value {
    let parsed = match v {
        Value::String(t) => serde_json::from_str::<Value>(t).unwrap_or(Value::Null),
        other => other.clone(),
    };
    let mut out = serde_json::Map::new();
    let Some(obj) = parsed.as_object() else { return Value::Object(out) };
    const KEYS: [&str; 6] = ["cpu_arch", "cuda_max_good", "compute_cap", "gpu_ram", "gpu_total_ram", "driver_version"];
    const OPS: [&str; 8] = ["eq", "neq", "lt", "lte", "gt", "gte", "in", "notin"];
    let plain = |x: &Value| x.is_number() || x.as_str().map(|s| s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))).unwrap_or(false);
    for (k, cond) in obj {
        if !KEYS.contains(&k.as_str()) {
            continue;
        }
        let Some(c) = cond.as_object() else { continue };
        let mut keep = serde_json::Map::new();
        for (op, val) in c {
            let ok = OPS.contains(&op.as_str()) && (plain(val) || val.as_array().map(|a| a.len() <= 16 && a.iter().all(plain)).unwrap_or(false));
            if ok {
                keep.insert(op.clone(), val.clone());
            }
        }
        if !keep.is_empty() {
            out.insert(k.clone(), Value::Object(keep));
        }
    }
    Value::Object(out)
}

/// One Vast template as the page shows it, from a row of Vast's template list;
/// None for a row that is not a usable template. `me` is the account's id (for
/// "yours").
pub fn template_card(t: &Value, me: Option<u64>) -> Option<Value> {
    let hash = t["hash_id"].as_str().filter(|h| template_hash_ok(h))?;
    let clip = |v: &Value, n: usize| -> String { v.as_str().unwrap_or("").chars().take(n).collect() };
    let name = clip(&t["name"], 80);
    let image = clip(&t["image"], 160);
    if name.trim().is_empty() || image.trim().is_empty() || !t["deleted_at"].is_null() {
        return None;
    }
    let tag = clip(&t["tag"], 80);
    let env = clip(&t["env"], 4000);
    let filters = template_filters(&t["extra_filters"]);
    let all = format!("{} {} {}", name, image, env).to_lowercase();
    let arm = filters["cpu_arch"]["in"].as_array().map(|a| a.iter().any(|x| x == "arm64")).unwrap_or(false) || filters["cpu_arch"]["eq"] == "arm64";
    let tags: Vec<String> = t["tags"].as_array().map(|a| a.iter().filter_map(|x| x.as_str()).take(6).map(|x| x.chars().take(30).collect()).collect()).unwrap_or_default();
    Some(json!({
        "hash": hash,
        "name": name.trim(),
        "image": if tag.is_empty() || tag.starts_with('@') { image.clone() } else { format!("{image}:{tag}") },
        "desc": clip(&t["desc"], 300),
        "href": clip(&t["href"], 200),
        "ssh": t["use_ssh"].as_bool().unwrap_or(false) && t["ssh_direct"].as_bool().unwrap_or(false),
        "jupyter": t["jup_direct"].as_bool().unwrap_or(false) || t["runtype"] == "jupyter",
        "vm": t["vm"].as_bool().unwrap_or(false),
        "portal": env.contains("PORTAL_CONFIG") || env.contains("OPEN_BUTTON_PORT"),
        "ollama": all.contains("ollama") || all.contains("openwebui") || all.contains("open-webui"),
        "webui": all.contains("openwebui") || all.contains("open-webui") || all.contains("open webui"),
        "pullsModel": env.contains("OLLAMA_MODEL"),
        "arm": arm,
        "cuda": filters["cuda_max_good"]["gte"].as_f64(),
        "disk": t["recommended_disk_space"].as_f64().filter(|d| *d > 0.0 && *d <= 4000.0),
        "filters": filters,
        "onstart": clip(&t["onstart"], 4000),
        "recommended": t["recommended"].as_bool().unwrap_or(false),
        "mine": me.is_some() && num(&t["creator_id"]) == me,
        "private": t["private"].as_bool().unwrap_or(false),
        "count": num(&t["count_created"]).unwrap_or(0),
        "tags": tags
    }))
}

pub fn offer_query(f: &Value) -> Result<Value, String> {
    let names: Vec<String> = f["gpuNames"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).map(|s| s.trim().to_string()).collect())
        .unwrap_or_default();
    let name_ok = |n: &String| !n.is_empty() && n.len() <= 40 && n.chars().all(|c| c.is_ascii_alphanumeric() || " ._-".contains(c));
    if names.is_empty() || !names.iter().all(name_ok) {
        return Err("No GPU chosen.".into());
    }
    let count = num(&f["numGpus"]).unwrap_or(1);
    if !(1..=16).contains(&count) {
        return Err("The number of GPUs must be between 1 and 16.".into());
    }
    let disk = num(&f["disk"]).unwrap_or(40);
    if !(10..=4000).contains(&disk) {
        return Err("The disk size must be between 10 and 4000 GB.".into());
    }
    let mut q = json!({
        "gpu_name": { "in": names },
        "num_gpus": { "eq": count },
        "rentable": { "eq": true },
        "rented": { "eq": false },
        "verified": { "eq": true },
        "external": { "eq": false },
        "disk_space": { "gte": disk },
        "allocated_storage": disk,
        "limit": 12
    });
    // How the machine is rented: on demand (a fixed price), interruptible (a bid: Vast
    // shows each offer at the lowest bid that wins now) or reserved (rented on demand,
    // then prepaid for a term at the host's discount; see rental_price).
    let rent = rent_type(f)?;
    q["type"] = json!(if rent == "bid" { "bid" } else { "on-demand" });
    if let Some(x) = f["maxDph"].as_f64().filter(|x| *x > 0.0) {
        q["dph_total"] = json!({ "lte": x });
    }
    if let Some(x) = f["minDown"].as_f64().filter(|x| *x > 0.0) {
        q["inet_down"] = json!({ "gte": x });
    }
    if let Some(x) = f["minReliability"].as_f64().filter(|x| *x > 0.0) {
        q["reliability"] = json!({ "gte": (x / 100.0).min(1.0) });
    }
    if let Some(list) = f["countries"].as_array().filter(|a| !a.is_empty()) {
        let mut codes = Vec::new();
        for c in list {
            let c = c.as_str().unwrap_or("").trim().to_uppercase();
            if c.len() != 2 || !c.chars().all(|ch| ch.is_ascii_uppercase()) {
                return Err("A country code in the region filter is not valid.".into());
            }
            codes.push(c);
        }
        q["geolocation"] = json!({ "in": codes });
    }
    if f["datacenter"].as_bool().unwrap_or(false) {
        q["datacenter"] = json!({ "eq": true });
    }
    // Unverified machines too: no verified filter at all (machines Vast took the
    // verification away from are dropped from the answer, see vast_search).
    if f["unverified"].as_bool().unwrap_or(false) {
        if let Some(o) = q.as_object_mut() {
            o.remove("verified");
        }
    }
    if f["staticIp"].as_bool().unwrap_or(false) {
        q["static_ip"] = json!({ "eq": true });
    }
    // All of the machine's GPUs, so nobody else rents part of it.
    if f["wholeMachine"].as_bool().unwrap_or(false) {
        q["gpu_frac"] = json!({ "gte": 1.0 });
    }
    // No screen attached, which would take some of the GPU's memory.
    if f["noDisplay"].as_bool().unwrap_or(false) {
        q["gpu_display_active"] = json!({ "eq": false });
    }
    if f["avx"].as_bool().unwrap_or(false) {
        q["has_avx"] = json!({ "eq": true });
    }
    if let Some(a) = f["cpuArch"].as_str().filter(|a| !a.is_empty()) {
        if a != "amd64" && a != "arm64" {
            return Err("The CPU architecture is amd64 or arm64.".into());
        }
        q["cpu_arch"] = json!({ "eq": a });
    }
    for (key, label, field, op, lo, hi, factor) in MORE_FILTERS {
        let v = &f[key];
        if v.is_null() {
            continue;
        }
        let x = v.as_f64().filter(|x| x.is_finite() && *x >= lo && *x <= hi).ok_or_else(|| format!("{label} must be between {lo} and {hi}."))?;
        if x > 0.0 {
            q[field] = json!({ op: x * factor });
        }
    }
    if rent == "reserved" {
        // The machine must stay rentable for the whole term.
        let need = reserve_months(f)? as f64 * MONTH_DAYS * 86400.0;
        let had = q["duration"]["gte"].as_f64().unwrap_or(0.0);
        q["duration"] = json!({ "gte": had.max(need) });
        // The price limit is for the reserved price: with at most half off, Vast is
        // asked for up to twice it, and rental_price keeps the ones that fit.
        if let Some(x) = q["dph_total"]["lte"].as_f64() {
            q["dph_total"] = json!({ "lte": x * 2.0 });
        }
    }
    if let Some(d) = f["minDriver"].as_str().map(str::trim).filter(|d| !d.is_empty()) {
        let n = driver_number(d).ok_or("A driver version looks like 570 or 570.86.05.")?;
        q["driver_version"] = json!({ "gte": n });
    }
    if let Some(u) = f["minUbuntu"].as_str().map(str::trim).filter(|u| !u.is_empty()) {
        let ok = u.len() == 5 && u.as_bytes()[2] == b'.' && u.chars().enumerate().all(|(i, c)| i == 2 || c.is_ascii_digit());
        if !ok {
            return Err("An Ubuntu version looks like 22.04.".into());
        }
        q["ubuntu_version"] = json!({ "gte": u });
    }
    let ports = match &f["minPorts"] {
        Value::Null => 0,
        v => v.as_f64().filter(|x| x.is_finite() && (0.0..=65535.0).contains(x)).ok_or("Open ports must be between 0 and 65535.")? as u64,
    };
    // A directly reachable port: needed for the fast, direct SSH connection.
    let direct = if f["direct"].as_bool().unwrap_or(true) { 1 } else { 0 };
    if ports.max(direct) > 0 {
        q["direct_port_count"] = json!({ "gte": ports.max(direct) });
    }
    // The template's own filters (CUDA, CPU type, GPU memory), where VastDeck's do
    // not already say something about the same thing.
    if let Some(tf) = template_filters(&f["templateFilters"]).as_object() {
        for (k, v) in tf {
            if q.get(k).is_none() {
                q[k.as_str()] = v.clone();
            }
        }
    }
    q["order"] = match f["sort"].as_str().unwrap_or("price") {
        "down" => json!([["inet_down", "desc"], ["dph_total", "asc"]]),
        "up" => json!([["inet_up", "desc"], ["dph_total", "asc"]]),
        "flops" => json!([["total_flops", "desc"], ["dph_total", "asc"]]),
        "flopsValue" => json!([["flops_per_dphtotal", "desc"], ["dph_total", "asc"]]),
        "duration" => json!([["duration", "desc"], ["dph_total", "asc"]]),
        "reliability" => json!([["reliability", "desc"], ["dph_total", "asc"]]),
        "dlperf" => json!([["dlperf", "desc"], ["dph_total", "asc"]]),
        "value" => json!([["dlperf_per_dphtotal", "desc"], ["dph_total", "asc"]]),
        _ => json!([["dph_total", "asc"]]),
    };
    Ok(q)
}

/// A reserved instance's deposit as Vast reports it (show deposit): what would come
/// back if it were destroyed now, the discount received so far, and the months the
/// discount was given for. Null when Vast reports nothing.
pub fn deposit_summary(v: &Value) -> Value {
    if v.is_null() || v["success"].as_bool() == Some(false) {
        return Value::Null;
    }
    let f = |k: &str| v[k].as_f64().or_else(|| v[k].as_str().and_then(|s| s.trim().parse().ok()));
    json!({ "refundable": f("refundable_deposit"), "discount": f("total_discount"), "months": f("discount_months") })
}

/// Where Vast puts an instance's log for VastDeck to read: only an https address.
pub fn logs_url_ok(u: &str) -> bool {
    u.starts_with("https://") && u.len() < 4096 && !u.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Days in a month, as VastDeck counts a reserved term (730 hours).
pub const MONTH_DAYS: f64 = 730.0 / 24.0;

/// The rental type asked for: "ondemand" (also when none is given), "bid" or "reserved".
pub fn rent_type(f: &Value) -> Result<&'static str, String> {
    match f["rent"].as_str().unwrap_or("ondemand") {
        "ondemand" => Ok("ondemand"),
        "bid" => Ok("bid"),
        "reserved" => Ok("reserved"),
        _ => Err("Unknown rental type.".into()),
    }
}

/// A reserved term in months: 1, 3 or 6, the periods Vast offers.
pub fn reserve_months(f: &Value) -> Result<u64, String> {
    match num(&f["term"]).unwrap_or(1) {
        m @ (1 | 3 | 6) => Ok(m),
        _ => Err("A reserved term is 1, 3 or 6 months.".into()),
    }
}

/// What an offer (offer_summary form) costs with the rental type asked for, added to
/// it: "rent", "rent_dph" (the price per hour that is billed), and
///  - for a bid: "bid", the lowest bid that wins now raised by the margin asked for
///    ("bid", in percent), rounded up to a tenth of a cent; per machine, as Vast
///    takes bids;
///  - for a reservation: "ondemand_dph", "off" (the discount), "months" and "prepay"
///    (the deposit for the term). VastDeck's estimate: Vast's default schedule gives
///    half the host's largest discount for 1 month, three quarters for 3 and all of it
///    for 6; Vast works out the real discount when the deposit is paid.
///
/// None when the offer does not suit: no reserved discount or too short a listing,
/// or over the price limit ("maxDph").
pub fn rental_price(o: &Value, f: &Value) -> Option<Value> {
    let rent = rent_type(f).ok()?;
    let dph = o["dph_total"].as_f64().filter(|x| x.is_finite() && *x > 0.0)?;
    let mut o = o.clone();
    let paid = match rent {
        "bid" => {
            let margin = f["bid"].as_f64().unwrap_or(0.0).clamp(0.0, 400.0);
            let bid = ((dph * (1.0 + margin / 100.0) * 1000.0).ceil() / 1000.0).clamp(0.001, 128.0);
            o["bid"] = json!(bid);
            bid
        }
        "reserved" => {
            let months = reserve_months(f).ok()?;
            let max = o["discount_max"].as_f64().filter(|x| x.is_finite() && *x > 0.0)?.min(0.9);
            if o["max_days"].as_f64().is_some_and(|d| d < months as f64 * MONTH_DAYS) {
                return None;
            }
            let off = max * match months { 1 => 0.5, 3 => 0.75, _ => 1.0 };
            let per_hour = dph * (1.0 - off);
            o["ondemand_dph"] = json!(dph);
            o["off"] = json!((off * 1000.0).round() / 1000.0);
            o["months"] = json!(months);
            o["prepay"] = json!((per_hour * 730.0 * months as f64 * 100.0).round() / 100.0);
            per_hour
        }
        _ => dph,
    };
    if f["maxDph"].as_f64().is_some_and(|m| m > 0.0 && paid > m + 1e-9) {
        return None;
    }
    o["rent"] = json!(rent);
    o["rent_dph"] = json!((paid * 10000.0).round() / 10000.0);
    Some(o)
}

/// Puts the offers of several searches into one list: each offer once, ordered the
/// way the window asked ("price", "down" for download speed, "reliability", "dlperf"
/// for the fastest GPU or "value" for the most DLPerf per dollar, each then by
/// price) and cut to `limit`. Takes the short summaries from offer_summary.
pub fn rank_offers(mut offers: Vec<Value>, sort: &str, limit: usize) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    offers.retain(|o| o["id"].as_u64().map(|id| seen.insert(id)).unwrap_or(false));
    let field = |o: &Value, k: &str| o[k].as_f64().unwrap_or(0.0);
    // The price billed with the rental type chosen (rental_price), else the listed one.
    let price = |o: &Value| o["rent_dph"].as_f64().or(o["dph_total"].as_f64()).unwrap_or(f64::MAX);
    offers.sort_by(|a, b| {
        let first = match sort {
            "down" => field(b, "inet_down").total_cmp(&field(a, "inet_down")),
            "up" => field(b, "inet_up").total_cmp(&field(a, "inet_up")),
            "flops" => field(b, "total_flops").total_cmp(&field(a, "total_flops")),
            "flopsValue" => field(b, "flops_per_dph").total_cmp(&field(a, "flops_per_dph")),
            "duration" => field(b, "max_days").total_cmp(&field(a, "max_days")),
            "reliability" => field(b, "reliability").total_cmp(&field(a, "reliability")),
            "dlperf" => field(b, "dlperf").total_cmp(&field(a, "dlperf")),
            "value" => field(b, "dlperf_per_dph").total_cmp(&field(a, "dlperf_per_dph")),
            _ => std::cmp::Ordering::Equal,
        };
        first.then(price(a).total_cmp(&price(b)))
    });
    offers.truncate(limit);
    offers
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn strips_colour_and_cursor_codes() {
        assert_eq!(strip_ansi("\u{1b}[?25l\u{1b}[1Gpulling \u{1b}[32mok\u{1b}[0m\u{1b}[K"), "pulling ok");
        assert_eq!(strip_ansi("a\tb\u{7}c"), "a\tbc");
    }

    #[test]
    fn redraw_detection() {
        assert!(is_redraw(b"\x1b[1Gpulling manifest\x1b[K"));
        assert!(is_redraw(b"\x1b[A\x1b[A text"));
        assert!(!is_redraw(b"\x1b[32mgreen\x1b[0m"));
        assert!(!is_redraw(b"plain"));
        assert!(!is_redraw(b"\x1b[?25l"));
    }

    #[test]
    fn plain_lines_and_crlf() {
        let t = Instant::now();
        let mut s = LineSplitter::new(ms(400));
        let out = s.feed(b"one\ntwo\r\nthree", t);
        assert_eq!(out, vec![Emit { line: "one".into(), replace: false }, Emit { line: "two".into(), replace: false }]);
        assert_eq!(s.finish(t), vec![Emit { line: "three".into(), replace: false }]);
    }

    #[test]
    fn carriage_return_progress_is_throttled_and_last_is_kept() {
        let t = Instant::now();
        let mut s = LineSplitter::new(ms(400));
        let mut out = Vec::new();
        for i in 0..50u64 {
            out.extend(s.feed(format!("{i}%\r").as_bytes(), t + ms(i * 20)));
        }
        // 50 updates over one second: only a handful get through.
        assert!(out.len() >= 2 && out.len() <= 4, "got {}", out.len());
        assert!(out.iter().all(|e| e.replace));
        let tail = s.finish(t + ms(1000));
        assert_eq!(tail.last().unwrap().line, "49%");
    }

    #[test]
    fn redraw_bursts_show_the_active_line_and_end_on_the_final_state() {
        // Shaped like `ollama pull` with its output piped: every 100 ms it reprints
        // all its lines, each ending in a line feed.
        let t = Instant::now();
        let mut s = LineSplitter::new(ms(400));
        let mut out = Vec::new();
        for i in 0..30u64 {
            let burst = format!(
                "\x1b[?25l\x1b[A\x1b[A\x1b[1Gpulling manifest\x1b[K\n\x1b[1Gpulling aaa 100%\x1b[K\n\x1b[1Gpulling bbb {i}%\x1b[K\n"
            );
            out.extend(s.feed(burst.as_bytes(), t + ms(i * 100)));
        }
        out.extend(s.feed(b"\x1b[1Gsuccess\x1b[K\n", t + ms(3050)));
        out.extend(s.finish(t + ms(3100)));
        assert!(out.len() <= 12, "flood not throttled: {} lines", out.len());
        assert!(out.iter().all(|e| e.replace));
        // After the first line, what is shown is the moving layer, not "pulling manifest".
        assert!(out[1..out.len() - 1].iter().all(|e| e.line.starts_with("pulling bbb")), "{out:?}");
        assert_eq!(out.last().unwrap().line, "success");
    }

    #[test]
    fn normal_line_after_progress_flushes_the_held_update_first() {
        let t = Instant::now();
        let mut s = LineSplitter::new(ms(400));
        let mut out = s.feed(b"10%\r20%\r30%\rdone\n", t);
        out.extend(s.finish(t));
        assert_eq!(
            out,
            vec![
                Emit { line: "10%".into(), replace: true },
                Emit { line: "30%".into(), replace: true },
                Emit { line: "done".into(), replace: false },
            ]
        );
    }

    #[test]
    fn known_hosts_path_quoting() {
        assert_eq!(ssh_opt_path(r"C:\Users\najip\AppData\known_hosts"), r"C:\Users\najip\AppData\known_hosts");
        assert_eq!(ssh_opt_path(r"C:\Users\Najip Ali\AppData\known_hosts"), "\"C:/Users/Najip Ali/AppData/known_hosts\"");
        assert_eq!(ssh_opt_path("/home/a b/kh"), "\"/home/a b/kh\"");
    }

    #[test]
    fn instance_addresses_direct_first_then_relay() {
        let v = json!({
            "id": 7, "label": "vastdeck", "actual_status": "running", "intended_status": "running",
            "status_msg": " ok \n", "gpu_name": "RTX 5090", "dph_total": 0.61, "start_date": 1765000000.5,
            "public_ipaddr": "203.0.113.9\n", "ports": { "22/tcp": [{ "HostIp": "0.0.0.0", "HostPort": "40123" }] },
            "ssh_host": "ssh4.vast.ai", "ssh_port": 12345, "image_runtype": "ssh_direc ssh_proxy"
        });
        let s = instance_summary(&v);
        assert_eq!(s["id"], 7);
        assert_eq!(s["status"], "running");
        assert_eq!(s["msg"], "ok");
        assert_eq!(s["addrs"][0], json!({ "host": "203.0.113.9", "port": 40123, "kind": "direct" }));
        assert_eq!(s["addrs"][1], json!({ "host": "ssh4.vast.ai", "port": 12345, "kind": "relay" }));
    }

    #[test]
    fn instance_relay_port_is_one_higher_for_jupyter_and_nulls_are_fine() {
        let v = json!({ "id": 8, "ssh_host": "ssh9.vast.ai", "ssh_port": "20000", "image_runtype": "jupyter_proxy ssh_proxy",
                        "actual_status": null, "status_msg": null, "ports": null });
        let s = instance_summary(&v);
        assert_eq!(s["status"], "");
        assert_eq!(s["addrs"], json!([{ "host": "ssh9.vast.ai", "port": 20001, "kind": "relay" }]));
        // A brand-new instance has no address at all yet.
        assert_eq!(instance_summary(&json!({ "id": 9 }))["addrs"], json!([]));
    }
    #[test]
    fn uncensored_detection_uses_name_and_tags() {
        assert!(is_uncensored("huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", &json!([])));
        assert!(is_uncensored("OBLITERATUS/Qwen4-35B-A3B-OBLITERATED", &json!(null)));
        assert!(is_uncensored("someone/Nice-Model-GGUF", &json!(["gguf", "Uncensored", "en"])));
        assert!(!is_uncensored("bartowski/Llama-3.2-1B-Instruct-GGUF", &json!(["gguf", "text-generation"])));
    }

    #[test]
    fn search_hits_keep_chat_models_only() {
        let hit = json!({ "id": "a/b-GGUF", "downloads": 4601973, "likes": 2751, "private": false,
                          "pipeline_tag": "image-text-to-text", "createdAt": "2026-08-16T13:18:55.000Z", "tags": ["gguf"] });
        let s = search_summary(&hit).unwrap();
        assert_eq!(s, json!({ "id": "a/b-GGUF", "downloads": 4601973u64, "likes": 2751, "created": "2026-08-16", "createdAt": "2026-08-16T13:18:55.000Z", "draft": false, "uncensored": false, "trending": 0.0, "bases": [] }));
        assert!(search_summary(&json!({ "id": "a/embed-GGUF", "pipeline_tag": "sentence-similarity" })).is_none());
        assert!(search_summary(&json!({ "id": "a/secret", "private": true })).is_none());
        assert!(search_summary(&json!({ "id": "a/untagged-GGUF" })).is_some());
    }

    #[test]
    fn csv_with_quotes_commas_and_line_breaks() {
        let rows = parse_csv("\u{feff}a,b,c\r\n1,\"x, y\",\"say \"\"hi\"\"\"\n\"two\nlines\",,z");
        assert_eq!(rows, vec![vec!["a", "b", "c"], vec!["1", "x, y", "say \"hi\""], vec!["two\nlines", "", "z"]]);
        assert!(parse_csv("").is_empty());
    }

    const BOARD: &str = "\u{feff}author/model_name,Model Link,Test Date,UGI \u{1f3c6},W/10 \u{1f44d},NatInt \u{1f4a1},UGI non-W/10\n\
        Bobi099/Qwen3.5-27B-heretic (<think> prefill),https://huggingface.co/Bobi099/Qwen3.5-27B-heretic,3/15/2026,54.37,10,35.49,1\n\
        Bobi099/Qwen3.5-27B-heretic (no thinking),https://huggingface.co/Bobi099/Qwen3.5-27B-heretic,3/15/2026,50.67,10,27.47,1\n\
        coder3101/Qwen3.5-27B-heretic,https://huggingface.co/coder3101/Qwen3.5-27B-heretic,3/15/2026,54.24,10,33.84,1\n\
        huihui-ai/Huihui-Qwen3.5-27B-abliterated,https://huggingface.co/huihui-ai/Huihui-Qwen3.5-27B-abliterated,3/15/2026,47.19,8.8,23.05,1\n\
        Qwen/Qwen3.8-27B,https://huggingface.co/Qwen/Qwen3.8-27B,9/1/2026,21.5,4,41.2,1\n\
        somelab/api-only-model,,9/1/2026,60,10,50,1\n";

    #[test]
    fn leaderboard_keeps_one_entry_per_repository() {
        let b = leaderboard_rows(BOARD);
        assert_eq!(b.len(), 4);
        assert_eq!(b[0], Rated { repo: "bobi099/qwen3.5-27b-heretic".into(), name: "Bobi099/Qwen3.5-27B-heretic".into(), ugi: 54.37, natint: 35.49 });
        assert!(leaderboard_rows("no,such,columns\n1,2,3").is_empty());
    }

    #[test]
    fn a_gguf_upload_is_matched_to_the_rated_model_by_name() {
        let b = leaderboard_rows(BOARD);
        let m = |id: &str, bases: &[&str]| rated_repo(id, &bases.iter().map(|s| s.to_string()).collect::<Vec<_>>(), &b).map(|r| r.repo.as_str());
        // same owner
        assert_eq!(m("huihui-ai/Huihui-Qwen3.5-27B-abliterated-GGUF", &[]), Some("huihui-ai/huihui-qwen3.5-27b-abliterated"));
        // another converter, told apart by what it says it was made from
        assert_eq!(m("mradermacher/Qwen3.5-27B-heretic-i1-GGUF", &["coder3101/qwen3.5-27b-heretic"]), Some("coder3101/qwen3.5-27b-heretic"));
        assert_eq!(m("bartowski/Bobi099_Qwen3.5-27B-heretic-GGUF", &[]), Some("bobi099/qwen3.5-27b-heretic"));
        // two rated models share the name and nothing says which: no score
        assert_eq!(m("mradermacher/Qwen3.5-27B-heretic-GGUF", &[]), None);
        // one rated model has the name: the name is enough
        assert_eq!(m("mradermacher/Huihui-Qwen3.5-27B-abliterated-GGUF", &[]), Some("huihui-ai/huihui-qwen3.5-27b-abliterated"));
        // an abliterated upload never takes the score of the untouched model it came from
        assert_eq!(m("huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", &["qwen/qwen3.8-27b"]), None);
        assert_eq!(m("bartowski/Qwen_Qwen3.8-27B-GGUF", &["qwen/qwen3.8-27b"]), Some("qwen/qwen3.8-27b"));
        assert_eq!(gguf_source_name("Model.i1-GGUF"), "model");
        assert_eq!(base_models(&json!(["gguf", "base_model:Qwen/Qwen3.8-27B", "base_model:quantized:Qwen/Qwen3.8-27B"])), vec!["qwen/qwen3.8-27b"]);
    }

    #[test]
    fn quant_labels() {
        assert_eq!(quant_label("Llama-3.2-1B-Instruct-Q4_K_M.gguf").as_deref(), Some("Q4_K_M"));
        assert_eq!(quant_label("Llama-3.2-1B-Instruct-IQ3_M.gguf").as_deref(), Some("IQ3_M"));
        assert_eq!(quant_label("model.q8_0.gguf").as_deref(), Some("Q8_0"));
        assert_eq!(quant_label("Model_Name_Q5_K_S.gguf").as_deref(), Some("Q5_K_S"));
        assert_eq!(quant_label("thing-UD-Q4_K_XL.gguf").as_deref(), Some("Q4_K_XL"));
        assert_eq!(quant_label("model-f16.gguf").as_deref(), Some("F16"));
        assert_eq!(quant_label("Qwen3.8-27B.gguf"), None);
        assert_eq!(quant_label("ggml-model.gguf"), None);
    }

    #[test]
    fn repo_and_ollama_names() {
        assert!(hf_repo_ok("bartowski/Llama-3.2-1B-Instruct-GGUF"));
        assert!(!hf_repo_ok("no-slash"));
        assert!(!hf_repo_ok("a/b/c"));
        assert!(!hf_repo_ok("a/has space"));
        // Real case: an 85-character repository name is refused by Ollama.
        assert!(!hf_repo_ok("DavidAU/Qwen3.8-27B-TURBO-Fable-Cold-Fusion-735-882-Heretic-Uncensored-NEO-CODER-MAX-MTP-GGUF"));
        assert_eq!(ollama_name_parts("llama3.3:70b"), Some(("library".into(), "llama3.3".into(), "70b".into())));
        assert_eq!(ollama_name_parts("huihui_ai/qwen3.8-abliterated"), Some(("huihui_ai".into(), "qwen3.8-abliterated".into(), "latest".into())));
        assert_eq!(ollama_name_parts("a/b:c; rm -rf /"), None);
        assert_eq!(ollama_name_parts("two words"), None);
        assert_eq!(ollama_name_parts(""), None);
    }

    #[test]
    fn gguf_files_from_a_repository_listing() {
        let tree = json!([
            { "type": "file", "size": 2842, "path": ".gitattributes" },
            { "type": "file", "size": 807694464u64, "lfs": { "size": 807694464u64 }, "path": "Llama-3.2-1B-Instruct-Q4_K_M.gguf" },
            { "type": "file", "size": 657289344u64, "path": "Llama-3.2-1B-Instruct-IQ3_M.gguf" },
            { "type": "file", "size": 900000000u64, "path": "mmproj-model-f16.gguf" },
            { "type": "file", "size": 4000000000u64, "path": "big-Q8_0-00001-of-00002.gguf" },
            { "type": "file", "size": 4000000000u64, "path": "big-Q8_0-00002-of-00002.gguf" },
            { "type": "file", "size": 700000000u64, "path": "sub/other-Q4_K_M.gguf" },
            { "type": "directory", "size": 0, "path": "sub" }
        ]);
        let c = gguf_choices(&tree);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0], json!({ "file": "Llama-3.2-1B-Instruct-IQ3_M.gguf", "draft": false, "quant": "IQ3_M", "tag": "Llama-3.2-1B-Instruct-IQ3_M.gguf", "size_gb": 0.7 }));
        assert_eq!(c[1]["quant"], "Q4_K_M");
        assert_eq!(c[1]["size_gb"], 0.8);
        assert!(!only_split_files(&tree));
    }

    #[test]
    fn a_repository_with_only_split_models_is_recognised() {
        // Shaped like unsloth/Qwen4-35B-A3B-GGUF: one folder per size, parts inside.
        let tree = json!([
            { "type": "directory", "size": 0, "path": "UD-Q4_K_M" },
            { "type": "directory", "size": 0, "path": "Q8_0" },
            { "type": "file", "size": 902822144u64, "path": "mmproj-BF16.gguf" }
        ]);
        assert!(gguf_choices(&tree).is_empty());
        assert!(only_split_files(&tree));
        assert!(!only_split_files(&json!([{ "type": "file", "size": 100, "path": "README.md" }])));
    }

    #[test]
    fn an_over_long_file_name_falls_back_to_its_label() {
        let long = format!("{}-Q4_K_M.gguf", "x".repeat(80));
        let tree = json!([
            { "type": "file", "size": 5000000000u64, "path": long },
            { "type": "file", "size": 6000000000u64, "path": format!("{}-Q8_0.gguf", "y".repeat(80)) },
            { "type": "file", "size": 7000000000u64, "path": format!("{}-Q8_0.gguf", "z".repeat(80)) }
        ]);
        let c = gguf_choices(&tree);
        // The two Q8_0 files cannot be told apart by label, so only the Q4_K_M one is offered.
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["tag"], "Q4_K_M");
        assert!(ollama_tag_ok("Q4_K_M") && !ollama_tag_ok(&"t".repeat(81)) && !ollama_tag_ok("a b"));
    }

    #[test]
    fn two_files_with_the_same_quant_are_told_apart_by_file_name() {
        let tree = json!([
            { "type": "file", "size": 5000000000u64, "path": "Model-V5-Q8_0.gguf" },
            { "type": "file", "size": 5100000000u64, "path": "Model-V6-Q8_0.gguf" },
            { "type": "file", "size": 3000000000u64, "path": "Model-V6-Q4_K_M.gguf" },
            { "type": "file", "size": 9000000000u64, "path": "no-label.gguf" }
        ]);
        let c = gguf_choices(&tree);
        let tags: Vec<&str> = c.iter().map(|x| x["tag"].as_str().unwrap()).collect();
        assert_eq!(tags, vec!["Model-V6-Q4_K_M.gguf", "Model-V5-Q8_0.gguf", "Model-V6-Q8_0.gguf", "no-label.gguf"]);
    }

    #[test]
    fn files_that_are_not_the_model_are_left_out() {
        let tree = json!([
            { "type": "file", "size": 900000000u64, "path": "Qwen4-35B-A3B-Uncensored.imatrix.gguf" },
            { "type": "file", "size": 880000000u64, "path": "Qwen4-35B-A3B-Uncensored-vision.gguf" },
            { "type": "file", "size": 870000000u64, "path": "mmproj-Qwen4-35B-F16.gguf" },
            { "type": "file", "size": 21000000000u64, "path": "Qwen4-35B-A3B-Uncensored.Q4_K_M.gguf" },
            { "type": "file", "size": 37000000000u64, "path": "Qwen4-35B-A3B-Uncensored.Q8_0.gguf" },
            { "type": "file", "size": 70000000000u64, "path": "Qwen4-35B-A3B-Uncensored.gguf" }
        ]);
        let c = gguf_choices(&tree);
        let files: Vec<&str> = c.iter().map(|x| x["file"].as_str().unwrap().rsplit('.').nth(1).unwrap()).collect();
        // The importance matrix, the projector and the small unlabelled side file are gone; the big unlabelled model stays.
        assert_eq!(files, vec!["Q4_K_M", "Q8_0", "Qwen4-35B-A3B-Uncensored"]);
        // A repository of one unlabelled file keeps it.
        assert_eq!(gguf_choices(&json!([{ "type": "file", "size": 900000000u64, "path": "tiny.gguf" }])).len(), 1);
    }

    #[test]
    fn the_update_request_names_the_image() {
        assert_eq!(repair_image("ghcr.io/open-webui/open-webui:ollama"), VASTDECK_IMAGE);
        assert_eq!(repair_image("vastai/openwebui:latest"), "vastai/openwebui:latest");
        let b = update_body(65390435, "ghcr.io/open-webui/open-webui:ollama", "echo hi");
        assert_eq!(b, json!({"id": 65390435u64, "image": "ghcr.io/open-webui/open-webui:ollama", "onstart": "echo hi"}));
    }

    #[test]
    fn the_rent_request() {
        let env = json!({"OLLAMA_KEEP_ALIVE": "-1"});
        let b = create_body("ghcr.io/open-webui/open-webui:ollama", 50, "vastdeck", &env, "touch x", None, None, None);
        // SSH as Vast's CLI asks for it: direct, and the relay as a fallback.
        assert_eq!(b["runtype"], "ssh_direc ssh_proxy");
        assert_eq!(b["image"], "ghcr.io/open-webui/open-webui:ollama");
        assert!(b.get("price").is_none() && b.get("template_hash_id").is_none());
        assert_eq!(create_body("x", 50, "vastdeck", &env, "", Some(0.25), None, None)["price"], 0.25);
        let t = create_body("", 50, "vastdeck", &env, "entrypoint.sh", None, Some("1ead0b0e0d216936a5e8781d2f45288c"), None);
        assert!(t.get("runtype").is_none() && t.get("image").is_none() && t["template_hash_id"] == "1ead0b0e0d216936a5e8781d2f45288c");
    }

    #[test]
    fn split_sets_are_joined_when_complete() {
        let tree = json!([
            { "type": "directory", "path": "Q4_K_M" },
            { "type": "file", "size": 30000000000u64, "path": "Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf" },
            { "type": "file", "size": 20000000000u64, "path": "Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf" },
            { "type": "file", "size": 30000000000u64, "path": "Q8_0/Big-Q8_0-00001-of-00003.gguf" },
            { "type": "file", "size": 30000000000u64, "path": "Q8_0/Big-Q8_0-00002-of-00003.gguf" },
            { "type": "file", "size": 9000000000u64, "path": "Old-Q2_K.gguf.part1of2" },
            { "type": "file", "size": 1000000000u64, "path": "Old-Q2_K.gguf.part2of2" },
            { "type": "file", "size": 900000000u64, "path": "mmproj-F16-00001-of-00002.gguf" },
            { "type": "file", "size": 900000000u64, "path": "mmproj-F16-00002-of-00002.gguf" }
        ]);
        let c = split_choices(&tree);
        assert_eq!(c.len(), 2, "{c:?}");
        assert_eq!(c[0]["quant"], "Q2_K");
        assert_eq!(c[0]["split"]["kind"], "raw");
        assert_eq!(c[0]["size_gb"], 10.0);
        assert_eq!(c[1]["quant"], "Q4_K_M");
        assert_eq!(c[1]["split"]["kind"], "gguf-split");
        assert_eq!(c[1]["split"]["parts"], json!(["Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf", "Q4_K_M/Big-Q4_K_M-00002-of-00002.gguf"]));
        assert_eq!(c[1]["size_gb"], 50.0);
        assert_eq!(c[1]["file"], "Q4_K_M/Big-Q4_K_M-00001-of-00002.gguf");
    }

    #[test]
    fn unfinished_names() {
        for n in ["me/Qwen3-8B-draft-GGUF", "me/llama-WIP", "me/model-test-GGUF", "me/x-rev2-GGUF", "a-do-not-use.gguf", "x_old.Q4_K_M.gguf", "me/Experimental-7B"] {
            assert!(draft_name(n), "{n}");
        }
        for n in ["huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", "me/Latest-7B", "me/Revisionist-7B", "me/protest-8B", "bartowski/Qwen3-8B-GGUF"] {
            assert!(!draft_name(n), "{n}");
        }
    }

    #[test]
    fn template_editor_bodies() {
        assert_eq!(runtype_for(None), SSH_RUNTYPE);
        assert_eq!(runtype_for(Some("jupyter")), "jupyter_direc ssh_direc ssh_proxy");
        assert_eq!(create_body("x", 50, "l", &json!({}), "", None, None, Some("args"))["runtype"], "args");
        let t = json!({"name": "My Ollama", "image": "ghcr.io/najip/vastdeck:ollama", "runtype": "ssh", "ports": [8080, 11434],
                       "env": [{"k": "OLLAMA_KEEP_ALIVE", "v": "-1"}, {"k": "WEBUI_NAME", "v": "My deck"}], "onstart": "echo hi", "disk": 60});
        let b = template_body(&t).unwrap();
        assert_eq!(b["image"], "ghcr.io/najip/vastdeck");
        assert_eq!(b["tag"], "ollama");
        assert_eq!(b["env"], "-p 8080:8080 -p 11434:11434 -e OLLAMA_KEEP_ALIVE=-1 -e \"WEBUI_NAME=My deck\"");
        assert_eq!(b["ssh_direct"], true);
        assert_eq!(b["recommended_disk_space"], 60.0);
        assert_eq!(b["private"], true);
        assert!(b.get("id").is_none());
        // A registry port is not a tag.
        assert_eq!(template_body(&json!({"name": "a", "image": "reg.example:5000/x"})).unwrap()["tag"], "latest");
        let e = template_body(&json!({"name": "a", "image": "x", "env": [{"k": "A", "v": "it's"}]})).unwrap_err();
        assert!(e.contains("quotes"));
        assert!(template_body(&json!({"name": "a", "image": "x; rm -rf /"})).is_err());
        assert!(template_body(&json!({"name": "a", "image": "x", "ports": [70000]})).is_err());
        let b = template_body(&json!({"name": "a", "image": "x", "vastId": 42, "vastHash": "1ead0b0e0d216936a5e8781d2f45288c"})).unwrap();
        assert_eq!(b["id"], 42);
    }

    #[test]
    fn vast_templates() {
        // A row as Vast's template list gives it (Open Webui (Ollama), shortened).
        let row = json!({"hash_id": "1ead0b0e0d216936a5e8781d2f45288c", "name": "Open Webui (Ollama)", "image": "vastai/openwebui", "tag": "v0.12.4",
            "env": "-p 1111:1111 -p 7500:7500 -e OLLAMA_MODEL=\"qwen3.5:35b\" -e OPEN_BUTTON_PORT=\"1111\" -e PORTAL_CONFIG=\"x\"",
            "extra_filters": "{\"cpu_arch\": {\"in\": [\"amd64\", \"arm64\"]}, \"cuda_max_good\": {\"gte\": 12.8}, \"gpu_ram\": {\"gte\": 16000}, \"rented\": {\"eq\": true}, \"evil\": 1}",
            "use_ssh": true, "ssh_direct": true, "jup_direct": true, "runtype": "jupyter", "vm": false, "recommended": true, "recommended_disk_space": 32.0,
            "onstart": "entrypoint.sh", "creator_id": 525202, "count_created": 7, "deleted_at": null, "tags": ["text-generation"]});
        let c = template_card(&row, Some(525202)).unwrap();
        assert_eq!(c["image"], "vastai/openwebui:v0.12.4");
        assert!(c["ssh"] == true && c["jupyter"] == true && c["portal"] == true && c["ollama"] == true && c["webui"] == true && c["pullsModel"] == true && c["arm"] == true && c["mine"] == true);
        assert_eq!(c["cuda"], 12.8);
        assert_eq!(c["disk"], 32.0);
        assert_eq!(c["filters"], json!({"cpu_arch": {"in": ["amd64", "arm64"]}, "cuda_max_good": {"gte": 12.8}, "gpu_ram": {"gte": 16000}}));
        assert_eq!(c["onstart"], "entrypoint.sh");
        let mut gone = row.clone();
        gone["deleted_at"] = json!(1.0);
        assert!(template_card(&gone, None).is_none());
        let mut bad = row.clone();
        bad["hash_id"] = json!("not-a-hash");
        assert!(template_card(&bad, None).is_none());
        assert!(template_hash_ok("1ead0b0e0d216936a5e8781d2f45288c") && !template_hash_ok("1ead0b0e0d216936a5e8781d2f45288") && !template_hash_ok("zead0b0e0d216936a5e8781d2f45288c"));
        // Filters with odd values are left out; the search takes the rest unless it sets them itself.
        assert_eq!(template_filters(&json!({"cpu_arch": {"in": ["amd64", "$(x)"]}, "gpu_ram": {"like": 1, "gte": 8000}})), json!({"gpu_ram": {"gte": 8000}}));
        let q = offer_query(&json!({"gpuNames": ["RTX 4090"], "cpuArch": "amd64", "templateFilters": c["filters"].clone()})).unwrap();
        assert_eq!(q["cpu_arch"], json!({"eq": "amd64"}));
        assert_eq!(q["cuda_max_good"], json!({"gte": 12.8}));
        assert_eq!(q["gpu_ram"], json!({"gte": 16000}));
    }

    #[test]
    fn draft_heads_and_part_files_are_not_the_model() {
        // Shaped like mradermacher/GLM-4.6-Derestricted-v3-i1-GGUF: every size in parts,
        // and an importance matrix that Hugging Face itself hands out as "latest".
        let tree = json!([
            { "type": "file", "size": 687547680u64, "path": "GLM-4.6-Derestricted-v3.imatrix.gguf" },
            { "type": "file", "size": 39730000000u64, "path": "GLM-4.6-Derestricted-v3.i1-IQ3_M.gguf.part1of4" },
            { "type": "file", "size": 36920000000u64, "path": "GLM-4.6-Derestricted-v3.i1-IQ3_M.gguf.part4of4" }
        ]);
        assert!(gguf_choices(&tree).is_empty());
        assert!(only_split_files(&tree));
        // A draft head beside the model (OpenUncensored/Qwen4-35B-A3B-Uncensored-GGUF).
        let tree = json!([
            { "type": "file", "size": 1300000000u64, "path": "mtp-Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf" },
            { "type": "file", "size": 21200000000u64, "path": "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf" }
        ]);
        let c = gguf_choices(&tree);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0]["file"], "Qwen4-35B-A3B-Uncensored-Q4_K_M.gguf");
        assert!(!is_split_part("model.gguf.partial") && !is_split_part("model-q4.gguf"));
        assert!(is_draft_head("mtp-x-q4_k_m.gguf") && !is_draft_head("glm-4.5-air-mtp-q4_k_m.gguf"));
    }

    #[test]
    fn the_base_model_and_its_size() {
        assert_eq!(base_model_of(&json!({"cardData": {"base_model": "ArliAI/GLM-4.6-Derestricted-v3"}})).as_deref(), Some("ArliAI/GLM-4.6-Derestricted-v3"));
        assert_eq!(base_model_of(&json!({"cardData": {"base_model": ["Qwen/Qwen4-35B-A3B", "x/y"]}})).as_deref(), Some("Qwen/Qwen4-35B-A3B"));
        for bad in [json!({}), json!({"cardData": {"base_model": "no-owner"}}), json!({"cardData": {"base_model": "a/b/c"}}), json!({"cardData": {"base_model": "a/../b"}}), json!({"cardData": {"base_model": "a/b?x=1"}})] {
            assert_eq!(base_model_of(&bad), None);
        }
        assert_eq!(params_b(&json!({"safetensors": {"total": 356785898816u64}})), Some(356.8));
        assert_eq!(params_b(&json!({"safetensors": {}})), None);
    }

    #[test]
    fn ollama_manifest_size() {
        let m = json!({ "schemaVersion": 2, "layers": [
            { "mediaType": "application/vnd.ollama.image.model", "size": 1321082688u64 },
            { "mediaType": "application/vnd.ollama.image.template", "size": 1429 } ] });
        assert_eq!(manifest_size_gb(&m), Some(1.3));
        assert_eq!(manifest_size_gb(&json!({ "errors": [] })), None);
    }
    #[test]
    fn a_port_is_found_in_a_firewall_listing_as_a_whole_number() {
        let listing = "Rule Name:   VastDeck-chat-LAN\r\nLocalPort:   8080\r\nRemoteIP:   LocalSubnet\r\n";
        assert!(has_number(listing, 8080));
        assert!(!has_number(listing, 80));
        assert!(!has_number(listing, 808));
        assert!(!has_number("LocalPort: 18080", 8080));
        assert!(!has_number("", 1));
    }

    #[test]
    fn offer_query_defaults_and_filters() {
        let q = offer_query(&json!({ "gpuNames": ["RTX 5090"], "disk": 50 })).unwrap();
        assert_eq!(q["gpu_name"], json!({ "in": ["RTX 5090"] }));
        assert_eq!(q["num_gpus"], json!({ "eq": 1 }));
        assert_eq!(q["allocated_storage"], 50);
        assert_eq!(q["direct_port_count"], json!({ "gte": 1 }));
        assert_eq!(q["order"], json!([["dph_total", "asc"]]));
        assert!(q.get("dph_total").is_none() && q.get("geolocation").is_none() && q.get("datacenter").is_none());

        let q = offer_query(&json!({
            "gpuNames": ["H100 SXM", "H100 NVL"], "numGpus": 2, "disk": 200, "maxDph": 4.5, "minDown": 300,
            "minReliability": 99, "countries": ["us", "CA"], "datacenter": true, "direct": false, "sort": "down"
        }))
        .unwrap();
        assert_eq!(q["num_gpus"], json!({ "eq": 2 }));
        assert_eq!(q["dph_total"], json!({ "lte": 4.5 }));
        assert_eq!(q["inet_down"], json!({ "gte": 300.0 }));
        assert_eq!(q["reliability"], json!({ "gte": 0.99 }));
        assert_eq!(q["geolocation"], json!({ "in": ["US", "CA"] }));
        assert_eq!(q["datacenter"], json!({ "eq": true }));
        assert!(q.get("direct_port_count").is_none());
        assert_eq!(q["order"][0], json!(["inet_down", "desc"]));
    }

    #[test]
    fn a_deposit_and_a_log_address_are_read_safely() {
        assert_eq!(deposit_summary(&json!({ "success": true, "refundable_deposit": 41.5, "total_discount": 3.2, "discount_months": "3" })),
                   json!({ "refundable": 41.5, "discount": 3.2, "months": 3.0 }));
        assert!(deposit_summary(&json!({ "success": false, "msg": "not found" })).is_null());
        assert_eq!(deposit_summary(&json!({}))["refundable"], Value::Null);
        assert!(logs_url_ok("https://s3.amazonaws.com/vast-logs/abc?X-Amz-Signature=1"));
        assert!(!logs_url_ok("http://example.com/log") && !logs_url_ok("https://a b") && !logs_url_ok("file:///etc/passwd"));
    }

    #[test]
    fn the_console_filters_and_orders() {
        let q = offer_query(&json!({
            "gpuNames": ["RTX 5090"], "disk": 50, "wholeMachine": true, "noDisplay": true, "avx": true, "cpuArch": "arm64",
            "minComputeCap": 8.9, "minPciGen": 4, "maxStorageCost": 0.2, "sort": "flops"
        }))
        .unwrap();
        assert_eq!(q["gpu_frac"], json!({ "gte": 1.0 }));
        assert_eq!(q["gpu_display_active"], json!({ "eq": false }));
        assert_eq!(q["has_avx"], json!({ "eq": true }));
        assert_eq!(q["cpu_arch"], json!({ "eq": "arm64" }));
        assert!((q["compute_cap"]["gte"].as_f64().unwrap() - 890.0).abs() < 1e-6);
        assert_eq!(q["pci_gen"], json!({ "gte": 4.0 }));
        assert_eq!(q["storage_cost"], json!({ "lte": 0.2 }));
        assert_eq!(q["order"][0], json!(["total_flops", "desc"]));
        assert_eq!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "cpuArch": "sparc" })).unwrap_err(), "The CPU architecture is amd64 or arm64.");
        assert_eq!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "minPciGen": 12 })).unwrap_err(), "PCIe generation must be between 0 and 9.");
        let o = |id: u64, flops: f64, up: f64, days: f64| json!({ "id": id, "dph_total": 1.0, "total_flops": flops, "inet_up": up, "max_days": days, "flops_per_dph": flops });
        let ids = |v: Vec<Value>| v.iter().map(|x| x["id"].as_u64().unwrap()).collect::<Vec<_>>();
        let all = vec![o(1, 80.0, 900.0, 10.0), o(2, 200.0, 100.0, 300.0), o(3, 120.0, 5000.0, 60.0)];
        assert_eq!(ids(rank_offers(all.clone(), "flops", 12)), vec![2, 3, 1]);
        assert_eq!(ids(rank_offers(all.clone(), "up", 12)), vec![3, 1, 2]);
        assert_eq!(ids(rank_offers(all.clone(), "duration", 12)), vec![2, 3, 1]);
        assert_eq!(ids(rank_offers(all, "flopsValue", 12)), vec![2, 3, 1]);
    }

    #[test]
    fn an_offer_carries_what_vasts_card_shows() {
        let s = offer_summary(&json!({
            "id": 7, "host_id": 1234, "machine_id": 5678, "total_flops": 104.83, "compute_cap": 1200, "driver_version": "570.86.05",
            "pci_gen": 5.0, "gpu_lanes": 16, "pcie_bw": 53.21, "mobo_name": "ROMED8-2T", "cpu_name": "AMD EPYC 7543 32-Core Processor",
            "cpu_cores": 64, "cpu_cores_effective": 16.0, "cpu_ghz": 3.7, "cpu_arch": "amd64", "has_avx": 1, "disk_name": "Samsung SSD 990",
            "disk_bw": 5821.4, "inet_up": 820.5, "inet_up_cost": 0.003, "storage_cost": 0.15, "dph_base": 0.6, "storage_total_cost": 0.0103,
            "static_ip": true, "gpu_frac": 0.5, "min_bid": 0.3, "duration": 864000.0
        }));
        assert_eq!((s["host_id"].clone(), s["machine_id"].clone(), s["total_flops"].clone()), (json!(1234), json!(5678), json!(104.8)));
        assert_eq!((s["compute_cap"].clone(), s["driver"].clone(), s["gpu_lanes"].clone()), (json!(12.0), json!("570.86.05"), json!(16)));
        assert_eq!((s["mobo"].clone(), s["cpu_cores_all"].clone(), s["avx"].clone(), s["disk_bw"].clone()), (json!("ROMED8-2T"), json!(64), json!(true), json!(5821.0)));
        assert_eq!((s["dph_base"].clone(), s["storage_dph"].clone(), s["max_days"].clone()), (json!(0.6), json!(0.0103), json!(10.0)));
        assert!(offer_summary(&json!({ "id": 8, "cpu_name": "  " }))["cpu_name"].is_null());
    }

    #[test]
    fn the_rental_type_shapes_the_search() {
        let base = json!({ "gpuNames": ["RTX 5090"], "disk": 50, "maxDph": 1.0 });
        let with = |k: &str, v: Value| { let mut f = base.clone(); f[k] = v; f };
        let q = offer_query(&base).unwrap();
        assert_eq!((q["type"].clone(), q["dph_total"].clone()), (json!("on-demand"), json!({ "lte": 1.0 })));
        assert!(q.get("duration").is_none());
        assert_eq!(offer_query(&with("rent", json!("bid"))).unwrap()["type"], "bid");
        let mut f = with("rent", json!("reserved"));
        f["term"] = json!(3);
        let q = offer_query(&f).unwrap();
        assert_eq!(q["type"], "on-demand");
        assert_eq!(q["dph_total"], json!({ "lte": 2.0 }));
        assert_eq!(q["duration"], json!({ "gte": 3.0 * MONTH_DAYS * 86400.0 }));
        // A longer "rentable for at least" stays.
        f["minDays"] = json!(200);
        assert_eq!(offer_query(&f).unwrap()["duration"], json!({ "gte": 200.0 * 86400.0 }));
        f["term"] = json!(2);
        assert_eq!(offer_query(&f).unwrap_err(), "A reserved term is 1, 3 or 6 months.");
        assert_eq!(offer_query(&with("rent", json!("spot"))).unwrap_err(), "Unknown rental type.");
    }

    #[test]
    fn offers_are_priced_for_the_rental_type() {
        let o = json!({ "id": 1, "dph_total": 0.5, "discount_max": 0.4, "max_days": 200.0 });
        let f = |v: Value| v;
        // On demand: the listed price.
        let r = rental_price(&o, &f(json!({}))).unwrap();
        assert_eq!((r["rent"].clone(), r["rent_dph"].clone()), (json!("ondemand"), json!(0.5)));
        // A bid 10% over the lowest, rounded up to a tenth of a cent.
        let r = rental_price(&json!({ "id": 2, "dph_total": 0.2345 }), &f(json!({ "rent": "bid", "bid": 10 }))).unwrap();
        assert_eq!((r["bid"].clone(), r["rent_dph"].clone()), (json!(0.258), json!(0.258)));
        assert_eq!(rental_price(&o, &f(json!({ "rent": "bid" }))).unwrap()["bid"], json!(0.5));
        // Reserved: half the largest discount for 1 month, three quarters for 3, all for 6.
        for (m, off, per_hour, prepay) in [(1, 0.2, 0.4, 292.0), (3, 0.3, 0.35, 766.5), (6, 0.4, 0.3, 1314.0)] {
            let r = rental_price(&o, &f(json!({ "rent": "reserved", "term": m }))).unwrap();
            assert_eq!((r["off"].clone(), r["rent_dph"].clone(), r["prepay"].clone(), r["ondemand_dph"].clone()),
                       (json!(off), json!(per_hour), json!(prepay), json!(0.5)), "{m} months");
        }
        // No discount, or listed for too short a time: not for a reservation.
        assert!(rental_price(&json!({ "id": 3, "dph_total": 0.5, "discount_max": 0.0 }), &f(json!({ "rent": "reserved" }))).is_none());
        assert!(rental_price(&json!({ "id": 4, "dph_total": 0.5, "discount_max": 0.4, "max_days": 40.0 }), &f(json!({ "rent": "reserved", "term": 3 }))).is_none());
        assert!(rental_price(&json!({ "id": 5, "dph_total": 0.5, "discount_max": 0.4 }), &f(json!({ "rent": "reserved", "term": 6 }))).is_some());
        // The price limit holds for what is billed.
        assert!(rental_price(&o, &f(json!({ "rent": "bid", "bid": 50, "maxDph": 0.7 }))).is_none());
        assert!(rental_price(&o, &f(json!({ "rent": "reserved", "term": 6, "maxDph": 0.3 }))).is_some());
        assert!(rental_price(&json!({ "id": 6 }), &f(json!({}))).is_none());
    }

    #[test]
    fn a_reserved_price_ranks_by_what_is_billed() {
        let a = json!({ "id": 1, "dph_total": 0.5, "rent_dph": 0.45 });
        let b = json!({ "id": 2, "dph_total": 0.48, "rent_dph": 0.48 });
        let ids = |v: Vec<Value>| v.iter().map(|x| x["id"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(rank_offers(vec![b, a], "price", 12)), vec![1, 2]);
    }

    #[test]
    fn offers_from_several_searches_are_merged_and_ranked() {
        let o = |id: u64, dph: f64, down: f64, rel: f64| json!({ "id": id, "dph_total": dph, "inet_down": down, "reliability": rel });
        // Three samples of the same search, overlapping, as Vast returns them.
        let all = vec![o(1, 0.70, 900.0, 0.991), o(2, 0.50, 300.0, 0.999), o(3, 0.60, 5000.0, 0.985),
                       o(2, 0.50, 300.0, 0.999), o(4, 0.47, 250.0, 0.990), o(1, 0.70, 900.0, 0.991),
                       json!({ "dph_total": 0.01 })];
        let ids = |v: Vec<Value>| v.iter().map(|x| x["id"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(rank_offers(all.clone(), "price", 12)), vec![4, 2, 3, 1]);
        assert_eq!(ids(rank_offers(all.clone(), "down", 12)), vec![3, 1, 2, 4]);
        assert_eq!(ids(rank_offers(all.clone(), "reliability", 12)), vec![2, 1, 4, 3]);
        assert_eq!(ids(rank_offers(all.clone(), "price", 2)), vec![4, 2]);
        // Equal speed: the cheaper one comes first.
        assert_eq!(ids(rank_offers(vec![o(7, 0.9, 500.0, 0.99), o(8, 0.8, 500.0, 0.99)], "down", 12)), vec![8, 7]);
        assert!(rank_offers(vec![], "price", 12).is_empty());
    }

    #[test]
    fn urls_that_may_be_opened() {
        assert!(url_ok_to_open("https://cloud.vast.ai/instances/"));
        assert!(url_ok_to_open("http://localhost:8080"));
        assert!(url_ok_to_open("http://127.0.0.1:8081/"));
        assert!(!url_ok_to_open("http://example.com"));
        assert!(!url_ok_to_open("file:///etc/passwd"));
        assert!(!url_ok_to_open("https://a.b/ x"));
        assert!(!url_ok_to_open("https://a.b/'; reboot"));
        assert!(!url_ok_to_open("https://a.b/$(reboot)"));
    }

    #[test]
    fn gki_kernel_families() {
        let have: Vec<String> = include_str!("../../android/kmi/families")
            .lines()
            .filter(|l| !l.starts_with('#') && !l.trim().is_empty())
            .map(|l| l.trim().to_string())
            .collect();
        let c = |r: &str| gki_candidates(r, &have);
        assert_eq!(c("6.1.118-android14-11-g8f1a2b3c4d5e"), ["android14-6.1"]);
        assert_eq!(c("5.10.209-android12-9-00001-gabcdef"), ["android12-5.10", "android13-5.10"]);
        assert_eq!(c("5.10.209-android13-4-gabc"), ["android13-5.10", "android12-5.10"]);
        assert_eq!(c("5.15.149-android13-8-gdeadbeef-ab12345"), ["android13-5.15", "android14-5.15"]);
        assert_eq!(c("6.6.50-android15-8-g1-4k"), ["android15-6.6"]);
        assert_eq!(c("6.12.23-android16-5-gabc"), ["android16-6.12"]);
        assert_eq!(c("6.18.2-android17-0-gabc\n"), ["android17-6.18"]);
        // a kernel built under a name of its own: its version picks the parts to try
        assert_eq!(c("6.1.176-Najip\n"), ["android14-6.1"]);
        assert_eq!(c("5.10.236-perf"), ["android13-5.10", "android12-5.10"]);
        // every family in android/kmi/families is found first for its own kernels
        for family in &have {
            let (android, ver) = family.split_once('-').expect(family);
            assert_eq!(c(&format!("{ver}.1-{android}-0-gabc"))[0], *family);
        }
        // only families that are present and that CI builds count
        assert!(gki_candidates("6.1.176-Najip", &["android15-6.6".to_string(), "android9-6.1".to_string()]).is_empty());
        // older kernels and odd names
        for r in ["4.19.191-26062022", "4.14.186-perf+", "5.4.210-qgki-g123", "6.1", "6.1-x", "x.y.z", ""] {
            assert!(c(r).is_empty(), "{r}");
        }
    }

    #[test]
    fn base64_round_trip() {
        assert_eq!(base64_decode("eyJhIjoxfQ==").unwrap(), br#"{"a":1}"#);
        assert_eq!(base64_decode("eyJhIjoxfQ").unwrap(), br#"{"a":1}"#);
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("TWFu").unwrap(), b"Man");
        assert_eq!(base64_decode("TWE=").unwrap(), b"Ma");
        assert_eq!(base64_decode("w6nDqA==").unwrap(), "éè".as_bytes());
        assert!(base64_decode("ab$d").is_none());
        assert!(base64_decode("a").is_none());
    }

    #[test]
    fn the_pinned_cloudflared_files_are_well_formed() {
        let pin: Value = serde_json::from_str(include_str!("../cloudflared.json")).unwrap();
        for (os, arch) in [("windows", "x86_64"), ("windows", "aarch64"), ("linux", "x86_64"), ("linux", "aarch64"), ("macos", "x86_64"), ("macos", "aarch64")] {
            let a = cloudflared_asset(&pin, os, arch).unwrap_or_else(|| panic!("no file for {os}-{arch}"));
            assert!(a.url.ends_with(&format!("/{}", a.name)) && a.url.contains(pin["version"].as_str().unwrap()));
            assert_eq!(a.archive.is_some(), os == "macos");
        }
        // Windows on arm64 runs the x64 file: Cloudflare publishes no arm64 one.
        assert_eq!(cloudflared_asset(&pin, "windows", "aarch64").unwrap().name, "cloudflared-windows-amd64.exe");
        assert!(cloudflared_asset(&pin, "android", "aarch64").is_none());
        assert!(cloudflared_asset(&pin, "freebsd", "x86_64").is_none());
    }

    #[test]
    fn a_bad_cloudflared_pin_is_refused() {
        let good = json!({ "version": "2026.12.0", "url": "https://github.com/cloudflare/cloudflared/releases/download/{version}/{name}",
            "files": { "linux-x86_64": { "name": "cloudflared-linux-amd64", "size": 10, "sha256": "a".repeat(64) } } });
        assert!(cloudflared_asset(&good, "linux", "x86_64").is_some());
        let with = |path: &[&str], v: Value| { let mut p = good.clone(); let mut t = &mut p; for k in &path[..path.len() - 1] { t = &mut t[*k]; } t[path[path.len() - 1]] = v; p };
        assert!(cloudflared_asset(&with(&["url"], json!("https://evil.example/{name}")), "linux", "x86_64").is_none());
        assert!(cloudflared_asset(&with(&["version"], json!("1.0; rm -rf /")), "linux", "x86_64").is_none());
        assert!(cloudflared_asset(&with(&["files", "linux-x86_64", "sha256"], json!("abc")), "linux", "x86_64").is_none());
        assert!(cloudflared_asset(&with(&["files", "linux-x86_64", "name"], json!("../x")), "linux", "x86_64").is_none());
        assert!(cloudflared_asset(&with(&["files", "linux-x86_64", "size"], json!(0)), "linux", "x86_64").is_none());
        assert!(cloudflared_asset(&with(&["files", "linux-x86_64", "archive"], json!("zip")), "linux", "x86_64").is_none());
    }

    #[test]
    fn cloudflared_version_output() {
        assert_eq!(cloudflared_version("cloudflared version 2026.12.0 (built 2026-12-03-2153 UTC)\n").as_deref(), Some("2026.12.0"));
        assert_eq!(cloudflared_version("cloudflared version 2024.6.1 (built 2024-06-12-1013 UTC)").as_deref(), Some("2024.6.1"));
        assert_eq!(cloudflared_version("command not found"), None);
        assert_eq!(cloudflared_version("version"), None);
    }

    #[test]
    fn offer_query_more_filters() {
        // Units as Vast's search takes them (checked against live offers).
        let q = offer_query(&json!({
            "gpuNames": ["RTX 5090"], "unverified": true, "staticIp": true, "minDays": 30, "minCuda": 12.8,
            "minDriver": "570.86.05", "minUbuntu": "22.04", "maxDownCost": 5, "maxUpCost": 2.5,
            "minFlopsPerDph": 200, "minDlperfPerDph": 150, "minFlops": 100, "minGpuRam": 24, "minGpuTotalRam": 80,
            "minGpuMemBw": 1000, "minPcieBw": 20, "minNvlink": 100, "minDlperf": 90, "minCpuCores": 16, "minRam": 64,
            "minCpuGhz": 3.5, "minDiskBw": 3000, "minUp": 500, "minPorts": 100, "sort": "value"
        }))
        .unwrap();
        assert!(q.get("verified").is_none(), "unverified machines too: no verified filter");
        assert_eq!(q["static_ip"], json!({ "eq": true }));
        assert_eq!(q["duration"], json!({ "gte": 30.0 * 86400.0 }));
        assert_eq!(q["cuda_max_good"], json!({ "gte": 12.8 }));
        assert_eq!(q["driver_version"], json!({ "gte": 570086005u64 }));
        assert_eq!(q["ubuntu_version"], json!({ "gte": "22.04" }));
        assert_eq!(q["inet_down_cost"], json!({ "lte": 0.005 }));
        assert_eq!(q["inet_up_cost"], json!({ "lte": 0.0025 }));
        assert_eq!(q["flops_per_dphtotal"], json!({ "gte": 200.0 }));
        assert_eq!(q["dlperf_per_dphtotal"], json!({ "gte": 150.0 }));
        assert_eq!(q["total_flops"], json!({ "gte": 100.0 }));
        assert_eq!(q["gpu_ram"], json!({ "gte": 24000.0 }));
        assert_eq!(q["gpu_total_ram"], json!({ "gte": 80000.0 }));
        assert_eq!(q["gpu_mem_bw"], json!({ "gte": 1000.0 }));
        assert_eq!(q["pcie_bw"], json!({ "gte": 20.0 }));
        assert_eq!(q["bw_nvlink"], json!({ "gte": 100.0 }));
        assert_eq!(q["dlperf"], json!({ "gte": 90.0 }));
        assert_eq!(q["cpu_cores_effective"], json!({ "gte": 16.0 }));
        assert_eq!(q["cpu_ram"], json!({ "gte": 64000.0 }));
        assert_eq!(q["cpu_ghz"], json!({ "gte": 3.5 }));
        assert_eq!(q["disk_bw"], json!({ "gte": 3000.0 }));
        assert_eq!(q["inet_up"], json!({ "gte": 500.0 }));
        assert_eq!(q["direct_port_count"], json!({ "gte": 100 }));
        assert_eq!(q["order"][0], json!(["dlperf_per_dphtotal", "desc"]));
        // 0 or nothing means any; the direct port wish still stands
        let q = offer_query(&json!({ "gpuNames": ["RTX 5090"], "minDays": 0, "minGpuRam": null, "minDriver": "", "minPorts": 0 })).unwrap();
        assert!(q.get("duration").is_none() && q.get("gpu_ram").is_none() && q.get("driver_version").is_none());
        assert_eq!(q["verified"], json!({ "eq": true }));
        assert_eq!(q["direct_port_count"], json!({ "gte": 1 }));
        assert_eq!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "sort": "dlperf" })).unwrap()["order"][0], json!(["dlperf", "desc"]));
        // values out of range, or of the wrong kind, are refused in plain words
        let err = |f: Value| offer_query(&f).unwrap_err();
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minCuda": -1 })).starts_with("CUDA version must be between"));
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minGpuRam": "lots" })).starts_with("Memory per GPU must be between"));
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minCpuGhz": 99 })).starts_with("CPU clock must be between"));
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minDriver": "latest" })).contains("570.86.05"));
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minUbuntu": "22.4" })).contains("22.04"));
        assert!(err(json!({ "gpuNames": ["RTX 5090"], "minPorts": 70000 })).contains("between 0 and 65535"));
    }

    #[test]
    fn driver_versions_as_vast_compares_them() {
        assert_eq!(driver_number("570.86.05"), Some(570086005));
        assert_eq!(driver_number(" 580.173.02 "), Some(580173002));
        assert_eq!(driver_number("570"), Some(570000000));
        assert_eq!(driver_number("535.86"), Some(535086000));
        for bad in ["", "0", "570..1", "570.86.05.1", "1000.1", "v570", "570.x"] {
            assert_eq!(driver_number(bad), None, "{bad}");
        }
    }

    #[test]
    fn gpu_speeds_take_medians_per_type() {
        let o = |n: &str, bw: f64, dl: f64, p: f64| json!({ "gpu_name": n, "mem_bw": bw, "dlperf": dl, "dph_total": p, "vram_gb": 24.0 });
        let s = gpu_speeds(&[o("RTX 4090", 880.0, 97.0, 0.35), o("RTX 4090", 860.0, 95.0, 0.29), o("RTX 4090", 120.0, 20.0, 0.50), o("H100 SXM", 2876.0, 334.5, 1.6)]);
        assert_eq!(s["RTX 4090"]["offers"], 3);
        assert_eq!(s["RTX 4090"]["mem_bw"], 860.0, "a slow machine does not drag the type down");
        assert_eq!(s["RTX 4090"]["dlperf"], 95.0);
        assert_eq!(s["RTX 4090"]["dph"], 0.29);
        assert_eq!(s["H100 SXM"]["mem_bw"], 2876.0);
        let two = gpu_speeds(&[o("L4", 100.0, 10.0, 0.2), o("L4", 300.0, 30.0, 0.3)]);
        assert_eq!(two["L4"]["mem_bw"], 200.0);
    }

    #[test]
    fn gpu_types_keep_the_smallest_card_and_lowest_price() {
        let o = |n: &str, v: f64, p: f64| json!({ "gpu_name": n, "vram_gb": v, "dph_total": p });
        let t = gpu_types(&[o("RTX 4090", 24.0, 0.40), o("RTX 4090", 24.0, 0.29), o("RTX 4080 laptop", 12.0, 0.28), o("RTX 4080 laptop", 16.0, 0.20), json!({ "gpu_name": "" })]);
        assert_eq!(t.len(), 2);
        assert_eq!(t["RTX 4090"], (24.0, 0.29));
        assert_eq!(t["RTX 4080 laptop"], (12.0, 0.20));
    }

    #[test]
    fn offers_by_gpu_speed_and_value() {
        let o = |id: u64, dph: f64, dl: f64, per: f64| json!({ "id": id, "dph_total": dph, "dlperf": dl, "dlperf_per_dph": per });
        let all = vec![o(1, 0.9, 200.0, 220.0), o(2, 0.4, 90.0, 225.0), o(3, 1.8, 400.0, 222.0)];
        let ids = |v: Vec<Value>| v.iter().map(|x| x["id"].as_u64().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids(rank_offers(all.clone(), "dlperf", 12)), vec![3, 1, 2]);
        assert_eq!(ids(rank_offers(all, "value", 12)), vec![2, 3, 1]);
        let s = offer_summary(&json!({ "id": 5, "dlperf": 106.33559, "dlperf_per_dphtotal": 201.2566, "cuda_max_good": 13.0, "verification": "unverified" }));
        assert_eq!((s["dlperf"].clone(), s["dlperf_per_dph"].clone(), s["cuda"].clone()), (json!(106.3), json!(201.3), json!(13.0)));
        assert_eq!(s["verification"], "unverified");
    }

    #[test]
    fn offer_query_rejects_bad_input() {
        assert!(offer_query(&json!({ "gpuNames": [] })).is_err());
        assert!(offer_query(&json!({ "gpuNames": ["RTX 5090\"; drop"] })).is_err());
        assert!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "numGpus": 0 })).is_err());
        assert!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "disk": 5 })).is_err());
        assert!(offer_query(&json!({ "gpuNames": ["RTX 5090"], "countries": ["USA"] })).is_err());
    }

    #[test]
    fn offer_summary_converts_units() {
        let o = json!({ "id": 62432131, "gpu_name": "RTX PRO 6000 WS", "num_gpus": 1, "gpu_ram": 97887, "dph_total": 1.409,
                        "geolocation": "Texas, US", "inet_down": 350.9, "reliability": 0.98, "reliability2": 0.9845323,
                        "disk_space": 159.0, "direct_port_count": 99, "datacenter": null, "hosting_type": 0,
                        "inet_down_cost": 0.0065, "cpu_cores_effective": 16.0, "cpu_ram": 94143 });
        let s = offer_summary(&o);
        assert_eq!(s["vram_gb"], 96.0);
        assert_eq!(s["ram_gb"], 92.0);
        assert_eq!(s["reliability"], 0.9845323);
        assert_eq!(s["datacenter"], false);
        assert_eq!(s["down_cost"], 0.0065);
        assert_eq!(offer_summary(&json!({ "id": 1, "hosting_type": 1 }))["datacenter"], true);
    }

    #[test]
    fn cloudflare_address_names() {
        assert_eq!(cf_label(" Chat ").unwrap(), "chat");
        assert_eq!(cf_label("my-chat2.").unwrap(), "my-chat2");
        assert!(cf_label("").is_err());
        assert!(cf_label("a.b").unwrap_err().contains("one word"));
        assert!(cf_label("-chat").is_err());
        assert!(cf_label("chat-").is_err());
        assert!(cf_label("ch at").is_err());
        assert!(cf_label("chät").is_err());
        assert!(cf_label(&"a".repeat(64)).is_err());
        assert!(cf_label(&"a".repeat(63)).is_ok());
        assert!(cf_id_ok("023e105f4ecef8ad9ca31a8372d0c353"));
        assert!(cf_id_ok("c1744f8b-faa1-48a4-9e5c-02ac921467fa"));
        assert!(!cf_id_ok("../zones"));
        assert!(!cf_id_ok(""));
        assert_eq!(cf_tunnel_name("chat.example.com"), "vastdeck-chat-example-com");
    }

    #[test]
    fn cloudflare_bodies() {
        let i = cf_ingress("chat.example.com", 8081);
        let rules = i["config"]["ingress"].as_array().unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0]["hostname"], "chat.example.com");
        assert_eq!(rules[0]["service"], "http://127.0.0.1:8081");
        assert_eq!(rules[1], json!({"service": "http_status:404"}));
        let d = cf_dns_record("chat.example.com", "c1744f8b-faa1-48a4-9e5c-02ac921467fa");
        assert_eq!(d["type"], "CNAME");
        assert_eq!(d["content"], "c1744f8b-faa1-48a4-9e5c-02ac921467fa.cfargotunnel.com");
        assert_eq!(d["proxied"], true);
    }

    #[test]
    fn cloudflare_answers() {
        let err = json!({"success": false, "errors": [{"code": 9109, "message": "Invalid access token"}, {"code": 7003, "message": " "}]});
        assert_eq!(cf_error_text(&err).unwrap(), "Invalid access token (9109)");
        assert_eq!(cf_error_text(&json!({"errors": []})), None);
        assert_eq!(cf_error_text(&json!("x")), None);
        let zones = cf_zones(&json!({"result": [
            {"id": "bbbb0000000000000000000000000002", "name": "Zeta.org", "status": "active", "account": {"id": "aaaa0000000000000000000000000001", "name": "Me"}},
            {"id": "bbbb0000000000000000000000000001", "name": "example.com", "status": "pending", "account": {"id": "aaaa0000000000000000000000000001", "name": "Me"}},
            {"id": "../bad", "name": "bad.com", "account": {"id": "aaaa0000000000000000000000000001"}},
            {"id": "bbbb0000000000000000000000000003", "name": "noaccount.com"}
        ]}));
        let names: Vec<&str> = zones.iter().map(|z| z["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["example.com", "zeta.org"]);
        assert_eq!(zones[0]["status"], "pending");
        assert_eq!(zones[0]["account"], "aaaa0000000000000000000000000001");
        assert_eq!(cf_ready_connections(r#"{"status":200,"readyConnections":4,"connectorId":"x"}"#), 4);
        assert_eq!(cf_ready_connections("not json"), 0);
    }

    #[test]
    fn cloudflare_quick_links_and_logs() {
        let line = "2026-12-10T11:01:29Z INF |  https://ontario-now-scholar-app.trycloudflare.com                    |";
        assert_eq!(cf_quick_url(line).unwrap(), "https://ontario-now-scholar-app.trycloudflare.com");
        assert_eq!(cf_quick_url("Requesting new quick Tunnel on trycloudflare.com..."), None);
        assert_eq!(cf_quick_url("see https://www.cloudflare.com/website-terms/ for terms"), None);
        assert_eq!(cf_quick_url("failed: https://api.trycloudflare.com/tunnel"), None);
        assert_eq!(cf_quick_url("https://evil.com/.trycloudflare.com"), None);
        assert_eq!(
            cf_log_parts("2026-12-10T11:01:29Z ERR edge discovery: the DNS query failed event=0"),
            (true, "edge discovery: the DNS query failed event=0".to_string())
        );
        assert_eq!(cf_log_parts("2026-12-10T11:01:29Z INF Starting tunnel"), (false, "Starting tunnel".to_string()));
        assert_eq!(cf_log_parts("Provided Tunnel token is not valid."), (false, "Provided Tunnel token is not valid.".to_string()));
    }

    #[test]
    fn cloudflare_email_lists() {
        assert_eq!(cf_emails("").unwrap(), Vec::<String>::new());
        assert_eq!(cf_emails(" Me@Example.com, friend@example.org;me@example.com\n*@team.example.com ").unwrap(),
                   ["me@example.com", "friend@example.org", "*@team.example.com"]);
        assert!(cf_emails("me").is_err());
        assert!(cf_emails("me@localhost").is_err());
        assert!(cf_emails("a@b..com").is_err());
        assert!(cf_emails("a b@c.com").is_err()); // "a" alone is not an address
        assert!(cf_emails("x@-y.com").is_err());
        assert!(cf_emails(&(0..21).map(|i| format!("u{i}@example.com")).collect::<Vec<_>>().join(",")).is_err());
    }

    #[test]
    fn chat_login_checks_before_going_public() {
        let fresh = json!({"onboarding": true, "status": true, "name": "Open WebUI", "version": "0.7.2", "features": {"auth": true, "enable_signup": true}});
        let (stop, note) = chat_web_check(&fresh);
        assert_eq!(stop.len(), 1);
        assert!(stop[0].contains("first account"));
        assert_eq!(note.len(), 1);
        let ready = json!({"status": true, "name": "Open WebUI", "version": "0.7.2", "features": {"auth": true, "enable_signup": false}});
        assert_eq!(chat_web_check(&ready), (vec![], vec![]));
        let open = json!({"version": "0.7.2", "features": {"auth": false}});
        assert!(chat_web_check(&open).0[0].contains("without a login"));
        let (stop, note) = chat_web_check(&Value::Null);
        assert!(stop.is_empty() && note[0].contains("could not read"));
    }

    #[test]
    fn dotted_versions() {
        assert!(version_at_least("2026.12.0", "2026.9.2"));
        assert!(version_at_least("2026.9.2", "2026.9.2"));
        assert!(!version_at_least("2026.9.1", "2026.9.2"));
        assert!(!version_at_least("2025.11.1", "2026.9.2"));
        assert!(version_at_least("v2027.1", "2026.9.2"));
    }
}
