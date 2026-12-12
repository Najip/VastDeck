//! The Android command-line program behind the KernelSU WebUI module.
//!
//! The WebUI runs no Rust of its own: for each step it runs this program as root
//! (KernelSU's ksu.exec / ksu.spawn) and reads JSON back. The program uses the same
//! code as the desktop app. What a window would hold between steps lives in files
//! in VastDeck's folder (/data/adb/vastdeck, readable by root only):
//!
//!   settings.json   the Vast API key
//!   .ssh/           VastDeck's own SSH key and the hosts it has seen
//!   vastdeck.log    the log (log.json: on/off and level)
//!   jobs/<id>.pid   the ssh of a running instance script, so Cancel can stop it
//!   tunnel.json     the tunnel that should be open; the keeper holds it open
//!   tunnel.state    what the keeper reports back (see `keeper`)
//!   keeper.pid      the keeper's process
//!   cloudflare.json the Cloudflare API token and the web address (cloudflare.rs)
//!   cloudflare.want the chat on the web, wanted while the tunnel is open; the
//!                   keeper runs cloudflared for it (cloudflare.state, cloudflared.pid,
//!                   cloudflared.log)
//!
//! Usage:
//!   vastdeck-cli call <command> [<arguments: JSON, base64>]   one step: one JSON
//!       line back, {"ok": value} or {"err": "message"}
//!   vastdeck-cli run <{host, port, script, id}: JSON, base64>  an instance script:
//!       {"started":true}, then {"ev":"vd-out","p":{..}} lines, then
//!       {"ev":"vd-done","p":{"id":..,"code":..}}
//!   vastdeck-cli keeper     holds the tunnel open (started by tunnel_start, and at boot)
//!   vastdeck-cli boot       run once at boot by the module's service.sh
//!   vastdeck-cli version

use crate::ssh::{base_args, free_port, lan_ip, ssh_bin, TunnelInfo};
use crate::util::{base64_decode, cf_log_parts, cf_quick_url, cloudflared_version, gki_candidates, url_ok_to_open};
use crate::basics::{local_http_ready, presets_save, settings_set_key, settings_status, webui_call, webui_compaction, webui_login_saved, webui_signin};
use crate::{api_key, backup, build_label, cloud, cloudflare, ghapp, github, search, downloads_dir, epoch_secs, log, models, ssh, utc_parts, vast, AppState};
use host::{AppHandle, Inner};
use serde_json::{json, Value};
use std::future::Future;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

const DEFAULT_HOME: &str = "/data/adb/vastdeck";
const LOG_FILE: &str = "vastdeck.log";
const LOG_MAX_BYTES: u64 = 1 << 20;

pub mod host {
    //! The command-line program's stand-in for Tauri's app handle (see host.rs).
    use crate::AppState;
    use serde::Serialize;
    use std::any::Any;
    use std::io::Write;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Condvar, Mutex};

    pub struct Inner {
        pub(super) state: AppState,
        pub(super) home: PathBuf,
        pub(super) bin: PathBuf,
        /// Finished instance scripts (id, exit code), for `run` to wait on.
        pub(super) done: Mutex<Vec<(String, i32)>>,
        pub(super) done_cv: Condvar,
        /// True for runs nobody reads (keeper, boot): events are not printed.
        pub(super) quiet: bool,
    }

    #[derive(Clone)]
    pub struct AppHandle(pub(super) Arc<Inner>);

    impl AppHandle {
        pub fn home(&self) -> &Path {
            &self.0.home
        }
        pub fn bin_dir(&self) -> &Path {
            &self.0.bin
        }
    }

    pub trait Manager {
        fn state<T: Any + Send + Sync>(&self) -> &T;
    }

    impl Manager for AppHandle {
        fn state<T: Any + Send + Sync>(&self) -> &T {
            (&self.0.state as &dyn Any).downcast_ref::<T>().expect("VastDeck keeps one AppState")
        }
    }

    pub trait Emitter {
        fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) -> Result<(), String>;
    }

    impl Emitter for AppHandle {
        /// Events become JSON lines on standard output, which the WebUI reads.
        fn emit<S: Serialize + Clone>(&self, event: &str, payload: S) -> Result<(), String> {
            if event == "vd-log" {
                return Ok(()); // the WebUI reads the log from its file
            }
            let p = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
            if !self.0.quiet {
                let mut out = std::io::stdout().lock();
                let _ = writeln!(out, "{}", serde_json::json!({ "ev": event, "p": p }));
                let _ = out.flush();
            }
            if event == "vd-done" {
                let id = p["id"].as_str().unwrap_or("").to_string();
                let code = p["code"].as_i64().unwrap_or(-1) as i32;
                if let Ok(mut d) = self.0.done.lock() {
                    d.push((id, code));
                }
                self.0.done_cv.notify_all();
            }
            Ok(())
        }
    }
}

/// Runs an async command function to its end. They never wait on anything (the
/// command-line `blocking` runs its work at once), so a simple loop is enough.
fn block_on<F: Future>(f: F) -> F::Output {
    let mut f = std::pin::pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
        std::thread::yield_now();
    }
}

pub fn main() {
    let args: Vec<String> = std::env::args().collect();
    let cmd = args.get(1).cloned().unwrap_or_default();
    let home = std::env::var_os("VASTDECK_HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(DEFAULT_HOME));
    let bin = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_default();
    // The shared SSH code finds VastDeck's key and the module's own ssh through these.
    std::env::set_var("VASTDECK_HOME", &home);
    std::env::set_var("VASTDECK_BIN_DIR", &bin);
    // HTTPS also trusts the phone's own certificate store (where Android keeps it).
    if std::env::var_os("SSL_CERT_DIR").is_none() {
        if let Some(d) = ["/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts"].iter().find(|d| Path::new(d).is_dir()) {
            std::env::set_var("SSL_CERT_DIR", d);
        }
    }
    if std::fs::create_dir_all(&home).is_ok() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700));
    }
    let lj: Value = std::fs::read_to_string(home.join("log.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    let app = AppHandle(Arc::new(Inner {
        state: AppState::new(lj["enabled"].as_bool().unwrap_or(true), lj["diagnostic"].as_bool().unwrap_or(false)),
        home,
        bin,
        done: Mutex::new(Vec::new()),
        done_cv: Condvar::new(),
        quiet: cmd != "call" && cmd != "run",
    }));
    let code = match cmd.as_str() {
        "call" => call(&app, args.get(2).map(String::as_str).unwrap_or(""), args.get(3).map(String::as_str)),
        "run" => run(&app, args.get(2).map(String::as_str)),
        "keeper" => keeper(&app),
        "boot" => boot(&app),
        "version" => {
            println!("{}", build_label());
            0
        }
        _ => {
            eprintln!("usage: vastdeck-cli call <command> [<base64 JSON>] | run <base64 JSON> | keeper | boot | version");
            2
        }
    };
    std::process::exit(code);
}

