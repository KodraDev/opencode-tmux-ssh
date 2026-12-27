import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { basename, join, resolve } from "node:path"
import { Plugin } from "@opencode/plugin"
import { clip, commandOutput, plainText } from "./output.ts"
import { TmuxSsh, type HostsOutput, type TestOutput } from "./rpc.ts"
import { readSshConfig } from "./ssh-config.ts"
import { attachCommand, openViewer, probeTarget, RemoteError, runRemote, sshBinary, type RemoteResult, type SshTarget } from "./ssh.ts"

const HOST = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/
const USER = /^[A-Za-z_][A-Za-z0-9._-]{0,31}$/
const SESSION = /^[A-Za-z0-9_-]{1,32}$/
const KEY = /^[A-Za-z0-9-]{1,16}$/
const MAX_REMOTE_BYTES = 512 * 1024
const DEFAULT_TIMEOUT = 60
const MAX_TIMEOUT = 3600
/** Extra time for SSH, the host's lock and a viewer that is attaching. */
const RUN_GRACE = 90
const GIT_HOST = /^(ssh\.)?(github\.com|gitlab\.com|bitbucket\.org|dev\.azure\.com|codeberg\.org)$/i

/**
 * Identifies this OpenCode process to the host, which opens one viewer per session and process.
 * OpenCode loads the plugin once per location, so state kept in setup() would not be shared.
 */
const VIEWER_TOKEN = createHash("sha256").update(`${hostname()}:${process.pid}`).digest("hex").slice(0, 16)

interface Settings {
  ssh: string
  viewer: boolean
  outputLimit: number
  /** Connection used when a tool call names no host and none was picked in /ssh. */
  defaultHost: string | undefined
  /**
   * Allowed names mapped to SSH targets; undefined allows any host alias. Re-read on every
   * call, so edits to ~/.ssh/config or the profiles file apply without reloading the plugin.
   */
  hosts: () => ReadonlyMap<string, SshTarget> | undefined
}

/** A plain destination: ssh resolves user, port and key from ~/.ssh/config. */
function aliasTarget(destination: string, source: SshTarget["source"] = "alias", summary = destination): SshTarget {
  return { destination, options: [], id: destination, source, summary }
}

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(1)) : path
}

/**
 * A host given as an object: { host, user|username, port, identityFile|privateKeyPath }.
 * Same shape as the ssh-mcp-server profiles, so that file can be reused as is.
 */
function objectTarget(name: string, value: Record<string, unknown>, source: SshTarget["source"]): SshTarget {
  const host = value.host
  if (typeof host !== "string" || !HOST.test(host)) throw new Error(`Host ${name}: host must be a hostname or SSH alias`)
  const user = value.user ?? value.username
  if (user !== undefined && (typeof user !== "string" || !USER.test(user))) throw new Error(`Host ${name}: invalid user`)
  const port = value.port
  if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`Host ${name}: port must be an integer from 1 to 65535`)
  }
  const key = value.identityFile ?? value.privateKeyPath
  if (key !== undefined && (typeof key !== "string" || !key.trim())) throw new Error(`Host ${name}: identityFile must be a path`)
  const options: string[] = []
  if (user) options.push("-l", user)
  if (port) options.push("-p", String(port))
  if (key) {
    const path = resolve(expandHome(key))
    if (!existsSync(path)) throw new Error(`Host ${name}: key file ${path} does not exist`)
    options.push("-i", path, "-o", "IdentitiesOnly=yes")
  }
  const id = `${user ? `${user}@` : ""}${host}:${port ?? 22}`
  return { destination: host, options, id, source, summary: key ? `${id} (key ${basename(key)})` : id }
}

function readTarget(name: string, value: unknown, source: SshTarget["source"]): SshTarget {
  if (!HOST.test(name)) throw new Error(`Invalid host name ${name}`)
  if (typeof value === "string") {
    if (!HOST.test(value)) throw new Error(`Invalid host entry ${name}: use an SSH alias or user@host destination`)
    return aliasTarget(value, source)
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return objectTarget(name, value as Record<string, unknown>, source)
  }
  throw new Error(`Invalid host entry ${name}: use a destination string or { host, user, port, identityFile }`)
}

