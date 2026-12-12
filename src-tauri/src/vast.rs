//! Thin client for the Vast.ai REST API (https://docs.vast.ai/api-reference).
//! Every call sends the saved API key as a Bearer token. The key itself is never
//! logged; only the method and path are. Endpoints and field names follow the
//! official Vast CLI (github.com/vast-ai/vast-python), which is the reference.

use crate::util::{deposit_summary, gpu_speeds, gpu_types, instance_summary, logs_url_ok, offer_query, offer_summary, rank_offers, rental_price, strip_ansi, template_card, template_hash_ok, create_body, update_body, repair_image, template_body};
use crate::{api_key, blocking, build_label, log};
use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;
use crate::host::AppHandle;

const HOST: &str = "https://console.vast.ai";

/// One HTTP client for the whole run, so connections are reused. Also used for the
/// model catalogs (models.rs); it carries no credentials of its own.
pub(crate) fn client() -> Result<&'static Client, String> {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c);
    }
    let c = Client::builder()
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(30))
        .user_agent(format!("VastDeck/{}", build_label()))
        .build()
        .map_err(|e| format!("Could not start the HTTP client: {e}"))?;
    Ok(CLIENT.get_or_init(|| c))
}

/// Sends one API request with the saved API key. `retry` allows up to three tries
/// when Vast cannot be reached, is rate-limiting (429) or has a server error (5xx).
/// It must be false for the rent call: repeating that one could rent two machines.
fn call(
    app: &AppHandle,
    method: &str,
    path: &str,
    query: &[(&str, String)],
    body: Option<Value>,
    retry: bool,
) -> Result<Value, String> {
    let key = api_key(app)?;
    request(app, method, path, query, body, retry, Some(key))
}

/// Like `call`, for the parts of Vast that are public (the list of GPU names and
/// the offer search): the key is sent when one is saved and left out otherwise, so
/// the GPU chooser already works before an API key has been entered.
fn call_public(
    app: &AppHandle,
    method: &str,
    path: &str,
    query: &[(&str, String)],
    body: Option<Value>,
) -> Result<Value, String> {
    request(app, method, path, query, body, true, api_key(app).ok())
}

fn request(
    app: &AppHandle,
    method: &str,
    path: &str,
    query: &[(&str, String)],
    body: Option<Value>,
    retry: bool,
    key: Option<String>,
) -> Result<Value, String> {
    let client = client()?;
    // Paths are v0 unless they name another API version themselves.
    let url = if path.starts_with("/api/v") { format!("{HOST}{path}") } else { format!("{HOST}/api/v0{path}") };
    let tries = if retry { 3 } else { 1 };
    let mut attempt = 0;
    loop {
        attempt += 1;
        log(app, true, format!("vast api: {method} {path}{}", if attempt > 1 { format!(" (try {attempt})") } else { String::new() }));
        let mut req = match method {
            "GET" => client.get(&url),
            "POST" => client.post(&url),
            "PUT" => client.put(&url),
            "DELETE" => client.delete(&url),
            _ => return Err("unsupported method".into()),
        };
        if let Some(k) = &key {
            req = req.bearer_auth(k);
        }
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(b) = &body {
            req = req.json(b);
        }
        let resp = match req.send() {
            Ok(r) => r,
            Err(e) => {
                if attempt < tries {
                    std::thread::sleep(Duration::from_millis(1500 * attempt as u64));
                    continue;
                }
                // without_url: the address adds nothing for the user.
                let e = e.without_url();
                log(app, false, format!("vast api unreachable on {method} {path}: {e}"));
                return Err(format!("Could not reach Vast.ai: {e}"));
            }
        };
        let status = resp.status();
        let mut code = status.as_u16();
        if (code == 429 || code >= 500) && attempt < tries {
            std::thread::sleep(Duration::from_millis(2000 * attempt as u64));
            continue;
        }
        let text = resp.text().unwrap_or_default();
        let value: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        // Vast answers a wrong or revoked key with 404 and "auth_error". Read as a
        // 404, it would look like "this instance no longer exists" and VastDeck
        // would stop following an instance that still bills. It is a key problem.
        if value["error"].as_str() == Some("auth_error") {
            code = 401;
        }
        if !status.is_success() || value["success"] == json!(false) {
            let msg = value["msg"]
                .as_str()
                .or(value["detail"].as_str())
                .or(value["error"].as_str())
                .or(value["raw"].as_str())
                .unwrap_or("no details")
                .chars()
                .take(300)
                .collect::<String>();
            let hint = match code {
                401 | 403 => " (check the API key)",
                429 => " (too many requests, wait a few seconds)",
                _ => "",
            };
            log(app, false, format!("vast api error {code} on {method} {path}: {msg}"));
            return Err(format!("Vast.ai answered {code}: {msg}{hint}"));
        }
        return Ok(value);
    }
}

