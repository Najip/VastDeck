//! Web search for the chat: the keys of search engines (Brave Search and others), kept
//! by the program beside the other keys (settings.json, "search"), a check of each with
//! one small search, and the key sent to Open WebUI on this device when the presets are
//! applied (Open WebUI does the searching). The page sees only which engines have a key
//! and its last 4 characters. In backups and keys sync the keys are locked like the
//! others (backup.rs); they never go to the rented machine or to the log.

use crate::basics::{settings_read, settings_write, webui_req};
use crate::host::AppHandle;
use crate::{blocking, log};
use serde_json::{json, Value};

/// A search engine Open WebUI can use with a key: its id there, its name, and the field
/// for its key in Open WebUI's web search settings. (Google PSE is left out: Google
/// closed its Custom Search JSON API to new customers and ends it on 1 January 2027.)
pub(crate) struct Engine {
    pub id: &'static str,
    pub name: &'static str,
    pub field: &'static str,
}

pub(crate) const ENGINES: [Engine; 7] = [
    Engine { id: "brave", name: "Brave Search", field: "BRAVE_SEARCH_API_KEY" },
    Engine { id: "tavily", name: "Tavily", field: "TAVILY_API_KEY" },
    Engine { id: "kagi", name: "Kagi", field: "KAGI_SEARCH_API_KEY" },
    Engine { id: "serper", name: "Serper", field: "SERPER_API_KEY" },
    Engine { id: "serpapi", name: "SerpApi", field: "SERPAPI_API_KEY" },
    Engine { id: "exa", name: "Exa", field: "EXA_API_KEY" },
    // Not a key but the address of the person's own SearXNG, which can hold a password.
    Engine { id: "searxng", name: "SearXNG (your own)", field: "SEARXNG_QUERY_URL" },
];

pub(crate) fn engine(id: &str) -> Result<&'static Engine, String> {
    ENGINES.iter().find(|e| e.id == id).ok_or_else(|| format!("VastDeck does not know the search engine “{id}”."))
}

/// A key as an engine gives it: 8 to 300 visible characters, no spaces.
pub(crate) fn key_ok(k: &str) -> bool {
    (8..=300).contains(&k.len()) && k.chars().all(|c| c.is_ascii_graphic())
}

/// A SearXNG address: http(s), at most 300 characters, no spaces.
pub(crate) fn url_ok(u: &str) -> bool {
    (u.starts_with("https://") || u.starts_with("http://")) && u.len() <= 300 && u.len() > 10 && u.chars().all(|c| c.is_ascii_graphic())
}

/// What the page may see: per engine, the key's last 4 characters (or the SearXNG host).
pub(crate) fn status_of(s: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for e in &ENGINES {
        let Some(k) = s[e.id]["key"].as_str().filter(|k| !k.is_empty()) else { continue };
        let hint = if e.id == "searxng" {
            k.split("://").nth(1).unwrap_or("").split(['/', '?']).next().unwrap_or("").rsplit('@').next().unwrap_or("").to_string()
        } else {
            k.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()
        };
        out.insert(e.id.into(), json!({ "hint": hint }));
    }
    Value::Object(out)
}

fn keys(app: &AppHandle) -> Value {
    Some(settings_read(app)["search"].clone()).filter(Value::is_object).unwrap_or(json!({}))
}

/// All the keys, as a backup carries them (empty: none).
pub(crate) fn keys_for_backup(app: &AppHandle) -> Value {
    keys(app)
}

/// Puts a backup's keys back, each checked as when typed. Returns how many.
pub(crate) fn restore(app: &AppHandle, from: &Value) -> Result<usize, String> {
    let mut s = settings_read(app);
    let mut kept = keys(app);
    let mut n = 0;
    for e in &ENGINES {
        let k = from[e.id]["key"].as_str().unwrap_or("").trim();
        let good = if e.id == "searxng" { url_ok(k) } else { key_ok(k) };
        if !good {
            continue;
        }
        kept[e.id] = json!({ "key": k });
        n += 1;
    }
    s["search"] = kept;
    settings_write(app, &s)?;
    Ok(n)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn search_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status_of(&keys(&app)))).await
}

/// Saves an engine's key (an empty one removes it).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn search_set_key(app: AppHandle, engine: String, key: String) -> Result<Value, String> {
    blocking(move || {
        let e = self::engine(&engine)?;
        let key = key.trim().to_string();
        let mut s = settings_read(&app);
        let mut all = keys(&app);
        if key.is_empty() {
            if let Some(o) = all.as_object_mut() {
                o.remove(e.id);
            }
        } else {
            if e.id == "searxng" && !url_ok(&key) {
                return Err("That is not the address of a SearXNG: it starts with http:// or https://, like https://search.example.com/search.".into());
            }
            if e.id != "searxng" && !key_ok(&key) {
                return Err(format!("That is not a {} key: paste it whole, without spaces.", e.name));
            }
            all[e.id] = json!({ "key": key });
        }
        s["search"] = all;
        settings_write(&app, &s)?;
        log(&app, false, format!("{} key {}", e.name, if key.is_empty() { "removed" } else { "saved" }));
        Ok(status_of(&keys(&app)))
    })
    .await
}

