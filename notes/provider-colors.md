# Provider names and colours in the Tasks panel (GENE-23, dot colour reverted in GENE-25)

A working task's dot stays the plain working amber. A working row shows its provider's name under the task number,
in the provider's colour, and the dot's hover says "Runs on <provider>". The provider is the CLI the task's latest agent
actually runs (herdr-task's `agents[-1].agent`), so "auto" is already resolved. Code: `core/providers.js`.

## Colours

| CLI | Shown as | Colour | CodexBar source |
|---|---|---|---|
| claude | Claude | `#CC7C5E` (204,124,94) | `ClaudeProviderDescriptor.swift`, `color:` |
| agy | Gemini (hover: Antigravity (Gemini)) | `#60BA7E` (96,186,126) | `AntigravityProviderDescriptor.swift`, `color:` |
| codex | Codex | `#49A3B0` (73,163,176) | `CodexProviderDescriptor.swift`, `color:` |
| muse | Muse | `#0668E1` (6,104,225) | `MuseProviderDescriptor.swift`, `color:` |
| opencode | OpenCode | `#3B82F6` | `OpenCodeProviderDescriptor.swift`, `color:` |

Source: github.com/steipete/CodexBar, tag v0.85.0, `Sources/CodexBarCore/Providers/<Name>/<Name>ProviderDescriptor.swift`.
The installed app on the Mac is 0.85.0 (`/Applications/CodexBar.app`), so these are its colours. The app's
resources hold only monochrome icons, and its settings files hold no colours: the values are compiled into the app.
CodexBar has one colour per provider for both light and dark, so the same value is used in both themes.

## Why the provider name also shows under the task number

- Muse `#0668E1` and OpenCode `#3B82F6` are two blues that are hard to tell apart at 14px.
- Antigravity's green `#60BA7E` sits next to the ready green (`#30A46C` / `#3DD68C`).
- Claude's terracotta `#CC7C5E` sits between the working amber and the needs-you red.

Those clashes are why the dot went back to amber in GENE-25. The name stays, so the provider is still readable at a glance.
