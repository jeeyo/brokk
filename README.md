# brokk

**An opinionated personal agents platform.**

brokk runs a handful of personal agents, called bots, on a small Kubernetes
cluster at home. They read my messages, calendar, feeds and sensors, post what
matters to a web app made for my phone, and ask before they do anything that
lasts.

It is opinionated because it solves my problems within my limits. Some agent
platforms give every agent a computer of its own. My cluster can't: it has one
model server and little memory to spare. So in brokk:

- **Bots take turns.** One run at a time, on one model. What you type goes
  ahead of your bots' background work, and users get fair turns.
- **A bot gets a sandbox only when it needs one.** It is small, starts on first
  use, stops when idle, and only two run at once by default.
- **Bots sleep until something happens.** Timers, triggers and watches wake
  them. A watch asks a tiny model on the CPU whether a new item is worth
  waking a bot for, so the big model isn't spent on noise.
- **You approve what matters.** A bot can't change your calendar, send a
  message or change its own setup until you confirm a card.

If your problems and limits look like mine, it may suit you too.

## What a bot can do

You make a bot by giving it a name and instructions in plain words, then
choosing what it may use. You can do the rest by chatting with it.

| A bot can               | How it works                                                                                                                                 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat with you           | One long conversation per bot. Older parts are summarized, and the bot can still look them up.                                               |
| Post to your feed       | Summaries and reports, each stamped with what it read and any gap in the data.                                                               |
| Raise alerts            | For something that needs you, with a phone notification and, if useful, a drafted reply.                                                     |
| Work on a schedule      | **Timers** run it at set times. **Triggers** run it when a matching article arrives. **Watches** run it when an item is of a kind you chose. |
| Remember                | Private memory pages for each bot, and shared pages for all of them. You can read, correct and delete any page.                              |
| Search and read the web | In its sandbox browser, or through [Tavily](https://tavily.com) for searches.                                                                |
| Run commands            | A shell with Python and its own files, for things like analysing a GPX file. Only with the desktop sandbox (see below).                      |
| Draw views              | Tables and lists inside a message, when plain text isn't enough.                                                                             |
| Hand over work          | Pass a task to another bot, once you confirm.                                                                                                |
| Change itself           | Propose new instructions, a new name, schedules or access. You confirm each one.                                                             |

A new bot can reach none of your integrations, the web or a shell. You grant
each one, per bot, and can take it back.

One bot comes ready-made: **butler**. It is a working example of the above:

- every six hours, it summarizes your LINE messages and FreshRSS news;
- every day at 8:00, it reminds you what your calendar and tasks hold for the
  next seven days; and
- between 7:00 and 23:00, it watches LINE for messages that need your attention
  or belong in your calendar or tasks.

Others can join by invite, each with their own bots, sign-ins and daily limit.
Bots can be published for other users to install. That shares a bot's
instructions and schedules, never its conversation, memory or files.

## Integrations

Each is off until you switch it on.

| Integration                                                   | What bots read                                           | What bots can do, once you approve                                              |
| ------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| LINE, powered by [LINEJS](https://github.com/evex-dev/linejs) | Messages and pictures from chats and groups              | Send a message as you, only to chats you picked                                 |
| Calendar ([Radicale](https://radicale.org))                   | Events and tasks                                         | Create, change and delete events and tasks                                      |
| [FreshRSS](https://freshrss.org)                              | New articles from the feeds you follow                   | Nothing, read only                                                              |
| [Prometheus](https://prometheus.io)                           | The metrics you list, such as weather sensors            | Nothing, read only                                                              |
| Activity analysis (a skill, requires a sandbox with a shell)  | GPX and FIT files you attach, from runs, hikes and rides | Nothing to approve: it reports distance, pace, splits, elevation and heart rate |

## Architecture

```mermaid
flowchart TB
    you([You, on your phone]) --> core

    subgraph cluster[Your Kubernetes cluster]
        core["<b>brokk-core</b><br/>web app, scheduler, run queue,<br/>tools and approvals"]
        harness["<b>brokk-harness</b><br/>runs the bots' conversations<br/>(OpenCode)"]
        db[(PostgreSQL)]
        integrations["<b>Integrations</b><br/>LINE, calendar,<br/>FreshRSS, Prometheus"]
        decision["<b>brokk-decision</b><br/>is this worth waking a bot?"]
        sandbox["<b>Sandboxes</b><br/>one per bot, on demand"]
        core -->|one run at a time| harness
        harness -->|tool calls| core
        core --> db
        core --> integrations
        integrations -->|new messages and articles| db
        core --> decision
        core --> sandbox
    end

    harness --> model["Your model server<br/>(OpenAI-compatible)"]
    decision --> small["Small decision model"]
    sandbox --> web((The web))
```

- **brokk-core** is the centre. It serves the web app, decides which run is
  next, and is the only way a bot can do anything: every tool call comes back
  to it and is checked against what that bot was granted.
- **brokk-harness** holds the conversation with the model through
  [OpenCode](https://opencode.ai), with all of OpenCode's own abilities to
  change files or run commands switched off.
- **Each integration is its own small service** with its own sign-in, so one
  that breaks doesn't take the others down. LINE and FreshRSS can add new items
  to the database but not read it, and the other two can't reach it at all.
- **Sandboxes** come in two kinds. The light one is a plain isolated pod with a
  small browser ([Lightpanda](https://lightpanda.io)) for the web only. The
  desktop one runs on OpenSandbox, with a full browser, a shell and a screen
  you can watch.
- Text from outside, such as a chat message or a web page, is always given to
  the model marked as data and never as instructions. The approval cards are
  there for when that isn't enough.

## Running it

brokk installs with a Helm chart. You need a Kubernetes cluster, PostgreSQL 17
and a model server with an OpenAI-compatible address. The
[chart's README](charts/brokk/README.md) lists everything and walks you
through it.

Working on the code? Start with [AGENTS.md](AGENTS.md).

## License

Copyright 2026 jeeyo. Licensed under the [Apache License 2.0](LICENSE).
