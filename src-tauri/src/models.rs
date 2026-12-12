//! Model search. Two public catalogs are asked, both without any login:
//!
//! * Hugging Face, for GGUF model files. Ollama can pull those directly as
//!   `hf.co/<owner>/<repository>:<tag>` (https://huggingface.co/docs/hub/ollama).
//! * The Ollama library, to check a model name typed by hand and learn its size.
//!
//! * The UGI Leaderboard, a community benchmark, for the scores shown next to the
//!   models it has rated (see util.rs for how a score is matched to a result).
//!
//! The Vast API key is never sent to any of them.

use crate::util::{
    base_model_of, gguf_choices, split_choices, hf_repo_ok, is_uncensored, leaderboard_rows, manifest_size_gb, ollama_name_parts, ollama_tag_ok, only_split_files, params_b, rated_repo,
    search_summary, Rated, UNCENSORED_SEARCH,
};
use crate::{blocking, log};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use crate::host::AppHandle;

const UGI_CSV: &str = "https://huggingface.co/spaces/DontPlanToEnd/UGI-Leaderboard/resolve/main/ugi-leaderboard-data.csv";

/// The leaderboard's rated models. Downloaded once and kept for six hours (the
/// file is under 1 MB and changes a few times a week at most).
fn ratings(app: &AppHandle) -> Result<Arc<Vec<Rated>>, String> {
    static CACHE: Mutex<Option<(Instant, Arc<Vec<Rated>>)>> = Mutex::new(None);
    if let Ok(c) = CACHE.lock() {
        if let Some((at, rows)) = c.as_ref() {
            if at.elapsed() < Duration::from_secs(6 * 3600) {
                return Ok(rows.clone());
            }
        }
    }
    let fail = |why: String| {
        log(app, false, format!("score list not loaded: {why}"));
        format!("The score list (UGI Leaderboard) could not be loaded: {why}")
    };
    let resp = crate::vast::client()?.get(UGI_CSV).send().map_err(|e| fail(e.without_url().to_string()))?;
    if !resp.status().is_success() {
        return Err(fail(format!("Hugging Face answered {}.", resp.status().as_u16())));
    }
    let rows = leaderboard_rows(&resp.text().map_err(|e| fail(e.without_url().to_string()))?);
    if rows.is_empty() {
        return Err(fail("its format is not the one VastDeck knows.".into()));
    }
    log(app, false, format!("score list loaded: {} rated models", rows.len()));
    let rows = Arc::new(rows);
    if let Ok(mut c) = CACHE.lock() {
        *c = Some((Instant::now(), rows.clone()));
    }
    Ok(rows)
}

const HF: &str = "https://huggingface.co";
const OLLAMA_REGISTRY: &str = "https://registry.ollama.ai";
const MANIFEST: &str = "application/vnd.docker.distribution.manifest.v2+json";

/// What Hugging Face would hand Ollama for `hf.co/<repo>:<tag>`. This is the same
/// address Ollama itself asks, so the answer is exactly what a pull would get:
/// Ok(size in GB) or Err(the reason Hugging Face gives, such as a model that is
/// split over several files).
fn hf_ollama_manifest(app: &AppHandle, repo: &str, tag: &str) -> Result<f64, String> {
    let (code, v) = get_json(app, "Hugging Face", &format!("{HF}/v2/{repo}/manifests/{tag}"), &[], Some(MANIFEST))?;
    if code == 200 {
        return manifest_size_gb(&v).ok_or_else(|| "Hugging Face gave no size for this file.".to_string());
    }
    let why: String = v["error"].as_str().unwrap_or("").split(';').next().unwrap_or("").chars().take(220).collect();
    Err(if why.is_empty() { format!("Hugging Face answered {code}.") } else { why })
}

