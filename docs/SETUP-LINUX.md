# Setting up on Linux or macOS

Allow about twenty minutes. Every command below goes into a terminal window.

If you are on Windows, read [SETUP-WINDOWS.md](SETUP-WINDOWS.md) instead.

## 1. What you need installed

- **Node 22 or later.** Check with `node --version`.
- **git.** Check with `git --version`.
- **Claude Code**, logged in. Check with `claude auth status`, which should include
  `"loggedIn": true`.

If any of those is missing:

```bash
# Debian, Ubuntu and relatives
sudo apt update && sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs

# Fedora and relatives
sudo dnf install -y git nodejs

# macOS, with Homebrew
brew install git node@22

# then, on any of them
npm install -g @anthropic-ai/claude-code
claude          # log in when it asks, then type /exit
```

## 2. Copy the code onto the machine

```bash
mkdir -p ~/dev/projects && cd ~/dev/projects
git clone <the address of this repository> ticket-desk
git clone <the address of the project repository> dawn-maps
```

Each project the desk works on needs to be on this computer already. Keep them anywhere you
like, as long as you give the full path when asked.

## 3. Run the setup

```bash
cd ~/dev/projects/ticket-desk
node bin/ticket-desk.mjs setup
```

It asks one question at a time and explains each step first. In order, it:

1. asks what to call your Slack app, then prints a link that opens Slack's "create an app from
   a manifest" page with everything filled in, and tells you the four Slack steps to make;
2. asks for the two Slack tokens and your Linear key, checking each one with Slack and Linear
   as you paste it. Nothing appears on screen as you type a token; when it confirms one it
   shows only its last four characters;
3. offers you the channels the desk can see, and works out your own Slack member id — either
   from a message you post in that channel, or from the id you paste;
4. asks about your first project: its folder, how you want it to work, its Slack channel and
   which Linear project its tickets come from. If `projects.json` already describes projects,
   it lists them and leaves them alone;
5. writes `~/.config/ticket-desk/env`, readable only by you, and
   `~/.config/ticket-desk/projects.json`, which holds no secrets;
6. arranges for the desk to start when you log in, and finishes with the health check.

Stopping it with Ctrl+C leaves nothing half-written. Run it again and it skips whatever is
already in place and working.

### The four Slack steps

They are the only part nobody can automate:

1. **Create** the app on the page the link opens.
2. **Install App** in the left menu, then **Install to Workspace**, then **Allow**. Afterwards,
   copy the **Bot User OAuth Token** from **OAuth & Permissions** (it starts `xoxb-`).
3. **Basic Information**, scroll to **App-Level Tokens**, **Generate Token and Scopes**, give it
   any name, add the scope `connections:write`, and generate. Copy that token (it starts
   `xapp-`).
4. In Slack, open the channel this desk will watch, type `/invite`, and pick the app you just
   made. Do this **before** carrying on: nothing can read a channel the desk is not in, and the
   wizard is about to read that channel to learn your member id.

If two people in one Slack workspace each run a desk, give the apps different names — in
`/invite` there is nothing else to tell them apart by.

### Two ways a project can work

You are asked to choose one per project:

- **A separate copy per ticket** (`worktree`). Each ticket gets its own checkout on its own
  branch, so several can be worked on at once and your own files are never touched. Needs a
  folder to keep those copies in.
- **In the folder itself** (`in-place`). Work happens in the project folder as it is checked
  out now, one ticket at a time. Choose this when the project cannot easily be copied — a large
  game project with an editor open, for instance.

### Which permission profile

A profile is the list of commands a session is allowed to run. `generic` is the careful one:
read the code, change files, commit. The others add what a particular kind of project needs.
Choose `generic` unless somebody has told you otherwise; it can be changed later.

No profile can grant the things no session may ever do — pushing, deploying, cloud tools,
fetching from the network, `ssh`, `sudo`. Those are refused for every project always.

## 4. Check it

```bash
node bin/ticket-desk.mjs doctor
```

One line per thing that has to be true — including whether the desk is actually running — and
for anything that is not, the command or click that fixes it. Run this first whenever something
seems wrong. Its output contains no secrets, so it is safe to paste to somebody who can help.

## Running it

`setup` installs a service that starts the desk when you log in, and on Linux it also runs
`loginctl enable-linger`, which is what keeps the desk running once you close your last
terminal window.

```bash
systemctl --user status ticket-desk       # is it running?
systemctl --user restart ticket-desk      # after editing the list of projects
journalctl --user -u ticket-desk -f       # watch it; Ctrl+C stops watching
```

On macOS the same thing is a launch agent:

```bash
launchctl list | grep ticket-desk
launchctl kickstart -k gui/$(id -u)/com.ticket-desk.daemon
```

To watch it in a window instead, for an afternoon or while trying something out:

```bash
node bin/ticket-desk.mjs run
```

## Adding another project later

```bash
node bin/ticket-desk.mjs project add
systemctl --user restart ticket-desk
```

The desk reads its list of projects when it starts, so a new project needs that restart. The
one exception is attaching a project to a channel, which you can do from Slack at any time: see
[USING.md](USING.md).

## Day to day

What to type, in threads and in channels, is in [USING.md](USING.md).
