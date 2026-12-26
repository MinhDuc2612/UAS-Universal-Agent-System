# Provider sign-in

UAS uses official sign-in flows and the OS keychain. It never drives Claude Code or Codex, scrapes browser sessions, or reuses another app's tokens. A locked way cannot be turned on from the dashboard or config.

Every provider shows every way to add it. A way that is not allowed still shows, locked, with a note. Signing in never turns a provider on: turn it on after you sign in (`uas provider on <id>` or the switch in **Settings › Providers**).

## Ways to add a provider

| Way | What you do | Cost |
| --- | --- | --- |
| `key` | Paste an API key in **Settings › Providers** (saved in `~/.uas/.env`, mode 0600) or set it in your shell | Counted per token |
| `plan` | Sign in with a paid plan. Tokens go to the OS keychain | Your plan's limits |
| `key-sign-in` | Sign in. The provider gives UAS an API key (OpenRouter) or a token that expires (Hugging Face) | Counted per token |
| `cloud` | Use the official cloud CLI or a supported key | Your cloud bill |
| `local` | Nothing. Runs on this machine | Free |
| `custom` | Give a URL (OpenAI or Anthropic format) and a key | Counted per token |

## Current support

| Provider | Way | State |
| --- | --- | --- |
| Anthropic | `key` | Works |
| Anthropic | `plan` (Claude Pro/Max) | Locked: Anthropic's terms do not allow other apps. Use a key. |
| OpenAI | `key` | Works |
| OpenAI | `plan` (ChatGPT Plus/Pro, "Sign in with ChatGPT") | Works. See below. |
| Google | `key` (Gemini API) | Works |
| Google | `plan` (Gemini) | Locked: Google allows only approved coding-app partners. Use a key. |
| GitHub | `plan` (Copilot) | Copilot CLI sign-in and the optional Copilot SDK. Off by default. |
| OpenRouter | `key` and `key-sign-in` | Works. See below. |
| Hugging Face | `key` and `key-sign-in` | Key works. Sign-in is locked until the UAS owner makes the Hugging Face app (see below). |
| xAI | `key` | Works |
| xAI | `plan` (SuperGrok) | Locked: xAI has no official way for other apps. Use a key. |
| Moonshot AI (Kimi) | `key` (Kimi API and Kimi Code) | Works |
| Mistral | `key` | Works |
| Mistral | `plan` | Locked: Mistral's sign-in is for its own CLI only. Use a key. |
| DeepSeek | `key` | Works |
| MiniMax | `key` | Works |
| Z.ai | `key` | Works |
| Z.ai | `plan` (GLM Coding Plan) | Locked: plan keys only in the tools Z.ai lists. Use a key. |
| Alibaba Cloud | `key` (Qwen, Model Studio) | Works |
| Alibaba Cloud | `plan` (Qwen) | Locked: the free sign-in closed on 2026-04-15. Use a key. |
| Azure OpenAI, Gemini and Claude on Vertex AI, Claude on Bedrock | `cloud` | Configure the endpoint and models before enabling. |
| Ollama | `cloud` | Use the official cloud CLI or a supported key | Your cloud bill |
| `local` | Works |
| Any OpenAI- or Anthropic-format server | `custom` | Works |

GitHub Models closed on 2026-07-30; use another provider.

## ChatGPT plan

1. Sign in: `uas auth login chatgpt`, or **Settings › Providers › ChatGPT plan › Sign in**. Your browser opens OpenAI's page.
2. Turn it on: `uas provider on chatgpt`.
3. Use a model name with the `chatgpt/` prefix, for example `uas run --model chatgpt/gpt-6.2-sol "explain this repo"`.
   OpenAI retires plan models over time. If you get "model is not supported when using Codex with a ChatGPT account", pick a current model from <https://learn.chatgpt.com/docs/models>.

