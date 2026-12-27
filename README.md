# OpenCode Tmux SSH

Let the **OpenCode V2** agent work on your servers in a shell you can watch and type into. Each command runs over SSH inside a persistent tmux session, and a live view opens in your terminal before the first one starts.

![Live view of a deploy script, with a status bar that shows the server, the session, and "running: bash"](docs/images/live-view-running.png)

The status bar tells you where you are and whether the agent is busy. When the command finishes, it changes to `idle`:

![The same live view after the script finished, with an "idle" status](docs/images/live-view-idle.png)

The screenshots use a demo server and sample output.

## Quick start

You need OpenCode `>=2.5.0 <3`, [pnpm](https://pnpm.io), and SSH access with a key. The server needs bash 4.4 or later and tmux.

1. Clone the plugin and install its dependencies:

   ```sh
   git clone https://github.com/KodraDev/opencode-tmux-ssh.git
   cd opencode-tmux-ssh
   pnpm install
   ```

2. Add its absolute path to `plugins` in `~/.config/opencode/opencode.json`. Keep your other entries:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/path/to/opencode-tmux-ssh"]
   }
   ```

3. In OpenCode, run `/ssh` and choose a server. Then ask the agent for something, such as *"check the disk usage on the server"*.

The plugin asks for permission before it runs a command.

## Choose a server

`/ssh` lists the hosts in your `~/.ssh/config`. Press **Enter** to select one or **Ctrl+T** to test it. The plugin remembers your choice across restarts.

![Connection picker with three example hosts from the SSH config](docs/images/connection-picker.png)

`/ssh-test` checks the selected server: login user, whether sudo needs a password, and access to tmux and Docker.

Wildcard hosts and git remotes such as `github.com` are left out. To add servers that aren't in your SSH config, see [Configuration](#configuration).

## Live view

- **One view per session.** Several OpenCode windows, or two SSH aliases for the same account, share it.
- **Its own window.** In Windows Terminal, views open as tabs of a window named `opencode-ssh`, titled `<host> · <session>`.
- **You can type in it.** It is the same shell the agent uses, so wait until the status is `idle`. This is also where you enter a password when a command asks for one.
- **Closing it is safe.** Close the tab or press **Ctrl+B**, then **D**. The session keeps running, and the view stays closed until you ask the agent to reopen it.

To open it yourself from any terminal:

```sh
ssh -t deploy@web-1.example.com tmux -u -L opencode attach -t oc-main
```

The live view has been tested on Windows. On macOS it uses Terminal.app and on Linux `x-terminal-emulator`; neither has been tested yet.

## Tools

| Tool | What the agent does with it | Asks permission |
| --- | --- | --- |
| `tmux_ssh_run` | Runs a command and gets its output and exit code | Yes |
| `tmux_ssh_wait` | Keeps waiting for a long command | No |
| `tmux_ssh_screen` | Reads what is on screen, including what you typed | No |
| `tmux_ssh_keys` | Answers a prompt or sends keys such as `C-c` | Yes |
| `tmux_ssh_open` | Opens a session or its live view without running anything | No |
| `tmux_ssh_close` | Ends the session and anything running in it | Yes |
| `tmux_ssh_hosts` | Lists the servers and, optionally, tests them | No |

The working directory and environment variables persist between commands. The agent can use more than one session to work in parallel.

## Configuration

To set options, replace the path in `plugins` with an object:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/path/to/opencode-tmux-ssh",
      "options": {
        "defaultHost": "web-1",
        "hosts": {
          "web-1": "deploy@web-1.example.com",
          "staging": {
            "host": "staging.example.com",
            "user": "deploy",
            "port": 2222,
            "identityFile": "~/.ssh/staging"
          }
        }
      }
    }
  ]
}
```

| Option | Default | Description |
| --- | --- | --- |
| `sshConfig` | `true` | Offer the hosts in `~/.ssh/config`. Use `false` to skip them, or a path to read another file. |
| `hosts` | — | Extra servers: a list of SSH aliases, or names mapped to a destination or an object like the one above. |
| `profilesFile` | — | Path to a JSON file with `{ "profiles": { "<name>": { "host", "username", "port", "privateKeyPath" } } }`. Passwords in it are ignored. |
| `defaultHost` | — | Server to use when none was chosen with `/ssh`. |
| `viewer` | `true` | Open the live view automatically. |
| `outputLimit` | `30000` | Maximum characters of output returned to the agent (at least 1000). |
| `ssh` | auto | Path to the `ssh` binary. |

If a name appears in more than one place, `hosts` wins over `profilesFile`, and `profilesFile` wins over the SSH config. If you set `sshConfig` to `false` and define no servers, the agent can use any SSH alias.

### Allow commands without asking

Permissions use the action `tmux_ssh` and the resource `<host>: <command>`. This rule allows `docker ps` on one server:

```jsonc
"permissions": [
  { "action": "tmux_ssh", "resource": "web-1: docker ps*", "effect": "allow" }
]
```

### Customize the remote shell

The session doesn't load your `~/.bashrc`, because some prompt and line-editing tools break command tracking. Put aliases and variables in `~/.opencode-tmux.bashrc` on the server instead. Don't replace `PROMPT_COMMAND` or `PS0` there.

## How it works

```
agent ── ssh ──> tmux (socket "opencode", session "oc-main") ──> bash
you   ── ssh ──> tmux attach ──────────┘
```

- Nothing is installed on the server. Each call sends [`src/remote.sh`](src/remote.sh) over SSH and runs it once.
- The shell marks where each command starts and ends, which is how the plugin separates output and reads the exit code.
- While a command runs, new ones are rejected instead of being typed over it. A lock on the server covers several OpenCode windows; it needs `flock`, which most Linux distributions include.
- Cancelling a command in OpenCode sends **Ctrl+C** to it.

Session output is stored on the server in `~/.cache/opencode-tmux/`, in a folder only your user can read. Closing the session with `tmux_ssh_close` deletes it, including the command history.

## Troubleshooting

**The server can't be reached.** Run `/ssh-test`. The plugin can't answer password or passphrase prompts, so load passphrase-protected keys in `ssh-agent`. Connect once with `ssh <host>` to accept a new host key.

**The shell stays busy.** A program is still running or waiting for input. Look at the live view, or ask the agent to read the screen.

**The status bar doesn't show `running` or `idle`.** The session was created by an older version. Ask the agent to close it and open it again. This ends anything running in it.

## Development

OpenCode loads the TypeScript source directly, so there is no build step. Check types with:

```sh
pnpm run typecheck
```

## License

[MIT](LICENSE).
