#!/system/bin/sh
# Removing the module: stop the tunnel and its keeper, unload the kernel part, and
# delete VastDeck's folder (the Vast API key and the SSH key go with it).
pkill -f /data/adb/modules/vastdeck/bin/ 2>/dev/null
rmmod vastdeck 2>/dev/null
rm -rf /data/adb/vastdeck
