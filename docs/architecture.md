# Architecture

## Pieces

- **Frontend** (`src/`) — the GUI, plain HTML/CSS/JS. `app.js` holds the chooser and
  the automatic workflow; `help.js` the fixes for common errors and the safety rules
  (Log tab); `presets.js` the Presets tab; `sync.js` the cloud sync.
- **Backend** (`src-tauri/`) — Rust / Tauri commands: SSH tunnel, Vast API calls, local
  config/DB, dependency checks, and launching the chat frontend.
- **catalog.json** — the living data model (models, GPUs with per-GPU tuning, stacks,
  frontends, editions). Pulled remotely to stay current without shipping an app update.
- **Versioning** (`.github/scripts/`, `VERSION`) — `base_version.sh` / `version_code.sh`,
  mirrored from the author's module repos; drives releases and the in-app update check.
- **Rental image** (`docker/Dockerfile`, `.github/workflows/image.yml`) — Open WebUI's
  `open-webui:ollama` with OpenSSH and the tools Vast's SSH launch mode installs, built
  weekly (and when the Dockerfile changes) and pushed to `ghcr.io/najip/vastdeck:ollama`
  (public). Vast's SSH layer asks apt for `software-properties-common`, which Debian
  trixie lacks, so on the plain image it installs nothing and SSH never starts; with
  everything already there it does not matter. `util::repair_image` moves an instance
  off the old image at Repair SSH.
- **Builds** (`.github/workflows/build.yml`) — pull requests and everyday pushes build
  the test set: Windows x64 Lite and Full as portable exes, and the arm64 Android
  module. Full's installer, Windows arm64 and the universal macOS app (Apple silicon
  and Intel) are built for manually started runs, pre-releases and releases; there is
  no macOS test build for now. A manual run's `build` input narrows it to the test
  set or to one system; the `meta` job turns the choice into the `windows`, `android`,
  `macos`, `arches` and `installer` outputs that the build jobs go by. Each file is uploaded as it is, not zipped again.
