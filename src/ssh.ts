import { spawn } from "node:child_process"
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"

// Read on every call so edits to remote.sh apply without reloading the plugin.
const remoteScript = () => readFileSync(new URL("./remote.sh", import.meta.url), "utf8").replace(/\r/g, "")

/** Prefers Windows' bundled OpenSSH, whose ssh.exe reads ~/.ssh/config like any other client. */
export function sshBinary(configured: string | undefined): string {
  if (configured) return configured
  if (process.platform === "win32") {
    const bundled = join(process.env.WINDIR ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
    if (existsSync(bundled)) return bundled
  }
  return "ssh"
}

/** Where to connect: a destination plus the ssh options that select user, port and key. */
export interface SshTarget {
  /** SSH alias or user@host, as passed to ssh. */
  destination: string
  /** Options placed before the destination (-p, -i, -l, -o IdentitiesOnly=yes). */
  options: readonly string[]
  /** Stable identity of the connection, used as a key for queues and viewers. */
  id: string
  /** Where the entry came from. */
  source: "ssh-config" | "profiles" | "inline" | "alias"
  /** Human summary such as root@host:22, for menus. */
  summary: string
}

export interface RemoteResult {
  fields: Map<string, string>
  stderr: string
  exitCode: number | null
}

export class RemoteError extends Error {}

/** Runs one mode of remote.sh on the host in a single SSH round trip. */
export function runRemote(options: {
  ssh: string
  target: SshTarget
  args: readonly string[]
  timeoutMs: number
  signal?: AbortSignal
  /** Called as soon as the host decides about the viewer, before the command runs. */
  onViewer?: (state: string) => void
}): Promise<RemoteResult> {
  for (const arg of options.args) {
    if (!/^[A-Za-z0-9+/=_-]+$/.test(arg)) throw new RemoteError(`Unsafe remote argument: ${arg}`)
  }
  return execSsh({ ...options, command: `bash -s -- ${options.args.join(" ")}`, stdin: remoteScript() })
}

// Fixed script: reports who we are and whether sudo works without a password.
const PROBE = [
  'printf "USER=%s\\n" "$(id -un)"',
  'printf "HOSTNAME=%s\\n" "$(hostname)"',
  'if [ "$(id -u)" = 0 ]; then echo SUDO=root; elif sudo -n true 2>/dev/null; then echo SUDO=nopass; else echo SUDO=password; fi',
  'if command -v tmux >/dev/null 2>&1; then echo TMUX=yes; else echo TMUX=no; fi',
  'if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then echo DOCKER=yes; else echo DOCKER=no; fi',
].join("; ")

/** Connects without a password prompt and reports user, sudo, tmux and docker access. */
export function probeTarget(ssh: string, target: SshTarget, timeoutMs = 20_000): Promise<RemoteResult> {
  return execSsh({ ssh, target, timeoutMs, command: PROBE, stdin: "" })
}

function execSsh(options: {
  ssh: string
  target: SshTarget
  command: string
  stdin: string
  timeoutMs: number
  signal?: AbortSignal
  onViewer?: (state: string) => void
}): Promise<RemoteResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(new RemoteError("Cancelled"))
    const child = spawn(
      options.ssh,
      [
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=15",
        "-o", "ServerAliveInterval=15",
        ...options.target.options,
        "--",
        options.target.destination,
        options.command,
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    )
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    const finish = (error: Error | undefined, code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", abort)
      if (error) return reject(error)
      const fields = new Map<string, string>()
      for (const line of Buffer.concat(stdout).toString("utf8").split(/\r?\n/)) {
        const at = line.indexOf("=")
        if (at > 0 && /^[A-Z_]+$/.test(line.slice(0, at))) fields.set(line.slice(0, at), line.slice(at + 1))
      }
      resolve({ fields, stderr: Buffer.concat(stderr).toString("utf8").trim(), exitCode: code })
    }
    const abort = () => {
      child.kill()
      finish(new RemoteError("Cancelled"), null)
    }
    const timer = setTimeout(() => {
      child.kill()
      finish(new RemoteError(`SSH to ${options.target.destination} did not answer within ${Math.round(options.timeoutMs / 1000)}s`), null)
    }, options.timeoutMs)
    options.signal?.addEventListener("abort", abort, { once: true })
    let head: string | undefined = options.onViewer ? "" : undefined
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk)
      if (head === undefined) return
      head += chunk.toString("latin1")
      const viewer = /^VIEWER=([a-z]+)\r?\n/m.exec(head)?.[1]
      if (!viewer) return
      head = undefined
      options.onViewer?.(viewer)
    })
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", (error) => finish(new RemoteError(`Cannot start ${options.ssh}: ${error.message}`), null))
    child.on("close", (code) => finish(undefined, code))
    child.stdin.on("error", () => {})
    child.stdin.end(options.stdin)
  })
}

/** Windows Terminal window that holds every viewer, apart from the user's own tabs. */
const VIEWER_WINDOW = "opencode-ssh"

/**
 * Opens a local terminal attached to the remote tmux session and says where, once it started.
 * attach -d replaces any other viewer, so tabs that Windows Terminal restores from a previous
 * run collapse into one: a detached client exits with 0 and its tab closes. tmux -u keeps
 * UTF-8 output readable when the login has no locale.
 */
export async function openViewer(ssh: string, target: SshTarget, session: string, title: string): Promise<string> {
  const attach = [ssh, "-t", ...target.options, target.destination, "tmux", "-u", "-L", "opencode", "attach", "-d", "-t", `=${session}`]
  const launch = (command: string, args: string[], verbatim = false) =>
    new Promise<void>((resolve, reject) => {
      const child = spawn(command, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: false,
        windowsVerbatimArguments: verbatim,
        // Windows terminals keep the inherited TERM, and tmux refuses to attach with values such as dumb.
        env: process.platform === "win32" ? { ...process.env, TERM: "xterm-256color" } : process.env,
      })
      child.on("error", reject)
      child.on("spawn", () => resolve())
      child.unref()
    })
  if (process.platform === "win32") {
    const wt = join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WindowsApps", "wt.exe")
    // wt.exe is an app execution alias: existsSync follows it and fails with EACCES in Node.
    if (lstatSync(wt, { throwIfNoEntry: false })) {
      // wt splits its command line at semicolons, even inside an argument.
      const command = attach.map((value) => value.replaceAll(";", "\\;"))
      const tab = ["new-tab", "--title", title, "--suppressApplicationTitle", "--tabColor", "#5F5FAF"]
      await launch(wt, ["-w", VIEWER_WINDOW, ...tab, ...command])
      return `the Windows Terminal window "${VIEWER_WINDOW}", tab "${title}"`
    }
    // start takes its first quoted argument as the title, so the quotes must reach cmd unescaped.
    const command = attach.map((value) => (/[\s&()^;,=]/.test(value) ? `"${value}"` : value)).join(" ")
    await launch(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"start "${title}" ${command}"`], true)
    return "a console window"
  }
  if (process.platform === "darwin") {
    const script = `tell application "Terminal" to do script "${attach.join(" ")}"`
    await launch("osascript", ["-e", script])
    return "Terminal.app"
  }
  await launch("x-terminal-emulator", ["-e", ...attach])
  return "x-terminal-emulator"
}

export function attachCommand(target: SshTarget, session: string): string {
  const quote = (value: string) => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value)
  return ["ssh", "-t", ...target.options.map(quote), target.destination, "tmux", "-u", "-L", "opencode", "attach", "-t", session].join(" ")
}
