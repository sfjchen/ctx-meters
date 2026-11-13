# ctx-meters

A 2x2 grid of meters above the prompt in the Claude desktop app's Code tab:

- Context window used. The label counts compactions: Context-0, Context-1, ...
- 5-hour and weekly plan limits, with reset countdowns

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
