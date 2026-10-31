---
name: uno-computer
description: Connect this bb to the person's Uno cloud computer and run threads there. Use when they mention Uno or want threads on a cloud computer.
---

# Uno computer

An Uno computer is a bb machine in the cloud. This bb stays the server: if it
is off, threads on the computer can't be reached and may stop.

- `bb uno connect --code <code> [--computer <id>]` connects with the one-time
  code from uno.place. Without `--code` it prints a link: give it to the person,
  and after they approve run `bb uno connect` again.
- `bb uno status` shows the connection, `bb uno computers` lists computers.
- After connecting, choose the Uno machine when starting a thread:
  `bb thread spawn --project <id> --machine "Uno: <name>" --prompt "..."`.

The first time, a thread may stop because Claude or Codex is not signed in on
the computer. Run `bb machine provider-cli status "Uno: <name>"` and tell the
person to sign in from a terminal on that machine.

`bb machine remove` only disconnects bb. The computer and its files stay on the
Uno account. Computers are created at uno.place: this plugin can't create one.
