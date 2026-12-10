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
        "image": text(&v["image_uuid"]),
        "addrs": addrs,
    })
}

/// The few fields of a rental offer that the offer list shows.
pub fn offer_summary(v: &Value) -> Value {
    json!({
        "id": num(&v["id"]),
        "gpu_name": text(&v["gpu_name"]),
        "num_gpus": num(&v["num_gpus"]),
        "dph_total": v["dph_total"].as_f64(),
        "geolocation": text(&v["geolocation"]),
        "inet_down": v["inet_down"].as_f64(),
        "reliability": v["reliability2"].as_f64().or(v["reliability"].as_f64()),
        "disk_space": v["disk_space"].as_f64(),
        "direct_port_count": num(&v["direct_port_count"]),
    })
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
}