- <a id="builds"></a>**Docs-only changes do not build.** The workflow's `paths-ignore`
  (`docs/**`, `**/*.md`, `LICENSE`, `.gitignore`, issue templates) skips a push or pull
  request whose whole change is such files. GitHub matches a pull request on its whole
  diff, so the `meta` job also compares the commits just pushed (`github.event.before`
  to the new head) and sets `skip`; the Windows, macOS and Android jobs do not run when it
  is `true`. Newer commits cancel an older running build through each build job's own
  `concurrency` group, so a docs-only push leaves a running build alone. A change to the workflow, the code, `catalog.json` or the tests builds as
  usual, and a manual run or a tag always builds.
  macOS is one app per edition, signed ad hoc (there is no Apple developer ID), with its
  own menu bar whose Quit asks about a billing instance like the window's close button
  (macOS's standard Quit would end the app at once).

## Config & profiles

Settings, profiles and saved instances live in a single JSON store
(`tauri-plugin-store`) — light and atomic, chosen over a database for the low-spec
target. Installed builds write to the OS app-config dir; **portable** builds write
beside the executable, so nothing touches the system.

## Instance access

VastDeck uses the system's own OpenSSH (`ssh`, `ssh-keygen`) — it ships no SSH code.
On Windows it can install the built-in OpenSSH client when it is missing; the Android
module brings its own build (see below). It creates a
dedicated key pair (`~/.ssh/vastdeck_ed25519`), registers the public half with Vast
through the API, runs the preparation script on the instance over SSH, and holds the
tunnel open (local 11434 to Ollama, local 8080 to the chat UI). The chat always opens
in the user's own browser.

An instance can have two SSH addresses: a direct one on the machine and one through
Vast's relay. VastDeck tries the direct one first and falls back to the relay. When a
local tunnel port is already in use (on either form of localhost, so a program inside
WSL counts too), the next free one is taken and shown. A tunnel that drops is reopened
by itself while its instance is still running.

## The chat on this PC

`localchat.rs` installs and runs Open WebUI on this PC: `uv tool install open-webui`
(uv's own installer when uv is missing), `open-webui serve --host 127.0.0.1 --port 3000`
from `~/open-webui` with `DATA_DIR` there (its sign-in secret is kept in the folder it
starts in). It is started detached and noted in `open-webui.pid` as
`<pid> lan|local here|wsl`, so it outlives VastDeck and `stop` ends the right one.

- **WSL2** (Windows): the same install inside WSL2 as the person's own user, started
  through `wsl.exe` (which stays attached, so WSL2 keeps running); WSL2 passes Windows'
  `localhost:3000` on. The model there comes through a second ssh inside WSL2 as root
  (`wsl_model_tunnel`, VastDeck's key copied to `/root/.ssh`, port 11434 or the next free
  one there), stopped with the tunnel on Windows. `local_chat.place` in `settings.json`
  says where; `move_to` stops it and copies `~/open-webui` across with tar.
- **Another Open WebUI in WSL2** (Docker, say) is found by its listening process
  (`ss -ltnp` as root) and copied in with `nsenter` into its namespaces: the folder by
  tar, the database by SQLite's backup run by its own Python.
- **Sharing**: `--host 0.0.0.0` after `ssh::local_chat_rule` adds its own firewall rule
  (VastDeck-localchat-LAN, local subnet, port 3000).
- **Presets there**: `basics::webui_signin` signs in, keeping the password in
  `settings.json` only with Save password; the page learns which login is saved, never
  the password. `webui_chats_backup` writes Open WebUI's own export to Downloads.
- **After a rental** `psAskApply` compares the model and the tunnel's API port with the
  last Apply (`vd.webui.applied`) and asks for Apply again; Apply compares the chat
  model's base with the Deck's model and asks (or follows the preset's `onModel`):
  a new chat model `vd-<name>-<model>`, or the same one switched.

## Templates made here

`vd.mytpl` keeps them (in backups). `util::template_body` turns one into Vast's template
fields (image and tag apart, ports and settings as one docker-flag string, runtype,
`ssh_direct`, `recommended_disk_space`, private); `vast_template_save` POSTs a new one
or PUTs `/api/v1/template` with `id` and `hash_id` for a new version;
`vast_template_delete` deletes it. One not saved to Vast rents by its parts:
`create_body` gets the image, the settings with `-p` ports, and `runtype_for` (SSH,
`jupyter_direc ssh_direc ssh_proxy`, or `args`). Test SSH searches the cheapest single
GPU with open ports, rents it labelled `vastdeck-test`, waits for a direct address, reads
the SSH greeting with `ssh_probe` (no login) and destroys it.

## Vast.ai API

`src-tauri/src/vast.rs` calls the Vast REST API directly (search offers, rent, poll
status, stop, destroy, SSH keys), so no Vast CLI or Python is needed. The API key is
kept in `settings.json` on the user's computer and is never logged. Renting by hand in
the Vast console and pasting the SSH line remains available as a fallback.

**Offer search** mirrors Vast's console. `util::offer_query` takes Vast's filters
(MORE_FILTERS for the numbers, plus the checkboxes and the CPU architecture) and its
orders; `util::offer_summary` keeps what Vast's offer card shows (host and machine,
TFLOPS, compute capability, driver, PCIe generation, lanes and bandwidth, board, CPU,
disk, upload speed, costs and the parts of the price) for each offer's Details.

**Rental types** (Options → Rental), as Vast has them:

- *On-demand*: a fixed price; the search's `type` is `on-demand`.
- *Interruptible*: the search's `type` is `bid`, which prices each offer at the lowest
  bid that wins now. The rent call carries `price`, a bid per machine in $/hour: that
  lowest bid plus the margin chosen (Bid), rounded up to a tenth of a cent.
- *Reserved*: Vast reserves only by prepaying an on-demand instance
  (`PUT /instances/prepay/{id}/`, which answers the months covered and the discount).
  The search asks for on-demand machines listed for at least the term, and
  `util::rental_price` keeps those with a reserved discount (`credit_discount_max`) and
  estimates the price and the deposit: Vast's default schedule gives half the host's
  largest discount for 1 month, three quarters for 3 and all of it for 6. After the
  rent, the deposit confirmed on the Rent button is prepaid once; when that fails, the
  instance stays on demand and Activity says so. The price limit applies to what is
  billed (the bid, or the reserved price). Reservations VastDeck made are remembered
  (`vd.reserved`), so Stop, Destroy and the close question can warn that destroying
  early takes back the discount plus a 5% fee and that stopping frees the GPU.
- *Reserving later*: card 5 prepays the followed instance (`vast_prepay`) for 1, 3
  or 6 months; a first reservation is estimated with the host's discount
  (`credit_discount_max` on the instance), more is counted at the price now. The
  deposit is read with `GET /instances/balance/{id}/` (`vast_deposit`: refundable now,
  discount so far, term), at most once a minute; one found there marks the instance as
  reserved. A reserved instance is left out of the credit runway.
- *Calculator* (`rsvCalc`, in Options with Rental on Reserved and in card 5's Reserve
  fold): price on demand × (1 − discount for the term) × 730 h a month; how long the
  deposit lasts counts running hours only (Vast does not document a deposit's use while
  the instance is stopped).
- *Fixing in place*: `vast_restart` asks Vast to reboot the container
  (`/instances/reboot/{id}/`) or recycle it from a freshly pulled image
  (`/instances/recycle/{id}/`); both keep the machine and the GPU's priority, then
  VastDeck resumes as Provision & launch does. `vast_logs` asks for the last lines
  (`/instances/request_logs/{id}/`) and fetches them from the https address Vast
  answers, so a start that never reaches SSH can still be read.

## Workflow

**Provision & launch** runs the whole chain and can be cancelled at any point:

1. Check this PC (OpenSSH, key) and the Vast account (API key, credit).
2. Look at the account first. An instance VastDeck rented earlier is picked up again
   (and started when it was stopped) instead of renting a second one.
3. Otherwise search offers (dependable hosts with fast internet first), and rent the
   one the user confirms. The rent call is sent once and never retried.
4. Wait until the instance runs, connect over SSH, download the model, load it into
   the GPU, wait for the chat UI, open the tunnel, open the browser.

More than one instance can be rented: VastDeck follows one (`conn`) and lists the
others on the account (`account`) in card 5, with Use (follow it instead), Stop or
Start and Destroy. Those act on the instance where it is and do not wait for the job
on the followed one. Renting another leaves the followed one running; it stays listed
(kept in `account` until Vast's list is read again, each minute). The credit runway
counts every instance that bills.

**Alarm when an instance is ready** (`app.js`, card 5): every status VastDeck reads of an
instance goes through `noteStatus`. The followed one comes from `applyInstance` only, the
others from `renderAccount`, so an older list cannot ring the same start twice. A change
from any other status to `running` rings, once per change (one answer without a status
for an instance that runs is taken as a gap, not a restart).
A status first read as `running` never rings, so opening VastDeck does not.

- **Sound.** Six sounds are made with Web Audio: oscillators through a gain (the volume,
  curved) and a limiter just under full scale. A whole ring (60 seconds; Test, 4) is
  scheduled on the audio clock at once, so a hidden window's slower timers do not cut it
  short. The first click or key in the page readies the audio, which browsers require
  before sound can start.
- **Attention.** The window asks for it with `requestUserAttention(Critical)`
  (`core:window:allow-request-user-attention`).
- **Checks while one starts.** With the alarm on, a watcher reads `vast_instances` (one
  request for all instances) every 20 s for 5 minutes, then every 30 s, then once a
  minute. A 429 from Vast doubles the wait, up to 2 minutes; the next answer resets it.
  It skips the instance that the rent or start flow is already reading every 8 s, and
  the minute `tick` skips its own reads when the watcher read less than 30 s ago.
- **Background.** On Windows every drawing way adds `--disable-background-timer-throttling
  --disable-renderer-backgrounding`, so a minimized window keeps checking at that pace.
  On macOS 14 and later, the window's `backgroundThrottling` is `disabled`.
- **How long it rings** (`alarm.ring`, seconds): the ring is scheduled for that long and
  the bar goes with it; 0 rings a minute at a time until it is stopped.

**Idle guard** (`app.js`, `vd.guard`: on, action, minutes): `instance_summary` passes on
Vast's `gpu_util`. With each fresh instance list (the minute tick and the alarm's
watcher) `guardCheck` notes when a running instance's reading first fell under 5%, and
drops the note on a reading at or above it, on a missing reading, when the instance is
not running, and while VastDeck works on the followed one. When the note is older than
the chosen time it warns (the alarm for 3 minutes, a line in Activity, **Keep it
running**), then `guardAct` calls `vast_set_state` (stopped) or `vast_destroy` and
closes the tunnel when it was the followed instance. It runs in the page, so only while
VastDeck is open. With `remote`, `guardRemoteScript` (part of the prepare script, and
run by itself over SSH when the choice changes) writes `/root/.vastdeck/idle-guard.sh`
on the instance and starts it: a loop that reads `nvidia-smi` every 5 seconds and,
after minutes + 5 with every reading under 5% (a keep file, a running `ollama pull` or a
missing reading start the count again), calls Vast's API with `CONTAINER_API_KEY` and
`CONTAINER_ID` (from its environment, else from `/proc/1/environ`): PUT state stopped,
or DELETE. Without the choice the script stops and removes it. The onstart script of
new rentals starts the watcher when its file is there.

**The GPU guards models and context** (`app.js`): `ctxFit` (the Best-fit memory
estimate) decides. `render` greys out model chips whose smallest build gives no
context on the chosen GPU and count; the search greys out hits whose name says more
weights than the memory holds at 0.35 GB per billion, and files with no room; and the
context dropdown greys out sizes above `plan.ctxTop`. The model's own limit
(`plan.ownCtx`) is the catalog's `maxCtx` (taken from the built-in models' Ollama
pages) or Hugging Face's, else what `ollama show`
printed in the prepare script (`VASTDECK_CTX`, kept in `vd.modelctx`).

**GPUs that hold a model** (`app.js`, `fitsOn`, `showFits`, `useFit`): for a model
or size the chosen GPU cannot hold, every GPU type Vast measured (`gpuSpeeds`) and
every GPU in the list (list price) is tried with 1, 2, 4 and 8 cards; each type keeps
the fewest cards that hold the model with a useful context (`ctxFit`). Too slow ones
(under `REC_TPS`) are dropped when others hold it. One-card setups come first
(Cheapest, Fastest, Most context); several cards only when no single card holds it
or they cost under 70% of the cheapest single card. `useFit` switches GPU (adding a
type from Vast with `useGpus`) and count; a size goes through `useFile`, which checks
it with Hugging Face first. Greyed-out model chips stay pressable (`aria-disabled`,
`seg`'s `onOff`) and open the same list.

**SSH** (`util.rs` `SSH_RUNTYPE`, `create_body`; `app.js` `sshRepair`, `repairSsh`,
`hostLogRead`, `hostWhy`; `vast.rs` `vast_update_onstart`): rentals ask for
`ssh_direc ssh_proxy`, as Vast's CLI does. The onstart starts with `sshRepair()`: install
OpenSSH when `ssh` or `sshd` is missing (apt-get, apk, dnf, microdnf, yum), add the PC's
key (`VASTDECK_PUBKEY_B64` from the environment, else the one written into the script),
host keys, `/run/sshd`, and start `sshd -p 22` with its options on the command line when
none runs; `/var/log/vastdeck-ssh.log`. Repair SSH sends the same onstart with
`PUT /instances/update_template/{id}/` (Vast recreates the instance on its machine), then
waits as a restart does. While a new rental starts, `vast_logs` (daemon, and the
container once running) is read every 30 s into `#hostlog`; `hostWhy` sums it up.

**Recovery words** (`backup.rs`: `phrase_from`, `new_phrase`, `read_phrase`,
`backup_words`; `app.js`: `bkPassRow`, `bkNewWords`, `bkWordBoxes`, `bkWordCheck`):
128 random bits plus the first 4 bits of their SHA-256 make 12 words of the BIP39
English list (`src-tauri/words/bip39-english.txt`, checked against the BIP39 test
vectors). The words joined by spaces are the passphrase for the same PBKDF2 and
AES-256-GCM lock; the file gets `"lock": {"kind": "words", "count": 12}` (never the
words). `read_phrase` takes any case, separators and numbering, a unique prefix of 4+
letters for a word, and checks the count and the checksum; `backup_restore` reads a
words-locked backup's input through it, so a typo is named instead of "does not open".
Older backups (and "My own passphrase") have no `lock` and open as before.

**First start of a new rental** (`app.js`, `firstStart`, `askFailed`): `rentAndLaunch`
runs `waitRunning`, `attachKey` and `waitSsh` in a loop; a failure other than Cancel,
with `vd.askfail.on`, shows the `#askfail` dialog (and the alarm) and resolves retry,
keep, destroy, or auto (destroyed after `vd.askfail.after` minutes, 0: wait). Then
`launchChain(p, {sshDone: true})` goes on without testing SSH again.

**Templates** (`vast.rs`, `vast_templates`; `util.rs`, `template_card`,
`template_filters`; `app.js`, the `tpl` section): `GET /api/v0/template/` with
`select_cols ["*"]` and `select_filters` (`recommended`, `creator_id` from
`/users/current`, or `hash_id`), each row made into a card (image, SSH, Jupyter,
Instance Portal, Ollama, Open WebUI, ARM, CUDA, disk, onstart and the template's
`extra_filters` cut to cpu_arch, cuda_max_good, compute_cap, gpu_ram, gpu_total_ram
and driver_version). `offer_query` adds those filters where its own do not set the
same field. `vast_create` with a template sends `template_hash_id`, no runtype (the
template's, as Vast's CLI does) and no image; env is merged by Vast (ours wins), and
the onstart is VastDeck's lines followed by the template's own. `prepScript` takes
only a real Ollama answer (`curl -f` and a version) on `$P`, 21434 or 11434; when no
`ollama` exists it installs it, starts it on 11434 (21434 when taken) and records the
port in `~/.vastdeck/ollama-added` for the next start. The chat is also looked for on
17500 (Vast's Open WebUI inside its proxy).

**Side files** (`util.rs`, `gguf_choices`; `app.js`): importance matrices, vision
projectors, `mtp-` draft heads and split parts (`-00001-of-00003`, `.gguf.part1of4`)
are not offered. `model_files` also returns `params`, the weights of the upload's
`base_model` from its safetensors listing (one more request, best effort), which the
page uses where the name has no size: a file under 0.15 GB per billion weights is a
side file. `useFile` refuses a size when Hugging Face's manifest for its tag is under
85% of the listed size. Saved models that are side files (`SIDE_RE` on the tag, or too
small for their `params`) are dropped at start-up (`startNotes`).

**Disk** (`diskPlan`): the image (10 GB), the model, `opt.keep - 1` more models of
its size, `opt.files`, 5 GB spare; rounded up to 10, at least 40.

Closing the window while VastDeck's instances bill (the followed one and the others it
rented, by label) asks whether to destroy them, stop them or leave them running. The pure text and JSON handling behind this lives in
`src-tauri/src/util.rs` and has unit tests (`cargo test`).

## Choosing a model and a GPU

Two models and five GPUs are built in, with tuned settings. Anything else is added
through two searches, both against public catalogs and without any login:

- **Auto context** (`computePlan`, `ctxFit`): the largest context that fits the chosen
  GPU's memory beside the model (Best fit's estimate), up to the GPU tuning's limit and
  the model's own. A built-in model keeps its catalog context as the most. A model found
  by search goes up to its own limit when Hugging Face tells it, and stays at 32K when
  it does not; a GPU with less room gets less.
- **Files that are not the model** are left out of a repository's size list
  (`gguf_choices`): vision projectors (mmproj), importance matrix data (imatrix), and an
  unlabelled file under a quarter of the smallest labelled one. The page also refuses a
  file under 0.15 GB per billion weights in the model's name (below 1.2 bits a weight).
- **Models** (`src-tauri/src/models.rs`): Hugging Face is searched for GGUF uploads.
  An Abliterated / Regular switch chooses between two built-in keyword filters (the
  words are in `util.rs`). Before a file is added, VastDeck asks Hugging Face's own
  Ollama endpoint what Ollama would receive for it, so a model that cannot be pulled
  (for example one split over several files) is refused up front with the reason. A
  model name can also be typed and checked against the Ollama library.
  Results can be ordered by downloads, likes, trending, or community score. The
  scores come from the UGI Leaderboard's public data file; a result gets one only
  when its name is that of a rated model, so an abliterated upload never inherits
  the score of the model it was made from. Most new models are not rated yet.
- **GPUs**: Vast's public list of GPU types, shown as a tree grouped the way Vast's
  own search groups it (RTX by series, Datacenter, GTX, Quadro and so on). Types are
  placed by the form of their names, so new ones find their place. One or more types,
  or whole groups, make one choice: the memory of a card and the current price come
  from current offers (`vast_gpu_infos`, one search for all of them), and the plan is
  made for the smallest card, or for the Memory per GPU filter when it asks for more.
  A choice that is exactly a built-in GPU's types uses the built-in, tuned settings.
  **Fastest for AI** ranks the same types by what Vast measured on the offers up right
  now (`vast_gpu_speeds`: a few searches over batches of types, medians per type):
  memory speed (a chat model reads all its weights for every word it writes, so this
  sets the speed of answers), DLPerf, or memory speed per dollar. **Best fit** puts
  the chosen model on each type: the build Auto would take there, whether it and the
  context fit in the card's memory (the context's size per token is estimated from
  the model's size; an MoE model's from its active part), and an estimated speed in
  tokens per second; types where it would spill over to the CPU go last. The same
  estimate picks the **recommended** GPU for the chosen model (`gpuRec` in `app.js`):
  among the types that hold it with its context at 20 tokens per second or more, the
  one with the most speed per dollar. Vast's measurements are taken in the
  background at start and when the model changes (at most every ten minutes); a type
  not in the list is shown beside it as a suggestion. Without measurements, the
  cheapest GPU in the list that holds the model is marked. Vast's TFLOPS figure
  is left out: it counts plain math, not the AI math, and puts an RTX 4090 above an
  H100.

