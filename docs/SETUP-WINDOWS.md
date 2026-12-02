# Setting up on Windows

This walks from a Windows 11 machine with nothing on it to a working desk. Allow about half an
hour, most of it spent waiting for downloads. You do not need to understand any of it to
follow it, and nothing here can break Windows.

**Please read this first.** This guide was written without a Windows machine to test it on.
The steps are right in principle and the commands are the standard ones, but a wrong button
name or an extra prompt would not surprise me. If anything does not match what you see, stop.
What to do then depends how far you have got:

- **In steps 1 to 4**, copy the whole error and send it to whoever asked you to set this up.
  The health check cannot help yet — it needs the very things those steps install.
- **From step 5 onwards**, run the health check (step 7), which prints exactly what is wrong,
  and send that output.

Either way you will not have broken anything.

A word on the one piece of jargon you cannot avoid: **WSL** stands for Windows Subsystem for
Linux. It is an official Microsoft feature that runs a real Linux system inside Windows. This
software is built for Linux, so on Windows it runs inside WSL. You will still be using your
normal Windows desktop, Slack and browser throughout; WSL is just where the work happens.

---

## 1. Install WSL and Ubuntu

1. Press the Windows key, type `PowerShell`, right-click **Windows PowerShell** and choose
   **Run as administrator**. Click **Yes** when Windows asks.
2. Type this and press Enter:

   ```powershell
   wsl --install
   ```

3. It downloads for a few minutes and then asks you to restart. Restart the computer.
4. After the restart, a black window opens by itself and says it is installing Ubuntu. If it
   does not, press the Windows key, type `Ubuntu`, and open it.
5. It asks for a username and a password. These are for the Linux system, not for Windows.
   Pick something simple, all lower case, and **write the password down** — you need it
   whenever a command starts with `sudo`, and nothing shows on screen while you type it.

When it says something like `kira@DESKTOP-ABC:~$` you have a working Linux system. That green
and black window is where every remaining command goes.

If `wsl --install` says WSL is already installed, run `wsl --install -d Ubuntu` instead, and if
that says Ubuntu is already there, just open Ubuntu from the Start menu.

## 2. Open Ubuntu in a nicer window (optional, recommended)

Press the Windows key, type `Terminal` and open **Windows Terminal**. Click the small `v` next
to the `+` at the top and choose **Ubuntu**. It is the same thing, with copy and paste that
behave normally. Right-click pastes.

## 3. Install the tools

Copy each block, paste it into the Ubuntu window and press Enter. Wait for one to finish before
starting the next. If you are asked for a password, it is the Ubuntu one from step 1.

1. Bring the system up to date and add git, which is how code is copied and tracked:

   ```bash
   sudo apt update && sudo apt install -y git curl
   ```

2. Install Node 22, which this software runs on:

   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt install -y nodejs
   ```

3. Check both landed. Each line should print a version, with no error:

   ```bash
   node --version
   git --version
   ```

   `node --version` must say `v22` or higher. If it says something older, run step 2 again and
   read the output: it will usually say what stopped it.

## 4. Install Claude Code and log in

```bash
npm install -g @anthropic-ai/claude-code
```

If that fails with a line about permission being denied, run it again as
`sudo npm install -g @anthropic-ai/claude-code`.

Then log in:

```bash
claude
```

The first run prints a web address. Copy it (select it and press Ctrl+Shift+C), paste it into
your browser, sign in to your Claude account, and paste the code it gives you back into the
Ubuntu window. When you see a prompt waiting for you to type, it worked: type `/exit` and press
Enter to leave.

Check it from the desk's point of view:

```bash
claude auth status
```

That should include `"loggedIn": true`.

## 5. Copy the code onto the machine

**Where this goes matters.** Put it in your Linux home folder — the place you land in when you
open Ubuntu — and **not** anywhere under `/mnt/c`, which is how Windows drives appear inside
Linux. Files kept over there are much slower to work with and cannot hold the Linux file
permissions that keep your tokens private, so the setup will refuse to continue.

```bash
mkdir -p ~/dev/projects
cd ~/dev/projects
git clone <the address of this repository> ticket-desk
```

Then clone each project you want the desk to work on into the same folder, for example:

```bash
cd ~/dev/projects
git clone <the address of the project repository> dawn-maps
```

If `git clone` asks for a username and password, it needs you to be signed in to GitHub. Ask
whoever sent you here for the right address — a `git@github.com:` style address uses a key, a
`https://github.com/` one asks for a login.

