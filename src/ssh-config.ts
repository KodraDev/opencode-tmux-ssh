import { existsSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

export interface SshConfigHost {
  /** The alias as written after Host; ssh resolves the rest itself. */
  alias: string
  hostname?: string
  user?: string
  port?: number
}

const MAX_INCLUDE_DEPTH = 4

function expandHome(path: string): string {
  return path === "~" || path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(1)) : path
}

/** Expands a path whose last segment may contain * and ?, as ssh Include does for the common cases. */
function expandInclude(pattern: string, base: string): string[] {
  const path = expandHome(pattern)
  const full = isAbsolute(path) ? path : join(base, path)
  const name = basename(full)
  if (!/[*?]/.test(name)) return existsSync(full) ? [full] : []
  const dir = dirname(full)
  if (!existsSync(dir)) return []
  const regex = new RegExp(`^${name.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`)
  return readdirSync(dir).filter((entry) => regex.test(entry)).sort().map((entry) => join(dir, entry))
}

/**
 * Lists the concrete Host aliases of an OpenSSH client config (patterns with * ? or ! are
 * skipped, Match blocks are ignored). Only the first value of HostName, User and Port is kept,
 * like ssh does, and only for display: connections still go through ssh with the alias.
 */
export function readSshConfig(path = join(homedir(), ".ssh", "config")): SshConfigHost[] {
  const hosts = new Map<string, SshConfigHost>()
  const base = join(homedir(), ".ssh")

  const visit = (file: string, depth: number) => {
    if (depth > MAX_INCLUDE_DEPTH || !existsSync(file)) return
    let current: SshConfigHost[] = []
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith("#")) continue
      const match = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line)
      if (!match) continue
      const keyword = match[1]!.toLowerCase()
      const value = match[2]!.trim().replace(/^"(.*)"$/, "$1")
      if (keyword === "host") {
        current = []
        for (const alias of value.split(/\s+/)) {
          if (/[*?!]/.test(alias)) continue
          const entry = hosts.get(alias) ?? { alias }
          hosts.set(alias, entry)
          current.push(entry)
        }
      } else if (keyword === "match") {
        current = []
      } else if (keyword === "include") {
        for (const pattern of value.split(/\s+/)) for (const included of expandInclude(pattern, base)) visit(included, depth + 1)
      } else {
        for (const entry of current) {
          if (keyword === "hostname" && entry.hostname === undefined) entry.hostname = value
          else if (keyword === "user" && entry.user === undefined) entry.user = value
          else if (keyword === "port" && entry.port === undefined && /^\d+$/.test(value)) entry.port = Number(value)
        }
      }
    }
  }

  visit(resolve(expandHome(path)), 0)
  return [...hosts.values()]
}