The offer search takes the options from the chooser (number of GPUs, disk, price
limit, download speed, reliability, region, datacenter hosts, sort order) and from
More filters, which offers the rest of the filters of Vast's own search page;
`util::offer_query` builds and checks the request (the table `MORE_FILTERS` holds each
filter's field, bounds and unit). Each range in the page is a slider with a box beside
it for the exact value: the slider covers the usual values (on a log scale where they
span a wide range) and the box takes any value the search accepts. Unverified
machines may be included; machines Vast has taken off its verified list are always
left out. Vast answers a search with a
changing sample of the matching offers, so the search is sent four times at once and
the answers are merged and ordered (`util::rank_offers`); one search alone often
misses the cheapest machines.

## Sharing the chat on the local network

Off by default. When switched on, the tunnel's chat port listens on every network
address of the PC instead of on localhost only, so a phone or another PC on the same
network can open the chat. Only the chat is shared (it has its own login); the model
API has none and always stays local.

On Windows, VastDeck adds one firewall rule for that one port, reachable from the
local subnet only, and removes it when sharing is switched off. The rule is added
(and checked) before ssh starts listening on the network: a program that listens
without an allow rule makes Windows ask the user, and a cancelled prompt leaves block
rules behind that win over any allow rule. When the rule cannot be confirmed, the
tunnel opens for this PC only and says why.

## The chat on the web (Cloudflare Tunnel)

Card 6 puts the chat on the internet through cloudflared, Cloudflare's tunnel
program, run on this PC or phone and never on the rented machine (which must hold no
token). Only the chat's local port is published: the model API has no login and stays
on the device. `src-tauri/src/cloudflare.rs` serves both programs.

- **Own address.** The user makes an API token (Account · Cloudflare Tunnel · Edit,
  Zone · DNS · Edit, Zone · Zone · Read); it is kept only once it can list their
  domains. Set up looks first and changes nothing: a tunnel already named after the
  address (`vastdeck-chat-example-com`) is reused, and a DNS name used by anything
  else stops the setup with a message. Then it makes the tunnel (managed in
  Cloudflare), routes the name to `http://127.0.0.1:<chat port>` with a 404 for
  anything else, adds a proxied CNAME to `<tunnel id>.cfargotunnel.com` and keeps the
  tunnel's own token. When the chat's local port moves later (8080 was taken), the
  routing follows before cloudflared starts, so the address stays the same. Remove
  deletes the DNS name, the tunnel's connections and the tunnel; anything already
  gone counts as removed.
- **Quick link.** `cloudflared tunnel --url` gives a random trycloudflare.com address
  with no account. With email addresses listed it adds `--allowed-mail`, and
  Cloudflare asks each visitor for a code sent to one of them.

Before anything goes public the chat's `/api/config` is read. No login
(`features.auth` off) or no account yet (`onboarding`: the first account becomes the
administrator) keeps it off the web until that changes; open sign-ups give a note.
The tokens live in `cloudflare.json` in VastDeck's folder (owner only), are never
logged, and reach cloudflared in its environment (`TUNNEL_TOKEN`), not on its command
line. cloudflared runs with an empty config file of its own, so a config in the
user's home cannot change it, and a metrics port on 127.0.0.1 whose `/ready` and
`/quicktunnel` tell whether it is connected and what its quick link is.

On the desktop a watcher thread runs cloudflared and starts it again when it stops,
after 3 s, then twice as long each time up to a minute. On Android the tunnel keeper
does the same next to the SSH tunnel, and follows the chat port when the tunnel comes
back on another one. The page asks on every tunnel check; asking for what already
runs (or waits to run again) changes nothing.

cloudflared itself: on the desktop (`src-tauri/src/cloudflared.rs`) VastDeck does not
ship it (the Windows file alone is 56 MB). The first time it is needed, the official
file for the system is downloaded from Cloudflare's GitHub releases and kept only when
its size and SHA-256 match `src-tauri/cloudflared.json`. A cloudflared already
installed on the system is used instead when it is 2026.9.2 or newer (the first with
`--allowed-mail`). Cloudflare publishes no Android build, so the Android module
carries one, built from Cloudflare's source at the commit pinned in the same file
(`android/build-cloudflared.sh`). The `cloudflared pin` workflow checks the pin
against GitHub's and Cloudflare's own checksums and the release tag, and reports
newer releases; `tools/cloudflared_pin.py bump` moves the pin.

## Fixes and safety rules

The Log tab lists fixes for common error messages (`help.js`, `FIXES`) with a search,
and the safety rules (`RULES`). Fixes that only apply to some systems say so (`os`),
and a fix may differ per system; the system is the one the build is made for (the
app reports it; nothing is guessed from the browser). A fix with a `match` pattern is
also shown in Activity by itself, once per job, when its error turns up in what ssh
or the instance prints.

The step-by-step Manual tab this app grew out of (the Qwen on Vast runbook) is gone:
the Deck does each of its steps, an instance rented by hand is taken over by pasting
its SSH line in step 4, and what it kept (`vd.guide.*`) is cleared at start and no
longer in backups. Until VastDeck installs Open WebUI on this PC by itself, the Presets
tab's **No Open WebUI on this PC yet?** shows the commands, per system: uv (no Docker,
no WSL), started from its own folder (its secret key lives there) on port 3000, which
is also the port Apply presets uses by default.