/// One small search with the saved key ("VastDeck", one result), to see that the
/// engine takes it. Uses one search of the key's allowance (SerpApi: none, its
/// account page is asked instead). { ok, results }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn search_check(app: AppHandle, engine: String) -> Result<Value, String> {
    blocking(move || {
        let e = self::engine(&engine)?;
        let all = keys(&app);
        let key = all[e.id]["key"].as_str().filter(|k| !k.is_empty()).ok_or_else(|| format!("Save a {} key first.", e.name))?.to_string();
        let c = crate::vast::client()?;
        let q = "VastDeck";
        let r = match e.id {
            "brave" => c.get("https://api.search.brave.com/res/v1/web/search").query(&[("q", q), ("count", "1")]).header("X-Subscription-Token", &key).header("Accept", "application/json").send(),
            "tavily" => c.post("https://api.tavily.com/search").bearer_auth(&key).json(&json!({ "query": q, "max_results": 1 })).send(),
            "kagi" => c.post("https://kagi.com/api/v1/search").bearer_auth(&key).json(&json!({ "query": q, "limit": 1 })).send(),
            "serper" => c.post("https://google.serper.dev/search").header("X-API-KEY", &key).json(&json!({ "q": q, "num": 1 })).send(),
            "serpapi" => c.get("https://serpapi.com/account").query(&[("api_key", key.as_str())]).send(),
            "exa" => c.post("https://api.exa.ai/search").bearer_auth(&key).json(&json!({ "query": q, "numResults": 1 })).send(),
            _ => c.get(&key).query(&[("q", q), ("format", "json")]).send(),
        }
        .map_err(|e2| format!("Could not reach {}: {}", e.name, e2.without_url()))?;
        let code = r.status().as_u16();
        let body: Value = r.json().unwrap_or(Value::Null);
        log(&app, false, format!("{} key checked: {}", e.name, code));
        match code {
            200..=299 => {
                let n = ["web.results", "results", "organic", "data"]
                    .iter()
                    .find_map(|p| p.split('.').fold(Some(&body), |v, k| v.and_then(|v| v.get(k))).and_then(Value::as_array).map(Vec::len));
                Ok(json!({ "ok": true, "results": n }))
            }
            401 | 403 if e.id == "searxng" => Err(format!("{} answered {code}: turn on the JSON format in its settings (search: formats: json).", e.name)),
            401 | 403 => Err(format!("{} does not take this key ({code}): check it, and that it is still active.", e.name)),
            422 if e.id == "brave" => Err("Brave Search refused the key (422): paste the subscription token of a Search API plan.".into()),
            429 => Err(format!("{} says the key has no searches left for now (429).", e.name)),
            _ => Err(format!("{} answered {code}.", e.name)),
        }
    })
    .await
}

/// Puts an engine's key into Open WebUI's web search settings on this device (only
/// that field): the page signs in and gives its sign-in, the key comes from here. { set }.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_search(app: AppHandle, port: u16, token: String, engine: String) -> Result<Value, String> {
    blocking(move || {
        let e = self::engine(&engine)?;
        let all = keys(&app);
        let Some(key) = all[e.id]["key"].as_str().filter(|k| !k.is_empty()) else { return Ok(json!({ "set": false })) };
        let mut web = serde_json::Map::new();
        web.insert(e.field.into(), json!(key));
        let (code, _) = webui_req(&app, port, "POST", "/api/v1/retrieval/config/update", Some(&token), Some(json!({ "web": web })))?;
        if code == 401 || code == 403 {
            return Err("Setting the search key needs an admin account in Open WebUI.".into());
        }
        if code != 200 {
            return Err(format!("Open WebUI refused the {} key ({code}).", e.name));
        }
        log(&app, false, format!("{} key set in the chat on this device", e.name));
        Ok(json!({ "set": true }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_addresses_are_checked() {
        assert!(key_ok("BSAabcdefgh123") && !key_ok("short") && !key_ok("has space in it") && !key_ok(""));
        assert!(url_ok("https://search.example.com/search") && url_ok("http://127.0.0.1:8888/search"));
        assert!(!url_ok("ftp://x.example") && !url_ok("search.example.com") && !url_ok("https://a b"));
        assert!(engine("brave").is_ok() && engine("google_pse").is_err() && engine("nope").is_err());
    }

    #[test]
    fn the_page_sees_only_hints() {
        let s = json!({ "brave": { "key": "BSA0123456789abcdWXYZ" }, "kagi": { "key": "kagiABCDEFGH" },
                        "searxng": { "key": "https://me:secret@search.example.com/search?x=1" }, "tavily": { "key": "" } });
        let v = status_of(&s);
        assert_eq!(v["brave"], json!({ "hint": "WXYZ" }));
        assert_eq!(v["kagi"], json!({ "hint": "EFGH" }));
        assert_eq!(v["searxng"], json!({ "hint": "search.example.com" }));
        assert!(v.get("tavily").is_none());
        assert!(!v.to_string().contains("secret") && !v.to_string().contains("BSA0123"));
    }
}
