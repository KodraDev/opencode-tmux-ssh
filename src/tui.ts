import { Plugin } from "@opencode/plugin/tui"
import { TmuxSsh, type HostsOutput, type TestOutput } from "./rpc.ts"

const SOURCES: Record<string, string> = {
  "ssh-config": "~/.ssh/config",
  profiles: "Profiles file",
  inline: "opencode.json",
  alias: "Alias",
}

function describe(host: string, result: TestOutput): string {
  if (!result.ok) return `${host}: cannot connect without a prompt.\n${result.error ?? ""}`
  const sudo =
    result.sudo === "root" ? "root (no sudo needed)" : result.sudo === "nopass" ? "sudo without password" : "sudo asks for a password"
  return `${host}: ${result.user}@${result.hostname}\n${sudo} · tmux ${result.tmux ? "yes" : "no"} · docker ${result.docker ? "yes" : "no"}`
}

export default Plugin.define({
  id: "kodradev.tmux-ssh.tui",
  setup(context) {
    const location = () => context.location ?? context.data.location.default()
    const rpc = () => context.client.rpc(TmuxSsh)

    const fail = (error: unknown) =>
      context.ui.toast.show({
        title: "SSH",
        message: error instanceof Error ? error.message : String(error),
        variant: "error",
      })

    const test = async (host: string) => {
      context.ui.toast.show({ title: "SSH", message: `Testing ${host}…`, variant: "info" })
      try {
        const result = (await rpc().test({ host }, { location: location() })) as TestOutput
        context.ui.toast.show({
          title: "SSH",
          message: describe(host, result),
          variant: !result.ok ? "error" : result.sudo === "password" ? "warning" : "success",
          duration: 8000,
        })
      } catch (error) {
        fail(error)
      }
    }

    const choose = async () => {
      try {
        const listed = (await rpc().hosts({}, { location: location() })) as HostsOutput
        if (listed.hosts.length === 0) {
          await context.ui.dialog.alert({
            title: "SSH connections",
            message: "No connections found. Add Host entries to ~/.ssh/config or hosts/profilesFile to the plugin options.",
          })
          return
        }
        const host = await context.ui.dialog.select<string>({
          title: "SSH connection for the agent",
          placeholder: "Search connections",
          ...(listed.selected ? { current: listed.selected } : {}),
          options: listed.hosts.map((entry) => ({
            title: entry.name,
            value: entry.name,
            description: entry.summary,
            category: SOURCES[entry.source] ?? entry.source,
            ...(entry.name === listed.selected ? { footer: "selected" } : {}),
          })),
          actions: [{ bind: "ctrl+t", title: "Test", onTrigger: (value) => void test(value) }],
        })
        if (!host) return
        await rpc().select({ host }, { location: location() })
        context.ui.toast.show({ title: "SSH", message: `Agent connection: ${host}`, variant: "success" })
      } catch (error) {
        fail(error)
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "tmux-ssh.select",
          title: "SSH: choose connection",
          description: "Pick the SSH connection the agent's tmux tools use",
          group: "SSH",
          palette: true,
          slash: { name: "ssh" },
          run: () => choose(),
        },
        {
          id: "tmux-ssh.test",
          title: "SSH: test selected connection",
          group: "SSH",
          palette: true,
          slash: { name: "ssh-test" },
          run: async () => {
            try {
              const listed = (await rpc().hosts({}, { location: location() })) as HostsOutput
              if (listed.selected) await test(listed.selected)
              else await choose()
            } catch (error) {
              fail(error)
            }
          },
        },
      ],
    }))
  },
})