## Android module

The plan for an app without root, for Google Play, is in [android-app-plan.md](android-app-plan.md).

On Android VastDeck is a root module for KernelSU, APatch or Magisk (`android/`;
on Magisk a WebUI app such as KsuWebUI or WebUI X opens it). It mounts nothing into
the system, so on a KernelSU with hot install it goes live without a reboot: the
installer asks for it, and `hot.sh` restarts what an older version left running.
module.prop's `webuiIcon` gives a WebUI shortcut VastDeck's icon. Its WebUI is the
desktop app's page: `src/bridge-ksu.js` stands in for Tauri and hands each call to the
manager (`ksu.spawn`, so the page never freezes), which runs `vastdeck-cli`, the same
Rust code built without Tauri (`--no-default-features --features cli`,
`src-tauri/src/cli.rs`). A call is `vastdeck-cli call <command> <base64 JSON>` and
answers one JSON line; instance scripts stream their output line by line, the way the
desktop app's events do.

The module brings its own OpenSSH client (built with the NDK without OpenSSL,
`android/build-openssh.sh`) and cloudflared. Its data stays in `/data/adb/vastdeck`,
readable by root only. A tunnel is held by a small keeper process that reopens it
when it drops and, from `service.sh`, after a restart; removing the module stops both
and deletes the folder. Release builds are made for the GKI kernel families listed in
`android/kmi/families`, and CI builds the module's small kernel part (`android/kmi`)
for each of them.