fn decode_args(b64: Option<&str>) -> Result<Value, String> {
    let Some(b) = b64.filter(|b| !b.is_empty()) else { return Ok(json!({})) };
    let bytes = base64_decode(b).ok_or("The arguments are not valid base64.")?;
    let v: Value = serde_json::from_slice(&bytes).map_err(|e| format!("The arguments are not valid JSON: {e}"))?;
    if v.is_object() {
        Ok(v)
    } else {
        Err("The arguments must be a JSON object.".into())
    }
}

/// A list of strings argument; anything else in it is left out.
fn str_list(a: &Value, k: &str) -> Vec<String> {
    a[k].as_array().map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

fn arg_str(a: &Value, k: &str) -> Result<String, String> {
    a[k].as_str().map(str::to_string).ok_or_else(|| format!("Missing argument: {k}"))
}
fn arg_u64(a: &Value, k: &str) -> Result<u64, String> {
    a[k].as_u64().ok_or_else(|| format!("Missing or bad number: {k}"))
}
fn arg_u16(a: &Value, k: &str) -> Result<u16, String> {
    arg_u64(a, k).and_then(|n| u16::try_from(n).map_err(|_| format!("Not a port number: {k}")))
}

fn to_json<T: serde::Serialize>(r: Result<T, String>) -> Result<Value, String> {
    r.and_then(|v| serde_json::to_value(v).map_err(|e| e.to_string()))
}

/// One step for the WebUI: always exactly one line of JSON on standard output.
fn call(app: &AppHandle, name: &str, b64: Option<&str>) -> i32 {
    let result = decode_args(b64).and_then(|a| {
        if name != "app_info" {
            gate(app)?;
        }
        dispatch(app, name, &a)
    });
    let line = match result {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": e }),
    };
    println!("{line}");
    0
}

/// The commands the window's app.js calls, by the same names and with the same
/// arguments as the desktop app's (camelCase, as Tauri hands them over).
fn dispatch(app: &AppHandle, name: &str, a: &Value) -> Result<Value, String> {
    let h = || app.clone();
    match name {
        "app_info" => Ok(app_info(app)),
        "detect_specs" => Ok(json!({ "cores": 0, "ram_gb": 0, "os": "android", "arch": std::env::consts::ARCH })),
        "close_guard" | "app_quit" => Ok(Value::Null),
        "open_url" => open_url(app, &arg_str(a, "url")?).map(|_| Value::Null),
        "local_http_ready" => to_json(block_on(local_http_ready(arg_u16(a, "port")?))),
        "webui_signin" => to_json(block_on(webui_signin(h(), arg_u16(a, "port")?, arg_str(a, "email")?, a["password"].as_str().unwrap_or("").to_string(), a["remember"].as_bool()))),
        "hf_key" => to_json(block_on(crate::models::hf_key(h(), arg_str(a, "action")?, a["token"].as_str().map(str::to_string)))),
        "webui_login_saved" => to_json(block_on(webui_login_saved(h()))),
        "webui_call" => to_json(block_on(webui_call(
            h(),
            arg_u16(a, "port")?,
            arg_str(a, "method")?,
            arg_str(a, "path")?,
            a["token"].as_str().map(str::to_string),
            Some(a["body"].clone()).filter(|b| !b.is_null()),
        ))),
        "presets_save" => to_json(block_on(presets_save(h(), arg_str(a, "text")?))),
        "settings_status" => to_json(block_on(settings_status(h()))),
        "settings_set_key" => to_json(block_on(settings_set_key(h(), arg_str(a, "key")?))),
        "log_config" => log_config(app, a["enabled"].as_bool().unwrap_or(true), a["diagnostic"].as_bool().unwrap_or(false)),
        "log_get" => Ok(json!(log_since(app, 0).0)),
        "log_since" => {
            let (lines, next) = log_since(app, a["from"].as_u64().unwrap_or(0));
            Ok(json!({ "lines": lines, "next": next }))
        }
        "log_clear" => {
            let _ = std::fs::write(app.home().join(LOG_FILE), "");
            Ok(Value::Null)
        }
        "log_save" => log_save(app).map(Value::String),
        "ssh_status" => to_json(block_on(ssh::ssh_status(h()))),
        "ensure_key" => to_json(block_on(ssh::ensure_key(h()))),
        "install_ssh" => to_json(block_on(ssh::install_ssh(h()))),
        "ssh_forget" => to_json(block_on(ssh::ssh_forget(h(), arg_str(a, "host")?, arg_u16(a, "port")?))),
        "ssh_test" => to_json(block_on(ssh::ssh_test(h(), arg_str(a, "host")?, arg_u16(a, "port")?))),
        "remote_cancel" => Ok(json!(ssh::remote_cancel(h(), arg_str(a, "id")?))),
        "remote_run" => Err("Instance scripts are run with `vastdeck-cli run`.".into()),
        "tunnel_start" => tunnel_start(app, a),
        "tunnel_stop" => {
            tunnel_stop(app);
            Ok(Value::Null)
        }
        "tunnel_status" => Ok(json!(tunnel_status(app))),
        // No firewall rule to remove on Android.
        "lan_rule_remove" => Ok(json!(false)),
        "cloudflared_status" => Ok(cloudflared_status(app)),
        "cf_status" => to_json(block_on(cloudflare::cf_status(h()))),
        "cf_set_token" => to_json(block_on(cloudflare::cf_set_token(h(), arg_str(a, "token")?))),
        "cf_forget_token" => to_json(block_on(cloudflare::cf_forget_token(h()))),
        "cf_zones" => to_json(block_on(cloudflare::cf_zones(h()))),
        "cf_setup" => to_json(block_on(cloudflare::cf_setup(h(), arg_str(a, "zoneId")?, arg_str(a, "name")?, arg_u16(a, "port")?))),
        "cf_remove" => to_json(block_on(cloudflare::cf_remove(h()))),
        "cf_check_chat" => to_json(block_on(cloudflare::cf_check_chat(arg_u16(a, "port")?))),
        "cf_start" => to_json(block_on(cloudflare::cf_start(
            h(),
            arg_str(a, "mode")?,
            arg_u16(a, "port")?,
            a["emails"].as_str().unwrap_or("").to_string(),
        ))),
        "cf_stop" => to_json(block_on(cloudflare::cf_stop(h()))),
        "backup_save" => to_json(block_on(backup::backup_save(h(), a["settings"].clone(), a["passphrase"].as_str().unwrap_or("").to_string(), a["words"].as_bool()))),
        "backup_words" => to_json(block_on(backup::backup_words(arg_str(a, "action")?, a["text"].as_str().map(str::to_string)))),
        "backup_list" => to_json(block_on(backup::backup_list(h()))),
        "backup_read" => to_json(block_on(backup::backup_read(h(), a["path"].as_str().map(str::to_string), a["text"].as_str().map(str::to_string)))),
        "backup_restore" => to_json(block_on(backup::backup_restore(h(), arg_str(a, "text")?, a["passphrase"].as_str().unwrap_or("").to_string()))),
        "cloud_status" => to_json(block_on(cloud::cloud_status(h()))),
        "gdrive_connect" => to_json(block_on(cloud::gdrive_connect(
            h(),
            a["clientId"].as_str().unwrap_or("").to_string(),
            a["clientSecret"].as_str().unwrap_or("").to_string(),
        ))),
        "gdrive_disconnect" => to_json(block_on(cloud::gdrive_disconnect(h()))),
        "cloud_peek" => to_json(block_on(cloud::cloud_peek(h()))),
        "cloud_push" => to_json(block_on(cloud::cloud_push(
            h(),
            a["settings"].clone(),
            a["base"].as_str().unwrap_or("").to_string(),
            a["force"].as_bool().unwrap_or(false),
        ))),
        "cloud_pull" => to_json(block_on(cloud::cloud_pull(h()))),
        "cloud_keys" => to_json(block_on(cloud::cloud_keys(h(), a["on"].as_bool().unwrap_or(false), a["code"].as_str().unwrap_or("").to_string()))),
        "cloud_code" => to_json(block_on(cloud::cloud_code(h()))),
        "cloud_take_keys" => to_json(block_on(cloud::cloud_take_keys(h()))),
        "cloud_pair_wait" => to_json(block_on(cloud::cloud_pair_wait(h()))),
        "github_status" => to_json(block_on(github::github_status(h()))),
        "github_signin_start" => to_json(block_on(ghapp::github_signin_start(h(), arg_str(a, "client")?))),
        "github_signin_wait" => to_json(block_on(ghapp::github_signin_wait(h()))),
        "github_signin_cancel" => to_json(block_on(ghapp::github_signin_cancel(h()))),
        "github_renew" => to_json(block_on(ghapp::github_renew(h()))),
        "github_signout" => to_json(block_on(ghapp::github_signout(h()))),
        "webui_compaction" => to_json(block_on(webui_compaction(
            h(),
            arg_u16(a, "port")?,
            arg_str(a, "token")?,
            a["on"].as_bool().unwrap_or(false),
            a["model"].as_str().unwrap_or("").to_string(),
            a["threshold"].as_u64().unwrap_or(0) as u32,
            a["keep"].as_u64().unwrap_or(40) as u32,
        ))),
        "search_status" => to_json(block_on(search::search_status(h()))),
        "search_set_key" => to_json(block_on(search::search_set_key(h(), arg_str(a, "engine")?, a["key"].as_str().unwrap_or("").to_string()))),
        "search_check" => to_json(block_on(search::search_check(h(), arg_str(a, "engine")?))),
        "webui_search" => to_json(block_on(search::webui_search(h(), arg_u16(a, "port")?, arg_str(a, "token")?, arg_str(a, "engine")?))),
        "github_set_token" => to_json(block_on(github::github_set_token(h(), arg_str(a, "token")?))),
        "github_check" => to_json(block_on(github::github_check(h(), str_list(a, "toolsets"), a["readonly"].as_bool().unwrap_or(true)))),
        "webui_github" => to_json(block_on(github::webui_github(
            h(),
            arg_u16(a, "port")?,
            arg_str(a, "token")?,
            a["on"].as_bool().unwrap_or(false),
            str_list(a, "toolsets"),
            a["readonly"].as_bool().unwrap_or(true),
        ))),
        "webui_addons" => to_json(block_on(crate::addons::webui_addons(
            h(),
            arg_u16(a, "port")?,
            arg_str(a, "token")?,
            a["trim"].as_bool().unwrap_or(false),
            a["keep"].as_u64().unwrap_or(2) as u32,
            a["old"].as_u64().unwrap_or(1500) as u32,
            a["limit"].as_u64().unwrap_or(0) as u32,
        ))),
        "webui_ghidra" => to_json(block_on(crate::addons::webui_ghidra(h(), arg_u16(a, "port")?, arg_str(a, "token")?, a["on"].as_bool().unwrap_or(false), a["gport"].as_u64().unwrap_or(0) as u16))),
        "ghidra_check" => to_json(block_on(crate::addons::ghidra_check(h(), arg_u16(a, "gport")?))),
        "terminal_status" => to_json(block_on(crate::termux::terminal_status(h()))),
        "terminal_settings" => to_json(block_on(crate::termux::terminal_settings(
            h(),
            a["distro"].as_str().map(str::to_string),
            a["startDir"].as_str().unwrap_or("").to_string(),
            a["autostart"].as_bool().unwrap_or(false),
            a["chat"].as_bool().unwrap_or(false),
        ))),
        "terminal_install" => to_json(block_on(crate::termux::terminal_install(h()))),
        "terminal_start" => to_json(block_on(crate::termux::terminal_start(h()))),
        "terminal_stop" => to_json(block_on(crate::termux::terminal_stop(h()))),
        "terminal_tools" => to_json(block_on(crate::termux::terminal_tools(
            h(),
            a["action"].as_str().unwrap_or("list").to_string(),
            a["ids"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        ))),
        "terminal_opencode" => to_json(block_on(crate::termux::terminal_opencode(
            h(),
            arg_u16(a, "port")?,
            arg_str(a, "model")?,
            a["context"].as_u64().unwrap_or(0),
            a["plugins"].as_array().map(|v| v.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default(),
        ))),
        "webui_terminal" => to_json(block_on(crate::termux::webui_terminal(h(), arg_u16(a, "port")?, arg_str(a, "token")?, a["on"].as_bool().unwrap_or(false)))),
        "vast_user" => to_json(block_on(vast::vast_user(h()))),
        "vast_instances" => to_json(block_on(vast::vast_instances(h()))),
        "vast_instance" => to_json(block_on(vast::vast_instance(h(), arg_u64(a, "id")?))),
        "vast_search" => to_json(block_on(vast::vast_search(h(), a["filter"].clone()))),
        "vast_gpu_names" => to_json(block_on(vast::vast_gpu_names(h()))),
        "vast_gpu_speeds" => to_json(block_on(vast::vast_gpu_speeds(h(), serde_json::from_value(a["names"].clone()).unwrap_or_default()))),
        "vast_gpu_infos" => to_json(block_on(vast::vast_gpu_infos(h(), serde_json::from_value(a["names"].clone()).unwrap_or_default()))),
        "vast_create" => {
            let disk = u32::try_from(arg_u64(a, "disk")?).map_err(|_| "Disk size is out of range.".to_string())?;
            to_json(block_on(vast::vast_create(
                h(),
                arg_u64(a, "offerId")?,
                disk,
                arg_str(a, "image")?,
                arg_str(a, "onstart")?,
                a["env"].clone(),
                arg_str(a, "label")?,
                a["price"].as_f64(),
                a["template"].as_str().map(str::to_string),
                a["runtype"].as_str().map(str::to_string),
            )))
        }
        "vast_update_onstart" => to_json(block_on(vast::vast_update_onstart(h(), arg_u64(a, "id")?, arg_str(a, "onstart")?))),
        "vast_template_save" => to_json(block_on(vast::vast_template_save(h(), a["template"].clone()))),
        "vast_template_delete" => to_json(block_on(vast::vast_template_delete(h(), arg_u64(a, "id")?))),
        "ssh_probe" => to_json(block_on(vast::ssh_probe(arg_str(a, "host")?, u16::try_from(arg_u64(a, "port")?).map_err(|_| "Port out of range.".to_string())?))),
        "vast_templates" => to_json(block_on(vast::vast_templates(h(), arg_str(a, "which")?, a["hash"].as_str().map(str::to_string)))),
        "vast_deposit" => to_json(block_on(vast::vast_deposit(h(), arg_u64(a, "id")?))),
        "vast_restart" => to_json(block_on(vast::vast_restart(h(), arg_u64(a, "id")?, a["fresh"].as_bool().unwrap_or(false)))),
        "vast_logs" => to_json(block_on(vast::vast_logs(
            h(),
            arg_u64(a, "id")?,
            u32::try_from(a["tail"].as_u64().unwrap_or(200)).unwrap_or(200),
            a["daemon"].as_bool().unwrap_or(false),
        ))),
        "vast_prepay" => to_json(block_on(vast::vast_prepay(h(), arg_u64(a, "id")?, a["amount"].as_f64().ok_or("amount is missing")?))),
        "vast_set_state" => to_json(block_on(vast::vast_set_state(h(), arg_u64(a, "id")?, arg_str(a, "state")?))),
        "vast_destroy" => to_json(block_on(vast::vast_destroy(h(), arg_u64(a, "id")?))),
        "vast_add_key" => to_json(block_on(vast::vast_add_key(h(), arg_str(a, "pubkey")?))),
        "vast_attach_key" => to_json(block_on(vast::vast_attach_key(h(), arg_u64(a, "id")?, arg_str(a, "pubkey")?))),
        "model_search" => to_json(block_on(models::model_search(
            h(),
            arg_str(a, "query")?,
            a["abliterated"].as_bool().unwrap_or(true),
            a["sort"].as_str().map(str::to_string),
        ))),
        "model_files" => to_json(block_on(models::model_files(h(), arg_str(a, "repo")?))),
        "model_check" => to_json(block_on(models::model_check(h(), arg_str(a, "repo")?, arg_str(a, "tag")?))),
        "ollama_lookup" => to_json(block_on(models::ollama_lookup(h(), arg_str(a, "name")?))),
        other => Err(format!("Unknown command: {other}")),
    }
}

fn app_info(app: &AppHandle) -> Value {
    let (supported, _) = match gate(app) {
        Ok(()) => (true, ()),
        Err(_) => (false, ()),
    };
    json!({
        "name": "VastDeck",
        "version": build_label(),
        "edition": "Android",
        "os": "android",
        "supported": supported,
        "unsupported": if supported { Value::Null } else { json!(UNSUPPORTED) },
    })
}

// ---------- the gate: release builds run on supported kernels only ----------

const UNSUPPORTED: &str = "VastDeck does not support this device.";

#[cfg(feature = "gate")]
fn gate(app: &AppHandle) -> Result<(), String> {
    // The kernel's real name: what uname shows can be made to say another.
    let release = std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default();
    let dir = app.bin_dir().join("..").join("kmi");
    let have: Vec<String> = std::fs::read_dir(&dir)
        .map(|d| d.filter_map(Result::ok).filter_map(|e| e.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    let families = gki_candidates(&release, &have);
    let present = || {
        std::fs::read_to_string("/proc/vastdeck")
            .ok()
            .and_then(|s| s.trim().strip_prefix("vastdeck ").map(str::to_string))
            .is_some_and(|k| families.contains(&k))
    };
    if families.is_empty() {
        return Err(UNSUPPORTED.into());
    }
    if present() {
        return Ok(());
    }
    // A load that never finished (the phone restarted while loading) is not tried
    // again until the module is installed anew, so it can never loop.
    let marker = app.home().join(".kmi-loading");
    if marker.exists() {
        return Err(UNSUPPORTED.into());
    }
    for kmi in &families {
        let ko = dir.join(kmi).join("vastdeck.ko");
        if !ko.is_file() {
            continue;
        }
        let _ = std::fs::write(&marker, kmi);
        let loaded = Command::new("insmod").arg(&ko).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
        let _ = std::fs::remove_file(&marker);
        log(app, false, format!("kernel check for {kmi}: {}", if loaded.map(|s| s.success()).unwrap_or(false) { "loaded" } else { "not loaded" }));
        if present() {
            return Ok(());
        }
    }
    Err(UNSUPPORTED.into())
}

#[cfg(not(feature = "gate"))]
fn gate(_app: &AppHandle) -> Result<(), String> {
    // Only release builds check the kernel. Use the KMI helper so builds without the
    // check still compile it.
    let _ = gki_candidates;
    Ok(())
}

// ---------- small commands ----------

fn open_url(app: &AppHandle, url: &str) -> Result<(), String> {
    if !url_ok_to_open(url) {
        return Err("Refusing to open that address.".into());
    }
    log(app, true, format!("open in browser: {url}"));
    Command::new("am")
        .args(["start", "--user", "current", "-a", "android.intent.action.VIEW", "-d", url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|e| format!("Could not open the browser: {e}"))
        .and_then(|s| if s.success() { Ok(()) } else { Err("Android did not open the browser.".into()) })
}

fn cloudflared_status(app: &AppHandle) -> Value {
    let path = app.bin_dir().join("cloudflared");
    let version = path.is_file().then(|| {
        Command::new(&path).arg("--version").stdin(Stdio::null()).output().ok().and_then(|o| cloudflared_version(&String::from_utf8_lossy(&o.stdout)))
    });
    json!({
        "installed": path.is_file(),
        "path": path.is_file().then(|| path.to_string_lossy().to_string()),
        "source": if path.is_file() { "module" } else { "none" },
        "version": version.flatten(),
        "supported": true,
        "usable": path.is_file(),
    })
}

// ---------- the log (a file, so every run and the WebUI share it) ----------

pub fn append_log(app: &AppHandle, line: &str) {
    let path = app.home().join(LOG_FILE);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "{line}");
    }
    // Keep the file small: past 1 MB only the newest lines stay.
    if std::fs::metadata(&path).map(|m| m.len() > LOG_MAX_BYTES).unwrap_or(false) {
        if let Ok(text) = std::fs::read_to_string(&path) {
            let lines: Vec<&str> = text.lines().collect();
            let keep = lines[lines.len().saturating_sub(3000)..].join("\n");
            let _ = std::fs::write(&path, keep + "\n");
        }
    }
}

/// Log lines from byte `from` on (from the start when the file got shorter, as
/// after Clear), at most the newest 5000, and where the next read starts.
fn log_since(app: &AppHandle, from: u64) -> (Vec<String>, u64) {
    let path = app.home().join(LOG_FILE);
    let Ok(mut f) = std::fs::File::open(&path) else { return (Vec::new(), 0) };
    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = if from > size { 0 } else { from };
    let _ = f.seek(SeekFrom::Start(start));
    let mut text = String::new();
    let _ = f.read_to_string(&mut text);
    let lines: Vec<String> = text.lines().map(str::to_string).collect();
    let skip = lines.len().saturating_sub(5000);
    (lines[skip..].to_vec(), start + text.len() as u64)
}

fn log_config(app: &AppHandle, enabled: bool, diagnostic: bool) -> Result<Value, String> {
    let _ = std::fs::write(app.home().join("log.json"), json!({ "enabled": enabled, "diagnostic": diagnostic }).to_string());
    if let Ok(mut l) = app.0.state.log.lock() {
        l.enabled = enabled;
        l.diagnostic = diagnostic;
    }
    log(app, false, format!("logging on (level: {})", if diagnostic { "Diagnostic" } else { "Normal" }));
    Ok(Value::Null)
}

/// Saves the log to /sdcard/Download, where it can be shared like any other file.
fn log_save(app: &AppHandle) -> Result<String, String> {
    let (lines, _) = log_since(app, 0);
    let (y, m, d, h, mi, s) = utc_parts(epoch_secs());
    let dir = downloads_dir(app)?;
    let path = dir.join(format!("vastdeck-log-{y:04}{m:02}{d:02}-{h:02}{mi:02}{s:02}.txt"));
    let head = format!(
        "VastDeck {} (Android module) on {}\nSaved {y:04}-{m:02}-{d:02} {h:02}:{mi:02}:{s:02} UTC, {} lines\n\n",
        build_label(),
        std::fs::read_to_string("/proc/sys/kernel/osrelease").unwrap_or_default().trim(),
        lines.len()
    );
    std::fs::write(&path, head + &lines.join("\n") + "\n").map_err(|e| format!("Could not write the log file: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

// ---------- instance scripts, one run per script ----------

fn run(app: &AppHandle, b64: Option<&str>) -> i32 {
    let say_err = |e: String| {
        println!("{}", json!({ "err": e }));
        1
    };
    let a = match decode_args(b64) {
        Ok(a) => a,
        Err(e) => return say_err(e),
    };
    if let Err(e) = gate(app) {
        return say_err(e);
    }
    let (host, port, script, id) = match (arg_str(&a, "host"), arg_u16(&a, "port"), arg_str(&a, "script"), arg_str(&a, "id")) {
        (Ok(h), Ok(p), Ok(s), Ok(i)) => (h, p, s, i),
        _ => return say_err("Missing host, port, script or id.".into()),
    };
    if let Err(e) = block_on(ssh::remote_run(app.clone(), host, port, script, id.clone())) {
        return say_err(e);
    }
    println!("{}", json!({ "started": true }));
    let _ = std::io::stdout().flush();
    // Wait for the script's end; remote_run reports it as a vd-done event.
    let inner = &app.0;
    let mut done = inner.done.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if let Some(pos) = done.iter().position(|(i, _)| *i == id) {
            return done.remove(pos).1.clamp(0, 255);
        }
        done = inner.done_cv.wait(done).unwrap_or_else(|e| e.into_inner());
    }
}

fn job_file(app: &AppHandle, id: &str) -> Option<PathBuf> {
    let ok = !id.is_empty() && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    ok.then(|| app.home().join("jobs").join(format!("{id}.pid")))
}

pub fn job_started(app: &AppHandle, id: &str, pid: u32) {
    if let Some(f) = job_file(app, id) {
        let _ = std::fs::create_dir_all(f.parent().unwrap_or(app.home()));
        let _ = std::fs::write(f, pid.to_string());
    }
}

pub fn job_ended(app: &AppHandle, id: &str) {
    if let Some(f) = job_file(app, id) {
        let _ = std::fs::remove_file(f);
    }
}

/// Stops the ssh of a script another run started. True when there was one.
pub fn job_kill(app: &AppHandle, id: &str) -> bool {
    let Some(f) = job_file(app, id) else { return false };
    let pid = std::fs::read_to_string(&f).ok().and_then(|t| t.trim().parse::<i32>().ok());
    let _ = std::fs::remove_file(&f);
    match pid {
        Some(p) if is_ssh(p) => kill(p),
        _ => false,
    }
}

fn alive(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

fn kill(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, libc::SIGKILL) } == 0
}

/// True when `pid` is still an ssh process (not a recycled number).
fn is_ssh(pid: i32) -> bool {
    std::fs::read(format!("/proc/{pid}/cmdline"))
        .map(|c| c.split(|b| *b == 0).next().map(|exe| exe.ends_with(b"ssh")).unwrap_or(false))
        .unwrap_or(false)
}

fn read_pid(path: &Path) -> Option<i32> {
    std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse().ok())
}

// ---------- the tunnel and its keeper ----------
//
// On Android the window comes and goes, so the tunnel is held by a separate root
// process, the keeper. tunnel_start writes the wanted tunnel to tunnel.json and
// waits for the keeper's answer in tunnel.state; tunnel_stop removes tunnel.json.
// The keeper opens ssh, notes how it went, and when an open tunnel drops (bad
// signal, the phone waking up) opens it again, also after a reboot. A tunnel whose
// first try fails is reported and given up, like on the desktop. When the instance
// is no longer running, the keeper stops trying.

fn write_json(path: &Path, v: &Value) {
    let tmp = path.with_extension("tmp");
    if std::fs::write(&tmp, v.to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn read_json(path: &Path) -> Option<Value> {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn tunnel_start(app: &AppHandle, a: &Value) -> Result<Value, String> {
    let gen = now_ms();
    let want = json!({
        "gen": gen,
        "host": arg_str(a, "host")?,
        "port": arg_u16(a, "port")?,
        "ollamaPort": arg_u16(a, "ollamaPort")?,
        "chatPort": arg_u16(a, "chatPort")?,
        "localChatPort": arg_u16(a, "localChatPort")?,
        "localApiPort": arg_u16(a, "localApiPort")?,
        "lan": a["lan"].as_bool().unwrap_or(false),
        "instanceId": a["instanceId"].as_u64().unwrap_or(0),
        "upOnce": false,
    });
    write_json(&app.home().join("tunnel.json"), &want);
    ensure_keeper(app)?;
    let deadline = Instant::now() + Duration::from_secs(70);
    let mut restarted = false;
    while Instant::now() < deadline {
        if let Some(st) = read_json(&app.home().join("tunnel.state")).filter(|s| s["gen"].as_u64() == Some(gen)) {
            match st["state"].as_str() {
                Some("up") => {
                    return serde_json::to_value(TunnelInfo {
                        local_api: st["localApi"].as_u64().unwrap_or(0) as u16,
                        local_chat: st["localChat"].as_u64().unwrap_or(0) as u16,
                        shared: st["shared"].as_bool().unwrap_or(false),
                        lan_ip: st["lanIp"].as_str().map(str::to_string),
                        share_note: None,
                    })
                    .map_err(|e| e.to_string())
                }
                Some("error") => return Err(st["msg"].as_str().unwrap_or("The tunnel could not be opened.").to_string()),
                _ => {}
            }
        }
        if !keeper_alive(app) && !restarted {
            restarted = true;
            ensure_keeper(app)?;
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    Err("The tunnel did not come up within a minute. Check the internet connection and that the instance is running.".into())
}

fn tunnel_stop(app: &AppHandle) {
    let _ = std::fs::remove_file(app.home().join("tunnel.json"));
    // The keeper notices within half a second; make sure ssh is gone either way.
    for _ in 0..20 {
        if !read_pid(&app.home().join("tunnel.pid")).map(alive).unwrap_or(false) {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    if let Some(p) = read_pid(&app.home().join("tunnel.pid")).filter(|p| is_ssh(*p)) {
        kill(p);
    }
    log(app, false, "tunnel closed");
}

fn tunnel_status(app: &AppHandle) -> bool {
    let wanted = app.home().join("tunnel.json").exists();
    let up = read_json(&app.home().join("tunnel.state")).map(|s| s["state"] == "up").unwrap_or(false);
    let ssh_alive = read_pid(&app.home().join("tunnel.pid")).map(|p| alive(p) && is_ssh(p)).unwrap_or(false);
    wanted && up && ssh_alive
}

fn keeper_alive(app: &AppHandle) -> bool {
    read_pid(&app.home().join("keeper.pid"))
        .filter(|p| alive(*p))
        .map(|p| {
            // Our own program, not a recycled process number.
            std::fs::read(format!("/proc/{p}/cmdline")).map(|c| c.windows(6).any(|w| w == b"keeper")).unwrap_or(false)
        })
        .unwrap_or(false)
}

fn ensure_keeper(app: &AppHandle) -> Result<(), String> {
    if keeper_alive(app) {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| format!("Could not find VastDeck's program: {e}"))?;
    // Detached: no shared input or output, its own process group, so the WebUI's
    // call returns at once and the keeper outlives it.
    Command::new(exe)
        .arg("keeper")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("Could not start the tunnel keeper: {e}"))?;
    for _ in 0..20 {
        if keeper_alive(app) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err("The tunnel keeper did not start.".into())
}

/// Opens ssh for the wanted tunnel and waits until its local chat port answers.
fn open_tunnel(app: &AppHandle, w: &Value) -> Result<(Child, Value), String> {
    let host = w["host"].as_str().unwrap_or("").to_string();
    let port = w["port"].as_u64().unwrap_or(0) as u16;
    let (ollama, chat) = (w["ollamaPort"].as_u64().unwrap_or(0) as u16, w["chatPort"].as_u64().unwrap_or(0) as u16);
    let lan = w["lan"].as_bool().unwrap_or(false);
    if ollama == 0 || chat == 0 {
        return Err("A port number is missing.".into());
    }
    let tail = base_args(app, &host, port)?;
    let bin = ssh_bin()?;
    let want_api = w["localApiPort"].as_u64().unwrap_or(11434) as u16;
    let want_chat = w["localChatPort"].as_u64().unwrap_or(8080) as u16;
    let local_api = free_port(want_api, 0, false).ok_or_else(|| format!("No free port near {want_api} on this phone for the model API."))?;
    let local_chat = free_port(want_chat, local_api, lan).ok_or_else(|| format!("No free port near {want_chat} on this phone for the chat."))?;
    let chat_bind = if lan { format!("0.0.0.0:{local_chat}") } else { local_chat.to_string() };
    let mut args: Vec<String> = vec![
        "-N".into(),
        "-o".into(),
        "ExitOnForwardFailure=yes".into(),
        "-L".into(),
        format!("{local_api}:127.0.0.1:{ollama}"),
        "-L".into(),
        format!("{chat_bind}:127.0.0.1:{chat}"),
    ];
    args.extend(tail);
    let err_path = app.home().join("tunnel.err");
    let err_file = std::fs::File::create(&err_path).map_err(|e| format!("Could not write {}: {e}", err_path.display()))?;
    let mut child = Command::new(bin)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(err_file))
        .spawn()
        .map_err(|e| format!("Could not run ssh: {e}"))?;
    let _ = std::fs::write(app.home().join("tunnel.pid"), child.id().to_string());
    let addr = SocketAddr::from(([127, 0, 0, 1], local_chat));
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Ok(Some(_)) = child.try_wait() {
            let last = std::fs::File::open(&err_path)
                .ok()
                .and_then(|f| std::io::BufReader::new(f).lines().map_while(Result::ok).filter(|l| !l.trim().is_empty()).last())
                .unwrap_or_else(|| "no answer".into());
            return Err(format!("The tunnel could not be opened: {last}"));
        }
        if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
            break;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("The tunnel did not come up within 45 seconds.".into());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    let ip = if lan { lan_ip() } else { None };
    log(app, false, format!("tunnel open: localhost:{local_api} -> Ollama {ollama}, localhost:{local_chat} -> chat {chat}{}", if lan { " (shared with the local network)" } else { "" }));
    Ok((child, json!({ "localApi": local_api, "localChat": local_chat, "shared": lan, "lanIp": ip })))
}

/// Waits before the next try: 3 s, then doubling up to a minute.
fn backoff(fails: u32) -> Duration {
    Duration::from_secs((3u64 << fails.min(5).saturating_sub(1)).min(60))
}

fn keeper(app: &AppHandle) -> i32 {
    if keeper_alive(app) {
        return 0; // one keeper at a time
    }
    let home = app.home().to_path_buf();
    let _ = std::fs::write(home.join("keeper.pid"), std::process::id().to_string());
    // Last in line when Android runs short of memory.
    let _ = std::fs::write("/proc/self/oom_score_adj", "-800");
    let state_path = home.join("tunnel.state");
    let mut current: Option<(u64, Child)> = None;
    // The chat's port on this phone while the tunnel is up (cloudflared serves it).
    let mut live_chat: Option<u16> = None;
    let mut cf = CfKeep::default();
    let (mut fails, mut next_try, mut idle) = (0u32, Instant::now(), 0u32);
    let mut beat = 0u32;
    loop {
        // The log settings can change while the keeper runs (the Log tab): follow them.
        beat = beat.wrapping_add(1);
        if beat % 6 == 1 {
            if let Some(lj) = read_json(&home.join("log.json")) {
                if let Ok(mut l) = app.0.state.log.lock() {
                    l.enabled = lj["enabled"].as_bool().unwrap_or(true);
                    l.diagnostic = lj["diagnostic"].as_bool().unwrap_or(false);
                }
            }
        }
        let want = read_json(&home.join("tunnel.json"));
        let Some(w) = want else {
            // Nothing wanted: close and leave (tunnel_start starts a new keeper).
            cf_kill(app, &mut cf, true);
            if let Some((_, mut c)) = current.take() {
                let _ = c.kill();
                let _ = c.wait();
                write_json(&state_path, &json!({ "gen": 0, "state": "closed" }));
            }
            live_chat = None;
            idle += 1;
            if idle > 4 {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
            continue;
        };
        idle = 0;
        let gen = w["gen"].as_u64().unwrap_or(0);
        let up_once = w["upOnce"].as_bool().unwrap_or(false);
        // Still holding the wanted tunnel?
        let dropped = match current.as_mut() {
            Some((g, c)) if *g == gen => !matches!(c.try_wait(), Ok(None)),
            Some(_) => true,
            None => true,
        };
        if dropped {
            live_chat = None;
        }
        if dropped && Instant::now() >= next_try {
            if let Some((g, mut c)) = current.take() {
                let _ = c.kill();
                let _ = c.wait();
                if g == gen {
                    log(app, false, "the tunnel dropped; reconnecting");
                    write_json(&state_path, &json!({ "gen": gen, "state": "reconnecting", "msg": "The tunnel dropped. Reconnecting…" }));
                }
            }
            match open_tunnel(app, &w) {
                Ok((child, info)) => {
                    fails = 0;
                    live_chat = info["localChat"].as_u64().and_then(|p| u16::try_from(p).ok());
                    let mut st = info;
                    st["gen"] = json!(gen);
                    st["state"] = json!("up");
                    write_json(&state_path, &st);
                    if !up_once {
                        let mut w2 = w.clone();
                        w2["upOnce"] = json!(true);
                        // Only when tunnel_start has not asked for another one meanwhile.
                        if read_json(&home.join("tunnel.json")).map(|n| n["gen"].as_u64() == Some(gen)).unwrap_or(false) {
                            write_json(&home.join("tunnel.json"), &w2);
                        }
                    }
                    current = Some((gen, child));
                }
                Err(e) => {
                    fails += 1;
                    if !up_once {
                        // Never opened: report it and give up, as on the desktop.
                        write_json(&state_path, &json!({ "gen": gen, "state": "error", "msg": e }));
                        if read_json(&home.join("tunnel.json")).map(|n| n["gen"].as_u64() == Some(gen)).unwrap_or(false) {
                            let _ = std::fs::remove_file(home.join("tunnel.json"));
                        }
                        continue;
                    }
                    write_json(&state_path, &json!({ "gen": gen, "state": "reconnecting", "msg": e }));
                    next_try = Instant::now() + backoff(fails);
                    // Do not keep reconnecting to an instance that was stopped or destroyed.
                    let id = w["instanceId"].as_u64().unwrap_or(0);
                    if fails >= 2 && id > 0 && api_key(app).is_ok() {
                        let still = block_on(vast::vast_instance(app.clone(), id));
                        let running = match &still {
                            Ok(Value::Null) => Some(false),
                            Ok(v) => Some(v["status"] == "running"),
                            Err(_) => None, // no answer from Vast: keep trying
                        };
                        if running == Some(false) {
                            log(app, false, format!("instance {id} is no longer running; the tunnel stays closed"));
                            write_json(&state_path, &json!({ "gen": gen, "state": "stopped", "msg": "The instance is no longer running." }));
                            let _ = std::fs::remove_file(home.join("tunnel.json"));
                        }
                    }
                }
            }
        }
        keep_cloudflared(app, &mut cf, live_chat);
        std::thread::sleep(Duration::from_millis(500));
    }
    let _ = std::fs::remove_file(home.join("keeper.pid"));
    0
}

// ---------- the chat on the web: cloudflared, held by the keeper ----------
//
// cf_start writes cloudflare.want; the keeper runs the module's cloudflared for it
// while the tunnel is up (on the tunnel's chat port), restarts it when it stops,
// and reports in cloudflare.state. cf_stop removes the wish.

struct CfChild {
    gen: u64,
    port: u16,
    metrics: u16,
    child: Child,
    log_pos: u64,
    started: Instant,
    url: Option<String>,
    error: Option<String>,
    plain: Option<String>,
}

#[derive(Default)]
struct CfKeep {
    cur: Option<CfChild>,
    fails: u32,
    next_try: Option<Instant>,
}

fn is_cloudflared(pid: i32) -> bool {
    std::fs::read(format!("/proc/{pid}/cmdline")).map(|c| c.windows(11).any(|w| w == b"cloudflared")).unwrap_or(false)
}

fn cf_state(app: &AppHandle, v: &Value) {
    write_json(&app.home().join("cloudflare.state"), v);
}

fn cf_report(app: &AppHandle, c: &CfChild) {
    cf_state(app, &json!({ "gen": c.gen, "port": c.port, "metrics": c.metrics, "pid": c.child.id(), "url": c.url, "error": c.error }));
}

fn cf_kill(app: &AppHandle, k: &mut CfKeep, report: bool) {
    if let Some(mut c) = k.cur.take() {
        let _ = c.child.kill();
        let _ = c.child.wait();
        let _ = std::fs::remove_file(app.home().join("cloudflared.pid"));
        if report {
            cf_state(app, &json!({ "gen": 0, "state": "stopped" }));
        }
    }
}

/// Reads what cloudflared printed since the last look: the quick link, errors, and
/// whether it reached Cloudflare.
fn cf_scan(app: &AppHandle, c: &mut CfChild) {
    let path = app.home().join("cloudflared.log");
    let Ok(mut f) = std::fs::File::open(&path) else { return };
    if f.seek(SeekFrom::Start(c.log_pos)).is_err() {
        return;
    }
    let mut text = String::new();
    if f.read_to_string(&mut text).is_err() {
        return;
    }
    // Only whole lines; a half-written last line waits for the next look.
    let Some(end) = text.rfind('\n') else { return };
    c.log_pos += end as u64 + 1;
    let before = (c.url.clone(), c.error.clone());
    for line in text[..end].lines() {
        let (is_err, msg) = cf_log_parts(line);
        if msg.is_empty() {
            continue;
        }
        log(app, true, format!("cloudflared: {msg}"));
        if let Some(u) = cf_quick_url(line) {
            c.url = Some(u);
        }
        if msg.starts_with("Registered tunnel connection") {
            c.error = None;
        } else if is_err {
            c.error = Some(msg);
        } else if c.plain.is_none() && !line.starts_with(|ch: char| ch.is_ascii_digit()) {
            c.plain = Some(msg);
        }
    }
    if before != (c.url.clone(), c.error.clone()) {
        cf_report(app, c);
    }
}

fn cf_spawn(app: &AppHandle, w: &Value, gen: u64, port: u16) -> Result<CfChild, String> {
    let exe = app.bin_dir().join("cloudflared");
    if !exe.is_file() {
        return Err("This module has no cloudflared.".into());
    }
    let metrics = cloudflare::free_local_port().ok_or("No free port on this phone for cloudflared's status.")?;
    let (args, token) = cloudflare::launch(app, w, metrics)?;
    let log_path = app.home().join("cloudflared.log");
    let out = std::fs::File::create(&log_path).map_err(|e| format!("Could not write {}: {e}", log_path.display()))?;
    let mut cmd = Command::new(exe);
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::from(out)).env("HOME", app.home());
    if let Some(t) = token {
        cmd.env("TUNNEL_TOKEN", t);
    }
    let child = cmd.spawn().map_err(|e| format!("Could not run cloudflared: {e}"))?;
    let _ = std::fs::write(app.home().join("cloudflared.pid"), child.id().to_string());
    log(app, false, format!("cloudflared started ({}, chat port {port})", w["mode"].as_str().unwrap_or("")));
    Ok(CfChild { gen, port, metrics, child, log_pos: 0, started: Instant::now(), url: None, error: None, plain: None })
}

fn keep_cloudflared(app: &AppHandle, k: &mut CfKeep, live_chat: Option<u16>) {
    let Some(w) = read_json(&app.home().join("cloudflare.want")) else {
        cf_kill(app, k, true);
        k.fails = 0;
        k.next_try = None;
        return;
    };
    let gen = w["gen"].as_u64().unwrap_or(0);
    let wanted_port = w["port"].as_u64().and_then(|p| u16::try_from(p).ok()).unwrap_or(0);
    let port = live_chat.unwrap_or(wanted_port);
    if let Some(c) = k.cur.as_mut() {
        cf_scan(app, c);
    }
    // Another wish, or the tunnel's chat port moved: start over.
    if k.cur.as_ref().is_some_and(|c| c.gen != gen || c.port != port) {
        cf_kill(app, k, false);
        k.fails = 0;
        k.next_try = None;
    }
    // Ended by itself: report why and try again later.
    if let Some(c) = k.cur.as_mut() {
        if !matches!(c.child.try_wait(), Ok(None)) {
            cf_scan(app, c);
            let why = c.error.clone().or(c.plain.clone()).unwrap_or_else(|| "cloudflared stopped.".into());
            let held = c.started.elapsed() > Duration::from_secs(60);
            cf_kill(app, k, false);
            // A run that held for a while counts as a drop, not as a failure to start.
            k.fails = if held { 1 } else { k.fails + 1 };
            k.next_try = Some(Instant::now() + backoff(k.fails));
            log(app, false, format!("cloudflared stopped: {why}"));
            cf_state(app, &json!({ "gen": gen, "port": port, "error": why }));
        }
    }
    // Start it once the tunnel is up and it is time.
    if k.cur.is_none() && live_chat.is_some() && k.next_try.map(|t| Instant::now() >= t).unwrap_or(true) {
        let mut w2 = w.clone();
        w2["port"] = json!(port);
        match cf_spawn(app, &w2, gen, port) {
            Ok(c) => {
                cf_report(app, &c);
                k.cur = Some(c);
            }
            Err(e) => {
                k.fails += 1;
                k.next_try = Some(Instant::now() + backoff(k.fails));
                log(app, false, format!("cloudflared could not start: {e}"));
                cf_state(app, &json!({ "gen": gen, "port": port, "error": e }));
            }
        }
    }
}

pub fn cf_run_start(app: &AppHandle, w: Value) -> Result<bool, String> {
    let home = app.home();
    if !app.bin_dir().join("cloudflared").is_file() {
        return Err("This module has no cloudflared.".into());
    }
    let same = read_json(&home.join("cloudflare.want"))
        .is_some_and(|c| c["mode"] == w["mode"] && c["port"] == w["port"] && c["emails"] == w["emails"]);
    if same && keeper_alive(app) {
        return Ok(false);
    }
    let mut w2 = w;
    w2["gen"] = json!(now_ms());
    write_json(&home.join("cloudflare.want"), &w2);
    // The keeper starts it as soon as the tunnel is up (it starts with the tunnel).
    if home.join("tunnel.json").exists() {
        ensure_keeper(app)?;
    }
    Ok(true)
}

pub fn cf_run_stop(app: &AppHandle) {
    let home = app.home();
    let had = home.join("cloudflare.want").exists();
    let _ = std::fs::remove_file(home.join("cloudflare.want"));
    // The keeper stops it within half a second; make sure it is gone either way.
    let pid = || read_pid(&home.join("cloudflared.pid")).filter(|p| alive(*p) && is_cloudflared(*p));
    for _ in 0..10 {
        if pid().is_none() {
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    if let Some(p) = pid() {
        kill(p);
    }
    cf_state(app, &json!({ "gen": 0, "state": "stopped" }));
    if had {
        log(app, false, "cloudflared stopped");
    }
}

pub fn cf_run_status(app: &AppHandle) -> Value {
    let home = app.home();
    let Some(w) = read_json(&home.join("cloudflare.want")) else {
        return json!({ "active": false });
    };
    let st = read_json(&home.join("cloudflare.state")).unwrap_or(Value::Null);
    let running = st["gen"] == w["gen"] && read_pid(&home.join("cloudflared.pid")).is_some_and(|p| alive(p) && is_cloudflared(p));
    let metrics = st["metrics"].as_u64().and_then(|m| u16::try_from(m).ok()).unwrap_or(0);
    let (conns, quick) = if running && metrics > 0 { cloudflare::probe(metrics) } else { (0, None) };
    let url = st["url"].as_str().map(str::to_string).or(quick);
    json!({
        "active": true,
        "mode": w["mode"],
        "port": st["port"].as_u64().or(w["port"].as_u64()),
        "running": running,
        "online": conns > 0,
        "connections": conns,
        "url": cloudflare::address(app, &w, url),
        "error": if conns > 0 || st["gen"] != w["gen"] { Value::Null } else { st["error"].clone() },
    })
}

/// Run once at boot (service.sh): load the kernel check, then reopen a tunnel that
/// was open before the restart.
fn boot(app: &AppHandle) -> i32 {
    if gate(app).is_err() {
        return 0;
    }
    if app.home().join("tunnel.json").exists() {
        let _ = ensure_keeper(app);
    }
    crate::termux::autostart(app);
    0
}
