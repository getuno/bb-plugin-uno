Adds your [Uno](https://uno.place) computer to bb as a machine. Threads you start there use its memory, disk and network. Your bb stays where it is.

## What you get

- Your Uno computer in the machine list when you start a thread.
- Claude Code and Codex threads on that computer.
- A sleeping computer wakes when you send a message, and stays awake while a thread works.
- `bb uno connect`, `bb uno status` and `bb uno computers`.

## Connect

1. Sign bb in: `bb account login`. The computer has to reach your bb.
2. Get your line at [console.uno.place/access?app=bb](https://console.uno.place/access?app=bb) and paste it into a terminal in bb.
3. Sign in to Claude or Codex on the computer once.
4. Pick the Uno machine when you start a thread.

Installed from the marketplace? Run `bb uno connect`, open the link it prints, approve, and run it again.

## What you need

- An Uno account with a computer. Plus has 2 cores, 2 GB of memory and 20 GB of disk: $20 a month + VAT, free for 3 days with a card.
- A getbb.app account for remote access.
- Your own Claude or Codex subscription.

## Limits

- Early access, built on experimental bb APIs. This is an Uno plugin, not an official bb one.
- Your bb stays the server. If the computer running it is off, threads can't be reached and may stop.
- The plugin can't create or delete Uno computers. `bb machine remove` only disconnects.
- The Uno key lasts 90 days. After that, connect again.
- The plugin sends commands to your Uno computer through the Uno API and keeps the key as a bb secret setting. The code is public and under 800 lines.