## Backup and restore

A backup (`src-tauri/src/backup.rs`) is one JSON file in the Downloads folder, the
same for every build: no paths, plain text, and the same code reading it on Windows,
macOS, Linux and Android, on x64 and arm64. It holds:

- `format`, `version` (an older VastDeck refuses a newer version instead of
  misreading it), when it was made, and by which build on which system;
- `settings`: the page's own saved settings, without what belongs to the device it
  was made on (sharing on its network, its tunnel and ports, the chat switched on
  for the web), so a restore never opens anything by itself;
- `secrets`, only when a passphrase was given: the Vast API key, VastDeck's SSH key
  and the Cloudflare settings, encrypted with AES-256-GCM under a key derived from the
  passphrase with PBKDF2-HMAC-SHA256 (600,000 rounds, recorded in the file), with a
  fresh random salt and nonce each time. A wrong passphrase and a changed file are
  both refused, and nothing is restored.

Restoring writes the keys first (the SSH key readable by its owner only; a different
key already there is renamed, never overwritten) and then hands the page the settings,
which replace its own; the page then starts again. A backup is at most 64 KB, small
enough for the Android page to pass a chosen file to its program as one argument.

## Presets

`src/presets.js` keeps every changeable value as a named preset. The kinds are `prompt`,
`chat`, `admin` (Open WebUI's chat-wide settings), `github` (GitHub's tools for the chat),
`memories` and `rental`, plus `gpu` (tuning per GPU type, by its key). They live in the page's `vd.presets`:

- `own`: the person's presets, per kind;
- `edits`: changes to built-in presets, per kind and id, holding only the fields that
  differ from the built-in value. **Reset to default** deletes the entry;
- `use`: the preset in use per kind (the first built-in one when none is chosen);
- `gpu`: tuning that differs from the catalog's, laid over the GPU's `opt` by
  `gpuTuned()` wherever the plan is made.

The built-in presets are `CAT.presets` in `app.js`, mirrored in `catalog.json`
(`presets`); a UI test checks that the two match. Every field has a validator, and
whatever is stored, imported or typed goes through it: a field that fails falls back
to the default, and a preset holding a key or token (`SECRET` in `app.js`) is dropped
whole. The rental template's model-server settings may not set what VastDeck sets
itself (`OLLAMA_KV_CACHE_TYPE`, `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_FLASH_ATTENTION`,
`OLLAMA_KEEP_ALIVE`) or anything named like a key, token or password. Presets stay
under 40 KB, so a backup with them stays under 64 KB; a presets file is at most 64 KB
for the same reason as backups. `presets_save` (`basics.rs`) writes the file to
Downloads after the same key check.

**Apply presets** goes through `webui_call` (`basics.rs`), which reaches only
`http://127.0.0.1:<port>`, only paths under `/api/`, `/openai/` and `/ollama/`, and
logs only the method and path. The page:

1. checks that `/api/config` names Open WebUI, and refuses the port the tunnel holds
   for the rented machine's chat;
2. signs in (`/api/v1/auths/signin`). The password is not stored; the port and email
   are, in `vd.webui`, which backups leave out;
3. for an admin: reads the admin config and writes it back whole with `ENABLE_SIGNUP`
   and `ENABLE_MEMORIES` changed, sets web search with
   `/api/v1/retrieval/config/update`, and switches the OpenAI connection only when it
   differs (also read, changed and written back whole). It points an Ollama
   connection at the model port the tunnel gives this PC (`http://127.0.0.1:<port>`,
   on, with no key: the tunnel is the access control), reusing the entry for that
   address (also when written with `localhost`) and keeping the others;
4. reads the account's memories and adds only the lines not there yet (blank lines and
   `#` comments skipped);
5. for an admin: sets GitHub's tool server with `webui_github` (`github.rs`). It reads
   the tool servers (`/api/v1/configs/connectors`, or `tool_servers` before 0.14), drops
   VastDeck's entry and, with GitHub tools on and a sign-in or token, adds it again:
   `type: mcp`, `url: http://127.0.0.1:<relay port>/mcp`, bearer auth with the relay's
   own key (`github_relay_key` in settings.json), no headers. The preset's read-only
   choice and toolsets are kept for the relay (`github_relay`). On the Android module,
   which has no relay, the entry points at GitHub's server itself with a pasted token
   and the headers. With no access grants the server is for admins only. Off and not
   there, nothing is written;
6. creates or updates the model `vd-<name>` on the model the Deck loads, with the
   system prompt, `num_ctx`, `think` and `function_calling` in `params`, and the web
   search, memory and built-in tools capabilities and default features in `meta`.
   An update keeps the `params` and `meta` fields the preset does not set, so changes
   made by hand in Open WebUI survive. `meta.toolIds` keeps the tools added by hand and
   holds `server:mcp:vastdeck-github` only when step 5 set it (Open WebUI refuses a
   model whose tool server is gone). With compaction on, `params.compact_token_threshold`
   is the preset's share of the model's context (75% by default); off, it is removed.
   The model ids Open WebUI listed are kept on the device (`vd.webui.models`) for the
   preset's "Summed up by" choice;
7. for an admin: context compaction with `webui_compaction` (`basics.rs`), which reads
   `/api/v1/chats/config` and writes it back whole, since Open WebUI replaces it whole
   (it holds API keys too, which so never reach the page): `ENABLE_CONTEXT_COMPACTION`,
   `CONTEXT_COMPACTION_MODEL` (empty: each chat's own model; a model Open WebUI does not
   list falls back to that), `CONTEXT_COMPACTION_RETENTION_PERCENTAGE`, and
   `CONTEXT_COMPACTION_TOKEN_CAP` raised to the model's threshold when lower, because
   Open WebUI compacts at the lower of the two. 75% leaves room for the summing up
   itself: with the chat model, Open WebUI sends the whole chat again with the summary
   prompt; another model gets the whole chat in one message, so its context must hold
   it.

**Signing in with a code** (`ghapp.rs`): VastDeck's GitHub App (`CAT.github`, mirrored
in `catalog.json`: its public client ID and `https://github.com/apps/vastdeck`) with
GitHub's device flow. `github_signin_start` posts the client ID to
`https://github.com/login/device/code` and gives the page only the user code and the
address; the device code stays in `github-device.json` (owner-only) for
`github_signin_wait`, which asks `/login/oauth/access_token` at GitHub's interval (more
slowly after `slow_down`) until the code is entered, refused, cancelled (the file is
removed) or runs out. The kept sign-in (`github_app` in settings.json) holds the user
token (8 hours), the renewal token (6 months), when each ends, and the login.
`signin_token` renews it when it ends within 5 minutes, one renewal at a time; a token
from the device flow renews without a client secret, so VastDeck has none. Renewing
replaces both tokens, so a sign-in is never in backups or keys sync. The token GitHub's
tools use is the sign-in's, else a pasted token. `github_check` also lists the App's
installations for the person (`/user/installations` and their repositories).