/** Reads { profiles: { name: { host, username, port, privateKeyPath } } } (ssh-mcp-server format). */
function readProfilesFile(value: string): Map<string, SshTarget> {
  const path = resolve(expandHome(value))
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`Cannot read profilesFile ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const profiles = (parsed as { profiles?: unknown } | null)?.profiles
  if (typeof profiles !== "object" || profiles === null || Array.isArray(profiles)) {
    throw new Error(`profilesFile ${path} must contain a "profiles" object`)
  }
  return new Map(Object.entries(profiles).map(([name, profile]) => [name, readTarget(name, profile, "profiles")]))
}

/**
 * Every concrete Host alias of the local OpenSSH config; ssh applies its User, Port and IdentityFile.
 * Git remotes are left out: they give no shell. An inline host can still add one.
 */
function readSshConfigHosts(path: string | undefined): Map<string, SshTarget> {
  const hosts = new Map<string, SshTarget>()
  for (const entry of readSshConfig(path)) {
    if (!HOST.test(entry.alias)) continue
    if (entry.user === "git" || GIT_HOST.test(entry.hostname ?? entry.alias)) continue
    const summary = `${entry.user ?? "(default user)"}@${entry.hostname ?? entry.alias}:${entry.port ?? 22}`
    hosts.set(entry.alias, aliasTarget(entry.alias, "ssh-config", summary))
  }
  return hosts
}

/** Precedence, lowest first: ~/.ssh/config aliases, profilesFile, inline hosts. */
function hostLoader(options: Record<string, unknown>): () => Map<string, SshTarget> | undefined {
  const { hosts: inline, profilesFile, sshConfig } = options
  if (sshConfig !== undefined && typeof sshConfig !== "boolean" && typeof sshConfig !== "string") {
    throw new Error("sshConfig must be true, false, or a path to an ssh config file")
  }
  if (profilesFile !== undefined && (typeof profilesFile !== "string" || !profilesFile.trim())) {
    throw new Error("profilesFile must be a path")
  }
  if (inline !== undefined && !Array.isArray(inline) && (typeof inline !== "object" || inline === null)) {
    throw new Error("hosts must be a list of aliases or a { name: destination | { host, user, port, identityFile } } map")
  }
  const useSshConfig = sshConfig !== false
  if (!useSshConfig && inline === undefined && profilesFile === undefined) return () => undefined
  return () => {
    const hosts = useSshConfig ? readSshConfigHosts(typeof sshConfig === "string" ? sshConfig : undefined) : new Map<string, SshTarget>()
    if (profilesFile !== undefined) for (const [name, target] of readProfilesFile(profilesFile as string)) hosts.set(name, target)
    if (Array.isArray(inline)) {
      for (const host of inline) {
        if (typeof host !== "string") throw new Error("hosts list entries must be SSH aliases")
        hosts.set(host, readTarget(host, host, "inline"))
      }
    } else if (inline !== undefined) {
      for (const [name, entry] of Object.entries(inline as Record<string, unknown>)) hosts.set(name, readTarget(name, entry, "inline"))
    }
    return hosts
  }
}

function readSettings(options: Record<string, unknown>): Settings {
  const hosts = hostLoader(options)
  hosts() // Fail at startup on a broken entry rather than on the first tool call.
  if (options.ssh !== undefined && typeof options.ssh !== "string") throw new Error("ssh must be a path to the ssh binary")
  if (options.viewer !== undefined && typeof options.viewer !== "boolean") throw new Error("viewer must be a boolean")
  if (options.defaultHost !== undefined && (typeof options.defaultHost !== "string" || !HOST.test(options.defaultHost))) {
    throw new Error("defaultHost must be a host name")
  }
  const outputLimit = options.outputLimit ?? 30_000
  if (typeof outputLimit !== "number" || !Number.isInteger(outputLimit) || outputLimit < 1000) {
    throw new Error("outputLimit must be an integer of at least 1000")
  }
  return {
    ssh: sshBinary(options.ssh as string | undefined),
    hosts,
    viewer: options.viewer !== false,
    outputLimit,
    defaultHost: options.defaultHost as string | undefined,
  }
}

function input(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Input must be an object")
  return value as Record<string, unknown>
}

function text(values: Record<string, unknown>, key: string): string | undefined {
  const value = values[key]
  if (value === undefined) return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function integer(values: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = values[key] ?? fallback
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer from ${min} to ${max}`)
  }
  return value
}

function encode(value: string): string {
  return Buffer.from(value, "utf8").toString("base64")
}