fn is_status(err: &str, code: u16) -> bool {
    err.starts_with(&format!("Vast.ai answered {code}:"))
}

/// The account's credit in dollars (None when Vast does not report it). Nothing
/// else from the account record leaves this function.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_user(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let v = call(&app, "GET", "/users/current", &[], None, true)?;
        Ok(json!({ "credit": v["credit"].as_f64() }))
    })
    .await
}

fn list_all(app: &AppHandle) -> Result<Vec<Value>, String> {
    // The v1 list, page by page (the old v0 list is gone: it answers 410).
    let mut rows: Vec<Value> = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..40 {
        let mut q = vec![
            ("select_filters", "{}".to_string()),
            ("order_by", r#"[{"col":"id","dir":"asc"}]"#.to_string()),
            ("limit", "25".to_string()),
        ];
        if let Some(t) = &after {
            q.push(("after_token", t.clone()));
        }
        let v = call(app, "GET", "/api/v1/instances/", &q, None, true)?;
        if let Some(a) = v["instances"].as_array() {
            rows.extend(a.iter().cloned());
        }
        after = match &v["next_token"] {
            Value::String(s) if !s.is_empty() => Some(s.clone()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        };
        if after.is_none() {
            break;
        }
    }
    Ok(rows)
}

/// Lists the account's instances (a short summary of each). Also used to check
/// that the API key works.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_instances(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let rows = list_all(&app)?;
        Ok(Value::Array(rows.iter().map(instance_summary).collect()))
    })
    .await
}

/// One instance, or null when it no longer exists on the account.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_instance(app: AppHandle, id: u64) -> Result<Value, String> {
    blocking(move || match call(&app, "GET", &format!("/instances/{id}/"), &[("owner", "me".to_string())], None, true) {
        Ok(v) if v["instances"].is_object() => Ok(instance_summary(&v["instances"])),
        Ok(_) => Ok(Value::Null),
        Err(e) if is_status(&e, 404) => Ok(Value::Null),
        Err(e) => Err(e),
    })
    .await
}

/// Runs one offer search and returns a short summary of every offer found.
///
/// Vast answers an offer search with a changing sample of the matching offers, not
/// with all of them: the same search sent twice returns partly different machines,
/// and the cheapest one is missing from many answers. So the search is sent a few
/// times at once and the answers are put together (util::rank_offers then orders
/// them). `public`: also works before an API key is saved.
fn search_offers(app: &AppHandle, body: &Value, public: bool) -> Result<Vec<Value>, String> {
    const SAMPLES: usize = 4;
    let answers: Vec<Result<Value, String>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..SAMPLES)
            .map(|_| {
                scope.spawn(move || {
                    if public {
                        call_public(app, "POST", "/bundles/", &[], Some(body.clone()))
                    } else {
                        call(app, "POST", "/bundles/", &[], Some(body.clone()), true)
                    }
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap_or_else(|_| Err("The offer search stopped unexpectedly.".into()))).collect()
    });
    let mut offers = Vec::new();
    let mut failed = None;
    let mut answered = 0;
    for a in answers {
        match a {
            Ok(v) => {
                answered += 1;
                offers.extend(v["offers"].as_array().into_iter().flatten().map(offer_summary));
            }
            Err(e) => failed = Some(e),
        }
    }
    // One answer is enough to go on; only when every try failed is it an error.
    match (answered, failed) {
        (0, Some(e)) => Err(e),
        _ => Ok(offers),
    }
}

