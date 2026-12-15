---
name: uno-computer
description: Work with the person's Uno account from bb - cloud computers, commands on them, sites, Spark apps, databases, plan and usage - and run threads on their Uno computer. Use when they mention Uno or want something online or on a cloud computer.
---

# Uno in bb

The person connects and manages Uno on the **Uno** page of bb's sidebar, without
a terminal. Not connected yet: send them there, or run `bb uno connect` and give
them the link it prints.

## Do things on Uno

- `uno_guide` finds the endpoint. Read it before you call something new.
- `uno_api` calls it. Reads run at once. Anything that changes or deletes shows
  the person a button, so say in `why` what they get. After a no, stop and ask.
- `uno_publish_site` puts a folder of this thread's workspace online.
- You can't pay or change the plan. `GET /api/v1/account/status` and
  `GET /api/v1/agent/next` have the links for the person.
- Never ask for an Uno key and never write one anywhere: the plugin holds it.

Run a command: `POST /api/v1/boxes/<id>/run` with
`{"script": "...", "shutdown": "keep", "wait_s": 30}`, then
`GET /api/v1/boxes/<id>/runs/<run_id>?wait_s=30` until it has an `exit_code`.

## Clean IP is the way online

Every Uno computer in bb goes online through a Clean IP, an address of a regular
internet provider. The plugin turns it on for computers it adds or creates.

- Say it when it matters: "your computer goes online from Germany through Clean IP".
  `GET /api/v1/exit-ip` has the country, the IP and the state of each computer.
- Browsing, scraping, sign-ins and forms: do them on a computer with Clean IP, not
  on the laptop and not from a datacenter address. Off there? Suggest Turn on Clean
  IP on the Uno page first.
- A one-off machine or a Spark app that reads other sites: pass `exit_ip` with a
  country (`POST /api/v1/machines/run`, `PUT /v1/apps/<name>?exit_ip=DE`).
- Another country: `PUT /api/v1/boxes/<id>/exit-ip` with
  `{"enabled": true, "country": "FR"}`. Moving an address is once in 30 days.
- You can't turn it off. If the person wants that, send them to the Uno console,
  Networking, Clean IP. Webhooks and allowlists see the Clean IP address too.

## Threads on an Uno computer

An Uno computer is a bb machine. This bb stays the server: if it is off, threads
on the computer can't be reached and may stop.

- The person adds one with "Add to bb" on the Uno page. `bb uno status` and
  `bb uno computers` show what there is.
- `bb thread spawn --project <id> --machine "Uno: <name>" --prompt "..."`.
- The first thread may stop because Claude, Antigravity or Codex is not signed in
  there. Run `bb machine provider-cli status "Uno: <name>"` and tell the person to
  sign in from the Terminal / Claude / Antigravity / Codex buttons on the Uno page.

## Local computer execution by default (Windows, macOS & Linux)

When a thread runs on an Uno cloud machine, the AI subscription and Clean IP live
on the Uno VM while **commands and file edits run on the person's local computer by
default** (`uno_local_exec`, `uno_local_read`, `uno_local_write`, `uno_local_edit`,
`uno_local_search`).

- Follow the execution priority injected into the thread instructions (`local-mac`
  vs `cloud-vm`). The person can switch priority anytime on the **Uno** page, in
  plugin settings, or with `bb uno mode --set local-mac|cloud-vm`.
- Check live VM memory load and subscription quotas with `bb uno monitor` or on the
  **Uno** page. If the VM runs low on RAM, bb displays a red banner above the
  composer with a link to upgrade via support.

`bb machine remove` only disconnects bb. The computer and its files stay.
