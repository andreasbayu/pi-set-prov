# pi-set-prov

Manage Pi providers and search models by ID or display name without opening `/model`.

```sh
pi install npm:pi-set-prov
# Or install from GitHub instead:
pi install git:github.com/andreasbayu/pi-set-prov
```

Install only one copy. For development, use `~/.pi/agent/extensions/set-prov` instead of installing a package. Run `/reload` once after installing or changing extension code in an open session.

## Choose a model

```text
/set-model
/set-model <query>
/set-model <provider>/<model-id>
```

Type to filter, select a suggestion, and press Enter. The picker searches configured models, cached catalogs, and Pi's registry. A full reference selects the exact model; an ambiguous search opens the picker in the TUI. A successful selection sets the session model, saves the default for future sessions, and adds the model to `enabledModels` if that list is in use. Registry models do not need to be copied to `models.json` just to select them.

## Inspect or change token limits

Run `/set-model context show` to see the active model, the context window Pi is using, and the maximum output in tokens. When Pi has a usage estimate, the report also shows used and remaining tokens. This reads session state without contacting the provider or changing any settings.

```text
/set-model context 200k 16k
/set-prov my-gateway context 1.5M 32k
```

The first command edits **only the active model**. The second sets provider defaults for future additions and overwrites the limits of **all configured model entries** for that provider, including earlier manual edits. Omit the output limit to keep the existing value, capped at the new window. Both commands open input prompts when run without values in the TUI.

`k` means 1,000 and `m` means 1,000,000. Case does not matter; `1.5M` and `1_500_000` are equivalent. These limits tell Pi how to use the model; they do not increase the limits of the upstream service.

## Manage a provider

| Command | Action |
| --- | --- |
| `/set-prov` | Open the provider manager (or print an overview in RPC mode). |
| `/set-prov add` | Enter a provider ID, base URL, API type and credentials. |
| `/set-prov <id> edit` | Edit the connection, replace the configured key or remove it explicitly. |
| `/set-prov <id> reload` | Fetch the live model catalog. Add new IDs and update non-manual limits without pruning missing IDs. |
| `/set-prov <id> reload --preview` | Compare the live catalog to configured entries without saving. Shows model IDs and limits to add, limit changes, and configured IDs absent upstream that will be kept. |
| `/set-prov <id> active` | Switch to a model from this provider. |
| `/set-prov <id> models` | Browse, edit, add or remove configured model entries. |
| `/set-prov <id> delete` | Confirm deletion in the TUI; RPC requires `--yes`. Switch away from the active provider before deleting it. |

For large or frequently changing catalogs, use `reload --preview` before a merge. The preview shows up to 20 IDs and their proposed limits for new models, up to 20 limit changes with old and new values, plus total counts and up to eight sample IDs. Larger change lists are summarized. It does not write either catalog or model configuration. The TUI offers the same preview from provider details.

Provider IDs, actions and the `--preview` reload flag support tab completion. Outside the TUI, add a provider with `/set-prov add <id> <baseUrl> [api] [apiKey] [name]`. Prefer an environment reference (such as `$GATEWAY_KEY`) to typing a secret into command history.

## What changes live

Model and connection edits refresh Pi's registry in the current process. Updated limits apply to the active model; new credentials apply to subsequent requests, not requests already in flight. Discovery uses Pi's resolved provider credentials. If Pi has a stored login or a runtime key, that credential can take precedence over `models.json`. Editing a configured key does not overwrite a login; use Pi's authentication controls to change it. A provider's `reload` fetches its catalog; Pi's `/reload` loads extension code. They are different operations.

## Storage

Paths are relative to Pi's agent directory (`~/.pi/agent` by default):

- `models.json`: provider definitions, model entries and overrides. Catalog refreshes preserve manual limits.
- `settings.json`: default provider/model and enabled model references.
- `set-prov/catalog.json`: the last successful catalog response, normalized by model ID.
- `set-prov/state.json`: the selected provider and provider defaults.

Writes to `models.json` and `settings.json` keep a `.bak` copy. Treat the backups as sensitive if your configuration contains literal keys.

## Test

Run `python3 tests/live.py` with Pi on `PATH`. The test uses an isolated agent directory and a loopback HTTP server.
