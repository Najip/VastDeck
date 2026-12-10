#!/usr/bin/env bash
# Runs the instance preparation script that the app generates (written to the temp
# folder by tests/ui/run.js) against stand-in versions of ollama, curl and
# nvidia-smi, and checks its exit code for each situation. Nothing real is touched.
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
url=""; for a in "$@"; do case "$a" in http://*) url="$a";; esac; done
case "$url" in
  */api/version) [ "$FAKE_OLLAMA_UP" = 1 ] && { echo '{"version":"0.9.9"}'; exit 0; }; exit 7;;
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
[ "$fails" = 0 ] && echo "ALL CHECKS PASSED" || { echo "$fails CHECK(S) FAILED"; exit 1; }
