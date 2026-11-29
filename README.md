# Uno for bb

Run your [bb](https://getbb.app) threads on your own [Uno](https://uno.place) cloud computer. Manage your plan and computers inside bb, and let agents put things online.

Early access. This is an Uno plugin, not an official bb one.

## Connect

Open **Uno** in bb's sidebar, press **Connect Uno**, then **Approve** in the browser. Press **Add to bb** next to a computer. That is all: the plan, computers, sign-ins and a terminal are on the same page.

From a terminal instead: get your line at [console.uno.place/access?app=bb](https://console.uno.place/access?app=bb), or run `bb uno connect`.

## Clean IP

Computers in bb go online through a Clean IP: a static address of a regular internet provider in the country you pick. The plugin turns it on when you add or create a computer, before bb connects to it. There is no off switch in bb, for agents either. Turn it off in the Uno console: **Networking, Clean IP**. The plugin then leaves it off. Every paid plan has one address, Max has three.

## Agents

Once connected, agents in bb get `uno_api`, `uno_guide` and `uno_publish_site`. `policy.ts` decides what runs at once (reads, waking, snapshots), what waits for the person's button (everything else that changes something), and what never runs (keys, payments, turning Clean IP off). The Uno key stays in bb's server and is never shown to an agent.

## Good to know

- **Your bb stays the server.** If the laptop running it is off, threads can't be reached and may stop.
- **A sleeping computer wakes up by itself** when you send a message to one of its threads.
- **`bb machine remove` only disconnects.** The computer, your files and projects stay on your Uno account.
- **The Uno key lasts 90 days.** It is stored in bb as a secret setting. After that, connect again.

bb plugins run with full trust, so read the code before you install it.

## Develop

```sh
npm install
npm test
npm run typecheck
```

## License

MIT