**The relay** (desktop): started with the app on `127.0.0.1:47216` (another free port
when that one is taken; the next Apply gives Open WebUI the new address). It takes only
`/mcp`, only from `Host: 127.0.0.1` or `localhost` with its port (no DNS rebinding),
only GET, POST and DELETE with a Content-Length, and only with its key. It passes
`Content-Type`, `Accept`, `Mcp-Session-Id`, `MCP-Protocol-Version` and `Last-Event-ID`
to `https://api.githubcopilot.com/mcp/` with the current token and the read-only and
toolset headers, renews a signed-in token once when GitHub answers 401, and streams the
answer back (events as they come). It logs the method and GitHub's status only.

**Web search keys** (`search.rs`): kept in settings.json (`search`, per engine) for Brave
Search, Tavily, Kagi, Serper, SerpApi, Exa, and a SearXNG address. `search_status`
gives the page each key's last 4 characters (a SearXNG's host). `search_check` makes
one small search ("VastDeck", one result; SerpApi's account page instead, which costs
no search) and puts refusals in words. In Apply's chat settings step, after the engine
is set, `webui_search` posts only that engine's field (`BRAVE_SEARCH_API_KEY` and so on)
to `/api/v1/retrieval/config/update`: Open WebUI updates only the fields sent
(`exclude_unset`). Errors name the engine and status, never the key or its URL. The
keys are in backups and keys sync (`searchKeys`, locked).

**GitHub token:** **Make a token on GitHub** opens
`https://github.com/settings/personal-access-tokens/new` with GitHub's template
parameters (`name`, `description`, `expires_in=90`, and `contents`, `issues`,
`pull_requests`, `actions` set to `read`). `github_set_token` checks its form (`github_pat_`, `ghp_`, `gho_`,
`ghu_`) and keeps it in `settings.json` (owner-only); `github_status` tells the page
only its kind and last 4 characters. `github_check` calls `GET /user` (whose it is;
`x-oauth-scopes` for a classic token's scopes, of which the ones that can change things
are named; `github-authentication-token-expiration`), then GitHub's MCP server
(`initialize`, then `tools/list` with the `Mcp-Session-Id` it gave) with the preset's
headers, and reports how many tools it offers. The token is in backups and keys sync
(`githubToken`, locked) and nowhere else.

**Terminal for the chat** (`terminal.rs` on the desktop): Open WebUI's Open Terminal
(the `open-terminal` package, a FastAPI server), run by VastDeck where the person's
tools are. On Windows `terminal.where` in settings.json picks the place:

- `wsl` (the default) runs scripts through `wsl.exe -e bash -lc` in the default
  distribution.
- `windows` runs `open-terminal.exe` itself.

On Linux and macOS it runs through the person's login shell (`$SHELL -lc` when that is
zsh or bash, else zsh on a Mac and bash on Linux): an app opened from the Finder has
only the system's PATH, and zsh's login files are where Homebrew puts its own. The
scripts keep to what bash and zsh share.

**Set up** (`terminal_install`) runs `uv tool install --upgrade --python 3.12
open-terminal`, after Astral's uv installer when uv is missing. In Windows this is a
PowerShell script sent with `-EncodedCommand` (UTF-16 in base64, so no quoting changes
it), and uv runs through `cmd /c ... 2>&1`: when Windows PowerShell's own output goes to
a pipe, it wraps what a program writes to stderr as errors. The version found, and
WSL2's distribution, are noted in settings.json. `terminal_status` answers from those
notes alone: asking WSL2 would start its virtual machine for someone who never uses
the terminal.

**Running it** (`terminal_start`): the key (`vdt_` and 48 hex digits) is made once and
kept in settings.json (`terminal.key`). It never reaches the page or a command line:

- In WSL2 and on Linux it is written over stdin to `~/.config/vastdeck/open-terminal.key`
  with umask 077.
- In Windows it is written to the same path in the profile, which only that user can
  read.

Open Terminal reads it through `OPEN_TERMINAL_API_KEY_FILE`. It runs with:

- `--host 127.0.0.1`, on the first free port of 47218 to 47228 (the last one used first),
  and `--cors-allowed-origins` set to its own address. Web pages are not let in; Open
  WebUI's server makes every request, and relays the chat's terminal too.
- `OPEN_TERMINAL_ENABLE_DESKTOP` and `_BROWSER` off, and `OPEN_TERMINAL_START_DIR` from
  **Start in** (`~` or a path below it, checked on both sides).
- Its home as its folder: wsl.exe would start in VastDeck's own folder, under /mnt/c.

Open Terminal reads commands with `COMSPEC /s /c` in Windows (cmd.exe), so
`OPEN_TERMINAL_EXECUTE_DESCRIPTION` tells the model to use `powershell -NoProfile
-Command` for PowerShell, and `USER` is set from `USERNAME`. VastDeck polls `/health`
for up to 90 seconds. What the server prints goes to the diagnostic log, with the key
taken out.

**Stopping it** (`terminal_stop`, and on quitting):

- In WSL2 and on Linux: the shell notes its process id in
  `~/.config/vastdeck/open-terminal.pid` before it `exec`s Open Terminal. Stopping sends
  that process a TERM when `ps` still shows it is Open Terminal; ending wsl.exe alone
  would leave it running.
- In Windows: `taskkill /T /F` ends the launcher, its Python and the shells. A pid file
  (`open-terminal-win.pid`, checked with `tasklist`) ends one that a closed VastDeck left.

Each start ends a server an earlier VastDeck left. **Start it with VastDeck** starts it
in the background from `setup`.

**On the phone** (`termux.rs`, the Android module; what both share is in
`terminal_core.rs`): Open Terminal runs in a proot-distro distribution inside Termux,
as Termux's user. The module runs as root and must not run it itself: files made by
root in Termux's data would carry labels Termux cannot write. So it only writes small
scripts and the key into `~/.vastdeck` in Termux's home (owner and SELinux label taken
from the home folder; the key 0600), and asks Termux to run them:
`am start-foreground-service -n com.termux/com.termux.app.RunCommandService -a
com.termux.RUN_COMMAND` with the script's path and `RUN_COMMAND_BACKGROUND`. That
needs `allow-external-apps = true` in `~/.termux/termux.properties`, which Set up adds
(other lines stay). Termux reads it at its start, so a script that leaves no `ack`
within 20 seconds gets an answer saying to restart Termux.

- `setup.sh` installs proot-distro and the distribution when missing, then pipes
  `install.sh` (curl when missing, then the same uv install) into the distribution.
  Output goes to `setup.log`, the exit code to `setup.exit`, which the module waits for.
- `start.sh` pipes the key into the distribution (`~/.config/vastdeck/open-terminal.key`,
  umask 077), then `server.sh` (the same script as in WSL2). Termux's foreground
  service keeps it running.
- Each call of the module's program is one short run, so "running" is `/health`
  answering on the port in settings.json. Stop sends TERM to the process id the server
  script noted in the distribution, when `/proc` still shows it is Open Terminal
  (proot makes no process ids of its own).
- `vastdeck-cli boot` starts it when **Start it when the phone starts** is on.

`tests/android/cli-e2e.py` runs all of it against a stand-in Termux (its bash, a
proot-distro, an `am` and a uv).

