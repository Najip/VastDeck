# VastDeck

Rent a GPU on [Vast.ai](https://vast.ai) and run your own Qwen chat backend —
point, click, connect. No terminal required.

![VastDeck Deck tab](docs/img/screenshot.png)

VastDeck **orchestrates**; it ships no inference engine. It picks the instance,
provisions the stack, opens the tunnel, and launches a chat frontend. The tools it
drives are credited in [CREDITS.md](CREDITS.md).

## Quick start

1. Download VastDeck for your OS (Lite or Full) from **Releases**.
2. On the **Deck** tab pick a **model** and a **GPU**. Two models and five GPUs are
   built in; **Find another model** searches Hugging Face (with an Abliterated /
   Regular switch, ordered by downloads, likes, trending or community score) and
   **Other GPU** shows every GPU type Vast offers as a tree, the way Vast's own search
   does: tick one or more types, or whole groups such as RTX 4000 Series. **Fastest for
   AI** shows the same types as one list, measured by Vast on the offers up right now:
   **Best fit** ranks them by how fast your chosen model would answer on each, among
   the cards where it and your Context fit fully in GPU memory; or rank by chat speed,
   DLPerf or speed per dollar. The GPU that suits your model best is marked
   **recommended** in green: it holds the model with its context, answers at a useful
   speed, and costs least for that speed. When it is not in your list yet, it shows
   beside it, and one press adds and uses it.
3. VastDeck checks for OpenSSH (on Windows it can install it for you) and creates its
   own SSH key. Paste your Vast.ai API key and save it. It stays on your computer.
4. Click **Provision & launch** and choose one of the offers. VastDeck rents it,
   downloads and loads the model, opens the tunnel and opens the chat in your browser.
   Press the button again later and it continues with the instance you already have.
   **Models and disk on the instance** lists the models downloaded there (size, and
   whether a loaded one sits fully in GPU memory) and the free disk space, read when
   you open it or press Refresh; switch the chat to one of them, or delete one to free
   space. Before a download, VastDeck looks at the instance first: a model that is
   there is not downloaded again, and when other models are there, or there is no
   room, it asks: use one that is there, delete some to make room, or (when the model
   is bigger than the whole disk) rent with a bigger disk next time. When Ollama cannot
   read a model file, VastDeck updates Ollama once and tries again. Files of a type
   Ollama cannot read at all (a fork's own, such as the 1-bit PTQ1_0 or PQ2_0) are
   greyed out in the list of sizes, and their load error says so instead of blaming the
   GPU's memory. **Show drafts, side files and unfinished uploads** (unticked as it
   comes) lists what is otherwise hidden: repositories and files named as drafts, tests
   or revisions, side files, types Ollama cannot read, and repositories added in the
   last 3 hours, which may still be uploading (they show by themselves once older).
   **Gated models** (a page that asks you to accept terms) work with a Hugging Face
   read token under Keys for the chat: VastDeck lists their files with it and
   downloads the file on the instance itself, then hands it to Ollama; the token is
   never saved there. **Models only uploaded in parts** (`-00001-of-00003.gguf`, often a
   folder per size, or `.gguf.part1of4`) are offered too: VastDeck downloads the parts on
   the instance and joins them there (with llama.cpp's own `llama-gguf-split`, fetched
   once, or end to end for plain pieces), then hands the file to Ollama. That needs
   room for the model twice while joining, which Auto disk counts; a size with a part
   still missing is left out.
   An **alarm** rings when an instance starts running (after loading, or when a stopped one starts again), so you can do
   something else while an on-demand rental pulls its image. Choose the sound (alarm
   clock, siren, digital beeps, klaxon, phone ring or chime) and the volume in card 5,
   and press **Test** to hear it. It rings for a minute, or until you press **Stop
   alarm** or Escape, and the window flashes in the taskbar. **It stops by itself
   after** sets that time for when you are away: 15 seconds, 1, 5 or 15 minutes, or
   never (it rings until you stop it). While the alarm is on and
   an instance starts, VastDeck checks its status every 20 seconds (every 30 after 5
   minutes, in one request for all your instances). When Vast answers "too many
   requests" it waits longer, so the checks never look like spam. **Also ring briefly
   when the chat is ready** (on as it comes) adds a 10-second ring once the model is
   downloaded and loaded and the chat is open: the moment to come back.
5. When you finish, click **Destroy instance** so billing stops. VastDeck also asks
   about it when you close the window while an instance is still running: destroy,
   stop, or leave it running. Tick **Remember my choice** to have it done without asking
   next time (choosing Destroy that way asks once more to be sure); **When I close
   VastDeck while instances run** in card 5 shows the choice and sets it back to **Ask
   me**. A reserved instance is still asked about before a remembered Destroy.

**A new rental that cannot be reached** (card 5, on as it comes). While a new rental
starts, **The machine, as Vast sees it** (under Activity) shows what Vast's logs say,
read every 30 seconds without SSH: Vast's own log for the machine (the image being
fetched and prepared) and, once it runs, the instance's own output, with a line on what
they mean (an image without SSH, a full disk, a port taken, an error). When the machine
does not start, or SSH does not reach it after its tries, VastDeck rings the alarm
(when that is on) and asks, with the last lines of those logs: **Keep trying**, **Repair
SSH and try again** (suggested when the logs show the image has no SSH), **Keep it,
stop trying** (it stays on your account and bills; Provision & launch tries again) or
**Destroy it**.
**If I do not answer** sets what happens when you are away: destroy it after 5, 15
(as it comes) or 30 minutes, or wait for your answer. Only the first start of a new
rental asks; an instance that worked before reports its failures as usual. Untick
**When a new rental cannot be reached, ask me…** to get the old behaviour (the error,
and the instance left as it is).