- Use counts against your ChatGPT plan, not money. When the plan limit is reached, UAS stops and links to <https://chatgpt.com/settings/usage>. It does not switch to another provider by itself.
- On the first sign-in, UAS registers itself with OpenAI. It keeps the app ID OpenAI gives it in the keychain (`chatgpt-client`) and uses it again next time.
- Sign out: `uas auth logout chatgpt`. UAS cancels the sign-in at OpenAI and deletes the tokens.
- If sign-in fails with `invalid_client`, OpenAI may want to approve UAS first ([request a client ID](https://developers.openai.com/siwc/request-client-id)). Please report it.

## OpenRouter

One provider, two ways:

- **Key:** paste it in **Settings › Providers › OpenRouter › Set key**, or set `OPENROUTER_API_KEY` in your shell.
- **Sign in:** `uas auth login openrouter`. OpenRouter makes a key named "UAS", and UAS saves it in the OS keychain. Add `--save-to env` to save it in `~/.uas/.env` instead.

UAS uses the shell or `.env` key first, then the keychain key. It keeps one copy only.

Turn it on with `uas provider on openrouter`. Model names start with `openrouter/`, for example `openrouter/anthropic/claude-sonnet-4.5`. UAS counts cost from OpenRouter's published per-token prices. Models without a fixed price (for example `openrouter/auto`), and calls made while the price list cannot load, are counted as $0. To cover them, add an entry under `prices` in your config, using the prefixed model name. Prices are USD per million tokens:

```json
{ "prices": { "openrouter/openrouter/auto": { "inputPerMTokens": 3, "outputPerMTokens": 15 } } }
```

Sign out with `uas auth logout openrouter`. This deletes the keychain copy. The key still works at OpenRouter until you cancel it at <https://openrouter.ai/keys>.

## Key presets

Paste the key in **Settings › Providers › <provider> › Set key**, or set the variable in your shell. Then turn the row on (`uas provider on <id>`). Model names start with the row id.

| Row id | Key variable | Base URL | Model example | Prices |
| --- | --- | --- | --- | --- |
| `hf` | `HF_TOKEN` | `https://router.huggingface.co/v1` | `hf/deepseek-ai/DeepSeek-V4.1-Flash:cheapest` | From Hugging Face |
| `xai` | `XAI_API_KEY` | `https://api.grok.com/v1` | `xai/grok-4.7` | From xAI |
| `moonshot` | `MOONSHOT_API_KEY` | `https://api.moonshot.ai/v1` | `moonshot/kimi-k3.1-pro` | Your `prices` |
| `kimi-code` | `KIMI_CODE_API_KEY` | `https://api.kimi.ai/coding/v1` | `kimi-code/k3.1-pro` | $0: uses your Kimi membership |
| `mistral` | `MISTRAL_API_KEY` | `https://api.mistral.ai/v1` | `mistral/mistral-large-latest` | Your `prices` |
| `deepseek` | `DEEPSEEK_API_KEY` | `https://api.deepseek.com/v1` | `deepseek/deepseek-flash` | Your `prices` |
| `minimax` | `MINIMAX_API_KEY` | `https://api.minimax.io/v1` | `minimax/MiniMax-M4` | Your `prices` |
| `zai` | `ZAI_API_KEY` | `https://api.z.ai/api/paas/v4` | `zai/glm-5.4` | Your `prices` |
| `qwen` | `DASHSCOPE_API_KEY` | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `qwen/qwen4-max` | Your `prices` |

- Kimi documents no variable for a Kimi Code key (its CLI's `KIMI_API_KEY` is the Moonshot platform key), so UAS uses `KIMI_CODE_API_KEY`. A Kimi Code key uses your membership quota. When the quota runs out, Kimi answers HTTP 429 and the call stops. The error says "If your plan limit is reached, see https://www.kimi.com/code." so you can check your usage there. UAS does not retry and does not switch to another provider by itself.
- UAS sends its own name as the User-Agent (`UAS/<version>`), never another app's.
- If you made a custom endpoint with one of these ids before, it is now the preset. Its `baseUrl` and `apiKeyEnv` still apply. The configured name can still appear in Settings. The preset ignores `models` and `modelMap`. Model names now take the `<id>/` prefix (`xai/grok-4.7`).

### Prices

OpenRouter, Hugging Face and xAI publish prices in their model lists, and UAS counts cost from them. For every other preset, add your own `prices` with the prefixed model name (USD per million tokens). A model with no known price counts as $0, and nothing is blocked. For variable rates, use the peak price. The numbers below are only an example: copy the provider's current prices.

```json
{
  "prices": {
    "deepseek/deepseek-flash": { "inputPerMTokens": 0.27, "outputPerMTokens": 1.1 },
    "zai/glm-5.4": { "inputPerMTokens": 0.6, "outputPerMTokens": 2.2 }
  }
}
```

Long-context and cached-token prices are not used.

### Regions

Qwen keys work in one region only. Moonshot and Kimi Code have China hosts too. Set the row's `baseUrl` in `~/.uas/config.json`:

```json
{ "providers": { "qwen": { "enabled": true, "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1" } } }
```

- Qwen: Singapore (default) `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`; Beijing `https://dashscope.aliyuncs.com/compatible-mode/v1`; or your workspace host `https://{WorkspaceId}.{region}.maas.aliyuncs.com/compatible-mode/v1` (the DashScope domain gets no new features after 2026-09-30).
- Moonshot China: `https://api.moonshot.cn/v1`. Kimi Code China: `https://api.kimi.com/coding/v1`.

## Hugging Face

Two ways on one row:

- **Key:** make a fine-grained token with "Make calls to Inference Providers" at <https://huggingface.co/settings/tokens>. Paste it in Settings, or set `HF_TOKEN`.
- **Sign in:** `uas auth login hf`, or **Settings › Providers › Hugging Face › Sign in**. This way is locked until the UAS owner makes the Hugging Face app (next section). Testers can set `UAS_HF_CLIENT_ID=<app id>`.

The sign-in gives a token that expires, so it stays in the OS keychain. UAS checks expiration before each call and refreshes when needed, and a refresh needs the app ID. If the app ID is not set (a tester who dropped `UAS_HF_CLIENT_ID`), an expired token cannot refresh: it fails with `invalid_grant` and UAS removes it. Then sign in again with `uas auth login hf`, or set `HF_TOKEN`. `--save-to env` is refused: for `.env`, make an access token and set `HF_TOKEN`. UAS uses `HF_TOKEN` (shell or `.env`) first, then the sign-in. Saving a key in Settings signs you out of the sign-in.

Model names: `hf/<org>/<model>`, with an optional suffix:

| Suffix | Who serves it | Price UAS counts |
| --- | --- | --- |
| `:<provider>` (for example `:novita`) | That provider | That provider's price |
| `:cheapest` | The cheapest live provider | The lowest live price |
| `:fastest` | The fastest live provider | The highest live price |
| none | Hugging Face picks | The highest live price, so spend limits never under-count |

Use is paid from your Hugging Face credits. Check your Hugging Face account for available credits.

Sign out with `uas auth logout hf`. UAS requests revocation at Hugging Face and deletes the local copy even if revocation fails. You can also remove UAS at <https://huggingface.co/settings/connected-applications>.

## For the UAS owner: make the Hugging Face app

Not needed before building. Until it is done, Hugging Face sign-in shows locked and `HF_TOKEN` works.

1. Sign in to huggingface.co as the UAS owner.
2. Open <https://huggingface.co/settings/applications/new>.
3. Name `UAS`; homepage: the UAS repo URL; logo optional.
4. Scopes: tick only `inference-api`.
5. Redirect URLs: add `http://127.0.0.1/callback` and `http://localhost/callback` (no port: Hugging Face accepts any loopback port).
6. Choose **no client secret** (a public app). If the app gets a secret anyway, delete it in the app settings, and the app then works as a public app.
7. Save, and copy the client ID. It is public and may be committed.
8. Test without a code change: `UAS_HF_CLIENT_ID=<id> uas auth login hf`, then `uas provider on hf` and one `uas run --model hf/<model> "hello"`.
9. Put the ID in `HF_CLIENT_ID` in `src/intelligence/providers/subscription.ts` (a one-line PR).

Form labels may vary.

## Google: Gemini plan

Google allows plan sign-in only through approved coding-app partners ([details](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)). UAS is not an approved partner. Do not reuse an Antigravity login or an unofficial proxy. Use a Gemini API key.

## Cloud sign-ins

**Prices you do not set count as $0.** Your cloud still bills you. Add USD per million token prices in `prices` using the prefixed model name, for example `bedrock/anthropic.claude-sonnet-5`. UAS cannot enforce a spend limit for unknown prices.

Install your provider's official CLI on the machine running UAS. Verify which executable your PATH selects. In Settings, save the fields, copy the sign-in command and run it in a terminal on that machine. Use **Check sign-in** to verify CLI credentials. This does not test model permissions or keys. You can also use `uas auth login <id>` and `uas auth check <id>`. If login needs an account choice, run the printed command directly. Login and check leave the switch unchanged. `uas auth logout <id>` prints the cloud's logout command for you to run if appropriate. It affects your other tools too.

Each row takes a comma-separated list of allowed model IDs without the prefix. Set a field with `uas provider set <id> <field> <value>` or clear it with an empty string. Credentials come from your shell or the UAS environment file, then the OS keychain, then CLI sign-in. Use **Set key** for a supported key. Never put a credential in the fields or in config.json.

### Azure OpenAI

Install the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli), request **Cognitive Services OpenAI User**, and deploy a [supported model](https://learn.microsoft.com/azure/ai-foundry/openai/concepts/models). Use your resource origin and deployment name.

```sh
uas provider set azure endpoint https://my-resource.openai.azure.com
uas provider set azure models my-deployment
uas auth login azure
uas provider on azure
uas run --model azure/my-deployment "Say hello"
```

The default API is chat. Set `api` to `responses` for Responses. The default Entra scope is `https://cognitiveservices.azure.com/.default`. Some deployments need `https://ai.azure.com/.default` in `scope`. For a key use `AZURE_OPENAI_API_KEY`.

### Google Vertex AI

Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install), enable Vertex AI and request `roles/aiplatform.user`. Select a [model available in your location](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations). Enable Claude access in Model Garden for `vertex-claude`.

```sh
gcloud auth login
uas provider set vertex project my-project
uas provider set vertex models my-gemini-model
uas auth check vertex
uas provider on vertex
uas run --model vertex/my-gemini-model "Say hello"
```

Repeat with `vertex-claude` and your Claude model ID. Both rows default to `location` of `global`. For Gemini express mode, set `UAS_VERTEX_API_KEY` instead of a project. Claude requires the CLI and project.

### Amazon Bedrock

Install the [AWS CLI](https://aws.amazon.com/cli/), configure an SSO profile with `aws configure sso`, and request `bedrock-mantle:CreateInference` for an [available model](https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html).

```sh
uas provider set bedrock region us-east-1
uas provider set bedrock profile work-sso
uas provider set bedrock models anthropic.claude-sonnet-5
uas auth login bedrock
uas provider on bedrock
uas run --model bedrock/anthropic.claude-sonnet-5 "Say hello"
```

Leave `profile` empty to use the AWS CLI default. The default host is `bedrock-mantle.<region>.api.aws`. To try the runtime endpoint set `baseUrl` to `https://bedrock-runtime.us-east-1.amazonaws.com/anthropic` with your region. Verify your model and signing support there. For a key use `AWS_BEARER_TOKEN_BEDROCK`.

## GitHub: Copilot

**Check [GitHub billing](https://github.com/settings/billing) before enabling this plan.** UAS records $0 for flat plans. GitHub counts AI credits and can charge for additional usage. To avoid extra charges, keep your additional-usage budget at $0 with spending blocked. Check your organization's policy if someone else controls the budget.

1. Install [Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) with `npm install -g @github/copilot`, `brew install --cask copilot-cli` or `winget install GitHub.Copilot`. The UAS install includes the optional SDK and its matching runtime (about 270 MB on Apple silicon). If the row is locked for a missing SDK, run `npm install` in the UAS directory with optional dependencies enabled. Building from source needs the SDK types.
2. Run `uas auth login copilot` in a terminal. UAS runs `copilot login` and checks the SDK's sign-in separately. This leaves the provider switch unchanged. There is no dashboard login or UAS credential copy. Use a working OS credential store because the CLI can otherwise fall back to a file.
3. If verification fails, the isolated SDK may be unable to read the CLI login. Version 2.0.16 sets `COPILOT_DISABLE_KEYTAR=1` in empty mode and uses a separate home. You can supply a personal fine-grained token with **Copilot Requests** permission through `COPILOT_GITHUB_TOKEN` in the UAS process environment. Run the login command again to verify. With that variable set, UAS skips CLI login. Keep its value out of config, shell history and logs.
4. Run `uas provider on copilot`, then `uas models | grep copilot/`. Choose an available model with `--model copilot/<id>`. Examples include `copilot/claude-sonnet-4.5`, `copilot/gpt-5.4` and `copilot/auto`. Availability depends on plan and policy. Use `uas auth list` or Settings to check status. The server caches status for five minutes while enabled.
5. To disconnect UAS, run `uas provider off copilot`. The command `uas auth logout copilot` only prints instructions. To sign out of the shared CLI, run `copilot`, then `/logout`. Unset the token variable if used and restart affected processes. Revoke the grant under [GitHub applications](https://github.com/settings/applications) or revoke the personal token in GitHub settings.

UAS turns off all Copilot tools and built-in agents. UAS handles approval and execution of external tool calls. A tool list mismatch locks the row. Investigate the audit entry and SDK version before restarting. Copilot receives a text transcript on replay. Images become placeholders. The SDK manages sampling and ignores UAS temperature, output token limits and stop sequences. A plan-limit response stops the request and blocks further attempts on that router for one hour.

### Manual verification with a Copilot plan

- Check that `@microsoft/copilot-sdk` and the matching platform package are installed. Confirm `uas provider list` shows the plan off before and after login. Enable it and list models.
- Ask an available model to read package.json and report the version. Check UAS approvals, `tool.call` and `dlp.decision` for api.githubcopilot.com. Look for unexpected `policy.violation` events. With no shell tool available, ask for a directory listing via shell and check that no command runs.
- Use a synthetic SSN such as `123-45-6789` with default DLP. Confirm the prompt is blocked. Check that the completed session is gone from `~/.uas/copilot/session-state`.
- Check AI usage on GitHub. If the allowance is already exhausted with extra spending blocked, verify the stop and billing link. Do not spend credits just to reach the limit. Verify the logout hint and turn the row off.

### Sources for the pinned integration

| Topic | Source and scope |
| --- | --- |
| Installation and runtime | [SDK 2.0.16](https://github.com/microsoft/copilot-sdk/releases/tag/v2.0.16), [npm package](https://www.npmjs.com/package/@microsoft/copilot-sdk/v/2.0.16) and [Node prerequisites](https://github.com/microsoft/copilot-sdk/blob/main/nodejs/README.md) cover Node compatibility, native dependencies and the bundled platform runtime. |
| Process and tools | [SDK v2 changes](https://github.com/microsoft/copilot-sdk/blob/main/docs/v2-breaking-changes.md) and the installed SDK's `dist/types.d.ts` describe spawned stdio, empty mode, system prompt replacement and tool filters. Check `dist/client.js` for the child environment. |
| History, models and limits | The SDK's `dist/generated/rpc.d.ts` and `dist/generated/session-events.d.ts` define prompt replay, pending external calls, model policy, token limits, usage and error events. |
| Authentication | [SDK authentication](https://docs.github.com/en/copilot/how-tos/copilot-sdk/auth/authenticate) and [CLI authentication](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli) cover token precedence, permission and storage. UAS filters inherited credentials. |
| Billing | [Individual billing](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing) and [AI usage](https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage) explain included credits, additional usage and monitoring. |