**Tools for the terminal** (`devtools.rs`, command `terminal_tools` with `list`, `check`
or `install`): packs of packages for programming and reverse engineering, a fixed list
in `PACKS` (id, group, recommended or large, and the package names for apt, Homebrew,
casks, winget and pip, plus the programs that tell the pack is there). `devtools.rs`
only makes scripts and reads their answers; `terminal.rs` and `termux.rs` run them:

- **apt** (WSL2, Linux, Termux's distribution): `apt-get install -y
  --no-install-recommends` per pack, with stdin closed and `--force-confdef
  --force-confold`, since dpkg asks about changed config files on stdin whatever the
  frontend. When a pack fails as a whole it goes on package by package and names the
  ones that fail (`VD_MISSING=`). In WSL2 this part runs through `wsl.exe -u root`, so no
  password is needed; on Linux it uses `sudo -n` and, when that needs a password,
  answers `VD_SUDO=1` and the page shows the `sudo apt-get install` line to run.
- **Homebrew** (macOS): `brew install`, casks apart; a missing brew is `VD_NEED=`.
- **winget** (Windows): `winget install -e --id … --silent` per package; "already
  installed" and "no upgrade" count as done. Packs without winget packages are not listed.
- **Python reversing libraries** go into a venv of the person's own user
  (`~/.vastdeck/re-venv`), never the system's Python.
- **Updating** (`update`, `devtools::updating`): the install script with `UPD=1` (in
  PowerShell `$upd`) in front, for the ticked packs that are there. The package
  managers' install already upgrades what is installed; the switch adds `pip -U`, and
  makes Ghidra and ReVa look for a newer release instead of stopping at "it is there".
- **The check** prints `VD_HAVE=<pack>` when all of a pack's programs are found. What
  it found is kept in settings.json (`terminal.tools.<place>`), so `list` asks nothing
  of WSL2 or PowerShell.
- **The model is told**: at each start Open Terminal gets
  `OPEN_TERMINAL_EXECUTE_DESCRIPTION` with the packs found (`devtools::note`), which
  it appends to the description of its run-a-command tool. After a change, a running
  terminal is started again.
- **OpenCode** is a pack without system packages of its own: its installer
  (`opencode.ai/install`, into `~/.opencode/bin`), or `npm install -g --prefix ~/.local
  opencode-ai` when that does not work; in Windows `npm install -g opencode-ai`. None
  needs root. `terminal_opencode(port, model, context, plugins)` writes
  `~/.config/opencode/opencode.json` (`devtools::opencode_config`): a provider `vastdeck`
  (`@ai-sdk/openai-compatible`, `baseURL` Ollama's `/v1` on the tunnel's local port), the
  Deck's model with `limit.context`, `model: "vastdeck/<id>"` and the `plugin` list. A
  config that is there is merged (python3; PowerShell's JSON in Windows): other
  providers, settings and add-ons stay, and one that cannot be parsed (comments) is left
  alone (`VD_CONFIG=new|merged|kept|unreadable`). The script then asks `/v1/models`
  (`VD_REACH`), so the page can say when the tunnel is closed, or that WSL2 (its own
  network) cannot reach Windows' 127.0.0.1. The add-ons offered are in `OC_PLUGINS`;
  OpenCode fetches them from npm itself when it starts. Checked with OpenCode 1.19.6.
- **WSL2 reaching the tunnel** (`wslbridge.rs`): `terminal_opencode` in WSL2 asks WSL2
  for its default gateway (`ip -4 route show default`), which is Windows' address on
  the WSL network, and binds a listener there on the tunnel's port. A bind that fails
  with "not an address of this PC" means mirrored networking, and 127.0.0.1 is used.
  Otherwise each connection from the adapter's own /20 is copied to 127.0.0.1:port,
  and a firewall rule `VastDeck-WSL` (that port, private source addresses) is added
  once, with Windows' permission prompt. The last choice is kept
  (`terminal.opencode.last.wsl`), and at each start of the terminal in WSL2 the
  listener is set up again and the config rewritten when the address changed.
- **Ghidra** (`GH_GET`, `GH_WIN_GET`): no package on most systems, so it is fetched from
  the GitHub releases of NationalSecurityAgency/ghidra into `~/.vastdeck/ghidra`, with
  `current` pointing at it and `ghidra` and `analyzeHeadless` in `~/.local/bin`. The
  release is the newest whose Java the system has (12.2 and later: 25, else 21); apt
  installs `openjdk-25-jdk`, else 21 (winget: Temurin). **ReVa** (`REVA_GET`): the
  release asset named for exactly that Ghidra version, unzipped into the Ghidra's
  `Ghidra/Extensions`. `ghidra_home` finds the Ghidra in use.
- On the phone, Termux runs `tools-in.sh` in the distribution (`tools.sh`, output in
  `~/.vastdeck/tools.log`), asked through RUN_COMMAND like Set up.

**Add-ons for the chat** (`addons.rs`, the page's `vd.addons`, set by Apply). With
`auto` (as it comes) the page sizes the numbers for the chat's context (`adFor`: the
limit for one result about 15% of the context at 4 characters a token, an old result
about 1%, and 1, 2, 4 or 8 results kept whole), so they follow the GPU the Deck plans for:

- `webui_addons`: VastDeck's filter function `vastdeck_trim_tools`
  (`src-tauri/addons/vastdeck_trim_tools.py`, a `Filter` with an `inlet`) is created
  through `/api/v1/functions/create`, or updated when its `version:` line differs
  (Open WebUI may rewrite a function's source, so the text is not compared), switched
  on and made global with the two toggles, and given its valves (`keep_recent`,
  `old_max_chars`). Open WebUI runs inlet filters once per message, after it rebuilt
  the earlier turns' tool results as `role: tool` messages, so the filter shortens old
  results; a result of the turn in progress is limited by Open WebUI itself
  (`TOOL_OUTPUT_MAX_CHARS` in the admin settings, which the same command sets by
  reading the settings and sending them back with that one value changed).
- `webui_ghidra`: a connection `vastdeck-ghidra` (type `mcp`, no auth) to
  `http://127.0.0.1:<port>/mcp/message`, ReVa's streamable-HTTP endpoint, beside the
  other connectors; the chat model gets `server:mcp:vastdeck-ghidra`. `ghidra_check`
  starts an MCP session there and counts the tools.
- **The prompt's `{tools}`** (`psToolsText`): the catalog's `toolGuides` for the packs
  the last check found, in the packs' order, under a line for the shell in use.

**Apply's terminal step** (`webui_terminal`, admins only) runs when the terminal is
turned on, or was added before. It reads `GET /api/v1/configs/machines` (Open WebUI 0.13
and later); 0.12 called them terminal servers, `/api/v1/configs/terminal_servers` with
`TERMINAL_SERVER_CONNECTIONS`. Then:

- It removes the entry with id `vastdeck-terminal`. When the terminal is on, it starts
  the terminal if it is not running, and adds the entry back with `url`
  `http://127.0.0.1:<port>`, `path` `/openapi.json`, `auth_type` `bearer` and the key.
  The entry has no `access_grants`, so only admins can use it.
- It posts the whole list back only when it changed. Open WebUI keeps its managed
  (SSH, this computer) machines whatever is posted.
- It notes whether the terminal was added, with which port and from where, so the page
  can say when Apply is needed again.

The system prompt is chosen for the model's kind: an uncensored model (one found with
the Abliterated switch, or whose names say abliterated, uncensored and the like) gets
the chat preset's prompt for uncensored models when it names one. Its placeholders
are then filled in for the Deck's plan (`psFill`): `{model}`, `{kind}`, `{build}`,
`{gpu}`, `{vram}` and `{context}` (the context the chat model gets). `{date}` becomes
Open WebUI's own `{{CURRENT_DATE}}`, which Open WebUI fills in for each chat; its other
`{{VARIABLES}}` pass through.

