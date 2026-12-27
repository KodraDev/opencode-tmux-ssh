# opencode-tmux-ssh

OpenCode 2 plugin that runs the agent's remote commands inside a persistent tmux
shell on the server. You can watch that shell live and type into it.

```
agent ──ssh──> tmux -L opencode, session oc-main ──> bash
you   ──ssh -t … tmux -L opencode attach -t oc-main──┘
```

## Tools

| Tool | Purpose |
| --- | --- |
| `tmux_ssh_hosts` | List the connections and the selected one; `test: true` checks login user, sudo, tmux and docker. |
| `tmux_ssh_open` | Create or reuse the session and open a local viewer window (first time only). |
| `tmux_ssh_run` | Type a command, wait for it, and return its output and exit code. Asks for permission. |
| `tmux_ssh_wait` | Keep waiting for the last command when `tmux_ssh_run` timed out. |
| `tmux_ssh_screen` | Read what is visible in the pane, including what you typed. |
| `tmux_ssh_keys` | Answer prompts or send keys (`C-c`, `Enter`, `q`, ...). Asks for permission. |
| `tmux_ssh_close` | Kill the session. Asks for permission. |

The `host` argument is optional: tools use the connection selected in the TUI.

## Choose the connection (TUI)

- `/ssh` or command palette → **SSH: choose connection**: lists the connections grouped by
  source (`~/.ssh/config`, profiles file, opencode.json). Enter selects it; `Ctrl+T` tests
  the highlighted one. The choice is stored by the plugin and survives restarts.
- `/ssh-test` or **SSH: test selected connection**: shows the login user, whether sudo
  needs a password, and tmux/docker access.

Precedence when names collide: `~/.ssh/config` < `profilesFile` < `hosts`. The host list is
re-read on every call, so edits to those files apply without reloading.

## How it works

- Each call is one SSH round trip. `src/remote.sh` is piped to `bash -s` on the host.
- The shell prints OSC 133 marks: `C` before a command runs (`PS0`) and `D;<exit>`
  when the prompt returns (`PROMPT_COMMAND`). Terminals do not display them.
- `tmux pipe-pane` copies the raw pane output to
  `~/.cache/opencode-tmux/oc-<session>/out.log` (reset when it grows past 64 MB).
  The command output is the text between the two marks.
- Commands are pasted with bracketed paste, so a multi-line script runs as one block.
- If a program is still running in the foreground, `tmux_ssh_run` sends nothing and
  reports the session as busy.
- The shell skips `~/.bashrc` and sets `BLESH_DISABLE=1`, because line editors
  such as ble.sh replace `PS0`, `PROMPT_COMMAND` and paste handling. Put your own
  settings in `~/.opencode-tmux.bashrc` on the server.

## Configure

```jsonc
// ~/.config/opencode/opencode.json
"plugins": [
  {
    "package": "/path/to/opencode-tmux-ssh",
    "options": {
      // Offer every concrete Host alias of ~/.ssh/config (ssh applies its User, Port,
      // IdentityFile). true by default; false to skip, or a path to another config file.
      "sshConfig": true,
      // Connection used when a tool call names no host and none was picked with /ssh.
      "defaultHost": "web-1",
      // Extra names -> SSH destinations (alias or user@host), or objects with
      // { host, user, port, identityFile }. With sshConfig false and no hosts or
      // profilesFile, any alias is allowed.
      "hosts": {
        "web-1": "deploy@web-1.example.com",
        "staging": { "host": "10.0.0.5", "user": "deploy", "port": 2222, "identityFile": "~/.ssh/staging" }
      },
      // Optional: reuse an ssh-mcp-server profiles file
      // ({ "profiles": { name: { host, username, port, privateKeyPath } } }).
      // Inline hosts win over profiles with the same name. Passwords in it are ignored.
      "profilesFile": "~/.config/opencode/ssh-profiles.json",
      // Open a Windows Terminal tab attached to the session on first use. Default: true.
      "viewer": true,
      // Max characters of output returned to the model. Default: 30000.
      "outputLimit": 30000
    }
  }
]
```

Permissions use the action `tmux_ssh` with the resource `<host>: <command>`. They
ask by default. Example of a rule that allows read-only checks on one host:

```jsonc
"permissions": [{ "action": "tmux_ssh", "resource": "web-1: docker ps*", "effect": "allow" }]
```

## Watch

```powershell
ssh -t deploy@web-1.example.com tmux -L opencode attach -t oc-main
```

Detach with `Ctrl-b d`. Anything you type goes to the same shell the agent uses.
Do not type while the agent is waiting on a command.

## Requirements

- Server: bash 4.4 or later, tmux, and coreutils `base64`.
- Client: OpenSSH with key or agent authentication (`BatchMode=yes`; password
  prompts are not supported). An `identityFile` is passed as `-i <key> -o IdentitiesOnly=yes`;
  passphrase-protected keys need ssh-agent.
