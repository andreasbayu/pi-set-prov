# pi-set-prov

[![npm version](https://img.shields.io/npm/v/pi-set-prov.svg)](https://www.npmjs.com/package/pi-set-prov)
[![license](https://img.shields.io/github/license/andreasbayu/pi-set-prov.svg)](LICENSE)

Provider and model manager for Pi. It edits Pi's own configuration (`models.json` and `settings.json`), discovers live provider catalogs, and provides a fast fuzzy model selector that stays responsive with tens of thousands of models.

## Install

Install from npm:

```bash
pi install npm:pi-set-prov
```

Or install directly from GitHub:

```bash
pi install git:github.com/andreasbayu/pi-set-prov
```

After installing or updating while Pi is running, execute `/reload`.

For local development, place this directory in `~/.pi/agent/extensions/set-prov` and run `/reload` after changing the source.

## Commands

### `/set-prov`

Manage providers and their models.

```text
/set-prov
/set-prov add
/set-prov <provider> [active|reload|models|context|edit|delete]
```

- `/set-prov` opens the provider manager in the TUI, or prints an overview outside the TUI.
- `/set-prov add` opens an interactive add-provider flow in the TUI. Outside the TUI:

  ```text
  /set-prov add <id> <baseUrl> [api] [apiKey] [name]
  ```

  `api` defaults to `openai-completions`. `apiKey` accepts a literal key, `$ENV_VAR`, `${ENV_VAR}`, or `!command`.

- `/set-prov <provider>` opens that provider's detail screen in the TUI, or prints its summary outside the TUI.
- `/set-prov <provider> active` selects the provider as active and activates its current/preferred model.
- `/set-prov <provider> reload` fetches the provider's live model catalog, updates the cache, adds newly discovered models to `models.json`, and refreshes limits for non-manual entries.
- `/set-prov <provider> models` opens the model manager in the TUI, or lists configured models outside the TUI.
- `/set-prov <provider> context` opens the context-window prompt in the TUI. Outside the TUI:

  ```text
  /set-prov <provider> context <contextWindow> [maxTokens]
  ```

  Token counts accept `k` and `m` suffixes (for example `256k`, `1m`, `1.5M`) as well as underscores (`256_000`). The values are applied to every configured model of the provider and stored as defaults for models added later. When the active model belongs to that provider, the change is pushed to the current session immediately (no `/reload` needed).

- `/set-prov <provider> edit` opens the provider editor in the TUI.
- `/set-prov <provider> delete` opens a confirmation in the TUI. Outside the TUI pass `--yes` to delete.

Provider ids complete after `/set-prov `. After a provider id, subcommands (`active`, `reload`, `models`, `context`, `edit`, `delete`) complete from the live provider list.

### `/set-model`

```text
/set-model [query]
/set-model context [contextWindow] [maxTokens]
```

Find a model and activate it, or change the context window of the currently active model.

- `/set-model context 256k [32k]` updates the active model's `contextWindow` and optional `maxTokens` immediately. Token counts accept `k` and `m` suffixes (`128k`, `1m`, `1.5M`) and underscores. In the TUI, `/set-model context` without values opens input prompts prefilled with the current limits. The change marks the model `manual` so catalog reloads preserve it.
- In the TUI, `/set-model` opens a fuzzy model picker. Typing filters immediately across configured models, cached catalog models, and Pi registry models.
- Argument completion also shows matching models while typing `/set-model <query>` and offers the `context` subcommand. Press Enter on a completion to select it.
- `/set-model provider/model` or an exact model id resolves directly.
- A unique fuzzy match is selected automatically; an ambiguous query opens the picker in the TUI (outside the TUI it lists suggestions).
- Selecting a model activates it, saves it as Pi's default model, adds it to `enabledModels` when that list is in use, and adds it to `models.json` if it existed only in the catalog or registry.

The model index is cached against the modification stamps of `models.json`, `settings.json`, `state.json`, and `catalog.json`, so repeated keystrokes do not rebuild it.

## TUI screens

- **Providers**: browse all configured and catalog-only providers, jump to the active provider, add a provider, or open provider details.
- **Provider**: activate, reload, edit connection settings, set limits for all models, add models manually, or delete.
- **Models & context**: reload, set provider-wide context/output limits, add models from the discovered catalog, add a model manually, or open a model.
- **Model**: activate, set context window, set max output tokens, toggle reasoning and image input, rename, or remove. Prompts accept `k`/`m` units, and changes to the active model are applied to the current session immediately.
- **Model picker**: fuzzy search with keyboard navigation, paging, and active/current indicators.

All screens use Pi overlay components and support `↑`/`↓`, `Enter`, `Esc`, typing to filter, and paging keys.

## Files

The plugin writes only to Pi's agent directory (`~/.pi/agent`, or `$PI_CODING_AGENT_DIR` when set):

| File | Purpose |
| --- | --- |
| `models.json` | Providers and configured models. Written atomically with a `.bak` copy. |
| `settings.json` | Default provider/model and `enabledModels` updates. Written atomically with a `.bak` copy. |
| `set-prov/catalog.json` | Cached discovered model catalogs per provider, including fetch time, endpoint, and parsed metadata. |
| `set-prov/state.json` | Plugin state: active provider and provider-wide default limits. |

## Discovery

`reload` derives endpoint candidates from the provider's `baseUrl` and API type, sends the resolved API key/headers, and parses common model list formats. For gateways that expose rich metadata it maps:

- `input_token_limit` / `context_window` / `context_length` to `contextWindow`
- `max_output_tokens` / `max_tokens` to `maxTokens`
- `modality` / `input_modalities` / `input` to text/image input
- `reasoning_levels` / reasoning flags to `reasoning` and `thinkingLevelMap`
- `pricing` to per-million-token cost
- `upstream_label` / display names to `name`

Existing model entries keep their manual values. Each model carries a `limitSource` marker:

- `detected`: limits came from discovery and are refreshed by later reloads.
- `default`: limits were filled with fallbacks and can be refreshed.
- `manual`: limits were set through this plugin; reloads preserve them.

Setting a provider-wide context window marks its models `manual` and stores the values as provider defaults, so reloads keep the configured context while new models inherit it.
