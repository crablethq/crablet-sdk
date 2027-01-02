# Crablet CLI

Run commands in your own sandbox in the cloud, from your terminal or from a coding agent's. [Crablet](https://crablet.dev) keeps its files while you need them.

With [Homebrew](https://brew.sh), on macOS and Linux:

```bash
brew install crablethq/tap/crablet
```

Without it, this puts one file in `~/.local/bin`. It works on macOS and Linux:

```bash
curl -fsSL https://crablet.dev/install.sh | sh
```

Or with npm, if you have Node.js 22.12 or newer:

```bash
npm install -g crablet
```

Then sign in:

```bash
crablet login
```

`crablet update` gets the latest version, whichever way you installed it.

`crablet login` opens your browser. Check that the page shows the same code as your terminal, pick a workspace and approve. That makes a new API key, which is saved in a file that only you can read. `crablet logout` deletes it.

Over SSH, `login` prints an address to open on any computer. To sign in with a key you already have, use `crablet login --api-key`, which asks for it. In CI, set `CRABLET_API_KEY` instead.

Copying folders needs `tar`, which macOS and most Linux systems have.

## Run something once

```bash
crablet run -- python3 -c "print(6 * 7)"
crablet run --upload . --gitignore "npm ci && npm test"
crablet run -i -- python3 - < script.py
```

`run` makes a sandbox, shows the output live, deletes the sandbox and ends with the command's exit code. `--upload` copies a folder to `/workspace` first. It has 10 minutes, or what you say with `--timeout`, up to 24 hours. With `--idle-timeout 10m`, it has as long as the command runs, up to 24 hours on Free.

One argument is a line of shell. Several are a program and its arguments, passed on exactly as they are. Everything behind the first word of the command belongs to the command, so put Crablet's options before it.

## Keep a sandbox around

```bash
crablet create --name web --size medium

crablet cp . web:/workspace --gitignore
crablet exec web "npm ci && npm test"
crablet cp web:coverage ./coverage
crablet shell web

crablet delete web
```

You are root in it. With `--user ubuntu`, you are the user `ubuntu`, who has `sudo` instead, which some agents need.

A sandbox goes by its name, its ID or how the ID starts, such as `sbx_7f3a`. If two live sandboxes fit, the command stops and lists their IDs. In a script, use the whole ID, which `create` prints: names don't have to be unique, and a sandbox that stopped only goes by its whole ID.

To start several that are alike, say how many, up to 100. They start at the same time and all have the name you give, so go on with the IDs, one on each line. If one of them can't start, for example because of [your plan's limit](https://docs.crablet.dev/guides/sandboxes#how-many-at-once), none stays.

```bash
for id in $(crablet create --count 3); do
  crablet exec --detach $id ./try.sh
done
```

After 10 minutes without use, the sandbox pauses: it is kept for 30 days, and nothing runs. The next `exec`, `cp` or `shell` resumes it, and its programs go on where they were. Running commands and an open shell count as use, but a server that nobody visits doesn't. Change the 10 minutes with `--idle-timeout`, which can also be `never`, or have it deleted at a set time with `--timeout`.

`create --env KEY=value` sets a variable for everything that runs in it, and `create --label team=web` gives it a [label](https://docs.crablet.dev/guides/sandboxes#labels) that `crablet list --label team=web` finds it by.

`shell` opens an interactive shell. It keeps running when you leave with Ctrl-], and `exit` ends it.

`cp` works like `cp -r`: a source goes into a folder that exists, and `folder/.` means what is in the folder. `-` is stdin or stdout. A file on your computer with a colon in its name needs a slash before it, such as `./a:b`.

## Connect over SSH

```bash
crablet ssh web
crablet ssh web -L 3000:localhost:3000
```

This runs the `ssh` of your computer, so what you write behind the sandbox is for `ssh`. To connect an editor or another app, do this once:

```bash
crablet ssh-setup
```

Then every sandbox is an SSH host, by its name or ID with `.crablet` behind it: `ssh web.crablet`, `scp notes.md web.crablet:`, or `web.crablet` as the host in VS Code, Cursor, Zed and T3 Code. In a name, anything but letters and digits becomes a hyphen. Connecting resumes the sandbox, and it doesn't pause while you are connected. For an app that stays connected all day, use `web.app.crablet`: then it [pauses when nobody uses it](https://docs.crablet.dev/guides/ssh#apps-that-stay-connected).

## Give each task its own sandbox

```bash
crablet task fix-login --snapshot project
crablet task fix-login --fork project
crablet task fix-login --repo you/project
crablet task review --snapshot project --branch someone/their-branch
```

`task` starts a sandbox, gets your repository and switches to a branch with the task's name: the one the repository has, or a new one from its default branch. Then it prints the host to connect your editor or agent app to, `fix-login.crablet`. If something goes wrong, it deletes the sandbox again.

With `--snapshot`, the repository, its dependencies and your agent are there already. With `--fork`, it starts from a copy of a sandbox, and the servers that run in that one run in the copy too. With `--repo`, it clones into a new sandbox, which has the user `ubuntu`, who has `sudo`. [Run coding agents side by side](https://docs.crablet.dev/guides/coding-agents) shows how to prepare one.

## Start sandboxes from Orca

```bash
cd ~/code/project
crablet orca setup     # once for each repository
```

With this and the [Crablet plugin](https://github.com/crablethq/orca-plugin), [Orca](https://orca.dev) can run each workspace in a sandbox of its own, and pauses, resumes and deletes it with the workspace. The first time in a repository, `setup` gets a sandbox ready with you: it has the repository, a token to push with, and your agent, signed in. New workspaces are copies of it, so they are ready in seconds. To start them from another sandbox or from a snapshot, add `--fork` or `--snapshot`. [Run coding agents side by side](https://docs.crablet.dev/guides/coding-agents#use-it-from-orca) has the steps in Orca.

## Open a task in T3 Code

```bash
cd ~/code/project
crablet t3 fix-login          # start it, and open it in T3 Code
crablet t3 fix-login          # later: wake it, and open it again
crablet t3 fix-login --link   # a link for one more device
```

`t3` starts a sandbox for the task like `task` does, then starts [T3 Code](https://t3.codes)'s server in it and pairs the app on your computer with it, without SSH. Your project is then in the app's sidebar, under the task's name. If you don't have the app, or with `--web`, it opens in your browser.

The first time in a repository, it gets a sandbox ready with you, the same one that `crablet orca setup` makes: it has the repository, a token to push with, and your agent, signed in. Each task starts as a copy of it. To start from something else, add `--snapshot`, `--fork` or `--repo`, as with `task`.

The app connects to a [preview URL](https://docs.crablet.dev/guides/previews) that anyone can reach, but only devices that you paired get in. The link that `--link` prints works once, within 5 minutes. Treat it like a password. The sandbox pauses when no agent works and nobody uses it, also while T3 Code is open. After you delete a sandbox, remove it in T3 Code too, under **Settings → Environments**.

## Look around in the files

```bash
crablet file list web              # /workspace, or web:/etc for another folder
crablet file cat web:app.py
crablet file mkdir web:docs
crablet file move web:draft.md docs/guide.md
crablet file delete -r web:node_modules
```

`ls`, `mv` and `rm` work here too. They are behind `file` because `crablet ls` and `crablet rm` are about whole sandboxes.

## See what it is doing

```bash
crablet top web         # CPU, memory, disk, open ports and processes
crablet kill web 1234   # stop a process by its PID
```

`top` doesn't count as use, so the sandbox still pauses when idle.

## Start a server and open it

```bash
crablet exec web --detach -- npx vite --host --port 3000   # prints the command's ID
crablet preview open web 3000                              # prints the URL
crablet logs -f web exec_1b2c3d4e5f60718293a4b5c6
crablet kill web exec_1b2c3d4e5f60718293a4b5c6
```

Members of your workspace can open the URL, signed in. With `--access link`, anyone who has it can.

## Save the files for later

```bash
snapshot=$(crablet snapshot create web --name "dependencies installed")
crablet run --snapshot $snapshot npm test   # as often as you like
crablet run --snapshot "dependencies installed" npm test   # its newest with this name
```

Or start with the files of a [Docker image](https://docs.crablet.dev/guides/snapshots#start-from-a-docker-image):

```bash
crablet snapshot create --from-image python:3.13-slim --name python
crablet run --snapshot python python --version
```

## Pause it, or copy it while it runs

```bash
crablet pause web                  # stop now, go on with the next command
crablet fork web --name try        # a copy, with what runs in it
crablet fork web --count 3         # up to 100, all from the same moment
```

Both keep the memory too, so a server in the sandbox still runs afterwards, in every copy. `fork` prints the IDs of the copies.

## Use a token without handing it over

```bash
crablet run --secret github.com=GITHUB_TOKEN git clone https://github.com/you/private-repo
crablet create --secret api.example.com:X-Api-Key=EXAMPLE_KEY --allow-host "*.npmjs.org"
```

`--secret` takes a host and the name of a variable that is set on your computer. Crablet adds the value to the requests on their way out, so nothing in the sandbox can read it. The sandbox has a variable with the same name, for tools that ask for a token, but it holds a placeholder. With `--allow-host`, the sandbox reaches only the hosts you name.

## In scripts and for agents

- **stdout has only the result**, such as an ID, a URL or the command's output. Everything else goes to stderr.
- **`--json`** prints what the API answered. For `run` and `exec`, it is one object at the end, with `exitCode`, `stdout` and `stderr`.
- **Exit codes.** `run`, `exec` and `logs -f` end with the command's own, or with 125 when Crablet itself failed. Other commands end with 1 when they fail. A wrong command line ends with 2, or with 125 for those three.
- **Stopping.** Ctrl-C or SIGINT goes to the command, so it can clean up. A second one forces it. SIGTERM deletes `run`'s sandbox at once.
- **Nothing asks a question** except `crablet login`, which waits up to 10 minutes for you to approve it. `crablet login --api-key` reads the key from stdin when that isn't a terminal.

`crablet help` lists the commands, and `crablet help <command>` shows how to use one, with every option.

| Variable          | What                                                    |
| ----------------- | ------------------------------------------------------- |
| `CRABLET_API_KEY` | A workspace API key. Wins over the one `login` saved    |
| `CRABLET_API_URL` | Another API to talk to. A saved key is never sent to it |