/// Searches offers, with the filters and the rental type chosen in the window (see
/// util::offer_query for the fields). Returns a short summary of each offer with its
/// price for that rental type (util::rental_price), in the order asked for.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_search(app: AppHandle, filter: Value) -> Result<Value, String> {
    blocking(move || {
        let body = offer_query(&filter)?;
        let mut found = search_offers(&app, &body, false)?;
        // "Unverified machines too" means machines not yet verified, not those Vast
        // took the verification away from.
        if filter["unverified"].as_bool().unwrap_or(false) {
            found.retain(|o| o["verification"] != "deverified");
        }
        let found = found.iter().filter_map(|o| rental_price(o, &filter)).collect();
        let offers = rank_offers(found, filter["sort"].as_str().unwrap_or("price"), 12);
        log(&app, false, format!("offer search: {} result(s)", offers.len()));
        Ok(Value::Array(offers))
    })
    .await
}

/// Vast's templates, as its own "Select template" shows them: "recommended" (public,
/// no key needed), "mine" (the account's own, public or private) or "hash" (one
/// template by its hash, from a link). Each row goes through util::template_card.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_templates(app: AppHandle, which: String, hash: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let me = if which == "mine" || api_key(&app).is_ok() {
            call(&app, "GET", "/users/current", &[], None, true).ok().and_then(|v| v["id"].as_u64())
        } else {
            None
        };
        let filters = match which.as_str() {
            "recommended" => json!({ "recommended": { "eq": true } }),
            "mine" => json!({ "creator_id": { "eq": me.ok_or("Your own templates need your Vast API key.")? } }),
            "hash" => {
                let h = hash.as_deref().map(str::trim).filter(|h| template_hash_ok(h)).ok_or("That is not a Vast template link or hash.")?;
                json!({ "hash_id": { "eq": h } })
            }
            _ => return Err("Unknown template list.".into()),
        };
        let q = [("select_cols", r#"["*"]"#.to_string()), ("select_filters", filters.to_string())];
        let v = if which == "mine" { call(&app, "GET", "/template/", &q, None, true)? } else { call_public(&app, "GET", "/template/", &q, None)? };
        let mut rows: Vec<Value> = v["templates"].as_array().map(|a| a.iter().filter_map(|t| template_card(t, me)).collect()).unwrap_or_default();
        if which == "mine" {
            rows.reverse();
        }
        rows.truncate(200);
        log(&app, false, format!("templates ({which}): {}", rows.len()));
        Ok(Value::Array(rows))
    })
    .await
}

/// Saves a template from VastDeck's template editor into the Vast account: a new one,
/// or (with its vastId and vastHash) a new version of the one saved before. Answers
/// {id, hash} of the version Vast now has.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_template_save(app: AppHandle, template: Value) -> Result<Value, String> {
    blocking(move || {
        let body = template_body(&template)?;
        let edit = body.get("hash_id").is_some();
        let v = if edit { call(&app, "PUT", "/api/v1/template", &[], Some(body), false)? } else { call(&app, "POST", "/template/", &[], Some(body), false)? };
        if v["success"] == json!(false) {
            return Err(format!("Vast.ai did not save the template: {}", v["msg"].as_str().unwrap_or("no reason given")));
        }
        let t = if v["template"].is_object() { &v["template"] } else { &v };
        let hash = t["hash_id"].as_str().filter(|h| template_hash_ok(h)).ok_or("Vast.ai saved the template but did not say its hash.")?;
        let id = t["id"].as_u64().ok_or("Vast.ai saved the template but did not say its number.")?;
        log(&app, false, format!("template {id} saved to the Vast account ({})", if edit { "new version" } else { "new" }));
        Ok(json!({ "id": id, "hash": hash }))
    })
    .await
}

