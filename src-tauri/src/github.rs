//! GitHub for the chat: a sign-in with a code (ghapp.rs) or a pasted token (kept beside
//! the Vast API key, basics.rs), a check of whose it is and what it can do, and the
//! chat's connection to GitHub's own MCP tool server, set up in Open WebUI on this
//! device. On the desktop that connection goes through VastDeck's relay (ghapp.rs), so
//! Open WebUI never holds a GitHub token.
//!
//! A token goes to GitHub, and nowhere else: not to the rented machine, not to the page
//! (it only sees who signed in, or a pasted token's last four characters) and never to
//! the log. A pasted token is in backups and in the cloud locked with a passphrase or
//! the sync code, like the other keys (backup.rs); a sign-in stays on its device.

use crate::basics::{github_token, set_github_token, webui_req};
#[cfg(feature = "desktop")]
use crate::basics::{settings_read, settings_write};
use crate::host::AppHandle;
use crate::{blocking, build_label, log};
use serde_json::{json, Value};

pub(crate) const API: &str = "https://api.github.com";
/// GitHub's remote MCP server. Read-only mode and the toolsets are asked for with
/// the X-MCP-Readonly and X-MCP-Toolsets headers.
pub(crate) const MCP_URL: &str = "https://api.githubcopilot.com/mcp/";
/// VastDeck's connection in Open WebUI; a model names it as "server:mcp:vastdeck-github".
pub(crate) const MCP_ID: &str = "vastdeck-github";
/// The toolsets the page offers. "context" tells the model who it works for.
pub(crate) const TOOLSETS: [&str; 12] =
    ["context", "repos", "issues", "pull_requests", "actions", "code_security", "discussions", "gists", "notifications", "orgs", "users", "projects"];
/// Scopes of a classic token that allow changes, not only reading.
const WRITE_SCOPES: [&str; 16] = [
    "repo", "public_repo", "workflow", "write:packages", "delete:packages", "delete_repo", "admin:org", "write:org", "admin:repo_hook",
    "write:repo_hook", "admin:public_key", "admin:gpg_key", "write:discussion", "gist", "user", "project",
];

/// A GitHub token: fine-grained (github_pat_), classic (ghp_), or from an app.
pub(crate) fn token_ok(t: &str) -> bool {
    ["github_pat_", "ghp_", "gho_", "ghu_"].iter().any(|p| t.starts_with(p))
        && t.len() <= 255
        && t.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn kind_of(t: &str) -> &'static str {
    if t.starts_with("github_pat_") {
        "fine-grained"
    } else if t.starts_with("ghp_") {
        "classic"
    } else {
        "app"
    }
}

/// What the page may know: the sign-in (who, when it renews and ends), the pasted
/// token's kind and last four characters, which of the two the chat uses, and the
/// relay's port (desktop).
pub(crate) fn status(app: &AppHandle) -> Value {
    let signin = crate::ghapp::signin_status(app);
    let mut v = match github_token(app) {
        Some(t) => {
            let hint: String = t.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect();
            json!({ "hasToken": true, "hint": hint, "kind": kind_of(&t) })
        }
        None => json!({ "hasToken": false }),
    };
    v["using"] = if !signin.is_null() { json!("signin") } else if v["hasToken"] == json!(true) { json!("token") } else { Value::Null };
    v["signin"] = signin;
    v["relay"] = json!(crate::ghapp::relay_port());
    v
}

/// The toolsets asked for, only from the known list, in its order.
pub(crate) fn toolsets_ok(asked: &[String]) -> Vec<&'static str> {
    TOOLSETS.iter().copied().filter(|t| asked.iter().any(|a| a == t)).collect()
}

/// The classic scopes that allow changes, from GitHub's X-OAuth-Scopes header.
pub(crate) fn write_scopes(header: &str) -> Vec<String> {
    header.split(',').map(str::trim).filter(|s| WRITE_SCOPES.contains(s) || s.starts_with("admin:") || s.starts_with("write:")).map(str::to_string).collect()
}

