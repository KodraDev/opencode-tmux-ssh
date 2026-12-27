const ESC = "\u001b"
const BEL = "\u0007"
const COMMAND_START = `${ESC}]133;C${BEL}`
const COMMAND_END = new RegExp(`${ESC}\\]133;D;(\\d+)${BEL}`)

// OSC, CSI, two-byte escapes, and charset selection.
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g")
const CSI = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g")
const CHARSET = new RegExp(`${ESC}[()*+][0-9A-Za-z]`, "g")
const SHORT = new RegExp(`${ESC}[@-Z\\\\-_=>]`, "g")
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** Turns raw terminal bytes into the text a person would read. */
export function plainText(raw: string): string {
  const stripped = raw.replace(OSC, "").replace(CSI, "").replace(CHARSET, "").replace(SHORT, "")
  const lines = stripped.replace(/\r\n/g, "\n").split("\n").map((line) => {
    // A carriage return redraws the line: keep what is visible last.
    const visible = line.includes("\r") ? line.split("\r").filter((part) => part.length > 0).at(-1) ?? "" : line
    let text = ""
    for (const char of visible) {
      if (char === "\b") text = text.slice(0, -1)
      else text += char
    }
    return text.replace(CONTROL, "").replace(/\s+$/, "")
  })
  while (lines.length > 0 && lines[0] === "") lines.shift()
  while (lines.length > 0 && lines.at(-1) === "") lines.pop()
  return lines.join("\n")
}

export interface CommandOutput {
  output: string
  exitCode: number | undefined
  /** False when the start marker was missing, so the output may include the prompt or echo. */
  exact: boolean
}

/** Extracts the output between the shell's command-start and command-end markers. */
export function commandOutput(raw: string): CommandOutput {
  const start = raw.indexOf(COMMAND_START)
  const body = start === -1 ? raw : raw.slice(start + COMMAND_START.length)
  const end = COMMAND_END.exec(body)
  const exitCode = end?.[1] === undefined ? undefined : Number(end[1])
  const output = end ? body.slice(0, end.index) : body
  return { output: plainText(output), exitCode, exact: start !== -1 }
}

/** Keeps the start and end of long text within a character budget. */
export function clip(text: string, limit: number): { text: string; clipped: number } {
  if (text.length <= limit) return { text, clipped: 0 }
  const head = Math.floor(limit / 4)
  const tail = limit - head
  const clipped = text.length - limit
  return {
    text: `${text.slice(0, head)}\n\n[... ${clipped} characters omitted ...]\n\n${text.slice(-tail)}`,
    clipped,
  }
}