<img src="docs/img/keep-or-destroy.png" alt="Asked whether to keep or destroy a new instance that cannot be reached" width="520">

**The idle guard** (card 5, off as it comes) acts for you when you forget an instance:
tick **When a running instance sits idle, act for me**, choose **Stop it** or **Destroy
it** and a time (10 minutes to 4 hours, or any number of minutes from 5 to 1440). An
instance is idle while every reading of its GPU stays under 5%; VastDeck reads that
from Vast with the instance list, once a minute, for all your instances. After the
chosen time it warns for 3 minutes, with the alarm when that is on and a **Keep it
running** button that starts the count again; left alone, it stops or destroys the
instance and says so in Activity. Things to know:

- By itself it works only while VastDeck is open on a device that is awake. Tick **Also
  watch on the instance itself** to cover the rest: VastDeck then puts a small watcher
  on the instance it follows, which reads the GPU every 5 seconds and stops or destroys
  the instance with the instance's own Vast key (Vast gives every instance a key that
  can only start, stop or destroy that one instance; your API key never goes there).
  It needs no PC, gives no warning, and waits 5 minutes longer than VastDeck would, so
  VastDeck's warning comes first while it is open; **Keep it running** tells it too. A
  model download counts as busy. It is set up when the instance is prepared (and at
  once when you change the choice while connected), starts again with the container on
  instances rented from now on, and is taken away when you untick it. Its log is
  `/root/.vastdeck/idle-guard.log` on the instance.
- Vast's reading is a sample, so a chat with long pauses can look idle: choose a time
  longer than your pauses.
- An instance whose GPU use Vast does not report, and one VastDeck is working on (a
  model download), are never counted as idle.
- A stopped instance still bills for its disk; a destroyed one loses everything on it.

**A reserved rental.** Card 5 has two folded lines for the instance VastDeck follows.
**Reserve: prepay for a discount** reserves an instance you rented on demand, or adds
more to a reserved one: choose 1, 3 or 6 months, and the button names the amount (for
a first reservation, less VastDeck's estimate of the host's discount; Vast works out
the real one and VastDeck shows its figures). The **Reserved** line shows what would
come back if it were destroyed now, the discount so far and the term, as Vast reports
them. **Work it out** (under Reserve, and in Options when Rental is Reserved) is a
calculator: from the price on demand, the host's discount, the term and the hours a day
it runs, it gives the reserved price, the deposit, how long it lasts and what the same
hours cost on demand. While an instance is off its GPU is free for others to rent and
its disk is still billed. **Fix it without renting again** reads the instance's log without SSH, restarts
it, or starts it fresh from its image (downloaded models are then gone); both keep the
machine and its GPU, so the reservation stays, and VastDeck reconnects by itself.
**Repair SSH** there makes the instance again on the same machine with VastDeck's
start-up (below), for one whose SSH does not come up; what was on its disk is gone.

**VastDeck's own image.** Rentals use `ghcr.io/najip/vastdeck:ollama`: Open WebUI's
own `open-webui:ollama` with OpenSSH and the tools Vast's SSH setup expects added
([docker/Dockerfile](docker/Dockerfile)), built and pushed weekly by the Image workflow
to follow Open WebUI's updates. **Repair SSH** moves an instance still on Open WebUI's
own image to it.

**SSH is made to work at start.** Some images come without SSH programs: Open
WebUI's own image now does, because Vast's SSH setup tries to install a package
(`software-properties-common`) that its package list no longer has, so OpenSSH is not
installed at all and SSH is refused on both the direct port and Vast's relay. VastDeck's
start-up therefore checks first: when `ssh` or `sshd` is missing it installs OpenSSH
with the image's own package tool (apt-get, apk, dnf, microdnf or yum), adds this
device's public key, makes the host keys and starts an SSH server (keys only, root by
key, forwarding on for the tunnel, keepalives). An image whose SSH works is left as it
is. VastDeck also asks Vast for SSH the way Vast's own tool does (direct, with Vast's
relay as the fallback). What the start-up did is in `/var/log/vastdeck-ssh.log` on the
instance.

**More than one instance.** **Find offers** (step 4 of the Deck) works while you
have an instance: rent as many as you like. VastDeck follows one of them in card 5;
the others are listed under it in **Also on your Vast account**, where **Use** switches
to one, and **Stop** / **Start** and **Destroy** act on it where it is, even while
VastDeck is busy with the one it follows. The credit line counts every instance that
bills, and closing the window asks about every instance VastDeck rented that still
runs (instances you rented for other work on the same account are left alone).

**Options** under the chooser set the number of GPUs, disk size, context length,
price limit, region, how the machine is rented and more; left alone, they use
recommended values. **Context** is **Auto** by default: the largest context that fits
the chosen GPU's memory beside the model, up to the model's own limit, so a bigger GPU
gets a bigger context and a smaller one gets less. A model found by search stays at
32K when Hugging Face does not tell its limit; pick a larger value by hand if you know
the model takes it. **Max** takes all the context the GPU's memory holds beside the
model, past those usual limits, up to the model's own limit. That limit comes from the
model's information: the two built-in models carry it from their Ollama pages (256K
for Qwen3.8-27B, 1M for Qwen4-35B-A3B), Hugging Face tells it for a model found by
search, and Ollama tells it the first time an instance is prepared with any other
model (VastDeck remembers it). Until it is known, Max goes up to 256K. What fits is an
estimate, and it is roughest for very large contexts: after Prepare, Activity says
whether the model with its context sits fully on the GPU. Qwen4's page gives 1M as
inherited from the base model and measured only at short lengths, so expect to test it. The dropdown shows both numbers for the GPU you chose (for example
*Auto (128K)* and *Max (256K)*), and hovering over it says how each was worked out. Sizes
the chosen GPU cannot hold beside the model are greyed out; one you chose for a bigger
GPU stays shown as *does not fit*, and the most that fits is used instead. Sizes past
the model's own limit are greyed out as *more than the model takes*. The sizes go up
to 1M, and on to 2M, 4M, 8M and 10M for a model whose own limit goes past 1M (they
stay hidden for the others).