## Cloud sync

`src-tauri/src/cloud.rs` keeps one file, `vastdeck-sync.json`, in VastDeck's hidden
app folder on Google Drive (scope `drive.appdata`, which Google classes as
non-sensitive, so no app review). The file is a backup document (`backup::make`):
the page's settings, and with "Sync keys too" the keys and tokens (`gather_secrets`)
sealed with the device's sync code as the passphrase (PBKDF2-SHA256, AES-256-GCM, as a
backup's).

- **Sign-in:** Google's OAuth flow for desktop apps. VastDeck binds
  `127.0.0.1:<random port>`, opens the consent page in the device's browser (`am start`
  on Android) with PKCE (S256) and a random `state`, and waits up to 3 minutes for the
  browser to come back. Other requests to the port (a favicon, a wrong `state`) are
  answered and ignored. The code is exchanged at Google's token endpoint with the
  client's secret, which Google still asks of desktop clients. Scopes:
  `openid email drive.appdata` (the email only shows which account is connected).
- **Storage:** `cloud.json` in the data folder (owner-only on Unix) holds the client ID
  and secret, the refresh token and the account's email. None of it is in settings,
  backups or the log. A refresh token Google no longer accepts (`invalid_grant`) is
  forgotten and the page is told to connect again.
- **Drive calls:** list the file in `appDataFolder` (newest first), download it
  (`alt=media`, at most 64 KB), create it (multipart, parent `appDataFolder`) or replace
  its content (`uploadType=media`). Drive's file `version` rises with every change.
- **Who changed:** the page keeps `vd.sync` on the device (never in backups): the
  cloud's `version` at the last sync and a fingerprint of the settings then (canonical
  JSON; the followed instance by its id and address only, empty values left out).
  `cloud_push` writes only when the cloud still has the version the page last saw,
  unless told to replace it, and otherwise answers with what the cloud holds, so the
  page can ask. Taking the cloud's settings goes through the restore path (the page
  starts again with them); the fingerprint is then taken at the next sync, after the
  new page has written its own defaults. A device with nothing set yet takes the
  cloud's settings without asking.
- **Sync code:** 16 random bytes as 25 Crockford base32 characters in five groups
  (`code_new`); typed codes are read in any case, with spaces, `O` as `0` and `I`/`L`
  as `1` (`code_norm`). It is kept in `cloud.json` and never sent anywhere. The page
  counts the keys in its fingerprint through `keysHash` (SHA-256 of the keys and the
  code, 8 bytes), so a new key or a new code goes up like a changed setting.
- **Scan:** the QR code (made in the page by qrcode-generator, `src/vendor`) holds
  `http://127.0.0.1:47213/vastdeck-pair?code=…`. The phone's camera opens it in the
  phone's browser; `cloud_pair_wait` there has bound that port (for up to 3 minutes),
  takes a valid code, answers with a page that drops the code from the address
  (`history.replaceState`, `no-store`), and turns keys sync on.
- **Joining:** a device that gets the code (`cloud_keys` with a typed code, or the scan)
  first takes the cloud's keys with `cloud_take_keys`, so its own do not go over them;
  when its settings had not changed, the keys taken do not count as a change of its
  own. A code that does not open the cloud's keys (on joining, or on a pull after
  another device made a new code) is forgotten and keys sync turned off
  (`forget_code`), so the device never puts its keys back locked with the old code.
- **Keys off:** a device without keys sync carries the cloud's locked keys over into
  what it pushes. Turning keys sync off sets `drop`, and only that push leaves them out.

## Logging

One log with an on/off switch and two levels: Normal (each step and its result) and
Diagnostic (also every command, API call and line of instance output). **Save log**
writes it to a text file in the Downloads folder.

## Window drawing

`drawing.rs`, desktop only. The way is chosen in `prepare` before the window exists,
from `settings.json` (`drawing`: `mode`, `failed`), read straight from the data folder
because the app does not exist yet:

- **Windows** (WebView2): `vulkan` sets `--use-angle=vulkan` (offered only when
  `System32\vulkan-1.dll` is there), `directx` leaves WebView2's default (ANGLE on
  Direct3D 11), `cpu` sets `--disable-gpu --disable-gpu-compositing`; the window's
  `additionalBrowserArgs` replace wry's own, so those are repeated. Every way also sets
  `--disable-background-timer-throttling --disable-renderer-backgrounding` (see the
  alarm under Workflow). Automatic is
  Vulkan → DirectX → CPU in Full and DirectX → CPU in Lite. Microsoft does not promise
  to keep such switches, one more reason for the fallback.
- **Linux** (WebKitGTK): `WEBKIT_DISABLE_DMABUF_RENDERER=1` always (blank windows with
  some drivers), and `WEBKIT_DISABLE_COMPOSITING_MODE=1` for the CPU; a value the
  person set already stays.
- **macOS**: WKWebView draws with Metal; nothing to choose.

After start the page reads WebGL's renderer (`WEBGL_debug_renderer_info`) and calls
`drawing_report`. A GPU way that got another API, a software renderer (SwiftShader,
Microsoft Basic Render Driver, llvmpipe) or no WebGL, or whose window says nothing
within 30 seconds (`watch`), is added to `failed`, and `plan` passes over it at the
next start (the last way always stays). WebKit names every GPU "Apple GPU", so on
Linux the way asked for stands. `drawing_set` keeps a choice and clears `failed`;
`--draw=<choice>` on the command line does the same before the window opens (the way
out of a window that stays black).

WebView2 runs one browser per data folder (`%LOCALAPPDATA%\<identifier>\EBWebView`,
the same for the portable program) and refuses a window whose switches differ. A start
whose way differs from the last one (`window-drawing-last.txt` there) waits up to 5
seconds while Chromium's `lockfile` is held; if the browser keeps running (another
VastDeck window), the start takes that window's way (`settle`, `shared` in the status)
so the window always opens. A change applies from the next start; there is no restart
from inside the app.

## Spec check

On launch a Full build reads the machine's CPU threads and RAM (`detect_specs`, which
also reports the system and processor) and, when they fall below what Full is made
for, suggests the Lite edition, naming what is low. Advisory only — the user can
continue with Full. The thresholds come from `catalog.json` (`specCheck`, mirrored in
`CAT`): 6 threads / 16 GB by default (Windows draws with WebView2, which needs more),
4 threads / 8 GB on a Mac (`byOs`: the system's WebKit and unified memory make Full
run well on an 8 GB Apple silicon Mac).

## Updates

Same mechanism as the author's module repos: a manifest (Tauri `latest.json`, mirroring
the module `update.json`) plus a monotonic `versionCode`, promoted by a release workflow.
The app checks the manifest and the catalog on launch.