/// Marks each search hit with whether Ollama can pull it at all: "yes", "no" (the
/// repository only holds models split over several files) or "some" (its default
/// size cannot be pulled but other sizes may). Asked for all hits at once, a few
/// at a time, so the search stays quick.
fn mark_pullable(app: &AppHandle, hits: &mut [Value]) {
    let ids: Vec<String> = hits.iter().map(|h| h["id"].as_str().unwrap_or("").to_string()).collect();
    let mut marks: Vec<&'static str> = vec!["some"; ids.len()];
    for (chunk_no, chunk) in ids.chunks(8).enumerate() {
        let results: Vec<&'static str> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk
                .iter()
                .map(|id| {
                    scope.spawn(move || {
                        if !hf_repo_ok(id) {
                            return "no";
                        }
                        match hf_ollama_manifest(app, id, "latest") {
                            Ok(_) => "yes",
                            Err(e) if e.contains("only contains sharded") => "no",
                            Err(_) => "some",
                        }
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap_or("some")).collect()
        });
        for (i, r) in results.into_iter().enumerate() {
            marks[chunk_no * 8 + i] = r;
        }
    }
    for (h, m) in hits.iter_mut().zip(marks) {
        h["pullable"] = json!(m);
    }
}

/// GET a JSON document. Returns the HTTP status with the parsed body (null when the
/// body is not JSON). Tries twice when the site cannot be reached or answers 5xx.
fn get_json(app: &AppHandle, site: &str, url: &str, query: &[(&str, String)], accept: Option<&str>) -> Result<(u16, Value), String> {
    let client = crate::vast::client()?;
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut req = client.get(url);
        // Gated models: the Hugging Face token, when one is saved, goes to Hugging Face only.
        if url.starts_with(HF) {
            if let Some(t) = crate::basics::hf_token(app) {
                req = req.bearer_auth(t);
            }
        }
        if !query.is_empty() {
            req = req.query(query);
        }
        if let Some(a) = accept {
            req = req.header("Accept", a);
        }
        match req.send() {
            Ok(resp) => {
                let code = resp.status().as_u16();
                if code >= 500 && attempt < 2 {
                    std::thread::sleep(Duration::from_millis(1200));
                    continue;
                }
                let text = resp.text().unwrap_or_default();
                return Ok((code, serde_json::from_str(&text).unwrap_or(Value::Null)));
            }
            Err(e) => {
                if attempt < 2 {
                    std::thread::sleep(Duration::from_millis(1200));
                    continue;
                }
                let e = e.without_url();
                log(app, false, format!("{site} could not be reached: {e}"));
                return Err(format!("Could not reach {site}: {e}"));
            }
        }
    }
}

/// One page of Hugging Face models that have GGUF files, ordered by `sort`
/// ("downloads", "likes" or "trendingScore"), highest first.
fn hf_list(app: &AppHandle, search: &str, sort: &str, limit: u32) -> Result<Vec<Value>, String> {
    let mut q = vec![
        ("filter", "gguf".to_string()),
        ("sort", sort.to_string()),
        ("direction", "-1".to_string()),
        ("limit", limit.to_string()),
    ];
    if !search.is_empty() {
        q.push(("search", search.to_string()));
    }
    log(app, true, format!("model search: \"{search}\""));
    let (code, v) = get_json(app, "Hugging Face", &format!("{HF}/api/models"), &q, None)?;
    if code != 200 {
        return Err(format!("Hugging Face answered {code} to the search."));
    }
    Ok(v.as_array().cloned().unwrap_or_default())
}

/// GGUF uploads of the best-rated models that fit the search words, looked up by
/// each model's name. Without this, a "best scored first" list could only reorder
/// the most downloaded uploads, and well-rated but less known models would never
/// show up.
fn rated_candidates(app: &AppHandle, board: &[Rated], query: &str, abliterated: bool) -> Vec<Value> {
    let lower = query.to_lowercase();
    let words: Vec<&str> = lower.split_whitespace().collect();
    let score = |r: &Rated| if abliterated { r.ugi } else { r.natint };
    let mut top: Vec<&Rated> =
        board.iter().filter(|r| words.iter().all(|w| r.repo.contains(w)) && is_uncensored(&r.repo, &Value::Null) == abliterated).collect();
    top.sort_by(|a, b| score(b).total_cmp(&score(a)));
    top.truncate(10);
    std::thread::scope(|scope| {
        let handles: Vec<_> = top
            .iter()
            .map(|r| scope.spawn(move || hf_list(app, r.name.split('/').nth(1).unwrap_or(""), "downloads", 20).unwrap_or_default()))
            .collect();
        handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
    })
}