**The GPU guards the models too.** With a GPU chosen, a model whose smallest build that
GPU cannot hold (times the number of cards) is greyed out in the model list, with the
reason when you hover. In **Find another model**, a model too big by its name goes
last, greyed out, and among a model's sizes the files the GPU cannot hold cannot be
chosen; the others say how much context fits beside them. Choose more GPUs or a bigger
one first, and they open up. Files that are not the model itself (a draft head such as
`mtp-…`, an importance matrix, a vision part, anything far too small for the model's
weights) are left out or listed last, struck through, and cannot be chosen. The weights
come from the size in the name, or from the model the upload was made from on Hugging
Face when the name has none (GLM-4.6 says nothing). A size is also refused when Hugging
Face would hand Ollama a much smaller file than the one listed. A model saved by an
older VastDeck that turns out to be such a side file is taken out of the list when the
app starts, and the app says so.

**Fits on…** shows what would hold a greyed-out one before anything changes. Next to a
size the GPU cannot hold, it lists GPU setups that can, with the context that fits,
the speed and the price Vast shows right now (Cheapest, Fastest, Most context), and the
disk it would get. One card is preferred: several cards are offered only when no
single card holds it, or when they cost much less. **Use this** switches the GPU, the
number of cards and the size together. Pressing a greyed-out model in the list, or
**GPUs that hold it** under a model that does not fit, shows the same.

<img src="docs/img/fits-on.png" alt="Fits on… under a size the GPU cannot hold: GPU setups that can, one card first" width="760">

**Template** (step 4 of the Deck, above Find offers) says what the rented machine
starts with. As it comes it is VastDeck's own setup (the rental template on the
Presets tab: Open WebUI and Ollama, reached only through the SSH tunnel).
**Change template** opens Vast's own list, as the Vast console's *Select template*
shows it, read from Vast: **Recommended** (no API key needed), **My templates** (yours,
private ones too), **Used here**, a search box and *Show only* filters (Ollama,
Open WebUI, Open button, Jupyter, ARM). A Vast template link or hash can be pasted too.
With a Vast template, the machine gets the template's image, ports and apps, so
Vast's **Open** button (View in Vast console) opens its Instance Portal, Jupyter and
the template's web apps, Open WebUI included, while VastDeck still runs the chat
through its tunnel:

- the offer search adds the template's own needs (CUDA version, CPU type, GPU memory);
- the template starts as it always does (its own onstart), after VastDeck's settings;
- a template that downloads a model of its own at start (`OLLAMA_MODEL`) does not:
  VastDeck downloads the model you chose;
- VastDeck finds the template's Ollama even behind Vast's login proxy (port 21434
  inside), and a template without Ollama gets it installed when VastDeck prepares the
  machine (a few minutes more; it starts again with the machine);
- the disk counts the room the template asks for.

**Made here** is the template editor: templates of your own, with the fields of Vast's
editor (image and tag, launch mode: SSH, Jupyter with SSH or the image's own
entrypoint, ports to open, settings, an on-start script, disk, a description) and
VastDeck's own (where Ollama listens in the image, or that VastDeck installs it; whether
Open WebUI in the image is started). **New template** starts one, **Edit a copy** under
any Vast template starts from it. **Save** keeps it in VastDeck (and in its backups);
**Save, also to my Vast account** saves it there too, private unless you untick it, and
saves a new version each time after. Settings and the on-start script never take a key
or token. **Test SSH on a cheap machine** rents the cheapest single GPU with open ports
for a few minutes, checks that an SSH server answers, and destroys it (a few cents).
A template saved to Vast rents by its hash; one kept only here by its parts.

<img src="docs/img/template-editor.png" alt="The template editor" width="640">

A virtual machine, or a template without direct SSH, is greyed out: VastDeck cannot set
it up. Templates other than Open WebUI and Ollama were checked only against Vast's
list, not rented.

<img src="docs/img/templates.png" alt="Select template: Vast's own list, filtered to Ollama" width="640">

**Include possibly modified GPUs** (Options, unticked as it comes): cards that report
more memory than they are sold with (a CMP 170HX with 64 GB, an RTX 2080 Ti with 22 GB)
are modified or unlocked. Unticked they are left out of the offers, the GPU lists, the
recommendation and Fits on; ticked they come back, marked *Possibly modified* with the
memory they were sold with, and for mining cards (CMP) their trade-off: a PCIe x4 link,
so models load slowly and several cards together work poorly, while one card chats at
its memory's speed.

**Helper model** (Options) puts a small second model on the instance (Llama 3.2 3B,
Gemma 3 1B or Qwen2.5 3B) for chat titles, tags and follow-up suggestions (Open WebUI's
task model, set by Apply presets), and, when the Chat model preset says so, for summing
up long chats. It runs on the GPU when there is room beside the chat model, else on the
CPU, so it never pushes the chat model out of the GPU.