/// The JSON of an MCP answer, sent as plain JSON or as server-sent events.
pub(crate) fn mcp_json(body: &str) -> Option<Value> {
    serde_json::from_str::<Value>(body.trim()).ok().or_else(|| {
        body.lines().filter_map(|l| l.strip_prefix("data:")).filter_map(|d| serde_json::from_str::<Value>(d.trim()).ok()).last()
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_status(app: AppHandle) -> Result<Value, String> {
    blocking(move || Ok(status(&app))).await
}

/// Saves the token (an empty one removes it) and answers the new status.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_set_token(app: AppHandle, token: String) -> Result<Value, String> {
    blocking(move || {
        set_github_token(&app, &token)?;
        Ok(status(&app))
    })
    .await
}

/// Whose token it is, when it expires, whether it can change things, and whether
/// GitHub's tool server answers with it (and with how many tools, for the toolsets
/// and the read-only choice given).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_check(app: AppHandle, toolsets: Vec<String>, readonly: bool) -> Result<Value, String> {
    blocking(move || {
        let (token, signed) = crate::ghapp::current_token(&app, false)?.ok_or("Sign in to GitHub or paste a token first.")?;
        let c = crate::vast::client()?;
        let r = c
            .get(format!("{API}/user"))
            .bearer_auth(&token)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send()
            .map_err(|e| format!("Could not reach GitHub: {e}"))?;
        let code = r.status().as_u16();
        if code == 401 {
            return Err(if signed {
                "GitHub no longer accepts the sign-in: VastDeck's access was revoked on GitHub. Sign in to GitHub again.".into()
            } else {
                "GitHub does not accept this token: it was revoked, it has expired, or it was pasted wrong.".into()
            });
        }
        let header = |n: &str| r.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let (scopes, expires) = (header("x-oauth-scopes"), header("github-authentication-token-expiration"));
        let user: Value = r.json().unwrap_or(json!({}));
        if code != 200 {
            return Err(format!("GitHub answered {code}: {}", user["message"].as_str().unwrap_or("no details")));
        }
        let mcp = mcp_check(&token, &toolsets_ok(&toolsets), readonly);
        log(&app, false, format!("GitHub {} checked: {}; tool server {}", if signed { "sign-in" } else { "token" }, user["login"].as_str().unwrap_or("?"),
            if mcp["ok"] == json!(true) { "answers" } else { "does not answer" }));
        Ok(json!({
            "login": user["login"], "name": user["name"], "kind": if signed { "signin" } else { kind_of(&token) },
            // Signed in: where VastDeck's GitHub App is installed, and on which repositories.
            "installs": if signed { crate::ghapp::installs(API, &token) } else { Value::Null },
            "signin": if signed { crate::ghapp::signin_status(&app) } else { Value::Null },
            "expires": if expires.is_empty() { Value::Null } else { json!(expires) },
            "scopes": scopes.split(',').map(str::trim).filter(|s| !s.is_empty()).collect::<Vec<_>>(),
            "writes": write_scopes(&scopes),
            "mcp": mcp,
        }))
    })
    .await
}

/// Starts an MCP session with GitHub's tool server and lists its tools.
fn mcp_check(token: &str, toolsets: &[&str], readonly: bool) -> Value {
    let Ok(c) = crate::vast::client() else { return json!({ "ok": false, "error": "no HTTP client" }) };
    let post = |body: Value, session: Option<&str>| {
        let mut q = c
            .post(MCP_URL)
            .bearer_auth(token)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json");
        if readonly {
            q = q.header("X-MCP-Readonly", "true");
        }
        if !toolsets.is_empty() {
            q = q.header("X-MCP-Toolsets", toolsets.join(","));
        }
        if let Some(s) = session {
            q = q.header("Mcp-Session-Id", s);
        }
        q.body(body.to_string()).send()
    };
    let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "VastDeck", "version": build_label() } } });
    let r = match post(init, None) {
        Ok(r) => r,
        Err(e) => return json!({ "ok": false, "error": format!("Could not reach GitHub's tool server: {e}") }),
    };
    let code = r.status().as_u16();
    let session = r.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
    let body = r.text().unwrap_or_default();
    if code != 200 {
        let why = match code {
            401 => "it does not accept the token".to_string(),
            403 => "the token is not allowed to use it".to_string(),
            _ => format!("it answered {code}"),
        };
        return json!({ "ok": false, "error": format!("GitHub's tool server cannot be used: {why}.") });
    }
    let info = mcp_json(&body).map(|v| v["result"]["serverInfo"].clone()).unwrap_or(Value::Null);
    let _ = post(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }), session.as_deref());
    let tools = post(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }), session.as_deref())
        .ok()
        .and_then(|r| r.text().ok())
        .and_then(|b| mcp_json(&b))
        .and_then(|v| v["result"]["tools"].as_array().map(|a| a.len()));
    json!({ "ok": true, "server": info["name"], "version": info["version"], "tools": tools })
}

/// Adds VastDeck's GitHub connection to Open WebUI on this device (on), or takes it
/// away (off). The page signs in to Open WebUI and gives its sign-in; the GitHub
/// token is added here, so the page never holds it. Other tool servers stay as they
/// are. Only Open WebUI's administrators can use the connection (it gives no access
/// grants), so others who share the chat cannot reach GitHub with the token.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn webui_github(app: AppHandle, port: u16, token: String, on: bool, toolsets: Vec<String>, readonly: bool) -> Result<Value, String> {
    blocking(move || {
        let conn = if on { Some(connection(&app, &toolsets_ok(&toolsets), readonly)?) } else { None };
        // Open WebUI 0.14 calls them connectors; older ones tool_servers.
        let mut path = "/api/v1/configs/connectors";
        let (mut code, mut cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        // An Open WebUI before 0.14 answers a path it does not know with its web page
        // (200, not JSON), and refuses the save (405): only a list counts as connectors.
        if code == 404 || code == 405 || (code == 200 && !cur["TOOL_SERVER_CONNECTIONS"].is_array()) {
            path = "/api/v1/configs/tool_servers";
            (code, cur) = webui_req(&app, port, "GET", path, Some(&token), None)?;
        }
        if code == 401 || code == 403 {
            return Err("Adding GitHub needs an admin account in Open WebUI.".into());
        }
        if code != 200 {
            return Err(format!("Could not read Open WebUI's tool servers ({code})."));
        }
        let mut list: Vec<Value> = cur["TOOL_SERVER_CONNECTIONS"].as_array().cloned().unwrap_or_default();
        let had = list.len();
        list.retain(|c| c["info"]["id"] != json!(MCP_ID));
        if conn.is_none() && list.len() == had {
            // Off, and not there: nothing to change.
            return Ok(json!({ "on": false, "changed": false, "tool": format!("server:mcp:{MCP_ID}") }));
        }
        let relayed = conn.as_ref().map(|c| c["url"] != json!(MCP_URL)).unwrap_or(false);
        if let Some(c) = conn {
            list.push(c);
        }
        let (code, _) = webui_req(&app, port, "POST", path, Some(&token), Some(json!({ "TOOL_SERVER_CONNECTIONS": list })))?;
        if code != 200 {
            return Err(format!("Open WebUI refused the tool servers ({code})."));
        }
        log(&app, false, if on { "GitHub's tools set in the chat on this device" } else { "GitHub's tools taken out of the chat on this device" });
        Ok(json!({ "on": on, "changed": true, "relay": relayed, "tool": format!("server:mcp:{MCP_ID}") }))
    })
    .await
}