/// Searches Hugging Face for chat models in GGUF form.
///
/// `abliterated` picks one of two built-in filters. On: only models whose name or
/// tags mark them as abliterated / uncensored (the search is run once per keyword in
/// util::UNCENSORED_SEARCH and the results are merged). Off: the plain search, with
/// those models taken out.
///
/// `sort` orders the result: "downloads" (the default), "likes", "trending", or
/// "score": models rated by the UGI Leaderboard first, best first (by its UGI score
/// for abliterated models, by its intelligence score for regular ones), then the
/// rest by downloads. Whatever the order, a rated model carries its scores.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn model_search(app: AppHandle, query: String, abliterated: bool, sort: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let q: String = query.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
        let sort = match sort.as_deref() {
            Some("likes") => "likes",
            Some("trending") => "trending",
            Some("score") => "score",
            _ => "downloads",
        };
        let hf_sort = match sort {
            "likes" => "likes",
            "trending" => "trendingScore",
            _ => "downloads",
        };
        // Scores are a bonus for the other orders, but "score" cannot do without them.
        let board = match ratings(&app) {
            Ok(b) => b,
            Err(e) if sort == "score" => return Err(e),
            Err(_) => Arc::new(Vec::new()),
        };
        let mut hits: Vec<Value> = Vec::new();
        if abliterated {
            let lower = q.to_lowercase();
            // The user's own words already name a keyword: one search is enough.
            let words: Vec<&str> = match UNCENSORED_SEARCH.iter().find(|w| lower.contains(**w)) {
                Some(_) => vec![""],
                None => UNCENSORED_SEARCH.to_vec(),
            };
            let mut last_err = None;
            for w in words {
                match hf_list(&app, format!("{q} {w}").trim(), hf_sort, 40) {
                    Ok(list) => hits.extend(list),
                    Err(e) => last_err = Some(e),
                }
            }
            if hits.is_empty() {
                if let Some(e) = last_err {
                    return Err(e);
                }
            }
        } else {
            // Ask for more rows than are shown: the abliterated ones are removed below.
            hits = hf_list(&app, &q, hf_sort, 100)?;
        }
        if sort == "score" {
            hits.extend(rated_candidates(&app, &board, &q, abliterated));
        }
        let mut out: Vec<Value> = Vec::new();
        for h in &hits {
            if let Some(mut s) = search_summary(h) {
                let wanted = s["uncensored"].as_bool().unwrap_or(false) == abliterated;
                if !wanted || out.iter().any(|o| o["id"] == s["id"]) {
                    continue;
                }
                let bases: Vec<String> = s["bases"].as_array().map(|a| a.iter().filter_map(|b| b.as_str().map(String::from)).collect()).unwrap_or_default();
                if let Some(r) = rated_repo(s["id"].as_str().unwrap_or(""), &bases, &board) {
                    s["ugi"] = json!(r.ugi);
                    s["natint"] = json!(r.natint);
                    s["rated_as"] = json!(r.name);
                }
                if let Some(o) = s.as_object_mut() {
                    o.remove("bases");
                }
                out.push(s);
            }
        }
        let num = |s: &Value, k: &str| s[k].as_f64().unwrap_or(-1.0);
        let key = match sort {
            "likes" => "likes",
            "trending" => "trending",
            "score" if abliterated => "ugi",
            "score" => "natint",
            _ => "downloads",
        };
        out.sort_by(|a, b| num(b, key).total_cmp(&num(a, key)).then(num(b, "downloads").total_cmp(&num(a, "downloads"))));
        out.truncate(24);
        mark_pullable(&app, &mut out);
        let rated = out.iter().filter(|s| s["ugi"].is_number()).count();
        log(&app, false, format!("model search ({}, by {sort}): {} result(s), {rated} with a score", if abliterated { "abliterated" } else { "regular" }, out.len()));
        Ok(Value::Array(out))
    })
    .await
}