/// Deletes a template from the Vast account. "Not found" counts as done.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_template_delete(app: AppHandle, id: u64) -> Result<(), String> {
    blocking(move || {
        match call(&app, "DELETE", "/template/", &[], Some(json!({ "template_id": id })), false) {
            Ok(_) => {}
            Err(e) if is_status(&e, 404) => {}
            Err(e) => return Err(e),
        }
        log(&app, false, format!("template {id} deleted from the Vast account"));
        Ok(())
    })
    .await
}

/// Whether an SSH server answers at host:port: connects and reads its greeting
/// ("SSH-2.0-…"), without logging in. For the template editor's test machine.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ssh_probe(host: String, port: u16) -> Result<String, String> {
    blocking(move || {
        use std::io::Read;
        use std::net::ToSocketAddrs;
        if host.is_empty() || host.len() > 253 || !host.chars().all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c)) || port == 0 {
            return Err("Not an address.".into());
        }
        let addr = (host.as_str(), port).to_socket_addrs().map_err(|e| e.to_string())?.next().ok_or("The address did not resolve.")?;
        let mut s = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(8)).map_err(|e| format!("no answer ({e})"))?;
        s.set_read_timeout(Some(Duration::from_secs(8))).ok();
        let mut buf = [0u8; 256];
        let n = s.read(&mut buf).map_err(|e| format!("connected, but nothing was said ({e})"))?;
        let line = String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").trim().chars().take(100).collect::<String>();
        if line.starts_with("SSH-") { Ok(line) } else { Err(format!("connected, but it is not an SSH server ({line})")) }
    })
    .await
}

/// Every GPU model name Vast knows, for the "Other GPU" list. Public: no key needed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_gpu_names(app: AppHandle) -> Result<Value, String> {
    blocking(move || {
        let v = call_public(&app, "GET", "/gpu_names/unique/", &[], None)?;
        let mut names: Vec<String> = v["gpu_names"]
            .as_array()
            .map(|a| a.iter().filter_map(|n| n.as_str()).map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).collect())
            .unwrap_or_default();
        names.sort();
        names.dedup();
        Ok(json!(names))
    })
    .await
}

/// What VastDeck needs to know about the GPU types of a choice before offering it
/// (one type, or several picked in the GPU tree): the memory of one card and the
/// cheapest price each rents for right now. One search covers all of them (merged
/// from a few samples, like the offer search); a type it did not show gets a short
/// search of its own, a few at a time. Types nobody offers right now are left out:
/// [{ name, vram_gb, min_dph }], in the order asked.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_gpu_infos(app: AppHandle, names: Vec<String>) -> Result<Value, String> {
    blocking(move || {
        if names.is_empty() || names.len() > 300 {
            return Err("Choose at least one GPU type.".into());
        }
        let query = |list: &[String], limit: u32| -> Result<Value, String> {
            let mut body = offer_query(&json!({ "gpuNames": list, "disk": 10, "direct": false }))?;
            body["limit"] = json!(limit);
            Ok(body)
        };
        let mut found = gpu_types(&search_offers(&app, &query(&names, 64)?, true)?);
        let missing: Vec<String> = names.iter().filter(|n| !found.contains_key(*n)).cloned().collect();
        for group in missing.chunks(6) {
            let answers: Vec<Vec<Value>> = std::thread::scope(|scope| {
                let handles: Vec<_> = group
                    .iter()
                    .map(|n| {
                        let (app, body) = (&app, query(std::slice::from_ref(n), 5));
                        scope.spawn(move || {
                            body.and_then(|b| call_public(app, "POST", "/bundles/", &[], Some(b)))
                                .map(|v| v["offers"].as_array().into_iter().flatten().map(offer_summary).collect())
                                .unwrap_or_default()
                        })
                    })
                    .collect();
                handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
            });
            for a in answers {
                for (k, v) in gpu_types(&a) {
                    found.entry(k).or_insert(v);
                }
            }
        }
        Ok(json!(names
            .iter()
            .filter_map(|n| found.get(n).map(|(v, p)| json!({ "name": n, "vram_gb": v, "min_dph": p })))
            .collect::<Vec<_>>()))
    })
    .await
}