**Disk** is Auto by default and says what it is made of: the image (Open WebUI and
Ollama, about 10 GB), the model, the helper model when one is chosen, 5 GB spare, and at least 40 GB. **Models kept** adds
room for one or two more models of the same size, so switching between them on the
instance needs no new download, and **Your files** adds room for files you put there
yourself. A disk set by hand that is smaller is warned about. A
bigger context uses more memory and makes long chats slower. **Rental** is *On-demand* (a fixed price), *Interruptible* (you
bid, choosing how far over the lowest bid that wins now: cheaper, but Vast pauses the
instance when someone bids more, and it starts again by itself with its disk kept) or
*Reserved* (VastDeck rents on demand and prepays 1, 3 or 6 months to the instance for
the host's discount; the offers show VastDeck's estimate of the price and the deposit,
and the Rent button names the amount. Destroying a reserved instance early takes back
the discount plus a 5% fee, and stopping it frees its GPU for others). Each range has
a slider and a box for the exact value. **More filters** opens the rest of Vast's
search filters: CUDA, driver and Ubuntu versions, open ports, rental time, bandwidth
and disk costs, TFLOPS and DLPerf (also per dollar), GPU memory and bandwidth,
compute capability, PCIe generation and bandwidth, NVLink, CPU cores, clock,
architecture and AVX, RAM, disk and upload speed, a GPU without a display, the whole
machine only, unverified machines and a static IP. **Show first** has Vast's orders
too (price, download and upload speed, reliability, DLPerf, TFLOPS, either per dollar,
and the longest rental). Options fold to one line that says what is set, and stay
the way you left them. Each offer is one short row; **Details** under it shows what
Vast's own offer card shows: the host and machine, the GPUs and their memory speed,
TFLOPS, CUDA and driver, the PCIe link and board, the CPU, RAM, disk, network, data
and disk costs, the parts of the price and how long the machine can be rented.

Rented an instance on vast.ai yourself? Paste its SSH line in step 4 of the Deck and
VastDeck takes it from there. Fixes for common error messages, and the safety rules,
are on the **Log** tab; the ones VastDeck recognises in what the instance prints show
up in Activity by themselves.

## The chat on this PC

Card 6 on the Deck, **Chat on this PC**, keeps the chat here: Open WebUI on your PC holds
your chats, account and settings, and the rented machine only runs the model. Its
buttons come in the order you use them:

- **Open chat on this PC** opens the tunnel, starts the chat when it is not running and
  opens it in your browser (also in card 5, and after **Provision & launch**).
- **Set it up on this PC** installs Open WebUI with uv (no Docker), its data in your
  home folder's `open-webui` folder, and runs it on `http://localhost:3000`. VastDeck
  starts it when needed; it keeps running when VastDeck closes; **Stop it** ends it.