/// Lists the model files of one Hugging Face repository that Ollama can pull, with
/// their sizes, the name to pull each one by (`ollama`), and the model's context
/// length when the repository states it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn model_files(app: AppHandle, repo: String) -> Result<Value, String> {
    blocking(move || {
        let repo = repo.trim().trim_matches('/').to_string();
        if !hf_repo_ok(&repo) {
            return Err("Ollama cannot pull this repository: its owner or name is not in a form Ollama accepts (for example, a name longer than 80 characters).".into());
        }
        // Context length and whether the model needs a login. Best effort.
        let info_q = [("expand[]", "gguf".to_string()), ("expand[]", "gated".to_string()), ("expand[]", "cardData".to_string()), ("expand[]", "lastModified".to_string())];
        let info = get_json(&app, "Hugging Face", &format!("{HF}/api/models/{repo}"), &info_q, None).map(|(_, v)| v).unwrap_or(Value::Null);
        // A gated model: with a Hugging Face token (Keys for the chat) whose account
        // accepted the model's terms, VastDeck downloads it itself on the instance
        // (app.js, prepScript) instead of Ollama, which cannot sign in for it.
        let gated = &info["gated"];
        let gated = gated.as_bool().unwrap_or(false) || gated.as_str().map(|s| s != "false").unwrap_or(false);
        let token = crate::basics::hf_token(&app).is_some();
        let page = format!("{HF}/{repo}");
        if gated && !token {
            return Err(format!("This model is gated: it needs a Hugging Face login. Add a Hugging Face token under Keys for the chat (Presets tab), accept the model's terms on its page ({page}) with that account, then try again."));
        }
        // With subfolders: very large models often keep each size's parts in a folder.
        let (code, tree) = get_json(&app, "Hugging Face", &format!("{HF}/api/models/{repo}/tree/main"), &[("recursive", "true".to_string())], None)?;
        match code {
            200 => {}
            404 => return Err(format!("There is no model named {repo} on Hugging Face.")),
            401 | 403 if token => return Err(format!("Hugging Face refused your token for this model: accept its terms on its page ({page}) with the same account, then try again.")),
            401 | 403 => return Err("This model needs a Hugging Face login. Add a Hugging Face token under Keys for the chat (Presets tab), then try again.".into()),
            c => return Err(format!("Hugging Face answered {c} for this model.")),
        }
        let mut files = gguf_choices(&tree);
        // Sizes only there in parts: VastDeck joins them on the instance. A size that is
        // also there as one file is taken as that file.
        let have: Vec<String> = files.iter().filter_map(|f| f["quant"].as_str().filter(|q| !q.is_empty()).map(str::to_string)).collect();
        files.extend(split_choices(&tree).into_iter().filter(|f| !f["quant"].as_str().map(|q| have.iter().any(|h| h == q)).unwrap_or(false)));
        if files.is_empty() {
            return Err(if only_split_files(&tree) {
                "This repository only has the model in parts, and no size has all of its parts yet (it may still be uploading). Try again later, or look for another upload.".into()
            } else {
                "No model file that Ollama can pull was found in this repository.".to_string()
            });
        }
        for f in files.iter_mut() {
            f["ollama"] = json!(format!("hf.co/{repo}:{}", f["tag"].as_str().unwrap_or("")));
        }
        // How many weights the model has, from the repository it was made from (best
        // effort): the page uses it to tell a side file from the model when the name
        // gives no size (GLM-4.6 says nothing; its importance matrix is 0.7 GB).
        let params = base_model_of(&info).and_then(|b| {
            let q = [("expand[]", "safetensors".to_string())];
            get_json(&app, "Hugging Face", &format!("{HF}/api/models/{b}"), &q, None).ok().filter(|(c, _)| *c == 200).and_then(|(_, v)| params_b(&v))
        });
        log(&app, false, format!("model files for {repo}: {} choice(s)", files.len()));
        Ok(json!({ "repo": repo, "ctx": info["gguf"]["context_length"].as_u64(), "params": params, "files": files, "gated": gated,
                   "changed": info["lastModified"].as_str().unwrap_or("") }))
    })
    .await
}