/// How each GPU type does for AI right now, from Vast's own measurements on the
/// offers up (see util::gpu_speeds): { name: { offers, mem_bw, dlperf, dph, vram_gb } },
/// types nobody offers left out. The names go in batches of a few (the page sends
/// them in the tree's order, so a batch is mostly one family), searched a few at a
/// time; a type its batch did not show gets a short search of its own.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_gpu_speeds(app: AppHandle, names: Vec<String>) -> Result<Value, String> {
    blocking(move || {
        if names.is_empty() || names.len() > 300 {
            return Err("No GPU types to compare.".into());
        }
        let run = |batches: Vec<Vec<String>>, limit: u32| -> Vec<Value> {
            let mut offers = Vec::new();
            for round in batches.chunks(6) {
                let answers: Vec<Vec<Value>> = std::thread::scope(|scope| {
                    let handles: Vec<_> = round
                        .iter()
                        .map(|list| {
                            let app = &app;
                            let body = offer_query(&json!({ "gpuNames": list, "disk": 10, "direct": false })).map(|mut b| {
                                b["limit"] = json!(limit);
                                b
                            });
                            scope.spawn(move || {
                                body.and_then(|b| call_public(app, "POST", "/bundles/", &[], Some(b)))
                                    .map(|v| v["offers"].as_array().into_iter().flatten().map(offer_summary).collect())
                                    .unwrap_or_default()
                            })
                        })
                        .collect();
                    handles.into_iter().map(|h| h.join().unwrap_or_default()).collect()
                });
                offers.extend(answers.into_iter().flatten());
            }
            offers
        };
        // Vast answers with a sample of the matching offers: each batch is asked
        // twice, and an offer seen twice counts once.
        let batches: Vec<Vec<String>> = names.chunks(6).flat_map(|c| [c.to_vec(), c.to_vec()]).collect();
        let mut offers = run(batches, 64);
        let seen: std::collections::HashSet<String> = offers.iter().filter_map(|o| o["gpu_name"].as_str().map(str::to_string)).collect();
        let missing: Vec<Vec<String>> = names.iter().filter(|n| !seen.contains(*n)).take(40).map(|n| vec![n.clone()]).collect();
        offers.extend(run(missing, 5));
        let mut ids = std::collections::HashSet::new();
        offers.retain(|o| o["id"].as_u64().is_none_or(|id| ids.insert(id)));
        Ok(gpu_speeds(&offers))
    })
    .await
}

/// Rents an offer. Returns the new instance id. This is the call that starts billing,
/// so it is sent exactly once (never retried). `price`: a bid per machine in $/hour,
/// which makes it an interruptible instance; none rents it on demand.
#[cfg_attr(feature = "desktop", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn vast_create(
    app: AppHandle,
    offer_id: u64,
    disk: u32,
    image: String,
    onstart: String,
    env: Value,
    label: String,
    price: Option<f64>,
    template: Option<String>,
    runtype: Option<String>,
) -> Result<u64, String> {
    blocking(move || {
        let template = template.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
        if template.as_deref().is_some_and(|t| !template_hash_ok(t)) {
            return Err("That is not a Vast template.".into());
        }
        if !(8..=4000).contains(&disk) {
            return Err("Disk size is out of range.".into());
        }
        if price.is_some_and(|p| !(p.is_finite() && (0.001..=128.0).contains(&p))) {
            return Err("The bid is out of range.".into());
        }
        if !env.is_object() {
            return Err("The settings for the instance are not in the expected form.".into());
        }
        let body = create_body(&image, disk, &label, &env, &onstart, price, template.as_deref(), runtype.as_deref());
        let how = price.map(|p| format!(", bid ${p:.3}/hr")).unwrap_or_default();
        log(&app, false, format!("renting offer {offer_id} ({disk} GB disk, image {image}{how})"));
        let v = call(&app, "PUT", &format!("/asks/{offer_id}/"), &[], Some(body), false)?;
        let id = v["new_contract"].as_u64().ok_or("Vast.ai did not return an instance id.")?;
        log(&app, false, format!("instance {id} created"));
        Ok(id)
    })
    .await
}