## 6. Run the setup

```bash
cd ~/dev/projects/ticket-desk
node bin/ticket-desk.mjs setup
```

It explains itself as it goes and asks one question at a time. Four things to know:

- **It asks what to call your Slack app.** If somebody else in your Slack workspace already
  runs a desk, give yours a name of its own — "Ticket Desk (Kira)" — or the two are impossible
  to tell apart when you invite one into a channel.
- **It prints a link that creates your Slack app.** Copy it (Ctrl+Shift+C) and paste it into
  your browser. The page opens with everything about the app already filled in; you press
  **Create**, then **Install to Workspace** and **Allow**, then make one token on the **Basic
  Information** page. Then, in Slack, open the channel this desk will watch, type `/invite` and
  pick the app you just made. Those are the only parts nobody can do for you, and the wizard
  spells each one out. **The invite matters before you carry on**: nothing can read a channel
  the desk is not a member of.
- **When it asks for a token, nothing appears as you paste it.** That is deliberate. Paste and
  press Enter. It checks the token with Slack straight away and tells you if it is the wrong
  one, showing only its last four characters so you can tell which is which.
- **To learn your own Slack id**, it asks you to post any message in the channel and press
  Enter; it then shows the id of whoever posted last and asks whether that is you. You can
  paste the id instead: in Slack, click your avatar, then **Profile**, then the three dots, then
  **Copy member ID**.

If you stop it with Ctrl+C, nothing is half-written: run it again and it skips everything
already in place, including any projects it has already been told about.

## 7. Check it, and keep this command

```bash
node bin/ticket-desk.mjs doctor
```

This is the command to run whenever anything seems wrong. It prints one line per thing that has
to be true — including whether the desk is actually running. Every failing line comes with the
exact command or click that fixes it. **If a line makes no sense to you, send the whole output
to whoever asked you to set this up** — it contains no secrets, by design.

## 8. Starting by itself

`setup` ends by arranging for the desk to start whenever you log in. Which way it does that
depends on your machine, and **the line setup printed says which one you got** — read it:

- **`systemd: …`** — a Linux service. It also runs `loginctl enable-linger`, which is what lets
  the desk keep running once you close the Ubuntu window. These are your commands:

  ```bash
  systemctl --user status ticket-desk      # is it running?
  systemctl --user restart ticket-desk     # restart it, after changing the list of projects
  journalctl --user -u ticket-desk -f      # watch what it is doing; Ctrl+C stops watching
  ```

- **`windows-startup: …`** — your WSL has no systemd, so instead there is a small file in your
  Windows Startup folder that opens the desk in the background when Windows starts. Setup also
  starts it immediately, and says so. Those `systemctl` commands will not work on your machine;
  it answers "System has not been booted with systemd". Use these instead:

  ```bash
  node bin/ticket-desk.mjs doctor          # is it running? (it says so in one line)
  node bin/ticket-desk.mjs run             # start it here, and leave this window open
  ```

  To restart it after changing the list of projects, sign out of Windows and back in, or stop
  the `run` window with Ctrl+C and start it again.

One thing to know whichever you got: **a sleeping or switched-off computer cannot do any work.**
Requests still arrive in Slack and wait for you. Nothing already filed is lost.

## You are done

Post a message in that channel and the desk will answer. What to type next is in
[USING.md](USING.md).
