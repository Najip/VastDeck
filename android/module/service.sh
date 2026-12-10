#!/system/bin/sh
# At boot: once the phone has finished starting, VastDeck reopens a tunnel that was
# open before the restart (its keeper then holds it open).
MODDIR=${0%/*}
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 5; done
sleep 10
"$MODDIR/bin/vastdeck-cli" boot >/dev/null 2>&1 &
