# ctx-meters

1 line of meters above the prompt in the Claude desktop app's Code tab:

- Context window used. The label counts compactions: Context-0, Context-1, ...
- Plan limits (weekly, per model), with 1 reset countdown when they reset together
- The limits come from the desktop app's usage card. Open chats share 1 lookup a minute through the mod's store, so the Fable bar draws in every chat (empty until the first lookup lands)

Refreshes every 60 seconds. Nothing else.

## Install

In the Code tab of the Claude desktop app:

```
/plugin marketplace add sfjchen/ctx-meters
/plugin install ctx-meters@jchen-mods
```

Desktop app only. The terminal version of Claude Code doesn't show it.

## Credit

Trimmed from centminmod/desktop-statusline v0.2.0 (MIT).