/// Prepays credit to an instance, which makes it a reserved instance: the host's
/// discount for that long applies to its hourly price. Money moves, so it is sent
/// exactly once (never retried). Answers Vast's figures: { months, discount }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_prepay(app: AppHandle, id: u64, amount: f64) -> Result<Value, String> {
    blocking(move || {
        if !(amount.is_finite() && (1.0..=100_000.0).contains(&amount)) {
            return Err("The prepayment is out of range.".into());
        }
        let amount = (amount * 100.0).round() / 100.0;
        log(&app, false, format!("instance {id}: prepaying ${amount:.2}"));
        let v = call(&app, "PUT", &format!("/instances/prepay/{id}/"), &[], Some(json!({ "amount": amount })), false)?;
        if v["success"].as_bool() == Some(false) {
            let why = v["msg"].as_str().or(v["error"].as_str()).unwrap_or("no reason given");
            return Err(format!("Vast.ai did not take the prepayment: {why}"));
        }
        let r = json!({ "months": v["timescale"].as_f64(), "discount": v["discount_rate"].as_f64() });
        log(&app, false, format!("instance {id}: prepaid ${amount:.2}, {r}"));
        Ok(r)
    })
    .await
}

/// A reserved instance's deposit (util::deposit_summary), or null when it has none.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_deposit(app: AppHandle, id: u64) -> Result<Value, String> {
    blocking(move || match call(&app, "GET", &format!("/instances/balance/{id}/"), &[], None, true) {
        Ok(v) => Ok(deposit_summary(&v)),
        Err(e) if is_status(&e, 404) => Ok(Value::Null),
        Err(e) => Err(e),
    })
    .await
}

/// Restarts an instance's container ("reboot") or makes it again from a freshly
/// pulled image ("recycle", which deletes what was on its disk). Either way the
/// instance keeps its machine and its place on the GPU, so a reserved one stays
/// reserved. Sent once.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_restart(app: AppHandle, id: u64, fresh: bool) -> Result<(), String> {
    blocking(move || {
        let what = if fresh { "recycle" } else { "reboot" };
        let v = call(&app, "PUT", &format!("/instances/{what}/{id}/"), &[], Some(json!({})), false)?;
        if v["success"].as_bool() == Some(false) {
            return Err(format!("Vast.ai did not {what} it: {}", v["msg"].as_str().or(v["error"].as_str()).unwrap_or("no reason given")));
        }
        log(&app, false, format!("instance {id}: {what} asked"));
        Ok(())
    })
    .await
}

/// The last lines of an instance's log (the container's output, or with `daemon`
/// Vast's own log for it on the machine), read without SSH. Vast prepares the log
/// and answers an address to fetch it from; it can take a few seconds to appear.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_logs(app: AppHandle, id: u64, tail: u32, daemon: bool) -> Result<String, String> {
    blocking(move || {
        let mut body = json!({ "tail": tail.clamp(10, 2000).to_string() });
        if daemon {
            body["daemon_logs"] = json!("true");
        }
        let v = call(&app, "PUT", &format!("/instances/request_logs/{id}/"), &[], Some(body), true)?;
        let url = v["result_url"].as_str().filter(|u| logs_url_ok(u)).ok_or_else(|| {
            format!("Vast.ai did not give the log: {}", v["msg"].as_str().unwrap_or("no address in its answer"))
        })?;
        let c = client()?;
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(500));
            let Ok(r) = c.get(url).send() else { continue };
            if r.status().is_success() {
                let mut t = r.text().map_err(|e| format!("Could not read the log: {e}"))?;
                // At most the last 200 KB, without colour codes and empty lines.
                if t.len() > 200_000 {
                    let mut cut = t.len() - 200_000;
                    while !t.is_char_boundary(cut) {
                        cut += 1;
                    }
                    t = t[cut..].to_string();
                }
                let lines: Vec<String> = t.lines().map(strip_ansi).filter(|l| !l.trim().is_empty()).collect();
                return Ok(lines.join("\n"));
            }
        }
        Err("The log was not ready after 10 seconds. Try again in a moment.".into())
    })
    .await
}

