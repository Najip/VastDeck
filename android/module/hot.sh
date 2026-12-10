#!/system/bin/sh
# Run by KernelSU right after a hot install (the module went live without a reboot).
# When this was an update, the older VastDeck may still be running (the tunnel
# keeper, ssh, cloudflared): it is stopped, and what was open before is opened again
# by the new program. A first install has nothing to restart.
MODDIR=${0%/*}
pkill -f /data/adb/modules/vastdeck/bin/ 2>/dev/null
"$MODDIR/bin/vastdeck-cli" boot >/dev/null 2>&1 &
