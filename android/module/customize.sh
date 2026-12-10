# VastDeck module installer (sourced by the root manager while installing).
SKIPUNZIP=0

if [ "$KSU" != true ] && [ "$APATCH" != true ]; then
  abort "! VastDeck needs KernelSU or APatch: its controls are a module WebUI."
fi
[ "$ARCH" = arm64 ] || abort "! VastDeck needs a 64-bit ARM phone."
[ "${API:-0}" -ge 31 ] || abort "! VastDeck needs Android 12 or newer."

DATA=/data/adb/vastdeck
mkdir -p "$DATA"
chmod 700 "$DATA"

# Release builds only run on supported devices.
if [ -d "$MODPATH/kmi" ]; then
  KMI=$(uname -r | sed -n 's/^\([0-9]*\.[0-9]*\)\..*-\(android[0-9]*\)-.*/\2-\1/p')
  KO="$MODPATH/kmi/$KMI/vastdeck.ko"
  [ -n "$KMI" ] && [ -f "$KO" ] || abort "! VastDeck does not support this device."
  rm -f "$DATA/.kmi-loading"
  grep -qx "vastdeck $KMI" /proc/vastdeck 2>/dev/null || insmod "$KO" 2>/dev/null
  grep -qx "vastdeck $KMI" /proc/vastdeck 2>/dev/null || abort "! VastDeck does not support this device."
fi

set_perm_recursive "$MODPATH/bin" 0 0 0755 0755
ui_print "- VastDeck is installed. Open it from the module's WebUI."
ui_print "- Your Vast API key and SSH key stay in $DATA (root only)."