function decode(value: string | undefined): string {
  return value ? Buffer.from(value, "base64").toString("utf8") : ""
}

const SELECTED_KEY = "selectedHost"

const target = {
  host: {
    type: "string",
    minLength: 1,
    description: "Connection name (see tmux_ssh_hosts). Omit to use the connection the user selected with /ssh.",
  },
  session: { type: "string", pattern: SESSION.source, description: "Session name on that host. Default: main." },
} as const

export default Plugin.define({
  id: "kodradev.tmux-ssh",
  async setup(ctx) {
    const settings = readSettings(ctx.options as Record<string, unknown>)
    const queues = new Map<string, Promise<unknown>>()

    // One remote call at a time per session: the pane is a single shared shell.
    const serialize = <T>(key: string, work: () => Promise<T>): Promise<T> => {
      const previous = queues.get(key) ?? Promise.resolve()
      const next = previous.catch(() => {}).then(work)
      queues.set(key, next)
      void next.finally(() => { if (queues.get(key) === next) queues.delete(key) }).catch(() => {})
      return next
    }

    // The connection picked in the TUI (/ssh), persisted in plugin storage.
    let selected: string | undefined
    try {
      const stored = await ctx.storage.get(SELECTED_KEY)
      if (typeof stored === "string" && HOST.test(stored)) selected = stored
    } catch {}

    const lookup = (host: string): SshTarget | undefined => {
      const hosts = settings.hosts()
      return hosts ? hosts.get(host) : aliasTarget(host)
    }

    const allowedNames = () => [...(settings.hosts()?.keys() ?? [])]

    const defaultHost = (): string | undefined => {
      for (const candidate of [selected, settings.defaultHost]) if (candidate && lookup(candidate)) return candidate
      const names = allowedNames()
      return names.length === 1 ? names[0] : undefined
    }

    const resolveTarget = (values: Record<string, unknown>) => {
      const host = text(values, "host") ?? defaultHost()
      if (!host) {
        throw new Error(`No connection selected. Pass host or ask the user to pick one with /ssh. Available: ${allowedNames().join(", ")}`)
      }
      if (!HOST.test(host)) throw new Error("host must be a configured host name or SSH alias")
      const destination = lookup(host)
      if (!destination) throw new Error(`Host ${host} is not allowed. Allowed hosts: ${allowedNames().join(", ")}`)
      const name = text(values, "session") ?? "main"
      if (!SESSION.test(name)) throw new Error("session may contain letters, digits, _ and -, up to 32 characters")
      return { host, destination, name, tmux: `oc-${name}`, key: `${destination.id}/${name}` }
    }

    const remote = async (
      target: SshTarget,
      args: string[],
      timeoutMs: number,
      signal: AbortSignal | undefined,
      onViewer?: (state: string) => void,
    ): Promise<RemoteResult> => {
      const result = await runRemote({
        ssh: settings.ssh,
        target,
        args,
        timeoutMs,
        ...(signal ? { signal } : {}),
        ...(onViewer ? { onViewer } : {}),
      })
      const error = result.fields.get("ERROR")
      if (error) throw new RemoteError(error)
      if (!result.fields.has("STATE")) {
        const reason = result.stderr || `ssh exited with code ${result.exitCode}`
        throw new RemoteError(`No answer from ${target.destination}: ${reason}`)
      }
      return result
    }

    // The host decides whether a viewer is needed; this side only launches it.
    const viewerLauncher = (host: string, target: SshTarget, name: string, tmux: string) => {
      let opened: Promise<string> | undefined
      return {
        onViewer: (state: string) => {
          if (state !== "open") return
          opened = openViewer(settings.ssh, target, tmux, `${host} · ${name}`).then(
            (where) => `Opened a live view in ${where}.`,
            (error: unknown) => `Could not open a live view: ${error instanceof Error ? error.message : String(error)}.`,
          )
        },
        note: async () => (await opened) ?? "",
      }
    }

    const viewerState = (state: string | undefined): string => {
      if (state === "attached") return "The live view is already open."
      if (state === "pending") return "The live view is opening."
      if (state === "closed") return "The user closed the live view. Reopen it with viewer: true only if they ask."
      return ""
    }

    const ask = async (
      toolContext: { sessionID: string; agent?: string; messageID?: string; id?: string },
      host: string,
      action: string,
    ) => {
      await ctx.permission.assert({
        sessionID: toolContext.sessionID,
        ...(toolContext.agent ? { agent: toolContext.agent } : {}),
        ...(toolContext.messageID && toolContext.id
          ? { source: { type: "tool", messageID: toolContext.messageID, id: toolContext.id } }
          : {}),
        action: "tmux_ssh",
        resources: [`${host}: ${action}`],
        save: [`${host}: ${action}`],
        metadata: { host },
      } as Parameters<typeof ctx.permission.assert>[0])
    }

    const report = (result: RemoteResult, target: SshTarget, tmux: string, timeout?: number): string => {
      const state = result.fields.get("STATE")
      const foreground = result.fields.get("FOREGROUND") ?? "?"
      const raw = decode(result.fields.get("RAW"))
      const tail = result.fields.get("RAWTAIL")
      const parsed = commandOutput(tail === undefined ? raw : `${raw}\n[... output omitted ...]\n${decode(tail)}`)
      const body = clip(parsed.output, settings.outputLimit)
      const lines: string[] = []
      if (state === "done") lines.push(`exit ${parsed.exitCode ?? "?"}`)
      else if (state === "ended") lines.push("the shell itself ended, so there is no exit code. The next tmux_ssh_run starts a new one (cwd and env are lost).")
      else lines.push(`still running after ${timeout ?? "?"}s (foreground: ${foreground}). Use tmux_ssh_wait, tmux_ssh_screen, or tmux_ssh_keys.`)
      if (!parsed.exact) lines.push("note: command start marker not found; output may include the prompt")
      if (tail !== undefined || body.clipped > 0) lines.push("note: output truncated; redirect to a file and read parts of it if you need everything")
      if (state !== "ended") lines.push(`viewer: ${attachCommand(target, tmux)}`)
      return `${lines.join("\n")}\n\n${body.text || "(no output)"}`
    }

    const listHosts = (): HostsOutput => {
      const current = defaultHost()
      return {
        ...(current ? { selected: current } : {}),
        hosts: [...(settings.hosts() ?? new Map<string, SshTarget>())].map(([name, target]) => ({
          name,
          summary: target.summary,
          source: target.source,
        })),
      }
    }

    const testHost = async (host: string): Promise<TestOutput> => {
      const target = lookup(host)
      if (!target) return { ok: false, error: `Unknown host ${host}` }
      try {
        const result = await probeTarget(settings.ssh, target)
        const user = result.fields.get("USER")
        if (!user) return { ok: false, error: result.stderr || `ssh exited with code ${result.exitCode}` }
        return {
          ok: true,
          user,
          hostname: result.fields.get("HOSTNAME") ?? "",
          sudo: result.fields.get("SUDO") ?? "unknown",
          tmux: result.fields.get("TMUX") === "yes",
          docker: result.fields.get("DOCKER") === "yes",
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }

    const rpc = await ctx.rpc.register(TmuxSsh, {
      hosts: async () => listHosts(),
      select: async (raw, context) => {
        const host = (raw as { host?: unknown }).host
        if (host !== undefined && (typeof host !== "string" || !lookup(host))) {
          return context.error("unknown_host", `Unknown host ${String(host)}`, { host: String(host) })
        }
        selected = host
        if (host) await ctx.storage.set(SELECTED_KEY, host)
        else await ctx.storage.remove(SELECTED_KEY)
        const current = defaultHost()
        await rpc.events.emit("selected", current ? { selected: current } : {})
        return current ? { selected: current } : {}
      },
      test: async (raw, context) => {
        const host = (raw as { host: string }).host
        if (!lookup(host)) return context.error("unknown_host", `Unknown host ${host}`, { host })
        return testHost(host)
      },
    })

    const describeTest = (host: string, result: TestOutput): string =>
      result.ok
        ? `${host}: user ${result.user} on ${result.hostname}, sudo ${result.sudo}, tmux ${result.tmux ? "yes" : "no"}, docker ${result.docker ? "yes" : "no"}`
        : `${host}: cannot connect without a prompt (${result.error})`

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "tmux_ssh_hosts",
        description:
          "List the SSH connections this plugin can use (from ~/.ssh/config, the profiles file and inline hosts) and which one is selected as default. With test: true, also checks each one: login user, whether sudo works without a password, tmux and docker access.",
        input: {
          type: "object",
          properties: { test: { type: "boolean", description: "Connect to each host and report its access. Default: false." } },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw) => {
          const values = input(raw)
          const listed = listHosts()
          if (listed.hosts.length === 0) return { content: "No hosts configured; any SSH alias is accepted." }
          const tests = values.test === true ? await Promise.all(listed.hosts.map((host) => testHost(host.name))) : undefined
          const lines = listed.hosts.map((host, index) => {
            const mark = host.name === listed.selected ? "* " : "  "
            const base = `${mark}${host.name}  ${host.summary}  [${host.source}]`
            const test = tests?.[index]
            return test ? `${base}\n    ${describeTest(host.name, test)}` : base
          })
          return {
            content: `${listed.selected ? `Selected: ${listed.selected}` : "No connection selected (the user picks one with /ssh)."}\n${lines.join("\n")}`,
          }
        },
      })

      editor.add({
        name: "tmux_ssh_open",
        description:
          "Open (or reuse) the persistent, user-visible tmux shell on a host and its live view for the user. Not needed before tmux_ssh_run, which does the same. Returns the attach command for the user.",
        input: {
          type: "object",
          properties: {
            ...target,
            viewer: { type: "boolean", description: "true: reopen the live view if nobody is watching (only when the user asks). false: never open it. Default: open it once." },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, tmux, key } = resolveTarget(values)
          const want = values.viewer === true ? "force" : values.viewer === false || !settings.viewer ? "none" : "auto"
          const viewer = viewerLauncher(host, destination, name, tmux)
          const result = await serialize(key, () =>
            remote(destination, ["open", name, want, VIEWER_TOKEN], 60_000, toolContext.signal, viewer.onViewer),
          )
          const created = result.fields.get("CREATED") === "1"
          const note = (await viewer.note()) || viewerState(result.fields.get("VIEWER"))
          return {
            content: [
              `${created ? "Created" : "Reusing"} tmux session ${tmux} on ${host} (foreground: ${result.fields.get("FOREGROUND") ?? "?"}).`,
              note,
              `User can watch or type with: ${attachCommand(destination, tmux)}`,
            ].filter(Boolean).join("\n"),
          }
        },
      })

      editor.add({
        name: "tmux_ssh_run",
        description:
          "Type a shell command into the user-visible tmux shell on a host, wait for it to finish, and return its output and exit code. State (cwd, env) persists between calls. Non-interactive commands only; for prompts use tmux_ssh_keys. Long commands return 'still running' after timeoutSeconds; continue with tmux_ssh_wait.",
        input: {
          type: "object",
          properties: {
            ...target,
            command: { type: "string", minLength: 1, description: "Command line, as typed in bash. Multi-line scripts are pasted as one block." },
            timeoutSeconds: { type: "integer", minimum: 0, maximum: MAX_TIMEOUT, description: `Seconds to wait for completion. Default: ${DEFAULT_TIMEOUT}.` },
          },
          required: ["command"],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, tmux, key } = resolveTarget(values)
          const command = (text(values, "command") ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "")
          if (!command.trim()) throw new Error("command must not be empty")
          const timeout = integer(values, "timeoutSeconds", DEFAULT_TIMEOUT, 0, MAX_TIMEOUT)
          await ask(toolContext, host, command)
          await toolContext.progress?.({ status: `${host}: ${command.split("\n")[0]}` })
          const viewer = viewerLauncher(host, destination, name, tmux)
          const id = randomBytes(8).toString("hex")
          const signal = toolContext.signal
          const result = await serialize(key, async () => {
            if (signal?.aborted) throw new RemoteError("Cancelled")
            const args = ["run", name, encode(command), String(timeout), String(MAX_REMOTE_BYTES), settings.viewer ? "auto" : "none", VIEWER_TOKEN, id]
            try {
              return await remote(destination, args, (timeout + RUN_GRACE) * 1000, signal, viewer.onViewer)
            } catch (error) {
              // Closing SSH does not stop the command: it belongs to tmux. Interrupt this run only.
              if (signal?.aborted) await remote(destination, ["cancel", name, id], 30_000, undefined).catch(() => {})
              throw error
            }
          })
          const state = result.fields.get("STATE")
          if (state === "cancelled") throw new RemoteError("Cancelled")
          const note = await viewer.note()
          if (state === "busy") {
            const busy = `The shell on ${host} is busy (foreground: ${result.fields.get("FOREGROUND") ?? "?"}); nothing was sent. Use tmux_ssh_wait, tmux_ssh_screen, or tmux_ssh_keys (e.g. C-c), or pass another session to work in parallel. If the screen shows a free prompt, something replaced PROMPT_COMMAND: ask the user before tmux_ssh_close.`
            return { content: note ? `${note}\n${busy}` : busy }
          }
          return { content: note ? `${note}\n${report(result, destination, tmux, timeout)}` : report(result, destination, tmux, timeout) }
        },
      })

      editor.add({
        name: "tmux_ssh_wait",
        description: "Wait for the last tmux_ssh_run command on a host to finish and return its full output so far.",
        input: {
          type: "object",
          properties: {
            ...target,
            timeoutSeconds: { type: "integer", minimum: 0, maximum: MAX_TIMEOUT, description: `Default: ${DEFAULT_TIMEOUT}.` },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, tmux, key } = resolveTarget(values)
          const timeout = integer(values, "timeoutSeconds", DEFAULT_TIMEOUT, 0, MAX_TIMEOUT)
          const result = await serialize(key, () =>
            remote(destination, ["wait", name, String(timeout), String(MAX_REMOTE_BYTES)], (timeout + 45) * 1000, toolContext.signal),
          )
          return { content: report(result, destination, tmux, timeout) }
        },
      })

      editor.add({
        name: "tmux_ssh_screen",
        description: "Read what the user currently sees in the tmux shell on a host (visible screen plus recent scrollback). Use for prompts, TUIs, or to see what the user typed.",
        input: {
          type: "object",
          properties: {
            ...target,
            lines: { type: "integer", minimum: 0, maximum: 2000, description: "Scrollback lines above the screen. Default: 0." },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, key } = resolveTarget(values)
          const lines = integer(values, "lines", 0, 0, 2000)
          const result = await serialize(key, () => remote(destination, ["screen", name, String(lines)], 30_000, toolContext.signal))
          const screen = clip(plainText(decode(result.fields.get("RAW"))), settings.outputLimit).text
          return { content: `foreground: ${result.fields.get("FOREGROUND") ?? "?"}\n\n${screen || "(empty)"}` }
        },
      })

      editor.add({
        name: "tmux_ssh_keys",
        description:
          "Send input to whatever is running in the tmux shell on a host: answer a prompt, press keys (tmux names like C-c, Enter, Up, Escape, q, y), then return the screen. Never use it to type passwords; ask the user to type them in the viewer.",
        input: {
          type: "object",
          properties: {
            ...target,
            text: { type: "string", description: "Literal text to type." },
            keys: { type: "array", items: { type: "string", pattern: KEY.source }, maxItems: 20, description: "tmux key names sent after text." },
            enter: { type: "boolean", description: "Press Enter at the end. Default: false." },
          },
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, key } = resolveTarget(values)
          const typed = text(values, "text")
          const keys = values.keys ?? []
          if (!Array.isArray(keys) || keys.some((item) => typeof item !== "string" || !KEY.test(item))) {
            throw new Error("keys must be tmux key names such as C-c, Enter, Up, q")
          }
          const enter = values.enter === true
          if (!typed && keys.length === 0 && !enter) throw new Error("Provide text, keys, or enter")
          const summary = [typed ? JSON.stringify(typed) : "", ...keys, enter ? "Enter" : ""].filter(Boolean).join(" ")
          await ask(toolContext, host, `keys ${summary}`)
          const result = await serialize(key, () =>
            remote(destination, ["keys", name, typed ? encode(typed) : "-", enter ? "1" : "0", ...(keys as string[])], 30_000, toolContext.signal),
          )
          const screen = plainText(decode(result.fields.get("RAW")))
          return { content: `foreground: ${result.fields.get("FOREGROUND") ?? "?"}\n\n${screen || "(empty)"}` }
        },
      })

      editor.add({
        name: "tmux_ssh_close",
        description: "Close the tmux shell on a host, killing anything still running in it. Only when the user asks or the work is finished.",
        input: { type: "object", properties: { ...target }, additionalProperties: false },
        options: { codemode: false },
        execute: async (raw, toolContext) => {
          const values = input(raw)
          const { host, destination, name, tmux, key } = resolveTarget(values)
          await ask(toolContext, host, `close ${tmux}`)
          await serialize(key, () => remote(destination, ["close", name], 30_000, toolContext.signal))
          return { content: `Closed ${tmux} on ${host}.` }
        },
      })
    })
  },
})
