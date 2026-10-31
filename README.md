# Uno Computer for bb

Run your [bb](https://getbb.app) threads on your own [Uno](https://uno.place) cloud computer. You keep your bb: Uno adds one more machine to it.

Early access. This is an Uno plugin, not an official bb one.

## Connect

You need an Uno computer and a bb with remote access (`bb account login`).

Get your line at [console.uno.place/access?app=bb](https://console.uno.place/access?app=bb) and paste it into a terminal in bb. It looks like this:

```sh
bb plugin install git:https://github.com/getuno/bb-plugin-uno --yes; bb uno connect --code <code> --computer <id>
```

The code works once. Then pick the Uno machine when you start a thread.

Without a code, `bb uno connect` prints a link to approve. Run it again after you approve.

## Commands

| Command | What it does |
| --- | --- |
| `bb uno connect` | Connects this bb to a computer |
| `bb uno status` | Shows the connection |
| `bb uno computers` | Lists your computers |

## Good to know

- **Your bb stays the server.** If the laptop running it is off, threads can't be reached and may stop.
- **A sleeping computer wakes up by itself** when you send a message to one of its threads.
- **Agents sign in once on the computer.** Claude Code and Codex use your own subscription.
- **`bb machine remove` only disconnects.** The computer, your files and projects stay on your Uno account.
- **The plugin can't create or delete computers.** Create them in the Uno console.
- **The Uno key lasts 90 days.** It is stored in bb as a secret setting. After that, connect again.

bb plugins run with full trust, so read the code before you install it: it is under 700 lines.

## Develop

```sh
npm install
npm test
npm run typecheck
```

## License

MIT
