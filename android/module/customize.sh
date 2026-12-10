# VastDeck module installer (sourced by the root manager while installing).
SKIPUNZIP=0

[ "$ARCH" = arm64 ] || abort "! VastDeck needs a 64-bit ARM phone."
[ "${API:-0}" -ge 31 ] || abort "! VastDeck needs Android 12 or newer."

DATA=/data/adb/vastdeck
mkdir -p "$DATA"
chmod 700 "$DATA"

# Release builds only run on supported devices. The check is loaded right here,
# so it needs no reboot either. The kernel's real version picks the kernel parts
# to try (uname can be made to show another); the part itself decides whether it
# fits. Code 1: none was made for this kernel; code 2: none fitted.
# (VD_TEST_PROC is for tests/android/module-scripts.sh only.)
if [ -d "$MODPATH/kmi" ]; then
  P=${VD_TEST_PROC:-/proc}
  VER=$(sed -n 's/^\([0-9]*\.[0-9]*\)\..*/\1/p' "$P/sys/kernel/osrelease" 2>/dev/null)
  rm -f "$DATA/.kmi-loading"
  CODE=1
  for KO in "$MODPATH"/kmi/*-"$VER"/vastdeck.ko; do
    [ -n "$VER" ] && [ -f "$KO" ] || continue
    KMI=${KO%/vastdeck.ko}
    KMI=${KMI##*/}
    CODE=2
    grep -qx "vastdeck $KMI" "$P/vastdeck" 2>/dev/null || insmod "$KO" 2>/dev/null
    if grep -qx "vastdeck $KMI" "$P/vastdeck" 2>/dev/null; then CODE=0; break; fi
  done
  [ "$CODE" = 0 ] || abort "! VastDeck does not support this device. (code $CODE)"
fi

set_perm_recursive "$MODPATH/bin" 0 0 0755 0755

# Hot install: VastDeck mounts nothing into the system (it is a WebUI and its own
# background program), so a KernelSU that can put a module live at once (it says so
# with KSU_HAS_HOT_INSTALL) needs no reboot. hot.sh then restarts what was running.
if [ "$KSU_HAS_HOT_INSTALL" = true ]; then
  MODULE_HOT_INSTALL_REQUEST=true
  MODULE_HOT_RUN_SCRIPT=hot.sh
  ui_print "- No reboot needed: VastDeck is ready when this finishes."
  ui_print "- Close this screen and open VastDeck from the module's WebUI."
else
  ui_print "- VastDeck is installed. Reboot, then open it from the module's WebUI."
fi
# KernelSU and APatch open the WebUI from their own app; on Magisk a WebUI app does.
if [ "$KSU" != true ] && [ "$APATCH" != true ]; then
  ui_print "- On Magisk, open the WebUI with a WebUI app such as KsuWebUI or WebUI X."
fi
ui_print "- Your Vast API key and SSH key stay in $DATA (root only)."
