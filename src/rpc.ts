import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const
const hostInput = {
  type: "object",
  properties: { host: { type: "string", minLength: 1 } },
  required: ["host"],
  additionalProperties: false,
} as const

/** Lets the TUI list the connections, pick the default one and test it. */
export const TmuxSsh = Rpc.define({
  id: "kodradev-tmux-ssh",
  methods: {
    hosts: {
      input: empty,
      output: {
        type: "object",
        properties: {
          selected: { type: "string" },
          hosts: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                summary: { type: "string" },
                source: { type: "string" },
              },
              required: ["name", "summary", "source"],
              additionalProperties: false,
            },
          },
        },
        required: ["hosts"],
        additionalProperties: false,
      },
    },
    select: {
      input: {
        type: "object",
        properties: { host: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { selected: { type: "string" } },
        additionalProperties: false,
      },
      errors: { unknown_host: { type: "object", properties: { host: { type: "string" } }, required: ["host"] } },
    },
    test: {
      input: hostInput,
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          user: { type: "string" },
          hostname: { type: "string" },
          sudo: { type: "string" },
          tmux: { type: "boolean" },
          docker: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
      errors: { unknown_host: { type: "object", properties: { host: { type: "string" } }, required: ["host"] } },
    },
  },
  events: {
    selected: {
      schema: { type: "object", properties: { selected: { type: "string" } }, additionalProperties: false },
    },
  },
})

export interface HostsOutput {
  selected?: string
  hosts: { name: string; summary: string; source: string }[]
}

export interface TestOutput {
  ok: boolean
  user?: string
  hostname?: string
  sudo?: string
  tmux?: boolean
  docker?: boolean
  error?: string
}