/// Gives an instance a new onstart script and has Vast recreate it with it, on
/// the same machine and without SSH (Vast's "update instance"). VastDeck uses it to
/// repair SSH on an instance whose image came without it (see the page's sshRepair).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_update_onstart(app: AppHandle, id: u64, onstart: String) -> Result<(), String> {
    blocking(move || {
        if onstart.trim().is_empty() || onstart.len() > 16_000 {
            return Err("The start-up script is empty or too long.".into());
        }
        // Vast wants the image with it ("image must be a str"): the one the instance runs.
        let cur = call(&app, "GET", &format!("/instances/{id}/"), &[("owner", "me".to_string())], None, true)?;
        let image = cur["instances"]["image_uuid"].as_str().map(str::trim).filter(|i| !i.is_empty())
            .ok_or("Vast.ai did not say which image the instance runs, so it cannot be made again.")?.to_string();
        let image = repair_image(&image).to_string();
        let v = call(&app, "PUT", &format!("/instances/update_template/{id}/"), &[], Some(update_body(id, &image, &onstart)), false)?;
        if v["success"] == json!(false) {
            return Err(format!("Vast.ai did not take the new start-up script: {}", v["msg"].as_str().unwrap_or("no reason given")));
        }
        log(&app, false, format!("instance {id}: new onstart, image {image}, recreated by Vast"));
        Ok(())
    })
    .await
}

/// state is "running" or "stopped".
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_set_state(app: AppHandle, id: u64, state: String) -> Result<(), String> {
    blocking(move || {
        if state != "running" && state != "stopped" {
            return Err("Unknown state.".into());
        }
        call(&app, "PUT", &format!("/instances/{id}/"), &[], Some(json!({ "state": state })), true)?;
        log(&app, false, format!("instance {id}: asked for state {state}"));
        Ok(())
    })
    .await
}

/// Destroys an instance. "Not found" counts as done: it is already gone.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_destroy(app: AppHandle, id: u64) -> Result<(), String> {
    blocking(move || {
        match call(&app, "DELETE", &format!("/instances/{id}/"), &[], Some(json!({})), true) {
            Ok(_) => {}
            Err(e) if is_status(&e, 404) => {}
            Err(e) => return Err(e),
        }
        log(&app, false, format!("instance {id} destroyed"));
        Ok(())
    })
    .await
}

/// Adds this PC's public SSH key to the Vast account. "Already exists" is fine.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_add_key(app: AppHandle, pubkey: String) -> Result<String, String> {
    blocking(move || {
        let pubkey = pubkey.trim().to_string();
        if !pubkey.starts_with("ssh-") {
            return Err("That is not a public SSH key.".into());
        }
        // Skip the upload when the account already has this key.
        if let Ok(existing) = call(&app, "GET", "/ssh/", &[], None, true) {
            let body = pubkey.split_whitespace().nth(1).unwrap_or("");
            if !body.is_empty() && existing.to_string().contains(body) {
                return Ok("already on the account".into());
            }
        }
        call(&app, "POST", "/ssh/", &[], Some(json!({ "ssh_key": pubkey })), false)?;
        log(&app, false, "public SSH key added to the Vast account");
        Ok("added".into())
    })
    .await
}

/// Attaches the public key to one instance (covers instances created before the key).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn vast_attach_key(app: AppHandle, id: u64, pubkey: String) -> Result<(), String> {
    blocking(move || {
        call(&app, "POST", &format!("/instances/{id}/ssh/"), &[], Some(json!({ "ssh_key": pubkey.trim() })), false)?;
        log(&app, false, format!("public SSH key attached to instance {id}"));
        Ok(())
    })
    .await
}
