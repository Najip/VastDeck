# Android app without root, for Google Play: plan

Status: plan only, nothing built yet. Checked against Google Play and Android rules as
of December 2026; check them again before starting, they change every year.

## Goal

A normal Android app of VastDeck that needs no root and can go on Google Play. It does
what the root module does, as far as Android allows an ordinary app:

- choose a model and a GPU, rent it, follow the instance (the same page as now);
- keep the SSH tunnel open in the background while you chat, with your consent;
- open the chat in the phone's own default browser.

The page (`src/`) and the Rust core stay the same; Tauri v2 builds the Android app, and
a small Kotlin plugin adds what only Android code can do (the background service and
the settings screens).

## What changes from the root module

| | Root module (today) | Play app (plan) |
|---|---|---|
| Runs as | root program behind the manager's WebUI | an app with its own window (Tauri v2, Android) |
| SSH | OpenSSH binary in the module | the same OpenSSH build, shipped inside the app as a native library file so Android lets it run |
| Background | root service, untouched by Doze | a foreground service with its notification, started when you open the tunnel |
| Start at boot | yes (`service.sh`) | no: you open the tunnel; the app can offer to reopen it when you start the app |
| Ports | any, also for the whole system | only on 127.0.0.1, above 1024 |
| Sharing on the local network | yes | only with Android 17's local network permission (see below) |
| Chat on the web (Cloudflare) | bundled cloudflared | later: cloudflared shipped the same way as ssh |
| Opening the chat | `am start` | an Android "view" intent: the default browser |

## Permissions, each asked only when it is needed, with a one-line reason

1. **Internet, network state**: normal permissions; Android asks nothing.
2. **Notifications** (Android 13+, a prompt): asked the first time you open a tunnel.
   *"To show that the tunnel is open and give you a Stop button."* If you say no, the
   tunnel still runs; the app says where to find it (the system's running-apps list).
3. **Foreground service, type `specialUse`** (no prompt, but Google reviews it):
   - the tunnel runs while you chat in the browser, which is the app's core use;
   - `specialUse` is the type for uses no other type covers, with the reason written
     in the manifest and in Play Console.
   - Not `dataSync`: from Android 15 it may run only 6 hours in 24.
   - `connectedDevice` is the fallback. It is meant for external devices (Bluetooth,
     USB, NFC or network-connected hardware). Play has rejected it where such a device
     is not the app's core, so it would only be used if Google refuses `specialUse`.
4. **Battery: "Unrestricted"**, the best that can be asked with consent:
   - The app does **not** use the direct exemption prompt
     (`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`). Play allows it only for a short list of
     app types, and an app outside that list can be removed.
   - Instead, a **Let VastDeck run unrestricted** button opens the system's battery
     page for the app (no permission needed). Steps are shown for the phone's maker:
     - Xiaomi/HyperOS: Autostart on, Battery saver "No restrictions";
     - Samsung: "Never sleeping apps";
     - others: Battery → Unrestricted.
   - The app then checks whether it worked, and shows it.
   - A foreground service already keeps the network working while the phone sleeps.
     The battery setting protects against makers' own app killers.
5. **Local network** (Android 17's `ACCESS_LOCAL_NETWORK`, a prompt): only for
   **Let other devices on my network open the chat**, and only once the app targets
   Android 17 (API 37). The first release targets API 36 and leaves this switch out.
6. **Never asked:** location, contacts, photos and files, all-apps visibility, drawing
   over other apps, exact alarms. Backups and presets files use the system's own file
   picker.

## How the tunnel stays up

- **Start:** Open tunnel (your action) starts the foreground service, then opens the
  tunnel. Its notification reads *"Tunnel to instance #… open: chat at
  localhost:8080"*, with **Open chat** and **Stop**.
- **Watch:** the service keeps the tunnel open and reconnects it after a network
  change, as the root module's keeper does (same logic, moved into the service).
- **Stop:** the service ends with Stop, Close tunnel, Destroy or Stop instance, and
  when the instance stops billing. It never runs longer than the tunnel is wanted
  (Play's rule for foreground services).
- **Restart:** if Android or the maker kills the app, the next start offers to reopen
  the tunnel. There is no hidden restart.

## Google Play requirements

- **Target API level:** API 36 (Android 16) for new apps and updates since
  31 Aug 2026. Plan for API 37 next year, which brings the local network permission.
- **Package:** Android App Bundle (AAB) with Play App Signing; arm64-v8a, plus x86_64
  for emulators.
- **Foreground service declaration** (Play Console → App content):
  - the type (`specialUse`);
  - what it does and what you lose without it;
  - a short video: pressing Open tunnel, the notification, chatting in the browser,
    Stop.
- **Data safety form and privacy policy** (a page on the repo's GitHub Pages):
  - the Vast API key goes only to Vast;
  - SSH goes to your rented machine;
  - settings go to Google Drive only if you connect it;
  - no analytics and no ads.
- **New personal developer account:** before production, a closed test with
  **at least 12 testers opted in for 14 days in a row**. Recruit about 20, since some
  drop out. An organization account skips this but needs a D-U-N-S number.
- **AI policy risk:** Play's AI-Generated Content policy covers apps whose central
  feature is an AI chatbot. Such apps need in-app reporting of offensive output and
  must prevent restricted content. VastDeck itself rents a GPU and opens your own chat
  in your browser, but a reviewer may still see it as a chatbot app. To keep that risk
  low:
  - the store listing describes a GPU rental and remote-session tool;
  - the Play build lists regular models first;
  - **Decision for you:** keep the Abliterated switch in the Play build, or leave it
    to the desktop and root editions. Keeping it raises the chance of a rejection.

## Phases

1. **App shell:** a Tauri Android build of the page with a new `mobile` feature: no
   root, no `am`, files in the app's own storage. CI builds a debug APK beside the
   module.
2. **Tunnel service:** the Kotlin plugin (foreground service, notification, intents),
   the shipped `ssh`, and the keeper moved into the service. Test on the 14T Pro and
   the A32 (HyperOS and One UI app killers).
3. **Consent screen:** notifications, Unrestricted battery (with the maker's steps),
   status checks, and a Background card in the app that shows what is on.
4. **Store work:** privacy policy, data safety, the foreground service video, the
   listing, the AAB, the closed test with testers, then production.
5. **Later:** cloudflared in the app, and the local network permission (API 37).

## Open questions

- Personal or organization Play developer account (the 12-tester rule, D-U-N-S)?
- Abliterated models in the Play build, or not?
- App name and package (`app.vastdeck` or similar). The name must not suggest Vast.ai
  made it.
