# Contributing

Bug reports, documentation improvements, and focused pull requests are welcome. Discuss larger changes in an issue first.

## Local setup

Requirements: Node.js 24, pnpm 11.9.0, OpenCode `>=2.5.0 <3`, and a server you can reach over SSH.

```sh
git clone https://github.com/KodraDev/opencode-tmux-ssh.git
cd opencode-tmux-ssh
pnpm install --frozen-lockfile --ignore-scripts
```

Add the absolute path of the clone to `plugins` in your OpenCode configuration, instead of the npm package. OpenCode loads `src/` directly and reloads it when it changes, so you don't need to build.

Before you open a pull request, run:

```sh
pnpm run typecheck
pnpm run build
```

## Project structure

- `src/index.ts`: agent tools, options, and permissions.
- `src/ssh.ts`: SSH calls and the live view window.
- `src/remote.sh`: everything that runs on the server.
- `src/output.ts`: turns terminal output into plain text.
- `src/ssh-config.ts`: reads hosts from the SSH config.
- `src/tui.ts` and `src/rpc.ts`: the `/ssh` and `/ssh-test` commands.
- `.github/workflows/publish.yml`: build and npm publishing.

A clone uses `src/`. The npm package uses `dist/`, through `publishConfig.exports` in `package.json`; only pnpm applies that field, so always pack with `pnpm pack`.

## Reporting bugs

Open an [issue](https://github.com/KodraDev/opencode-tmux-ssh/issues) with the OpenCode and plugin versions, your operating system and terminal, the server's tmux and bash versions, and the steps to reproduce.

Remove host names, user names, and command output you don't want to share.

## Releases (maintainers)

Set a new stable version in `package.json` and push to `main`. The workflow checks types, builds the package, and publishes it through npm trusted publishing (OIDC). Versions that already exist are skipped. To retry, run **Publish to npm** from the Actions tab.

### First release

npm accepts a trusted publisher only for a package that already exists, so publish the first version by hand:

```sh
npm login
pnpm pack --out package.tgz
npm publish ./package.tgz --access public
```

Then connect the workflow. This needs npm 11.15 or later and two-factor authentication:

```sh
npm trust github kodradev-opencode-tmux-ssh --file publish.yml --repo KodraDev/opencode-tmux-ssh --allow-publish
```

The connection expires if the workflow doesn't publish a version within two days, so release the next version before then.

## License

Contributions are provided under the project's [MIT license](LICENSE).