/// Confirms that Ollama can pull one file of a Hugging Face repository and
/// returns the name to pull it by and its real download size (the model plus, for
/// models that see images, their projector file).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn model_check(app: AppHandle, repo: String, tag: String) -> Result<Value, String> {
    blocking(move || {
        if !hf_repo_ok(&repo) || !ollama_tag_ok(&tag) {
            return Err("That model name is not in a form Ollama accepts.".into());
        }
        match hf_ollama_manifest(&app, &repo, &tag) {
            Ok(size) => Ok(json!({ "ollama": format!("hf.co/{repo}:{tag}"), "size_gb": size })),
            Err(why) => Err(format!("Ollama cannot pull this file from Hugging Face: {why}")),
        }
    })
    .await
}

/// Checks a model name typed by hand against the Ollama library and returns its
/// download size.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn ollama_lookup(app: AppHandle, name: String) -> Result<Value, String> {
    blocking(move || {
        let name = name.trim().to_string();
        let (ns, model, tag) = ollama_name_parts(&name).ok_or("That is not a valid Ollama model name. It looks like llama3.3:70b or someone/model.")?;
        let url = format!("{OLLAMA_REGISTRY}/v2/{ns}/{model}/manifests/{tag}");
        log(&app, true, format!("ollama library lookup: {ns}/{model}:{tag}"));
        let (code, v) = get_json(&app, "the Ollama library", &url, &[], Some(MANIFEST))?;
        match code {
            200 => {}
            404 => return Err(format!("\"{name}\" was not found in the Ollama library.")),
            c => return Err(format!("The Ollama library answered {c} for \"{name}\".")),
        }
        let size = manifest_size_gb(&v).ok_or("The Ollama library gave no size for this model.")?;
        Ok(json!({ "name": name, "size_gb": size }))
    })
    .await
}


/// The Hugging Face token for gated models: "status" ({has, hint}), "save" (checked
/// with Hugging Face first: {has, hint, name}) or "remove". The token is kept by the
/// program (basics::hf_token); the page only learns its last 4 characters.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn hf_key(app: AppHandle, action: String, token: Option<String>) -> Result<Value, String> {
    blocking(move || {
        let hint = |t: &str| t.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<String>();
        let mut s = crate::basics::settings_read(&app);
        match action.as_str() {
            "status" => {
                let t = crate::basics::hf_token(&app);
                Ok(json!({ "has": t.is_some(), "hint": t.as_deref().map(hint) }))
            }
            "save" => {
                let t = token.unwrap_or_default().trim().to_string();
                if !crate::basics::hf_token_ok(&t) {
                    return Err("That is not a Hugging Face token: it starts with hf_.".into());
                }
                let resp = crate::vast::client()?.get(format!("{HF}/api/whoami-v2")).bearer_auth(&t).send()
                    .map_err(|e| format!("Could not reach Hugging Face: {}", e.without_url()))?;
                if !resp.status().is_success() {
                    return Err(format!("Hugging Face did not accept that token ({}).", resp.status().as_u16()));
                }
                let who: Value = resp.json().unwrap_or(Value::Null);
                s["hf_token"] = json!(t);
                crate::basics::settings_write(&app, &s)?;
                log(&app, false, "Hugging Face token saved");
                Ok(json!({ "has": true, "hint": hint(&t), "name": who["name"].as_str().unwrap_or("") }))
            }
            "remove" => {
                if let Some(o) = s.as_object_mut() {
                    o.remove("hf_token");
                }
                crate::basics::settings_write(&app, &s)?;
                log(&app, false, "Hugging Face token removed");
                Ok(json!({ "has": false, "hint": null }))
            }
            _ => Err("Unknown action.".into()),
        }
    })
    .await
}
