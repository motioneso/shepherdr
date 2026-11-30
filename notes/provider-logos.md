# Provider logos in the Tasks panel (GENE-30)

A working row shows a small logo under its task number instead of the provider's name. The logo is drawn in the
provider's colour (notes/provider-colors.md); the hover says "Runs on <provider>". Files: `core/logos/<name>.svg`
(copied into the tasks mod by `bin/sync-shared`). Code: `core/providers.js` (`logo`, `MAKERS`, `modelOf`).

All icons were normalised to `fill="currentColor"` so one file takes any colour, and stripped of fixed width and height.

## OpenCode rows

OpenCode runs many makers' models. The row shows the maker's logo, picked from the model id (the agent's `--model`
or `-m` flag, else the task's `model`): DeepSeek, GLM (Zhipu), Kimi (Moonshot), Qwen, MiniMax, MiMo (Xiaomi). The hover
reads "Runs on OpenCode (<maker>)". An unknown or missing model, or a Claude, OpenAI or Gemini id left over from an
earlier agent, shows OpenCode's own logo. herdr-task starts OpenCode as plain `opencode`, so the model is only known
when the task itself names one.

## Sources and licences

| File | Used for | Source | Licence |
|---|---|---|---|
| claude.svg | claude | CodexBar `ProviderIcon-claude.svg` | MIT, Peter Steinberger |
| codex.svg | codex | CodexBar `ProviderIcon-codex.svg` | MIT, Peter Steinberger |
| antigravity.svg | agy (Gemini) | CodexBar `ProviderIcon-antigravity.svg` | MIT, Peter Steinberger |
| muse.svg | muse | CodexBar `ProviderIcon-muse.svg` | MIT, Peter Steinberger |
| opencode.svg | opencode, fallback | CodexBar `ProviderIcon-opencode.svg` | MIT, Peter Steinberger |
| deepseek.svg | DeepSeek models | CodexBar `ProviderIcon-deepseek.svg` | MIT, Peter Steinberger |
| zai.svg | GLM / Zhipu models | CodexBar `ProviderIcon-zai.svg` | MIT, Peter Steinberger |
| kimi.svg | Kimi / Moonshot models | CodexBar `ProviderIcon-kimi.svg` | MIT, Peter Steinberger |
| minimax.svg | MiniMax models | CodexBar `ProviderIcon-minimax.svg` | MIT, Peter Steinberger |
| mimo.svg | MiMo models | CodexBar `ProviderIcon-mimo.svg` | MIT, Peter Steinberger |
| qwen.svg | Qwen models | lobe-icons `packages/static-svg/icons/qwen.svg` | MIT, LobeHub |
| gemini.svg | not used yet | CodexBar `ProviderIcon-gemini.svg` | MIT, Peter Steinberger |

CodexBar files were read from `/Applications/CodexBar.app/Contents/Resources/` on abl10 (read only; v0.85.0), and its
licence is github.com/steipete/CodexBar `LICENSE`. CodexBar's own Qwen icon (`ProviderIcon-qwencloud.svg`) is not
Qwen's mark, so Qwen comes from lobe-icons (github.com/lobehub/lobe-icons, MIT). No package was added: single SVG
files only.

## Colours (OpenCode makers)

From CodexBar v0.85.0 `<Name>ProviderDescriptor.swift`: DeepSeek `#4D6BFE`, Z.ai `#E85A6A` (232,90,106), Kimi
`#FE603C`, MiniMax `#FE603C` (254,96,60), MiMo `#FF6900`, QwenCloud `#615CED`.