- **Bring over my chats from WSL2** copies an Open WebUI that runs in WSL2 (Docker or
  not) to the one on Windows: chats, accounts and passwords, settings and uploads (the
  database through SQLite's own backup, so a running one is copied whole). The copy in
  WSL2 is not changed. Open WebUI in WSL2 cannot reach the tunnel or VastDeck's tools on
  Windows, which is why it is offered.
- **Runs in: Windows / WSL2** (Windows only) chooses where VastDeck's Open WebUI runs,
  and **Move it** moves it with its chats (the side it came from keeps its copy). In
  WSL2, VastDeck opens a second tunnel inside WSL2 for the model; GitHub's tools, the
  terminal and Ghidra need it on Windows, and so does sharing.
- **Share on my local network** lets a phone or laptop at home open it at this PC's
  address (shown in the card), with Open WebUI's own login; a firewall rule of its own
  lets in the local network only, on that one port.
- **Apply presets** sends the presets there (see Presets). **Save password (not
  recommended)** keeps the password in VastDeck's settings file, readable by your
  account only; leave the field empty to use it. **Back up my chats** saves every chat
  into Downloads as Open WebUI's own export (Settings > Chats > Import takes it back).

After a new rental the card asks you to press Apply presets again, so the chat uses the
new instance. When the Deck's model is another than the chat model was made from,
Apply asks: **New chat model for it** (named after the model; the old one stays for
older chats) or **Switch** the old one to it. The Chat model preset can answer that
for you (*When the Deck's model changes*). A dropped tunnel is opened again by itself
while the instance runs (each minute after a few failures), so the chat does not lose
the model.

<img src="docs/img/chat-on-this-pc.png" alt="Card 6: the chat on this PC" width="480">

## The chat on the web

Card **7** on the Deck tab puts the chat on the internet through Cloudflare while the
tunnel is open, so you can open it from your phone or anywhere else:

- **Own address**: `chat.your-domain.com` on a domain you have on Cloudflare. Press
  **Create token** (Cloudflare opens with the permissions filled in; add Account ·
  Cloudflare Tunnel · Edit), paste the token, pick the name and press **Set up**.
  VastDeck makes the tunnel and the DNS name in your account, and never touches a name
  that is already in use. **Remove address** deletes both again.
- **Quick link**: a random `trycloudflare.com` address with no account at all, for
  trying it out. List email addresses to let only those people in: they log in with
  a code Cloudflare sends them.

Only the chat goes on the web, behind its own login; the model API stays on your
device. VastDeck first asks the chat whether it has a login and an administrator
account: until you have made yours (the first account becomes the administrator), it
waits. cloudflared, Cloudflare's tunnel program, is fetched once on the desktop and
comes with the Android module; it runs on your device, never on the rented machine.

## Backup and restore

**Backup and restore** in card 2 saves VastDeck's settings as one file in your
Downloads folder: the model and GPU choice, the options, your presets, the guide's
progress and the instance you follow. With **Take the keys along** (ticked as it
comes) the Vast API key, VastDeck's SSH key, the Cloudflare settings, the GitHub token
and the search keys go along too, locked; unticked, they stay out of the file.

They are locked with **recovery words**, like a wallet's or Brave's sync code: VastDeck
shows 12 words, numbered, to write down (or **Copy the words** into a password manager;
**New words** makes others). **Back up** waits until you tick that you wrote them
down, and every backup gets new words. The words come from the BIP39 list of 2048
words, so each is told apart by its first 4 letters, and the last word carries a
checksum. **My own passphrase** (8 characters or more, typed twice) is still there for
those who prefer it. Keep the words safe: nobody can unlock the keys without them.

<img src="docs/img/backup-words.png" alt="Twelve recovery words to write down" width="520">

To restore a backup locked with words, VastDeck shows 12 numbered boxes with
suggestions from the list: type the words (a space moves to the next box), or paste
all of them into the first box. The first 4 letters of each word are enough, capitals
do not matter, and a word not in the list is marked and named. With all 12 in, VastDeck
says whether they belong together, so a mistyped or swapped word is caught before the
restore. Left empty, only the settings come back.

<img src="docs/img/restore-words.png" alt="Twelve numbered word boxes, filled with the first 4 letters of each word" width="520">

The file restores in VastDeck on any system and processor (Windows, macOS, Linux or
Android; x64 or arm64) from the same card: **Choose a backup file**, or press **Use** on
one VastDeck finds in Downloads. A restore never opens a tunnel or puts the chat on the
web by itself, and an SSH key already on the device is kept beside the restored one.

## Presets

The **Presets** tab holds what you might want to change, as presets you can edit, copy,
delete and reset:

- **Chat model**: the name shown in the chat, the system prompt, the context, Think,
  tool calling, whether the model may search the web and use memory and tools, and
  context compaction: when a chat nears the context (75% by default), Open WebUI sums
  up its oldest part and keeps the newest (40% by default). The chat model sums up by
  itself, or another model Open WebUI lists (its context must hold the whole chat up
  to that point).
- **System prompts**: what the model is told before every conversation. The built-in
  ones are neutral; write your own beside them. Placeholders fill in the model the
  Deck uses when you apply: `{model}`, `{kind}` (uncensored or regular), `{build}`,
  `{gpu}`, `{vram}`, `{context}` and `{date}` (today, in each chat). A preview shows
  the result. The chat model preset can name a separate prompt for uncensored models.
- **Chat settings**: sign-ups, memories, web search (engine, results, searches at once),
  the OpenAI connection, and reaching the model through VastDeck's tunnel.
- **GitHub tools**: GitHub's own tools for the chat (its MCP server), read only by
  default, and which parts it may reach (repositories, issues, pull requests, Actions
  and more).
- **Memories**: facts the chat keeps about you, one per line.
- **GPU tuning**: per GPU type, the KV cache, precision, memory use and largest
  context. The Deck's plan uses it at once.
- **Rental template**: the container image and the model server's settings, and a Deck
  choice (GPU, count, disk, filters) kept to load later.

The built-in presets come with VastDeck ([catalog.json](catalog.json)). Your changes to
them are kept apart, so an update never overwrites them, and **Reset to default**
forgets them. **Apply presets** (Deck, card 6) sends the chat model, chat settings,
GitHub tools, the terminal and memories in use to an Open WebUI running on this PC (for
example at `http://localhost:3000`), never to the rented machine. It signs in with your
Open WebUI email and password; the password is used once and not saved, unless you tick
Save password. VastDeck looks for
Open WebUI by itself (the port in the field, then 3000, 8080, 3001 and 8081) and fills
in the port that answers. Memories already there
are not added twice.

Open WebUI shows that VastDeck set it up, and keeps its own name and logo: VastDeck's
chat models get the VastDeck logo as their picture (one uploaded by hand in Open WebUI
stays; a picture address, such as one of an Open WebUI that ran elsewhere before, gets
the logo again), Apply adds a banner that can be closed, *VastDeck, powered by Open WebUI*, and
on a rented machine Open WebUI is named *VastDeck (Open WebUI)* (`WEBUI_NAME`; a rental
template's own value wins). Open WebUI's license allows such co-branding for a chat
with 50 users or fewer in 30 days, which a personal chat is.

**Keys for the chat** connects VastDeck to GitHub. **Sign in to GitHub** works like
`gh auth login`: VastDeck shows a code and opens GitHub's page, where you enter it and
allow [VastDeck's GitHub App](https://github.com/apps/vastdeck). **Choose repositories**
opens the App's install page, where you pick the repositories the chat may reach. The
sign-in lasts 8 hours at a time and VastDeck renews it by itself for 6 months (**Renew
now** does it at once); **Check** shows whose it is, where the App is installed, and
whether GitHub's tool server answers. A sign-in stays on its device: sign in on each
device.

Or paste a token instead (for example a fine-grained one: **Make a token on GitHub**
opens GitHub's page for a new one, filled in for VastDeck with read-only permissions).
A pasted token goes in backups and keys sync, locked; a sign-in comes first when both
are there.

Apply presets gives the chat model GitHub's tools. Open WebUI reaches them through
VastDeck on this PC (`http://127.0.0.1:47216/mcp`, with a key of VastDeck's own), which
adds your sign-in or token: Open WebUI never holds a GitHub token, and GitHub's tools
work while VastDeck is open. With GitHub tools off, or no sign-in or token, the next
apply takes them out again.

**Web search** in the same card keeps the key of a search engine: Brave Search, Tavily,
Kagi, Serper, SerpApi or Exa (**Get a key** opens the engine's page for one), or the
address of your own SearXNG. **Check** tries one small search with it. When the Chat
settings preset uses that engine, Apply presets puts the key into Open WebUI's web
search settings from VastDeck itself (the page never holds it), since Open WebUI does
the searching. Google PSE is not offered: Google ends its Custom Search JSON API on
1 January 2027. Search keys are in backups and keys sync, locked.

**Terminal for the chat** lets the chat's model run commands and work with files on
this PC, through Open WebUI's [Open Terminal](https://docs.openwebui.com/features/open-terminal/).
On Windows, choose where it runs:

- **WSL2**: your Linux distribution, with its tools, as your Linux user.
- **Windows**: Windows itself. Open Terminal runs its commands in cmd there, and the
  model is told to use `powershell -Command` for PowerShell.

On Linux and macOS it runs in your own account, started from your login shell, so it
has that shell's tools (on a Mac, Homebrew's too). When the model first reaches into
Documents, Desktop or Downloads on a Mac, macOS asks whether VastDeck may. **Set up** installs it with uv, and uv
too if it is missing, then starts it. **Start in** is the folder it starts in, `~` or a
folder in it, like `~/projects`. **Start it with VastDeck** starts it whenever VastDeck
opens.

It listens on this PC only (127.0.0.1, port 47218) and asks for a key that VastDeck
makes and keeps. Apply presets adds it to Open WebUI as a machine, with that key, and
only Open WebUI's admin accounts can use it. In a chat, pick it in the chat box's
machine menu. The model then works as your user there: it can read, change and delete
what you can, so a start folder sets only where it begins. Turned off, the next Apply
takes it out of Open WebUI.

**Tools for programming and reverse engineering** (folded, in the same card) installs
what the chat's model needs to build programs and take them apart, where the terminal
runs, with that system's own package manager:

| Pack | What it brings |
|---|---|
| Compilers and build tools | git, make, cmake, pkg-config, a C/C++ compiler |
| Python · Node.js · Everyday tools | python3 with pip, venv and pipx · node and npm · curl, wget, unzip, jq, ripgrep, tree |
| Java · Rust · Go | a JDK · rustc and cargo · the Go tools (not ticked at first) |
| OpenCode | the open-source coding agent for the terminal, set to use your model (see below) |
| Disassemble and debug | radare2, binutils (objdump, readelf, strings), gdb, strace, ltrace, nasm, patchelf |
| Firmware and packers · Android apps | binwalk, UPX · apktool, jadx, adb |
| Python reversing libraries | capstone, keystone, unicorn, pwntools, lief, pefile and frida-tools, in their own environment (`~/.vastdeck/re-venv`) |
| Ghidra | the reverse engineering suite with a JDK, a large download (not ticked at first) |
| Ghidra bridge (ReVa) | the ReVa extension for Ghidra, so the chat's model can work in your open Ghidra window (see Add-ons for the chat) |

The recommended packs are ticked; **Install ticked** installs them, **Check what is
installed** looks without installing. **Update ticked** brings the ticked packs that
are installed up to date, so you choose what is updated (**Tick installed** ticks them
all): their packages are upgraded by the package manager, the Python libraries with
pip, OpenCode by its own upgrade, and Ghidra and ReVa move to their newest release when
there is one (the Ghidra before stays in `~/.vastdeck/ghidra` until you delete it;
update the Ghidra bridge together with Ghidra, since ReVa is built for one Ghidra
version). In WSL2 and in Termux's distribution VastDeck uses
apt (in WSL2 as its root, so no password is asked), on a Mac Homebrew, in Windows
winget. Windows itself gets the programming packs, the Python libraries and Ghidra; the
other reverse engineering packs are offered in WSL2. **Ghidra** is downloaded from its
own GitHub releases into `~/.vastdeck/ghidra` (apt has it on few systems), with a JDK
from apt or winget and the commands `ghidra` and `analyzeHeadless`; VastDeck takes the
newest Ghidra the Java on your system can run (Ghidra 12.2 and later need Java 25,
earlier ones 21). On a Mac it comes from Homebrew. On Linux, apt needs `sudo` without a
password; when it asks for one, VastDeck shows the command to run yourself. A package
your system does not have is named, and the rest still installs. Open Terminal then
tells the chat's model which packs are there, so it uses them without looking first.

**OpenCode** ([opencode.ai](https://opencode.ai)) is a coding agent you run in a terminal
in a project folder. Once its pack is installed, **Point OpenCode at my model** writes
its config (`~/.config/opencode/opencode.json`) so it uses the Deck's model through
VastDeck's tunnel (`http://127.0.0.1:11434/v1`, with the context you chose): no account
and no API key. A config you already have keeps its own settings; only VastDeck's
provider, the model in use and these add-ons change. Tick the add-ons to use:

- **Dynamic context pruning** (ticked): drops old tool output from the conversation, so
  a long task fits the model's context.
- **Background terminals**: lets the agent start long-running programs and read them later.
- **oh-my-opencode**: a large set of extra agents and tools; it changes how OpenCode works.

Then run `opencode` in a folder (the tunnel must be open), or let the chat's model start
it with `opencode run "…"`. OpenCode works best with a context of 64K or more.

In **WSL2** the tunnel's 127.0.0.1 is not reachable, because WSL2 is another machine to
Windows. So VastDeck listens on Windows' address on the WSL network and passes
connections on to the tunnel; OpenCode's config gets that address. Windows asks once
for permission to add a firewall rule (*VastDeck-WSL*: that one port, private addresses
only), and VastDeck takes connections from WSL2's own network only. This works while
VastDeck is open; the address changes when Windows restarts, and VastDeck writes the
new one into OpenCode's config when the terminal starts. With WSL2's mirrored
networking (Windows 11) none of this is needed and nothing is added.

### Add-ons for the chat

A card on the Presets tab; **Apply** sets them in Open WebUI with an admin account.

- **Trim old tool output** (on as it comes): a filter of VastDeck's own in Open WebUI.
  Before a chat goes to the model, the output of earlier tool calls is cut to its start
  and end; the newest results stay whole. **One tool result, at most** is Open WebUI's
  own limit for a single result (Open WebUI allows 100,000 characters as it comes,
  about 25K tokens, which fills a small context at once).
- **Size them for the chat's context** (on as it comes) sets those numbers from the
  context the chat gets, which follows the GPU you chose on the Deck, so a small
  context overflows less: one tool result may take about 15% of the context, an old
  one about 1%, and fewer results stay whole when the context is small.

  | Context | Newest kept whole | Older ones cut to | One result, at most |
  |---|---|---|---|
  | 8K | 1 | 330 characters | 4,900 characters |
  | 16K | 1 | 660 | 9,800 |
  | 32K | 2 | 1,300 | 20,000 |
  | 64K | 2 | 2,600 | 39,000 |
  | 128K | 4 | 5,200 | 79,000 |
  | 256K | 8 | 10,000 | 100,000 |

  Turn it off to choose the numbers by hand. For a small context, the system prompt
  *Careful helper, small context* and an earlier compaction (the chat preset's **Compact
  at**) help as well. Open WebUI saves a result it cuts as a
  file the model can read in parts. Turned off, the filter is switched off and stays in
  Open WebUI's Functions, where you can delete it.
- **Give Ghidra to the chat (ReVa)**: the chat's model works in the Ghidra window open
  on this PC through [ReVa](https://github.com/cyberkaida/reverse-engineering-assistant),
  a Ghidra extension with an MCP server: it lists programs and functions, reads
  decompiled code, renames and comments. Install **Ghidra bridge (ReVa)** from the
  terminal's tools, then in Ghidra switch it on in two places: File > Configure in the
  project window (*ReVa Application Plugin*) and in the Code Browser (*ReVa Plugin*).
  ReVa listens on port 8080, which Open WebUI often uses too: if so, change ReVa's
  *Server Port* in Ghidra (Edit > Tool Options > ReVa Server Options) and type it in
  VastDeck. **Check Ghidra** says whether ReVa answers. Ghidra and Open WebUI must run
  on the same system (both in Windows, or both in WSL2).

**The reverse engineering prompt.** The built-in system prompt *Reverse engineer, with
your tools* (used by the chat preset *Reverse engineering*) tells the model how to work
and ends with a section for each tool pack that is installed where the terminal runs:
the commands worth knowing for radare2 and gdb, binwalk, apktool and jadx, the Python
libraries, Ghidra's headless mode, the Ghidra bridge and the rest. Packs that are not
installed are left out, so the model is never told about a tool it does not have. The
sections are filled in when presets are applied (`{tools}` in a prompt of your own does
the same); install a pack, then apply again.

Presets are in backups, and **Save presets to a file** / **Load presets from a file**
move them on their own. They never hold keys or tokens: such text is refused when typed
and left out when a file is loaded.

## Cloud sync

**Sync with the cloud** in card 2 keeps your settings the same on all your devices
through Google Drive (OneDrive, Dropbox and WebDAV/Nextcloud are coming). What syncs is
what a backup holds: your choices, options, presets, the guide and the instance you
follow. It lives in VastDeck's own hidden folder in your Drive, which VastDeck alone can
see; it cannot see your other files.

**Sync keys too** sends the keys as well (the Vast API key, the SSH key, Cloudflare and
a pasted GitHub token; a GitHub sign-in stays on its device), locked on the device with a **sync code** before they leave it. The code is
made on the first device and never goes to the cloud. To set up another device, turn on
Sync keys too there and either type the code (**Show** it on the first device), or, on a
phone, press **Scan with this phone** and point the camera at the code's QR code on the
first device: the QR code holds a link to VastDeck on the phone itself (`127.0.0.1`), so
no server is involved. **New code** locks the keys again with a new one (your other
devices then need it). Turning Sync keys too off takes the keys out of the cloud at the
next sync; your other devices put theirs back at their next change unless you turn it
off there too.

VastDeck syncs at start and after changes (**Sync by itself**), or when you press
**Sync now**. When only this device changed, its settings go to the cloud; when only
the cloud changed, its settings are taken and the page starts again (never while the
tunnel is open, and the timer only tells you: you press **Use the cloud's settings**).
When both changed, VastDeck asks which to keep.

**Google Drive needs a sign-in client of your own**, made once and free:

1. Open [Google Cloud](https://console.cloud.google.com/) and make a project, for
   example *VastDeck*.
2. **APIs & Services → Library**: find **Google Drive API** and press **Enable**.
3. **Google Auth Platform → Get started**: app name *VastDeck*, your email, audience
   **External**. Then **Audience → Publish app** (In production), so the sign-in does
   not end after 7 days. Google needs no review for what VastDeck asks. (If you keep it
   in Testing instead, add your Google account under **Test users**, and connect again
   every 7 days.)
4. **Data Access → Add or remove scopes**: tick `…/auth/drive.appdata` (see, create
   and delete its own configuration data in your Google Drive), then **Update** and
   **Save**.
5. **Clients → Create client**, type **Desktop app**, then **Create**. Copy the
   **Client ID** and **Client secret** into VastDeck and press **Connect Google
   Drive**. Your browser opens Google's page; allow access, and VastDeck is connected.

On Android the phone's own browser opens for step 5. **Disconnect** signs VastDeck out
and asks Google to cancel the sign-in; the file stays in Drive until you delete it
(Google Drive → Settings → Manage apps → VastDeck → Delete hidden app data).

## How the window is drawn

Card 2 shows what draws VastDeck's window, such as *drawn by the GPU through DirectX
(Intel(R) HD Graphics 530)*, and lets you choose the way from the next start:

| Choice | Windows | Linux |
|---|---|---|
| **Automatic** (the default) | Full: Vulkan, else DirectX, else the CPU · Lite: DirectX, else the CPU | the GPU, else the CPU |
| **Vulkan (GPU)** | when the GPU driver has Vulkan | — |
| **DirectX (GPU)** | WebView2's own way, the most tested | — |
| **CPU only, no GPU** | for a PC without a working GPU driver | the same |

When a GPU way does not come up (the window gets another one, or a software stand-in),
VastDeck notes it and takes the next way at the next start; choosing again tries it
anew. Lite, and any window the CPU draws, also skips fades and big shadows. Close
VastDeck and open it again for a new choice to apply. On macOS the window is always
drawn by the GPU through Metal, so there is nothing to choose.

If the window ever stays black or empty, so you cannot reach card 2, start VastDeck
once with `--draw=cpu` (or `--draw=directx`): in a terminal, `VastDeck.exe --draw=cpu`,
or add it to the end of a shortcut's **Target**. The choice is kept, as if made on card 2.

## macOS

`VastDeck-Full-…-macos-universal.dmg` holds the app to drag to Applications;
`VastDeck-Lite-…-macos-universal.zip` is the app on its own. Each runs on Apple
silicon and Intel Macs with macOS 11 or newer. Test builds (from pull requests and
everyday pushes) have no macOS app for now; a manually started run builds one. VastDeck is not notarized by Apple, so
the first start takes one more step: open it once, then press **Open Anyway** in
System Settings → Privacy & Security (on macOS 14 and older: Control-click the app,
choose **Open**, then **Open**). macOS comes with OpenSSH, and cloudflared is fetched
on first use, as on Windows. **Quit** (⌘Q) asks about a running instance, as closing
the window does.

## Android

On a rooted phone VastDeck is a **root module** for KernelSU, APatch or Magisk.
Flash `VastDeck-Module-…-android-arm64.zip` in the manager: on a KernelSU with hot
install it is ready at once, without a reboot; otherwise reboot once. Then open the
module's **WebUI** (on Magisk, with a WebUI app such as KsuWebUI or WebUI X). It is
the same app, and the module brings its own `ssh`, so nothing else needs installing.
A tunnel you open keeps running in the background and comes back after a restart. A
WebUI shortcut on the home screen gets VastDeck's icon.

**Terminal for the chat** works on the phone too, for an Open WebUI that runs there:
Open Terminal runs in a Linux distribution inside [Termux](https://termux.dev)
(proot-distro; Ubuntu unless you choose another), as Termux's own user, never as root.
The module does not run it itself: it asks Termux to, through Termux's RUN_COMMAND.
For that, **Set up** turns on `allow-external-apps` in Termux's settings
(`~/.termux/termux.properties`); Termux reads that setting when it starts, so close
and open Termux once if it does not react. Set up also installs proot-distro and the
distribution when they are missing. **Start it when the phone starts** brings it back
after a restart. **Tools for programming and reverse engineering** installs the same
packs there with the distribution's apt. Removing the module removes its folder in Termux (`~/.vastdeck`); the
Termux setting stays as it is.

Release builds support phones with a **GKI kernel from 5.10 to 6.18** (arm64,
Android 12 or newer). Other kernels are not supported.

## Docs

- [Overview & features](docs/overview.md)
- [Editions & specs](docs/overview.md#editions)
- [Architecture](docs/architecture.md)
- [Android app without root: plan](docs/android-app-plan.md) (not built yet)
- [Credits](CREDITS.md)

## Development

VastDeck is a [Tauri v2](https://v2.tauri.app) app: a Rust back end in `src-tauri/` and
a plain HTML, CSS and JavaScript page in `src/` (no build step for the page).

```sh
cargo install tauri-cli --locked      # once
cd src-tauri
cargo tauri dev                        # run it (Lite; add --features full for Full)
cargo test --lib                       # unit tests
cargo clippy --lib                     # lints
cargo check --no-default-features --features cli   # the Android command-line program
```

Tests that run without a Vast account, SSH or any cost:

```sh
npm i -g playwright && npx playwright install chromium     # once
NODE_PATH=$(npm root -g) node tests/ui/run.js              # the page against a fake back end
python3 tests/addons/test_trim.py                           # the Open WebUI filter (needs pydantic)
bash tests/android/module-scripts.sh                        # the module's installer scripts
python3 tests/android/cli-e2e.py                            # the phone program (see the file's header)
NODE_PATH=$(npm root -g) node tests/android/bridge-test.js  # the KernelSU bridge (same)
```

**Builds.** Pull requests and pushes to `main` build the test set (Windows x64 Lite and
Full as portable exes, and the Android module). A manual run (Actions > Build > Run
workflow) builds everything, or what its **What to build** choice says: the test set,
Windows x64 portable only, Windows only, macOS only (universal or Apple silicon) or the
Android module only. A tag (a pre-release or release) always builds everything. Changes that touch only docs and the like (`docs/`, any `*.md`, `LICENSE`,
`.gitignore`, issue templates) never start a build, not even as new commits on an open
pull request that has code. Details are in [Architecture](docs/architecture.md#builds).

## Status

Under active development, not yet released (`VERSION` says v0.1.0). Windows, Linux,
macOS and Android run; the Windows build gets the most testing. The terminal on a real
phone and a real Mac, and the Windows set-up output, still wait for a check on real
devices. Built on [Tauri v2](https://v2.tauri.app).

## License

MIT (VastDeck's own code; the Android module's kernel part in `android/kmi` is dual
MIT / GPL-2.0). Bundled and third-party tools keep their own licenses — see
[CREDITS.md](CREDITS.md).
