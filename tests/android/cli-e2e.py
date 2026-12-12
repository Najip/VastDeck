#!/usr/bin/env python3
"""End-to-end test of the Android command-line program (src-tauri/src/cli.rs), run
on Linux against a local SSH server (Python's asyncssh) instead of a rented
instance. It drives the program exactly as the KernelSU WebUI does: one `call` per
step, `run` for instance scripts, and the tunnel keeper in the background.

  cargo build --no-default-features --features cli --bin vastdeck-cli
  VD_CLI=target/debug/vastdeck-cli VD_SSH_DIR=/path/with/ssh-and-ssh-keygen \
    python3 tests/android/cli-e2e.py

VD_SSH_DIR holds an OpenSSH ssh and ssh-keygen for this machine, ideally built the
way android/build-openssh.sh builds the Android ones (without OpenSSL).
Optional: VD_CLI_GATE=path to a build with --features gate (checks it refuses).
"""
import asyncio
import base64
import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
import uuid
import warnings

import asyncssh

# asyncssh leaves one internal coroutine behind when the interpreter exits while
# its loop thread still runs; the warning it prints then is noise, not a failure.
warnings.filterwarnings("ignore", message="coroutine 'Queue.join' was never awaited")

failed = 0


def ok(cond, msg):
    global failed
    print(("   ok  " if cond else "   FAIL ") + msg)
    if not cond:
        failed += 1


def b64(obj):
    return base64.b64encode(json.dumps(obj).encode()).decode()


ROOT = tempfile.mkdtemp(prefix="vd-cli-")
BIN, HOME = os.path.join(ROOT, "bin"), os.path.join(ROOT, "home")
os.makedirs(BIN)
CLI = os.path.join(BIN, "vastdeck-cli")
shutil.copy(os.environ["VD_CLI"], CLI)
for tool in ("ssh", "ssh-keygen"):
    shutil.copy(os.path.join(os.environ["VD_SSH_DIR"], tool), os.path.join(BIN, tool))
ENV = dict(os.environ, VASTDECK_HOME=HOME)

# ---- stand-ins for Cloudflare: its API, and cloudflared itself ----

CF_RUNS = os.path.join(ROOT, "cf-runs.jsonl")
ZONE = {"id": "bbbb0000000000000000000000000001", "name": "example.com", "status": "active", "account": {"id": "aaaa0000000000000000000000000001", "name": "Me"}}
ZONE2 = {"id": "bbbb0000000000000000000000000002", "name": "zeta.org", "status": "pending", "account": {"id": "aaaa0000000000000000000000000001", "name": "Me"}}
CF = {"tunnels": {}, "configs": {}, "deleted": [],
      "dns": {"dddd0000000000000000000000000000": {"id": "dddd0000000000000000000000000000", "zone": ZONE["id"], "type": "A", "name": "taken.example.com", "content": "192.0.2.1"}}}


class FakeCloudflare(http.server.BaseHTTPRequestHandler):
    def reply(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def ok(self, result):
        self.reply(200, {"success": True, "errors": [], "messages": [], "result": result, "result_info": {"page": 1, "total_pages": 1}})

    def route(self, method):
        u = urllib.parse.urlparse(self.path)
        q = urllib.parse.parse_qs(u.query)
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"null") if n else None
        if self.headers.get("Authorization") != "Bearer good-cf-token":
            return self.reply(403, {"success": False, "errors": [{"code": 9109, "message": "Invalid access token"}], "result": None})
        parts = u.path.removeprefix("/client/v4").strip("/").split("/")
        if parts == ["zones"] and method == "GET":
            return self.ok([ZONE, ZONE2])
        if parts[0] == "zones" and len(parts) == 2:
            return self.ok(next(z for z in (ZONE, ZONE2) if z["id"] == parts[1]))
        if parts[0] == "zones" and parts[2] == "dns_records":
            if method == "GET":
                return self.ok([r for r in CF["dns"].values() if r["zone"] == parts[1] and r["name"] == q.get("name", [""])[0]])
            if method == "POST":
                rid = uuid.uuid4().hex
                CF["dns"][rid] = dict(body, id=rid, zone=parts[1])
                return self.ok(CF["dns"][rid])
            if method == "DELETE":
                CF["dns"].pop(parts[3], None)
                CF["deleted"].append(("dns", parts[3]))
                return self.ok({"id": parts[3]})
        if parts[0] == "accounts" and parts[2] == "cfd_tunnel":
            if len(parts) == 3 and method == "GET":
                return self.ok([t for t in CF["tunnels"].values() if t["name"] == q.get("name", [""])[0]])
            if len(parts) == 3 and method == "POST":
                tid = str(uuid.uuid4())
                CF["tunnels"][tid] = {"id": tid, "name": body["name"], "config_src": body.get("config_src")}
                return self.ok(CF["tunnels"][tid])
            tid = parts[3]
            if len(parts) == 5 and parts[4] == "configurations" and method == "PUT":
                CF["configs"][tid] = body
                return self.ok(body)
            if len(parts) == 5 and parts[4] == "token":
                return self.ok("eyJhIjoiZmFrZSJ9secrettoken" + tid[:8])
            if len(parts) == 5 and parts[4] == "connections":
                return self.ok(None)
            if len(parts) == 4 and method == "DELETE":
                CF["tunnels"].pop(tid, None)
                CF["deleted"].append(("tunnel", tid))
                return self.ok({"id": tid})
        self.reply(404, {"success": False, "errors": [{"code": 7003, "message": "No route for that URI"}]})

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def do_DELETE(self):
        self.route("DELETE")

    def log_message(self, *a):
        pass


CF_SRV = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeCloudflare)
threading.Thread(target=CF_SRV.serve_forever, daemon=True).start()
ENV["VASTDECK_CF_API"] = f"http://127.0.0.1:{CF_SRV.server_address[1]}/client/v4"
ENV["VD_CF_RUNS"] = CF_RUNS

# cloudflared: notes how it was started (arguments, and whether a tunnel token came in
# its environment), answers on its status port, and prints what the real one prints.
FAKE_CLOUDFLARED = r"""#!/usr/bin/env python3
import http.server, json, os, sys, threading, time
args = sys.argv[1:]
if "--version" in args:
    print("cloudflared version 2026.12.0 (built 2026-12-03-14:52 UTC)")
    sys.exit(0)
runs = os.environ["VD_CF_RUNS"]
with open(runs, "a") as f:
    f.write(json.dumps({"args": args, "token": os.environ.get("TUNNEL_TOKEN"), "pid": os.getpid()}) + "\n")
if os.path.exists(runs + ".fail"):
    print("Provided Tunnel token is not valid.", file=sys.stderr)
    print("See 'cloudflared tunnel run --help'.", file=sys.stderr)
    sys.exit(1)
host, port = args[args.index("--metrics") + 1].rsplit(":", 1)
quick = "--url" in args
NAME = "test-fake-words.trycloudflare.com"
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = {"/ready": {"status": 200, "readyConnections": 4, "connectorId": "x"}, "/quicktunnel": {"hostname": NAME if quick else ""}}.get(self.path)
        if body is None:
            self.send_response(404); self.end_headers(); return
        b = json.dumps(body).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a):
        pass
srv = http.server.ThreadingHTTPServer((host, int(port)), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
ts = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
if quick:
    print(ts + " INF |  https://" + NAME + "                    |", file=sys.stderr, flush=True)
print(ts + " INF Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.13 location=sin01 protocol=quic", file=sys.stderr, flush=True)
while True:
    time.sleep(1)
"""
with open(os.path.join(BIN, "cloudflared"), "w") as f:
    f.write(FAKE_CLOUDFLARED)
