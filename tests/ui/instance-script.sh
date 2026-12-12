#!/usr/bin/env bash
# Runs the instance scripts that the app generates (written to the temp folder by
# tests/ui/run.js) against stand-in versions of ollama, curl, nvidia-smi and the
# like, and checks the result for each situation. Nothing real is touched.
#
#   NODE_PATH=$(npm root -g) node tests/ui/run.js && bash tests/ui/instance-script.sh
set -u
PREP="${1:-${TMPDIR:-/tmp}/vastdeck-ui-test/prep.sh}"
[ -r "$PREP" ] || { echo "No script at $PREP. Run tests/ui/run.js first."; exit 2; }
bash -n "$PREP" || { echo "FAIL: syntax error in the generated script"; exit 1; }
STUB=$(mktemp -d); trap 'rm -rf "$STUB"' EXIT

cat > "$STUB/curl" <<'STUBEOF'
#!/bin/bash
# stand-in curl: answers by URL
url=""; for a in "$@"; do case "$a" in http://*|https://*) url="$a";; esac; done
case "$url" in
  */api/version)
     # FAKE_PROXY_PORT: a login proxy (Vast's) answers 401 there; FAKE_OLLAMA_PORT: the only port Ollama is on.
     if [ -n "$FAKE_PROXY_PORT" ] && [[ "$url" == *":$FAKE_PROXY_PORT/"* ]]; then case " $* " in *" -sf "*) exit 22;; esac; echo "Unauthorized"; exit 0; fi
     if [ "$FAKE_OLLAMA_UP" = 1 ] && { [ -z "$FAKE_OLLAMA_PORT" ] || [[ "$url" == *":$FAKE_OLLAMA_PORT/"* ]]; }; then echo '{"version":"0.9.9"}'; exit 0; fi
     [ -f "$FAKE_DIR/served" ] && { echo '{"version":"0.9.9"}'; exit 0; }; exit 7;;
  https://ollama.com/install.sh) echo 'cp "$FAKE_OLLAMA_SRC" "$FAKE_BIN/ollama" && chmod +x "$FAKE_BIN/ollama"';;
  */api/generate) printf '%s' "$FAKE_LOAD"; [ -n "$FAKE_LOAD" ]; exit $?;;
  *) port="${url##*:}"; port="${port%%/*}"
     if [ "$port" = "$FAKE_CHAT_PORT" ]; then
       case " $* " in *" -o /dev/null "*) : ;; *) echo "<title>${FAKE_CHAT_TITLE:-Open WebUI}</title>";; esac
       exit 0
     fi; exit 7;;
esac
STUBEOF
cat > "$STUB/ollama" <<'STUBEOF'
#!/bin/bash
case "$1" in
  list) echo "NAME ID SIZE MODIFIED"; [ -f "$FAKE_DIR/pulled" ] && echo "model:latest abc 33 GB now";;
  pull) n=$(cat "$FAKE_DIR/pulls" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_DIR/pulls"
        printf '\033[?25l\033[1Gpulling manifest\033[K\n\033[1Gpulling abc 50%%\033[K\n' >&2
        if [ "$n" -le "${FAKE_PULL_FAILS:-0}" ]; then echo "Error: unexpected EOF" >&2; exit 1; fi
        printf '\033[1Gsuccess\033[K\n' >&2; touch "$FAKE_DIR/pulled"; exit 0;;
  ps) echo "NAME ID SIZE PROCESSOR CONTEXT UNTIL"; echo "model:latest abc 41 GB ${FAKE_PROC:-100% GPU} 131072 Forever";;
  --version) echo "ollama version is ${FAKE_VERSION:-0.40.21}";;
  show) printf '  Model\n    architecture    qwen\n\n  Capabilities\n    completion\n'; [ "${FAKE_TOOLS:-1}" = 1 ] && printf '    tools\n'; printf '\n  Parameters\n    stop    x\n';;