/// Open WebUI's connection to GitHub's tools. On the desktop: VastDeck's relay, with
/// the relay's own key; the relay adds the GitHub token and these choices (ghapp.rs).
/// On the phone there is no relay, and Open WebUI gets a pasted token itself (a
/// sign-in renews every 8 hours, which Open WebUI cannot do).
fn connection(app: &AppHandle, sets: &[&str], readonly: bool) -> Result<Value, String> {
    let info = json!({ "id": MCP_ID, "name": "GitHub",
        "description": format!("GitHub's own tools, {}: {}. Set by VastDeck.", if readonly { "read-only" } else { "read and write" },
                               if sets.is_empty() { "GitHub's default toolsets".to_string() } else { sets.join(", ") }) });
    #[cfg(feature = "desktop")]
    {
        crate::ghapp::current_token(app, false)?.ok_or("Sign in to GitHub or paste a token first (Keys for the chat, in Presets).")?;
        let port = crate::ghapp::relay_port().ok_or("VastDeck's relay for GitHub's tools is not running. Start VastDeck again.")?;
        let key = crate::ghapp::relay_key(app)?;
        let mut s = settings_read(app);
        s["github_relay"] = json!({ "readonly": readonly, "toolsets": sets });
        settings_write(app, &s)?;
        Ok(json!({ "url": format!("http://127.0.0.1:{port}/mcp"), "path": "", "type": "mcp", "auth_type": "bearer", "key": key,
                   "headers": null, "config": { "enable": true }, "info": info }))
    }
    #[cfg(not(feature = "desktop"))]
    {
        let gh = github_token(app).ok_or("On the phone, GitHub's tools in the chat need a pasted token (Keys for the chat, in Presets).")?;
        let mut headers = serde_json::Map::new();
        if readonly {
            headers.insert("X-MCP-Readonly".into(), json!("true"));
        }
        if !sets.is_empty() {
            headers.insert("X-MCP-Toolsets".into(), json!(sets.join(",")));
        }
        Ok(json!({ "url": MCP_URL, "path": "", "type": "mcp", "auth_type": "bearer", "key": gh,
                   "headers": if headers.is_empty() { Value::Null } else { Value::Object(headers) }, "config": { "enable": true }, "info": info }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn github_tokens_are_told_apart() {
        assert!(token_ok("github_pat_11ABCDEFG0_abcdefXYZ") && token_ok("ghp_abcdefghijklmnopqrstuvwxyz0123456789"));
        assert!(!token_ok("sk-abc") && !token_ok("ghp_abc def") && !token_ok("ghp_abc-def") && !token_ok(""));
        assert_eq!(kind_of("github_pat_x"), "fine-grained");
        assert_eq!(kind_of("ghp_x"), "classic");
    }

    #[test]
    fn scopes_that_write_are_found() {
        assert_eq!(write_scopes("read:org, repo, read:user"), vec!["repo".to_string()]);
        assert_eq!(write_scopes("read:org, read:user, read:packages"), Vec::<String>::new());
        assert_eq!(write_scopes("admin:enterprise, write:discussion"), vec!["admin:enterprise".to_string(), "write:discussion".to_string()]);
    }

    #[test]
    fn only_known_toolsets_in_their_order() {
        let asked = ["issues".to_string(), "repos".to_string(), "rm -rf".to_string()];
        assert_eq!(toolsets_ok(&asked), vec!["repos", "issues"]);
    }

    #[test]
    fn mcp_answers_as_json_or_events() {
        assert_eq!(mcp_json(r#"{"result":{"serverInfo":{"name":"github"}}}"#).unwrap()["result"]["serverInfo"]["name"], "github");
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{},{}]}}\n\n";
        assert_eq!(mcp_json(sse).unwrap()["result"]["tools"].as_array().unwrap().len(), 2);
        assert!(mcp_json("not json").is_none());
    }
}
