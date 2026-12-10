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
import urllib.request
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
        body = self.server.reply.encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


def http_server(reply):
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Quiet)
    srv.reply = reply
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1]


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

    if os.environ.get("VD_CLI_GATE"):
        print("5. release build on an unsupported kernel")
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