os.chmod(os.path.join(BIN, "cloudflared"), 0o755)


def cf_runs():
    try:
        return [json.loads(l) for l in open(CF_RUNS)]
    except FileNotFoundError:
        return []


def wait_for(pred, secs=20):
    end = time.time() + secs
    while time.time() < end:
        try:
            v = pred()
            if v:
                return v
        except Exception:
            pass
        time.sleep(0.4)
    return None


def call(cmd, args=None, cli=CLI):
    argv = [cli, "call", cmd] + ([b64(args)] if args is not None else [])
    out = subprocess.run(argv, env=ENV, capture_output=True, text=True, timeout=120).stdout.strip().splitlines()
    return json.loads(out[-1]) if out else {"err": "no output"}


def run(args, cancel_after=None):
    p = subprocess.Popen([CLI, "run", b64(args)], env=ENV, stdout=subprocess.PIPE, text=True)
    if cancel_after is not None:
        def later():
            time.sleep(cancel_after)
            call("remote_cancel", {"id": args["id"]})
        threading.Thread(target=later, daemon=True).start()
    lines = [json.loads(l) for l in p.stdout]
    p.wait(timeout=60)
    return lines


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


# ---- stand-ins for the instance: an SSH server, the "chat UI" and "Ollama" ----

class Quiet(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        # The chat's public settings (Open WebUI's /api/config), when a test sets them.
        config = getattr(self.server, "config", None)
        body = (json.dumps(config) if self.path == "/api/config" and config is not None else self.server.reply).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


SERVERS_HTTP = []


def http_server(reply):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
    srv.reply = reply
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    SERVERS_HTTP.append(srv)
    return srv.server_address[1]


CHAT_SRV = None
CHAT, OLLAMA = http_server("<title>Open WebUI</title>"), http_server('{"version":"0.40.21"}')
SSH_PORT = free_port()
loop = asyncio.new_event_loop()
SERVERS = []


class Server(asyncssh.SSHServer):
    def connection_requested(self, dest_host, dest_port, orig_host, orig_port):
        return True  # allow the tunnel's -L forwards


async def handle(process):
    local = await asyncio.create_subprocess_shell(process.command or "true", stdin=asyncio.subprocess.PIPE,
                                                  stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    await process.redirect(stdin=local.stdin, stdout=local.stdout, stderr=local.stderr)
    process.exit(await local.wait())


def start_ssh_server(pubkey):
    keys = os.path.join(ROOT, "authorized_keys")
    open(keys, "w").write(pubkey + "\n")
    host_key = asyncssh.generate_private_key("ssh-ed25519")

    async def start():
        return await asyncssh.create_server(Server, "127.0.0.1", SSH_PORT, server_host_keys=[host_key],
                                            authorized_client_keys=keys, process_factory=handle)
    fut = asyncio.run_coroutine_threadsafe(start(), loop)
    SERVERS.append(fut.result(timeout=10))
    return SERVERS[-1]


threading.Thread(target=loop.run_forever, daemon=True).start()

try:
    print("1. basics")
    r = call("app_info")
    ok(r.get("ok", {}).get("edition") == "Android" and r["ok"]["os"] == "android" and r["ok"]["supported"] is True, "app_info: " + json.dumps(r))
    ok("Unknown command" in call("nope").get("err", ""), "an unknown command is refused")
    ok("base64" in call("ssh_test", None).get("err", "") or "Missing" in call("ssh_test", {}).get("err", ""), "missing arguments are refused")
    r = call("ensure_key")
    pub = r.get("ok", "")
    key = os.path.join(HOME, ".ssh", "vastdeck_ed25519")
    ok(pub.startswith("ssh-ed25519 ") and os.path.exists(key) and oct(os.stat(key).st_mode & 0o777) == "0o600", "a key of its own, private: " + pub[:40])
    st = call("ssh_status")["ok"]
    ok(st["ssh"].startswith(BIN) and st["key_exists"], "uses the ssh that comes with it: " + st["ssh"])
    ok(call("settings_set_key", {"key": "abc123secret"}).get("ok", 1) is None, "API key saved")
    ok(oct(os.stat(os.path.join(HOME, "settings.json")).st_mode & 0o777) == "0o600", "settings file readable by root only")
    s = call("settings_status")["ok"]
    ok(s["has_key"] and s["key_hint"] == "cret" and s["data_dir"] == HOME, "settings status: " + json.dumps(s))

    print("2. ssh and instance scripts")
    start_ssh_server(pub)
    r = call("ssh_test", {"host": "127.0.0.1", "port": SSH_PORT})
    ok("ok" in r and "Linux" in r["ok"], "ssh test: " + json.dumps(r))
    ok(os.path.exists(os.path.join(HOME, "known_hosts")), "the server's key is remembered in VastDeck's own folder")
    lines = run({"host": "127.0.0.1", "port": SSH_PORT, "id": "prep", "script": "echo hello; echo oops >&2; echo VASTDECK_X=1; exit 3"})
    ok(lines[0] == {"started": True}, "run starts")
    outs = [l["p"] for l in lines if l.get("ev") == "vd-out"]
    ok(any(o["line"] == "hello" and not o["err"] for o in outs) and any(o["line"] == "oops" and o["err"] for o in outs), "output and errors stream back as events")
    ok(lines[-1] == {"ev": "vd-done", "p": {"id": "prep", "code": 3}}, "the end comes with the exit code: " + json.dumps(lines[-1]))
    t0 = time.time()
    lines = run({"host": "127.0.0.1", "port": SSH_PORT, "id": "cmd", "script": "echo start; sleep 30; echo never"}, cancel_after=1.5)
    ok(time.time() - t0 < 10 and lines[-1]["ev"] == "vd-done" and not any(l.get("p", {}).get("line") == "never" for l in lines), "Cancel from another run stops the script (%.1f s)" % (time.time() - t0))
    ok(not os.listdir(os.path.join(HOME, "jobs")), "no job left behind")

    print("3. tunnel and keeper")
    targs = {"host": "127.0.0.1", "port": SSH_PORT, "ollamaPort": OLLAMA, "chatPort": CHAT, "localChatPort": free_port(), "localApiPort": free_port(), "lan": False, "instanceId": 0}
    r = call("tunnel_start", targs)
    ok("ok" in r and r["ok"]["local_chat"] > 0 and r["ok"]["shared"] is False, "tunnel opens: " + json.dumps(r))
    chat = r["ok"]["local_chat"]
    body = urllib.request.urlopen(f"http://127.0.0.1:{chat}/", timeout=10).read().decode()
    ok("Open WebUI" in body, "the chat answers through the tunnel")
    api = urllib.request.urlopen(f"http://127.0.0.1:{r['ok']['local_api']}/", timeout=10).read().decode()
    ok("0.40.21" in api, "the model API answers through the tunnel")
    ok(call("tunnel_status")["ok"] is True, "tunnel status: open")
    keeper = int(open(os.path.join(HOME, "keeper.pid")).read())
    ok(os.path.exists(f"/proc/{keeper}"), "the keeper runs on its own")
    # The tunnel drops: the keeper opens it again by itself.
    old = int(open(os.path.join(HOME, "tunnel.pid")).read())
    os.kill(old, signal.SIGKILL)
    back = False
    for _ in range(60):
        time.sleep(0.5)
        try:
            new = int(open(os.path.join(HOME, "tunnel.pid")).read())
            if new != old and call("tunnel_status")["ok"]:
                back = "Open WebUI" in urllib.request.urlopen(f"http://127.0.0.1:{chat}/", timeout=5).read().decode()
                break
        except Exception:
            pass
    ok(back, "a dropped tunnel comes back by itself")
    # Opening again replaces the tunnel without a second keeper.
    r2 = call("tunnel_start", targs)
    ok("ok" in r2 and int(open(os.path.join(HOME, "keeper.pid")).read()) == keeper, "opening again keeps the one keeper")
    call("tunnel_stop")
    ok(call("tunnel_status")["ok"] is False, "tunnel status: closed")
    gone = False
    for _ in range(20):
        time.sleep(0.5)
        if not os.path.exists(f"/proc/{keeper}") or open(f"/proc/{keeper}/stat").read().split()[2] == "Z":
            gone = True
            break
    ok(gone and not os.path.exists(os.path.join(HOME, "tunnel.json")), "the keeper leaves when no tunnel is wanted")
    # A tunnel that never opens is reported and not retried.
    bad = dict(targs, port=free_port())
    t0 = time.time()
    r = call("tunnel_start", bad)
    ok("err" in r and "could not be opened" in r["err"] and time.time() - t0 < 30, "a tunnel that cannot open is reported (%.1f s): %s" % (time.time() - t0, r.get("err", "")[:90]))
    ok(not os.path.exists(os.path.join(HOME, "tunnel.json")), "and not retried")

    print("4. log")
    r = call("log_since", {"from": 0})["ok"]
    ok(any("tunnel open" in l for l in r["lines"]) and r["next"] > 0, "log lines come from the file (%d)" % len(r["lines"]))
    ok(call("log_since", {"from": r["next"]})["ok"]["lines"] == [], "nothing new since the last read")
    call("log_config", {"enabled": True, "diagnostic": True})
    call("ssh_test", {"host": "127.0.0.1", "port": SSH_PORT})
    ok(any("DIAG" in l for l in call("log_since", {"from": r["next"]})["ok"]["lines"]), "Diagnostic level is kept between runs")
    ok("abc123secret" not in open(os.path.join(HOME, "vastdeck.log")).read(), "the API key never reaches the log")
    call("log_clear")
    ok(call("log_since", {"from": 0})["ok"]["lines"] == [], "Clear empties it")

    print("5. the chat on the web (Cloudflare)")
    chat_srv = SERVERS_HTTP[0]
    r = call("cf_status")["ok"]
    ok(r["hasToken"] is False and r["web"] is None and r["run"] == {"active": False}, "nothing set up yet")
    r = call("cf_set_token", {"token": "bad"})
    ok("did not accept the token" in r.get("err", "") and "not kept" in r["err"], "a refused token is not kept: " + r.get("err", "")[:80])
    r = call("cf_set_token", {"token": "good-cf-token"})
    ok([z["name"] for z in r.get("ok", {}).get("zones", [])] == ["example.com", "zeta.org"], "a good token is kept and lists the domains")
    cfj = os.path.join(HOME, "cloudflare.json")
    ok(oct(os.stat(cfj).st_mode & 0o777) == "0o600", "cloudflare.json is readable by root only")
    r = call("cf_setup", {"zoneId": ZONE["id"], "name": "taken", "port": 8080})
    ok("already in use" in r.get("err", "") and not CF["tunnels"] and len(CF["dns"]) == 1, "a name already used in Cloudflare is refused, and nothing is made")
    r = call("cf_setup", {"zoneId": ZONE["id"], "name": "Chat", "port": 8080})
    ok(r.get("ok", {}).get("web", {}).get("hostname") == "chat.example.com", "the address is set up: " + json.dumps(r)[:120])
    tid = next(iter(CF["tunnels"]), "")
    ok(CF["tunnels"].get(tid, {}).get("name") == "vastdeck-chat-example-com" and CF["tunnels"][tid]["config_src"] == "cloudflare", "a tunnel is made in the account")
    rules = CF["configs"].get(tid, {}).get("config", {}).get("ingress", [])
    ok(len(rules) == 2 and rules[0] == {"hostname": "chat.example.com", "service": "http://127.0.0.1:8080", "originRequest": {}} and rules[1] == {"service": "http_status:404"},
       "it leads only to the chat port; anything else gets a 404")
    rec = [d for d in CF["dns"].values() if d["name"] == "chat.example.com"]
    ok(len(rec) == 1 and rec[0]["type"] == "CNAME" and rec[0]["content"] == tid + ".cfargotunnel.com" and rec[0]["proxied"] is True, "the DNS name points at the tunnel")
    r = call("cf_setup", {"zoneId": ZONE["id"], "name": "chat", "port": 8080})
    ok("ok" in r and len(CF["tunnels"]) == 1 and len([d for d in CF["dns"].values() if d["name"] == "chat.example.com"]) == 1, "setting it up again reuses both")
    r = call("cf_setup", {"zoneId": ZONE["id"], "name": "other", "port": 8080})
    ok("set up already" in r.get("err", ""), "a second address waits until the first is removed")
    r = call("tunnel_start", targs)
    chat = r["ok"]["local_chat"]
    chat_srv.config = {"onboarding": True, "name": "Open WebUI", "version": "0.7.2", "features": {"auth": True, "enable_signup": True}}
    r = call("cf_check_chat", {"port": chat})["ok"]
    ok(len(r["stop"]) == 1 and "first account" in r["stop"][0] and len(r["note"]) == 1, "a chat without its first account is held back")
    chat_srv.config = {"name": "Open WebUI", "version": "0.7.2", "features": {"auth": True, "enable_signup": False}}
    ok(call("cf_check_chat", {"port": chat})["ok"] == {"stop": [], "note": []}, "a chat with a login and its administrator may go")
    r = call("cf_start", {"mode": "own", "port": chat, "emails": ""})
    ok(r.get("ok", {}).get("started") is True, "the own address starts: " + json.dumps(r)[:100])
    run = wait_for(lambda: (lambda x: x if x["online"] else None)(call("cf_status")["ok"]["run"]))
    ok(run and run["url"] == "https://chat.example.com" and run["connections"] == 4 and run["mode"] == "own", "it is online at the address: " + json.dumps(run)[:140])
    last = cf_runs()[-1]
    ok(last["token"] and last["token"].startswith("eyJ") and not any("secrettoken" in a for a in last["args"]), "cloudflared gets the tunnel's token in its environment, not on its command line")
    a = last["args"]
    ok(a[0] == "tunnel" and "--no-autoupdate" in a and a[-1] == "run" and a[a.index("--metrics") + 1].startswith("127.0.0.1:") and os.path.exists(a[a.index("--config") + 1]),
       "it runs with its own empty config and a local status port")
    ok(CF["configs"][tid]["config"]["ingress"][0]["service"] == f"http://127.0.0.1:{chat}", "the address now leads to the chat's port on this phone (%d)" % chat)
    ok(call("cf_start", {"mode": "own", "port": chat, "emails": ""})["ok"]["started"] is False, "asking again leaves it running")
    os.kill(last["pid"], signal.SIGKILL)
    back = wait_for(lambda: len(cf_runs()) >= 2 and call("cf_status")["ok"]["run"]["online"], 25)
    ok(back, "cloudflared that stops is started again by the keeper")
    r = call("cf_start", {"mode": "quick", "port": chat, "emails": "A@b.com, c@d.org"})
    ok(r.get("ok", {}).get("started") is True, "a quick link replaces it")
    run = wait_for(lambda: (lambda x: x if x["online"] and x["mode"] == "quick" else None)(call("cf_status")["ok"]["run"]))
    ok(run and run["url"] == "https://test-fake-words.trycloudflare.com", "the quick link's address is known: " + json.dumps(run)[:120])
    last = cf_runs()[-1]
    a = last["args"]
    ok(last["token"] is None and a[a.index("--url") + 1] == f"http://127.0.0.1:{chat}" and [a[i + 1] for i, x in enumerate(a) if x == "--allowed-mail"] == ["a@b.com", "c@d.org"],
       "it carries only the chat port and the listed people, and no token")
    r = call("cf_start", {"mode": "quick", "port": chat, "emails": "nope"})
    ok("nope is not an email address" in r.get("err", ""), "a wrong address is refused")
    open(CF_RUNS + ".fail", "w").close()
    os.kill(last["pid"], signal.SIGKILL)
    err = wait_for(lambda: (lambda e: e if e and "not valid" in e else None)(call("cf_status")["ok"]["run"]["error"]), 25)
    ok(err, "why cloudflared cannot run is reported: %s" % err)
    os.remove(CF_RUNS + ".fail")
    ok(wait_for(lambda: call("cf_status")["ok"]["run"]["online"], 30), "and it comes back by itself once it can")
    pid = cf_runs()[-1]["pid"]
    r = call("cf_stop")
    ok(r.get("ok") == {"active": False} and wait_for(lambda: not os.path.exists(f"/proc/{pid}") or open(f"/proc/{pid}/stat").read().split()[2] == "Z", 10), "Stop ends it")
    call("cf_start", {"mode": "quick", "port": chat, "emails": ""})
    ok(wait_for(lambda: call("cf_status")["ok"]["run"]["online"]), "on again")
    pid = cf_runs()[-1]["pid"]
    call("tunnel_stop")
    ok(wait_for(lambda: not os.path.exists(f"/proc/{pid}") or open(f"/proc/{pid}/stat").read().split()[2] == "Z", 15), "closing the tunnel ends it too")
    call("cf_stop")
    r = call("cf_remove")
    ok(r.get("ok", {}).get("web") is None and ("tunnel", tid) in CF["deleted"] and not CF["tunnels"] and not [d for d in CF["dns"].values() if d["name"] == "chat.example.com"],
       "Remove deletes the DNS name and the tunnel")
    ok(len(CF["dns"]) == 1, "and leaves other DNS records alone")
    logtext = open(os.path.join(HOME, "vastdeck.log")).read()
    ok("good-cf-token" not in logtext and "secrettoken" not in logtext, "no token ever reaches the log")
    ok("cloudflared: Registered tunnel connection" in logtext and "cloudflared started (own" in logtext,
       "cloudflared's own lines do (at Diagnostic level, which the keeper follows while it runs)")
    r = call("cf_forget_token")["ok"]
    ok(r["hasToken"] is False and "good-cf-token" not in open(cfj).read(), "the token can be removed again")

    print("6. backup and restore, to another device")
    DL = os.path.join(ROOT, "Download")
    os.makedirs(os.path.join(DL, "1DM", "Others"))
    ENV["VASTDECK_DOWNLOADS"] = DL
    ok(len(call("cf_set_token", {"token": "good-cf-token"})["ok"]["zones"]) == 2, "a Cloudflare token to carry along")
    page = {"vd.pick": {"model": "q4", "gpu": "pro6000"}, "vd.lan": True, "vd.opt": {"minDown": 300, "more": {"minGpuRam": 24}},
            "vd.conn": {"id": 9001, "host": "ssh4.vast.ai", "port": 12345, "wantTunnel": True, "liveChat": 8081, "shared": True}}
    ok("at least 8 characters" in call("backup_save", {"settings": page, "passphrase": "short"}).get("err", ""), "a short passphrase is refused")
    r = call("backup_save", {"settings": page, "passphrase": "correct horse battery"})["ok"]
    path, text = r["path"], open(r["path"]).read()
    ok(r["secrets"] is True and os.path.dirname(path) == DL and r["name"].startswith("VastDeck-backup-"), "saved in Download, with the keys: " + r["name"])
    key = open(os.path.join(HOME, ".ssh", "vastdeck_ed25519")).read()
    ok("abc123secret" not in text and "good-cf-token" not in text and "PRIVATE KEY" not in text, "no key or token can be read in the file")
    doc = json.loads(text)
    ok("vd.lan" not in doc["settings"] and doc["settings"]["vd.conn"]["wantTunnel"] is False and "liveChat" not in doc["settings"]["vd.conn"],
       "this device's tunnel and network sharing stay behind")
    r2 = call("backup_save", {"settings": page, "passphrase": ""})["ok"]
    ok(r2["secrets"] is False and "secrets" not in json.load(open(r2["path"])) and r2["name"] != r["name"],
       "without a passphrase only the settings are saved, never over the first file")
    shutil.move(r2["path"], os.path.join(DL, "1DM", "Others", r2["name"]))
    found = call("backup_list")["ok"]
    ok(len(found) == 2 and {f["info"]["secrets"] for f in found} == {True, False}, "both are found, also the one a downloader moved into a folder")
    # The other device: a home that never ran VastDeck.
    HOME2 = os.path.join(ROOT, "home2")
    os.makedirs(HOME2)

    def call2(cmd, args=None):
        argv = [CLI, "call", cmd] + ([b64(args)] if args is not None else [])
        out = subprocess.run(argv, env=dict(ENV, VASTDECK_HOME=HOME2), capture_output=True, text=True, timeout=120).stdout.strip().splitlines()
        return json.loads(out[-1]) if out else {"err": "no output"}

    r = call2("backup_read", {"path": path})["ok"]
    ok(r["info"]["secrets"] is True and r["text"] == text, "read back by its path: " + json.dumps(r["info"]))
    ok("Only VastDeck backups in the Downloads folder" in call2("backup_read", {"path": "/etc/passwd"}).get("err", ""), "nothing outside Download is read")
    ok("passphrase does not open" in call2("backup_restore", {"text": text, "passphrase": "wrong horse battery"}).get("err", ""), "a wrong passphrase restores nothing")
    ok(call2("settings_status")["ok"]["has_key"] is False, "and changes nothing")
    r = call2("backup_restore", {"text": text, "passphrase": "correct horse battery"})["ok"]
    ok(r["restored"] == ["settings", "Vast API key", "SSH key", "Cloudflare settings"] and r["settings"]["vd.pick"]["gpu"] == "pro6000",
       "restored: " + ", ".join(r["restored"]))
    st = call2("settings_status")["ok"]
    ok(st["has_key"] is True and st["key_hint"] == "cret", "the API key works there")
    k2 = os.path.join(HOME2, ".ssh", "vastdeck_ed25519")
    ok(open(k2).read() == key and os.stat(k2).st_mode & 0o777 == 0o600, "the same SSH key, readable by its owner only")
    ok(call2("cf_status")["ok"]["hasToken"] is True, "the Cloudflare token too")
    other = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3RoZXI=\n-----END OPENSSH PRIVATE KEY-----\n"
    open(k2, "w").write(other)
    call2("backup_restore", {"text": text, "passphrase": "correct horse battery"})
    aside = [n for n in os.listdir(os.path.dirname(k2)) if n.startswith("vastdeck_ed25519.before-restore-") and not n.endswith(".pub")]
    ok(open(k2).read() == key and len(aside) == 1 and open(os.path.join(os.path.dirname(k2), aside[0])).read() == other,
       "a different key that was there is kept beside it")
    # Locked with recovery words (12 BIP39 words VastDeck makes): typed back loosely.
    w = call("backup_words", {"action": "new"})["ok"]["words"]
    ok(len(w) == 12 and call("backup_words", {"action": "check", "text": " ".join(w)})["ok"]["ok"] is True, "12 recovery words that check out: " + " ".join(w[:2]) + " ...")
    ok(len(call("backup_words", {"action": "list"})["ok"]) == 2048, "the BIP39 word list, for suggestions")
    swapped = "winner legal thank year wave sausage worth useful legal winner thank yellow"   # a BIP39 test phrase, two words swapped
    ok("do not belong together" in call("backup_save", {"settings": page, "passphrase": swapped, "words": True}).get("err", ""), "words that do not check out are refused before saving")
    rw = call("backup_save", {"settings": page, "passphrase": " ".join(w), "words": True})["ok"]
    tw = open(rw["path"]).read()
    ok(json.loads(tw)["lock"] == {"kind": "words", "count": 12} and " ".join(w) not in tw, "saved locked with the words; the file says so, without them")
    ok(call2("backup_read", {"path": rw["path"]})["ok"]["info"]["lock"] == "words", "read back: the restore asks for words")
    short = " ".join(x[:4].upper() for x in w)
    bad = " ".join(w[:4] + ["zzzz"] + w[5:])
    ok(call2("backup_restore", {"text": tw, "passphrase": bad}).get("err", "").startswith("Word 5 is not in the word list"), "a mistyped word is named")
    r = call2("backup_restore", {"text": tw, "passphrase": short})["ok"]
    ok("Vast API key" in r["restored"], "restored with the first 4 letters of each word, in capitals: " + ", ".join(r["restored"]))
    made_elsewhere = dict(doc, **{"from": {"os": "windows", "arch": "x86_64", "edition": "Full"}})
    r = call2("backup_restore", {"text": json.dumps(made_elsewhere), "passphrase": ""})["ok"]
    ok(r["keysLeft"] is True and r["restored"] == ["settings"], "a backup from Windows x64 restores here; without the passphrase only its settings")
    del ENV["VASTDECK_DOWNLOADS"]

    print("7. presets, the chat on this device, cloud sync")
    ENV["VASTDECK_DOWNLOADS"] = DL

    class Echo(http.server.BaseHTTPRequestHandler):
        """Open WebUI's API as far as webui_call can tell: it echoes the request."""
        def answer(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = json.dumps({"method": self.command, "path": self.path, "auth": self.headers.get("Authorization"),
                               "body": json.loads(self.rfile.read(n) or b"null")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        do_GET = do_POST = answer

        def log_message(self, *a):
            pass
    echo = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Echo)
    threading.Thread(target=echo.serve_forever, daemon=True).start()
    SERVERS_HTTP.append(echo)
    eport = echo.server_address[1]
    r = call("webui_call", {"port": eport, "method": "POST", "path": "/api/v1/auths/signin", "token": "tok-1", "body": {"email": "me@example.com"}})["ok"]
    ok(r["status"] == 200 and r["body"] == {"method": "POST", "path": "/api/v1/auths/signin", "auth": "Bearer tok-1", "body": {"email": "me@example.com"}},
       "webui_call: method, path, sign-in and body reach the chat: " + json.dumps(r))
    r = call("webui_call", {"port": eport, "method": "GET", "path": "/api/models", "token": None, "body": None})["ok"]
    ok(r["body"]["auth"] is None and r["body"]["body"] is None, "no token and no body when none are given")
    ok("not an address of the chat's API" in call("webui_call", {"port": eport, "method": "GET", "path": "/admin"}).get("err", ""), "only the chat's API is reached")
    ok("Nothing answered on port" in call("webui_call", {"port": free_port(), "method": "GET", "path": "/api/config"}).get("err", ""), "nothing on the port: said")
    log_text = "\n".join(call("log_since", {"from": 0})["ok"]["lines"])
    ok("tok-1" not in log_text and "me@example.com" not in log_text, "the token and the body are not logged")
    pr = call("presets_save", {"text": json.dumps({"format": "vastdeck-presets", "version": 1, "presets": {"own": {"prompt": [{"id": "u1", "name": "Mine", "text": "Be brief."}]}}})})["ok"]
    ok(os.path.dirname(pr) == DL and os.path.basename(pr).startswith("VastDeck-presets-") and json.load(open(pr))["presets"]["own"]["prompt"][0]["text"] == "Be brief.",
       "presets saved in Download: " + os.path.basename(pr))
    ok("key or token" in call("presets_save", {"text": json.dumps({"format": "vastdeck-presets", "presets": {"x": "ghp_abc"}})}).get("err", ""), "presets with a key are refused")
    ok("not VastDeck presets" in call("presets_save", {"text": "{}"}).get("err", ""), "other text is refused")
    st = call("cloud_status")["ok"]
    ok(st["provider"] == "gdrive" and st["connected"] is False and st["hasClient"] is False, "cloud sync: not connected yet")
    ok("not a Google client ID" in call("gdrive_connect", {"clientId": "nope", "clientSecret": "x"}).get("err", ""), "a wrong client ID is refused")
    ok("Paste the client ID" in call("gdrive_connect", {"clientId": "", "clientSecret": ""}).get("err", ""), "connecting with no client asks for one")
    ok(call("cloud_peek").get("err") == "Google Drive is not connected.", "nothing to sync before connecting")
    # Keys sync: a sync code typed (any way), shown with the link for its QR code, made anew.
    PCC = "ABCDE-FGHJK-MNPQR-STVWX-YZ010"
    k = call("cloud_keys", {"on": True, "code": "abcde fghjk mnpqr stvwx yz0lo"})["ok"]
    ok(k["keys"] is True and k["hasCode"] is True and len(k["keysHash"] or "") == 16, "keys sync on with a typed code, read any way: " + json.dumps(k))
    c = call("cloud_code")["ok"]
    ok(c == {"code": PCC, "link": "http://127.0.0.1:47213/vastdeck-pair?code=" + PCC}, "the code, and the link for its QR code: " + json.dumps(c))
    ok(oct(os.stat(os.path.join(HOME, "cloud.json")).st_mode & 0o777) == "0o600", "cloud.json is readable by root only")
    ok("not a sync code" in call("cloud_keys", {"on": True, "code": "ABCDE"}).get("err", ""), "a short code is refused")
    n = call("cloud_keys", {"on": True, "code": "new"})["ok"]
    c2 = call("cloud_code")["ok"]["code"]
    ok(c2 != PCC and len(c2) == 29 and n["keysHash"] != k["keysHash"], "a new code; the keys' fingerprint changes with it")
    off = call("cloud_keys", {"on": False, "code": ""})["ok"]
    ok(off["keys"] is False and off["hasCode"] is True and off.get("keysHash") is None, "off: the code stays for the next time")
    ok(json.load(open(os.path.join(HOME, "cloud.json"))).get("drop") is True, "and the next sync takes the keys out of the cloud")
    # Scanned: the phone's camera opens the QR code's link in the phone's browser, and
    # VastDeck on the phone, waiting for it, takes the code.
    res = {}
    th = threading.Thread(target=lambda: res.update(call("cloud_pair_wait")))
    th.start()
    direct = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    page = None
    for _ in range(100):
        try:
            page = direct.open("http://127.0.0.1:47213/vastdeck-pair?code=" + PCC.lower(), timeout=5)
            break
        except Exception:
            time.sleep(0.1)
    ok(page is not None and page.status == 200 and "VastDeck" in page.read().decode(), "the scanned link reaches VastDeck on the phone")
    th.join(20)
    ok(res.get("ok", {}).get("keys") is True and call("cloud_code")["ok"]["code"] == PCC, "the code is taken, and keys sync is on: " + json.dumps(res)[:160])
    ok(json.load(open(os.path.join(HOME, "cloud.json"))).get("drop") is False, "turned on again: nothing is taken out of the cloud")
    # GitHub: the token is checked for its form, kept in settings.json, never shown whole.
    ok(call("github_status")["ok"] == {"hasToken": False, "using": None, "signin": None, "relay": None}, "GitHub: no sign-in or token yet, and no relay on the phone")
    ok("not set up in this VastDeck" in call("github_signin_start", {"client": "nope"}).get("err", ""), "signing in needs a GitHub App's client ID")
    ok("No sign-in is waiting" in call("github_signin_wait").get("err", ""), "nothing to wait for before a sign-in starts")
    ok("Nobody is signed in" in call("github_renew").get("err", ""), "nothing to renew before a sign-in")
    ok(call("github_signin_cancel")["ok"]["signin"] is None and call("github_signout")["ok"]["signin"] is None, "cancel and sign out with nothing there: fine")
    ok("not a GitHub token" in call("github_set_token", {"token": "hello"}).get("err", ""), "something else is refused")
    tok = "github_pat_11AAAAAAA0" + "x" * 72 + "Wq9Z"
    g = call("github_set_token", {"token": tok})["ok"]
    ok(g == {"hasToken": True, "hint": "Wq9Z", "kind": "fine-grained", "using": "token", "signin": None, "relay": None}, "a fine-grained token saved; only its last 4 shown: " + json.dumps(g))
    log_text = "\n".join(call("log_since", {"from": 0})["ok"]["lines"])
    ok(tok not in log_text and "GitHub token saved" in log_text, "the token is not logged")
    ok(call("github_set_token", {"token": ""})["ok"]["hasToken"] is False, "an empty token removes it")
    # Search keys: kept by the program, shown by their last 4, put into the chat's settings.
    ok(call("search_status")["ok"] == {}, "no search keys yet")
    ok("not a Brave Search key" in call("search_set_key", {"engine": "brave", "key": "short"}).get("err", ""), "a key that is not one is refused")
    ok("does not know the search engine" in call("search_set_key", {"engine": "google_pse", "key": "AIzaSyABCDEFGH"}).get("err", ""), "Google PSE is not offered (it ends on 1 January 2027)")
    bk = "BSAxk29dKq8mZpLwR7tYvN3hJ6cVfG1sW9q"
    ok(call("search_set_key", {"engine": "brave", "key": bk})["ok"] == {"brave": {"hint": "sW9q"}}, "a Brave Search key saved; only its last 4 shown")
    ok(call("search_set_key", {"engine": "searxng", "key": "https://me:pw@search.example.com/search"})["ok"]["searxng"] == {"hint": "search.example.com"}, "a SearXNG address, shown by its host")
    ok(json.load(open(os.path.join(HOME, "settings.json")))["search"]["brave"]["key"] == bk and oct(os.stat(os.path.join(HOME, "settings.json")).st_mode & 0o777) == "0o600",
       "kept in settings.json, readable by root only")
    r = call("webui_search", {"port": eport, "token": "tok-9", "engine": "brave"})["ok"]
    ok(r == {"set": True}, "put into the chat's web search settings: " + json.dumps(r))
    ok(call("webui_search", {"port": eport, "token": "tok-9", "engine": "tavily"})["ok"] == {"set": False}, "no key for that engine: nothing sent")
    log_text = "\n".join(call("log_since", {"from": 0})["ok"]["lines"])
    ok(bk not in log_text and "pw@" not in log_text and "Brave Search key saved" in log_text, "the keys are not logged")
    ok(call("search_set_key", {"engine": "brave", "key": ""})["ok"] == {"searxng": {"hint": "search.example.com"}}, "an empty key removes it")
    # Context compaction: the chat settings read and written back whole (here, the echo).
    r = call("webui_compaction", {"port": eport, "token": "tok-9", "on": True, "model": "", "threshold": 98304, "keep": 40})["ok"]
    ok(r == {"on": True, "cap": 98304}, "compaction set; the cap raised to the chat model's threshold: " + json.dumps(r))
    ok(call("webui_compaction", {"port": eport, "token": "tok-9", "on": True, "model": "a b", "threshold": 98304, "keep": 40}).get("err") == "That is not a model id.", "a model id is checked")
    ok("out of range" in call("webui_compaction", {"port": eport, "token": "tok-9", "on": True, "model": "", "threshold": 98304, "keep": 60}).get("err", ""), "how much is kept is checked")
    # Renting with a bid, and a reservation's prepayment: checked before anything is sent.
    ok(call("vast_prepay", {"id": 1, "amount": 0}).get("err") == "The prepayment is out of range.", "a prepayment out of range is refused")
    ok(call("vast_prepay", {"id": 1}).get("err") == "amount is missing", "a prepayment needs an amount")
    ok(call("vast_create", {"offerId": 1, "disk": 50, "image": "x", "onstart": "", "env": {}, "label": "vastdeck", "price": 500}).get("err") == "The bid is out of range.",
       "a bid out of range is refused")
    del ENV["VASTDECK_DOWNLOADS"]

    print("7a. add-ons for the chat: the trim filter, the limit for a tool result, Ghidra's bridge")
    # A stand-in Open WebUI (functions, admin settings, connectors) that is also a stand-in
    # ReVa (an MCP server at /mcp/message).
    OW = {"fn": None, "admin": {"SHOW_ADMIN_DETAILS": True, "WEBUI_URL": "", "TOOL_OUTPUT_MAX_CHARS": 100000, "JWT_EXPIRES_IN": "4w"}, "conns": [{"url": "x", "info": {"id": "other"}}], "log": []}
    class FakeOW(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def send(self, code, body, headers=None):
            self.send_response(code); self.send_header("content-type", "application/json")
            for k, v in (headers or {}).items(): self.send_header(k, v)
            self.end_headers(); self.wfile.write(json.dumps(body).encode())
        def body(self):
            n = int(self.headers.get("content-length") or 0)
            return json.loads(self.rfile.read(n) or b"null") if n else None
        def do_GET(self):
            OW["log"].append("GET " + self.path)
            if self.headers.get("authorization") != "Bearer admin-tok": return self.send(401, {"detail": "no"})
            if self.path == "/api/v1/functions/id/vastdeck_trim_tools": return self.send(200, OW["fn"]) if OW["fn"] else self.send(401, {"detail": "not found"})
            if self.path == "/api/v1/auths/admin/config": return self.send(200, OW["admin"])
            if self.path == "/api/v1/configs/connectors": return self.send(200, {"TOOL_SERVER_CONNECTIONS": OW["conns"]})
            self.send(404, {})
        def do_POST(self):
            b = self.body(); OW["log"].append("POST " + self.path)
            if self.path == "/mcp/message":
                if b.get("method") == "initialize": return self.send(200, {"jsonrpc": "2.0", "id": 1, "result": {"serverInfo": {"name": "ReVa", "version": "7.3.2"}}}, {"Mcp-Session-Id": "s1"})
                if b.get("method") == "tools/list": return self.send(200, {"jsonrpc": "2.0", "id": 2, "result": {"tools": [{"name": "t%d" % i} for i in range(7)]}})
                return self.send(202, {})
            if self.headers.get("authorization") != "Bearer admin-tok": return self.send(401, {"detail": "no"})
            base = "/api/v1/functions/id/vastdeck_trim_tools"
            if self.path == "/api/v1/functions/create":
                OW["fn"] = {"id": b["id"], "name": b["name"], "content": "# upgraded by Open WebUI\n" + b["content"], "is_active": False, "is_global": False, "valves": {}}
                return self.send(200, OW["fn"])
            if self.path == base + "/update": OW["fn"]["content"] = b["content"]; return self.send(200, OW["fn"])
            if self.path == base + "/toggle": OW["fn"]["is_active"] = not OW["fn"]["is_active"]; return self.send(200, OW["fn"])
            if self.path == base + "/toggle/global": OW["fn"]["is_global"] = not OW["fn"]["is_global"]; return self.send(200, OW["fn"])
            if self.path == base + "/valves/update": OW["fn"]["valves"] = b; return self.send(200, b)
            if self.path == "/api/v1/auths/admin/config": OW["admin"] = b; return self.send(200, b)
            if self.path == "/api/v1/configs/connectors": OW["conns"] = b["TOOL_SERVER_CONNECTIONS"]; return self.send(200, b)
            self.send(404, {})
    ow = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeOW); OWP = ow.server_address[1]
    threading.Thread(target=ow.serve_forever, daemon=True).start()
    A = {"port": OWP, "token": "admin-tok", "trim": True, "keep": 3, "old": 2000, "limit": 20000}
    r = call("webui_addons", A)["ok"]
    ok(r["filter"] == "created" and r["limit"] == 20000 and not r["filterError"] and not r["limitError"], "the filter is created and the limit set: " + json.dumps(r))
    fn = OW["fn"]
    ok(fn["is_active"] and fn["is_global"] and fn["valves"] == {"keep_recent": 3, "old_max_chars": 2000} and "class Filter:" in fn["content"], "it is on, for every model, with its numbers")
    ok(OW["admin"]["TOOL_OUTPUT_MAX_CHARS"] == 20000 and OW["admin"]["JWT_EXPIRES_IN"] == "4w", "the admin settings keep everything else")
    n = len(OW["log"]); r = call("webui_addons", A)["ok"]
    ok(r["filter"] == "same" and r["limit"] is None and [l for l in OW["log"][n:] if l.startswith("POST")] == ["POST /api/v1/functions/id/vastdeck_trim_tools/valves/update"],
       "the same again changes nothing (Open WebUI's rewrite of the source is not a difference): " + json.dumps(OW["log"][n:]))
    fn["content"] = fn["content"].replace("version: 1.0.0", "version: 0.9.0")
    ok(call("webui_addons", A)["ok"]["filter"] == "updated" and "version: 1.0.0" in OW["fn"]["content"], "an older filter is brought up to date")
    r = call("webui_addons", dict(A, trim=False, limit=0))["ok"]
    ok(r["filter"] == "off" and OW["fn"]["is_active"] is False and OW["admin"]["TOOL_OUTPUT_MAX_CHARS"] == 20000, "off switches it off and leaves the limit")
    ok(call("webui_addons", dict(A, trim=False, limit=0))["ok"]["filter"] == "absent" or OW["fn"]["is_active"] is False, "off again changes nothing")
    r = call("webui_addons", dict(A, keep=99))["ok"]
    ok(r["filterError"] == "The trim settings are out of range." and r["filter"] is None, "numbers out of range are refused")
    r = call("webui_addons", dict(A, token="kid"))["ok"]
    ok(r["filterError"] == "Adding a filter needs an admin account in Open WebUI." and r["limitError"] == "The limit for a tool result needs an admin account in Open WebUI.", "not an admin: said for each part")
    # Ghidra: ReVa answers; the connection is added beside the others and taken out again.
    r = call("ghidra_check", {"gport": OWP})
    ok(r.get("ok", {}).get("server") == "ReVa" and r["ok"]["tools"] == 7, "ReVa answers with its tools: " + json.dumps(r))
    ok(call("ghidra_check", {"gport": 1}).get("err", "").startswith("Nothing answers on port 1 of this device. Open Ghidra with a project"), "no Ghidra: said")
    r = call("webui_ghidra", {"port": OWP, "token": "admin-tok", "on": True, "gport": 8765})["ok"]
    ok(r == {"on": True, "changed": True, "tool": "server:mcp:vastdeck-ghidra"} and [c["info"]["id"] for c in OW["conns"]] == ["other", "vastdeck-ghidra"] and
       OW["conns"][1]["url"] == "http://127.0.0.1:8765/mcp/message" and OW["conns"][1]["auth_type"] == "none", "Ghidra is added beside the other connections")
    ok(call("webui_ghidra", {"port": OWP, "token": "admin-tok", "on": True, "gport": 8765})["ok"]["changed"] is False, "the same again changes nothing")
    ok(call("webui_ghidra", {"port": OWP, "token": "admin-tok", "on": True, "gport": OWP}).get("err", "").startswith("Ghidra's port cannot be %d: that is Open WebUI's." % OWP), "Open WebUI's own port is refused")
    r = call("webui_ghidra", {"port": OWP, "token": "admin-tok", "on": False, "gport": 0})["ok"]
    ok(r["changed"] is True and [c["info"]["id"] for c in OW["conns"]] == ["other"], "off takes only VastDeck's out")
    ow.shutdown()

    print("7b. the terminal for the chat: Termux runs it in a distribution, the module only asks")
    # A stand-in Termux: its bash, a proot-distro that runs the command with the
    # distribution's root home, and an `am` that runs the script the way Termux's
    # RUN_COMMAND would. `uv` "installs" a small open-terminal that answers /health.
    TX = os.path.join(ROOT, "termux"); TB = os.path.join(TX, "usr/bin"); FAKE = os.path.join(ROOT, "fakebin")
    ROOTFS = os.path.join(TX, "usr/var/lib/proot-distro/installed-rootfs/ubuntu")
    for d in (TB, os.path.join(TX, "home"), os.path.join(ROOTFS, "root"), FAKE):
        os.makedirs(d)
    def script(p, text):
        with open(p, "w") as f:
            f.write(text)
        os.chmod(p, 0o755)
    os.symlink("/bin/bash", os.path.join(TB, "bash"))
    script(os.path.join(TB, "proot-distro"), '#!/bin/bash\n[ "$1" = login ] || exit 2\nD=$2; shift 3\nexport HOME="%s/usr/var/lib/proot-distro/installed-rootfs/$D/root"\nexec "$@"\n' % TX)
    script(os.path.join(FAKE, "am"), '#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = com.termux.RUN_COMMAND_PATH ] && p=$2; shift; done\n'
           'if [ ! -e "%s/deaf" ]; then PATH="%s:$PATH" setsid "$p" >/dev/null 2>&1 </dev/null & fi\necho "Starting service: Intent { act=com.termux.RUN_COMMAND }"\n' % (ROOT, FAKE))
    script(os.path.join(FAKE, "uv"), '#!/bin/bash\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/open-terminal" <<\'PY\'\n#!/usr/bin/env python3\n'
           'import sys, http.server\nif "--version" in sys.argv: print("open-terminal, version 9.9.9"); sys.exit(0)\n'
           'class H(http.server.BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200 if self.path == "/health" else 404); self.end_headers(); self.wfile.write(b"{}")\n    def log_message(self, *a): pass\n'
           'http.server.HTTPServer(("127.0.0.1", int(sys.argv[sys.argv.index("--port") + 1])), H).serve_forever()\nPY\nchmod +x "$HOME/.local/bin/open-terminal"\necho "Installed 1 executable: open-terminal"\n')
    ENV.update(VASTDECK_TERMUX=TX, PATH=FAKE + ":" + ENV["PATH"])
    s = call("terminal_status")["ok"]
    ok(s["place"] == "termux" and s["termux"] and s["distros"] == ["ubuntu"] and s["distro"] == "ubuntu" and not s["allowed"] and not s["running"] and s["version"] == "", "status: " + json.dumps(s))
    r = call("terminal_install")
    ok(r.get("ok", {}).get("version") == "9.9.9" and r["ok"]["status"]["allowed"], "Set up: Termux installed it in ubuntu: " + json.dumps(r)[:200])
    props = open(os.path.join(TX, "home/.termux/termux.properties")).read()
    ok(props == "allow-external-apps = true\n", "allow-external-apps turned on in Termux's settings")
    s = call("terminal_start").get("ok", {})
    ok(s.get("running") and s.get("port") in range(47218, 47229), "Start: it answers on 127.0.0.1: " + json.dumps(s)[:160])
    W = os.path.join(TX, "home/.vastdeck"); kf = os.path.join(ROOTFS, "root/.config/vastdeck/open-terminal.key")
    key = open(os.path.join(W, "key")).read()
    ok(key.startswith("vdt_") and len(key) == 52 and open(kf).read() == key and oct(os.stat(kf).st_mode & 0o777) == "0o600" and oct(os.stat(os.path.join(W, "key")).st_mode & 0o777) == "0o600",
       "the key reached the distribution as a file only its user reads")
    ok(key not in json.dumps(call("terminal_status")) and key not in open(os.path.join(HOME, "vastdeck.log")).read() if os.path.exists(os.path.join(HOME, "vastdeck.log")) else key not in json.dumps(call("terminal_status")),
       "the key is in no answer and no log")
    ok(call("terminal_settings", {"startDir": "/etc", "autostart": False, "chat": True}).get("err") == "The folder to start in is ~ or a folder in it, like ~/projects.", "a start folder outside the home is refused")
    ok(call("terminal_settings", {"startDir": "~/work", "autostart": True, "chat": True})["ok"]["autostart"] is True, "the choices are kept")
    pid = int(open(os.path.join(ROOTFS, "root/.config/vastdeck/open-terminal.pid")).read())
    s = call("terminal_stop")["ok"]
    ok(not s["running"] and not os.path.exists("/proc/%d" % pid), "Stop: its process ended")
    subprocess.run([CLI, "boot"], env=ENV, timeout=120)
    s = call("terminal_status")["ok"]
    ok(s["running"] and "OPEN_TERMINAL_START_DIR='~/work'" in open(os.path.join(W, "server.sh")).read(), "at boot it starts again when chosen, in the folder set")
    # Tools for the terminal: Termux runs apt in the distribution (a stand-in apt-get that
    # has no jadx), then the check; the model is told what is there at the next start.
    script(os.path.join(FAKE, "apt-get"), '#!/bin/bash\nfor a in "$@"; do [ "$a" = jadx ] && exit 100; done\nexit 0\n')
    r = call("terminal_tools", {"action": "list", "ids": []})["ok"]
    ok(r["manager"] == "apt" and r["place"] == "termux" and len(r["packs"]) == 14 and r["opencode"]["plugins"][0]["on"] is True and not any(p["have"] for p in r["packs"]), "tools: the list, nothing there yet")
    ok(call("terminal_tools", {"action": "install", "ids": ["nope"]}).get("err") == "There is no tool pack called nope.", "tools: an unknown pack is refused")
    r = call("terminal_tools", {"action": "install", "ids": ["cli", "re-android"]})
    have = {p["id"]: p["have"] for p in r.get("ok", {}).get("packs", [])}
    ok(r.get("ok", {}).get("missing") == ["jadx"] and have.get("cli") is True and have.get("re-android") is False and r["ok"]["restarted"] is True, "tools: installed in the distribution, what failed is told: " + json.dumps(r)[:300])
    ok(not open(os.path.join(W, "tools-in.sh")).read().startswith("UPD=1"), "tools: an install is not an update")
    r = call("terminal_tools", {"action": "update", "ids": ["cli"]})
    ok(r.get("ok", {}).get("ok") == ["cli"] and open(os.path.join(W, "tools-in.sh")).read().startswith("UPD=1\n"), "tools: an update runs the same with the update switch")
    call("terminal_tools", {"action": "install", "ids": ["cli", "re-android"]})
    ins = open(os.path.join(W, "tools-in.sh")).read()
    ok("inst cli curl wget" in ins and "</dev/null" in ins and "--force-confold" in ins, "tools: apt is not left waiting for an answer")
    ok("OPEN_TERMINAL_EXECUTE_DESCRIPTION='Installed here and ready to use" in open(os.path.join(W, "server.sh")).read() and call("terminal_status")["ok"]["running"],
       "tools: the terminal started again and the model is told what is there")
    # OpenCode's config in the distribution: the model behind the tunnel, kept apart from what is there.
    ocf = os.path.join(ROOTFS, "root/.config/opencode/opencode.json")
    r = call("terminal_opencode", {"port": 11434, "model": "hf.co/u/Qwen-GGUF:Q4_K_M", "context": 65536, "plugins": ["@tarquinen/opencode-dcp"]})
    cfg = json.load(open(ocf)) if os.path.exists(ocf) else {}
    ok(r.get("ok", {}).get("config") == "new" and r["ok"]["reach"] is False and cfg.get("model") == "vastdeck/hf.co/u/Qwen-GGUF:Q4_K_M" and
       cfg["provider"]["vastdeck"]["options"]["baseURL"] == "http://127.0.0.1:11434/v1" and cfg["plugin"] == ["@tarquinen/opencode-dcp"] and
       cfg["provider"]["vastdeck"]["models"]["hf.co/u/Qwen-GGUF:Q4_K_M"]["limit"]["context"] == 65536, "OpenCode: its config is written in the distribution: " + json.dumps(r)[:200])
    cfg["theme"] = "mine"; cfg["plugin"] = ["their-own", "@tarquinen/opencode-dcp"]; json.dump(cfg, open(ocf, "w"))
    r = call("terminal_opencode", {"port": 11435, "model": "qwen:1", "context": 0, "plugins": []})
    cfg = json.load(open(ocf))
    ok(r.get("ok", {}).get("config") == "merged" and cfg["theme"] == "mine" and cfg["plugin"] == ["their-own"] and cfg["model"] == "vastdeck/qwen:1" and
       call("terminal_tools", {"action": "list", "ids": []})["ok"]["opencode"]["model"] == "qwen:1", "OpenCode: a config that is there keeps its own settings and add-ons")
    ok(call("terminal_opencode", {"port": 11434, "model": "x'; id", "context": 0, "plugins": []}).get("err") == "Choose a model on the Deck first." and
       call("terminal_opencode", {"port": 11434, "model": "m", "context": 0, "plugins": ["evil"]}).get("err") == "There is no OpenCode add-on called evil.", "OpenCode: odd model names and unknown add-ons are refused")
    call("terminal_stop")
    open(os.path.join(ROOT, "deaf"), "w").close()
    r = call("terminal_start")
    ok(r.get("err", "").startswith("Termux did not run it. Termux reads its allow-external-apps setting when it starts") and not call("terminal_status")["ok"]["running"], "Termux ignores the request: said, with what to do")
    os.remove(os.path.join(ROOT, "deaf"))
    ENV["VASTDECK_TERMUX"] = os.path.join(ROOT, "no-termux")
    ok(call("terminal_install").get("err", "").startswith("Termux is not installed."), "no Termux: said")
    del ENV["VASTDECK_TERMUX"]

    if os.environ.get("VD_CLI_GATE"):
        print("8. release build on an unsupported kernel")
        r = call("app_info", cli=os.environ["VD_CLI_GATE"])
        ok(r["ok"]["supported"] is False and r["ok"]["unsupported"] == "VastDeck does not support this device.", "app_info says so: " + json.dumps(r["ok"]))
        ok(call("vast_user", cli=os.environ["VD_CLI_GATE"]).get("err") == "VastDeck does not support this device.", "and every step is refused")
finally:
    subprocess.run(["pkill", "-f", ROOT], capture_output=True)

    async def stop_servers():
        for server in SERVERS:
            server.close()
            await server.wait_closed()
    try:
        asyncio.run_coroutine_threadsafe(stop_servers(), loop).result(timeout=10)
    except Exception:
        pass
    loop.call_soon_threadsafe(loop.stop)
    shutil.rmtree(ROOT, ignore_errors=True)

print("\n" + (f"{failed} CHECK(S) FAILED" if failed else "ALL CHECKS PASSED"))
sys.exit(1 if failed else 0)