esac
STUBEOF
printf '#!/bin/bash\necho "RTX PRO 6000, 97887 MiB"\n' > "$STUB/nvidia-smi"
printf '#!/bin/bash\nexit 0\n' > "$STUB/sleep"      # no real waiting
printf '#!/bin/bash\nexit 1\n' > "$STUB/ss"
chmod +x "$STUB"/*

fails=0
# check NAME WANTED_EXIT WANTED_TEXT [VAR=value ...]
check(){
  local name="$1" want="$2" text="$3"; shift 3
  local d out code; d=$(mktemp -d)
  out=$(env -i PATH="$STUB:/usr/bin:/bin" HOME="$d" FAKE_DIR="$d" "$@" bash -s < "$PREP" 2>&1); code=$?
  rm -rf "$d"
  if [ "$code" = "$want" ] && printf '%s' "$out" | grep -q -- "$text"; then echo "   ok  $name"
  else fails=$((fails+1)); echo "   FAIL $name (exit $code, wanted $want and \"$text\")"; printf '%s\n' "$out" | tail -5 | sed 's/^/        /'; fi
}
LOADED='{"model":"x","done":true,"done_reason":"load"}'
check "all good"                         0 "VASTDECK_CHAT_PORT=8080" FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080
check "full GPU fit is reported"         0 "VASTDECK_GPU=full"       FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080
check "download fails once, then works"  0 "Trying again (1 of 2)"   FAKE_OLLAMA_UP=1 FAKE_PULL_FAILS=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080
check "download fails three times"       4 "failed 3 times"          FAKE_OLLAMA_UP=1 FAKE_PULL_FAILS=9
check "Ollama not running"               3 "not answering"           FAKE_OLLAMA_UP=0
check "model does not load"              6 "did not load"            FAKE_OLLAMA_UP=1 FAKE_LOAD='{"error":"not enough memory"}'
check "no chat UI"                       0 "VASTDECK_CHAT_PORT=none" FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=0
check "model partly on the CPU"          0 "VASTDECK_GPU=partial"    FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080 "FAKE_PROC=31%/69% CPU/GPU"
check "another web app instead of the chat" 0 "VASTDECK_CHAT_PORT=3000" FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=3000 FAKE_CHAT_TITLE=Other
check "Ollama on its own port"           0 "VASTDECK_OLLAMA_PORT=21434" FAKE_OLLAMA_UP=1 OLLAMA_HOST=0.0.0.0:21434 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=7500
check "tool support is reported"         0 "VASTDECK_TOOLS=yes"      FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080
check "old Ollama without tool support"  0 "VASTDECK_TOOLS=no"       FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080 FAKE_TOOLS=0 FAKE_VERSION=0.11.2
check "Ollama version is reported"       0 "VASTDECK_OLLAMA_VERSION=0.11.2" FAKE_OLLAMA_UP=1 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=8080 FAKE_VERSION=0.11.2
# Vast's templates: Ollama on 21434 behind a login proxy on 11434 (OLLAMA_HOST not set in the SSH session).
check "a login proxy on 11434 is not Ollama" 0 "VASTDECK_OLLAMA_PORT=21434" FAKE_OLLAMA_UP=1 FAKE_PROXY_PORT=11434 FAKE_OLLAMA_PORT=21434 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=7500
check "Vast's Open WebUI on 17500"       0 "VASTDECK_CHAT_PORT=17500" FAKE_OLLAMA_UP=1 FAKE_PROXY_PORT=11434 FAKE_OLLAMA_PORT=21434 FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=17500
# A template without Ollama: it is installed and started; its port is kept for the next start.
NOOL=$(mktemp -d); for f in "$STUB"/*; do [ "$(basename "$f")" = ollama ] || cp "$f" "$NOOL/"; done
printf '#!/bin/bash\nexit 1\n' > "$NOOL/pgrep"
printf '#!/bin/bash\nenv | grep "^OLLAMA_HOST" > "$FAKE_DIR/served"\n' > "$NOOL/nohup"; chmod +x "$NOOL"/*
noollama(){
  local d out code; d=$(mktemp -d); mkdir "$d/bin"
  out=$(env -i PATH="$d/bin:$NOOL:/usr/bin:/bin" HOME="$d" FAKE_DIR="$d" FAKE_BIN="$d/bin" FAKE_OLLAMA_SRC="$STUB/ollama" FAKE_LOAD="$LOADED" FAKE_CHAT_PORT=0 "$@" bash -s < "$PREP" 2>&1); code=$?
  printf '%s|%s|%s|%s' "$code" "$(cat "$d/.vastdeck/ollama-added" 2>/dev/null)" "$(cat "$d/served" 2>/dev/null)" "$(printf '%s' "$out" | grep -c 'Installing Ollama')"; rm -rf "$d"
}
r=$(noollama); [ "$r" = "0|11434|OLLAMA_HOST=127.0.0.1:11434|1" ] && echo "   ok  no Ollama: installed, started on 11434, remembered" || { fails=$((fails+1)); echo "   FAIL no Ollama: installed, started on 11434, remembered ($r)"; }
printf '#!/bin/bash\necho "LISTEN 0 4096 *:11434 *:*"\n' > "$NOOL/ss"; chmod +x "$NOOL/ss"
r=$(noollama); [ "$r" = "0|21434|OLLAMA_HOST=127.0.0.1:21434|1" ] && echo "   ok  no Ollama, 11434 taken: started on 21434" || { fails=$((fails+1)); echo "   FAIL no Ollama, 11434 taken: started on 21434 ($r)"; }
printf '#!/bin/bash\nexit 1\n' > "$NOOL/ss"; chmod +x "$NOOL/ss"
r=$(noollama FAKE_OLLAMA_SRC=/nonexistent); case "$r" in 3\|*) echo "   ok  no Ollama and the install fails: stops with 3";; *) fails=$((fails+1)); echo "   FAIL no Ollama and the install fails ($r)";; esac
rm -rf "$NOOL"

# ---- the "Update Ollama" script ----
UPD="$(dirname "$PREP")/update.sh"
if [ -r "$UPD" ]; then
  bash -n "$UPD" || { echo "FAIL: syntax error in the update script"; exit 1; }
  printf '#!/bin/bash\nexit 0\n' > "$STUB/apt-get"
  printf '#!/bin/bash\nexit 0\n' > "$STUB/pkill"
  # stand-in installer download: the "installer" is whatever FAKE_INSTALLER holds
  printf '#!/bin/bash\nprintf "%%s\\n" "${FAKE_INSTALLER:-echo installed}"\n' > "$STUB/curl"
  printf '#!/bin/bash\n[ "$FAKE_SUPERVISOR" = 1 ] || exit 3\n[ "$1" = restart ] && echo "restarted by supervisor"\nexit 0\n' > "$STUB/supervisorctl"
  # stand-in nohup: records the settings the server would be started with
  printf '#!/bin/bash\nenv | grep "^OLLAMA_" | sort > "$FAKE_DIR/served"\n' > "$STUB/nohup"
  chmod +x "$STUB"/*
  # upd NAME WANTED_EXIT WANTED_TEXT WANTED_SETTINGS [VAR=value ...]
  upd(){
    local name="$1" want="$2" text="$3" served="$4"; shift 4
    local d out code got; d=$(mktemp -d)
    printf 'PATH="/usr/bin:/bin"\nOLLAMA_CONTEXT_LENGTH=65536\nOLLAMA_KV_CACHE_TYPE="q8_0"\nNOTE=two words\nOLLAMA_HOST=0.0.0.0:21434\n' > "$d/environment"
    out=$(sed -e "s#/etc/environment#$d/environment#g" -e "s#/tmp/ollama.log#$d/ollama.log#g" "$UPD" | env -i PATH="$STUB:/usr/bin:/bin" HOME="$d" FAKE_DIR="$d" "$@" bash -s 2>&1); code=$?
    # The server is started in the background: give it a moment to appear.
    if [ -n "$served" ]; then for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -s "$d/served" ] && break; /bin/sleep 0.1; done; fi
    got=""; [ -f "$d/served" ] && got=$(tr '\n' ' ' < "$d/served"); rm -rf "$d"
    if [ "$code" = "$want" ] && printf '%s' "$out" | grep -q -- "$text" && [ "$got" = "$served" ]; then echo "   ok  $name"
    else fails=$((fails+1)); echo "   FAIL $name (exit $code, wanted $want and \"$text\"; server settings: \"$got\")"; printf '%s\n' "$out" | tail -5 | sed 's/^/        /'; fi
  }
  upd "update: a hand-started server keeps the rented settings" 0 "== After ==" "OLLAMA_CONTEXT_LENGTH=65536 OLLAMA_HOST=0.0.0.0:21434 OLLAMA_KV_CACHE_TYPE=q8_0 "
  upd "update: a supervised server is restarted by its supervisor" 0 "restarted by supervisor" "" FAKE_SUPERVISOR=1
  upd "update: a failing installer stops the update"            7 "installer failed" "" "FAKE_INSTALLER=exit 1"
fi
[ "$fails" = 0 ] && echo "ALL CHECKS PASSED" || { echo "$fails CHECK(S) FAILED"; exit 1; }
