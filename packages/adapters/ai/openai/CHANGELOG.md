# @nymbalhq/ai-openai

## 0.4.1

### Patch Changes

- 4870b86: Published again from a protected environment. No change in behaviour.

## 0.4.0

### Minor Changes

- da6a66c: Breaking: the AI provider's address (`baseUrl`) is set in `nymbal.config.ts` only, so an admin session cannot send the API key to another host. If you saved one in the admin's Settings (Ollama, vLLM, a gateway), set `commerce.ai.config.baseUrl` before you upgrade: the saved one is no longer used, and the store's prompts and customer data, with the key, would go to the provider's own API.
  Upgrade the AI package together with the platform: an older one still takes the saved address.
  The log and `nymbal doctor` name a saved setting the current provider does not have, and the command that removes it.
- e71fd74: The assistant runs no tool call from a reply the AI provider declined or cut short, says which happened, and leaves a declined question out of the conversation. `ChatStopReason` gains `refusal`. "Enhance with AI" asks for the text alone, refuses a cut or declined text (502) and shows its error under the button.

## 0.3.2

### Patch Changes

- 1eead46: `nymbal add ai openai` now says to set `commerce.ai.config.model` (the store does not start without it) and how to point `baseUrl` at an OpenAI-compatible server.
- f5bfc9a: A provider package can declare a secret optional when another setting is set (`optionalWith` on a `settings` entry).
  `@nymbalhq/ai-openai` works with Ollama, vLLM and other keyless OpenAI-compatible servers at a `baseUrl` without a dummy `apiKey`, and sends no `Authorization` header when it has no key.
  A keyless host needs this release of `@nymbalhq/platform` too; with an older kernel the slot stays not configured.

## 0.3.1

### Patch Changes

- a1a4870: A provider error that echoes your API key next to a longer key that begins with it no longer passes the rest of that key on in the error message.

## 0.3.0

### Minor Changes

- c347277: Breaking: a spent credit balance or quota is now `adapter.quota_exceeded` and an overloaded provider (529) `adapter.overloaded`; code that branched on `adapter.invalid_request`, `adapter.rate_limited` or `adapter.unavailable` for these must check the new codes, and an AI adapter certified with @nymbalhq/contract-tests must reject a 529 with `adapter.overloaded`.
  AI errors also carry the provider's own message (up to 200 characters, keys and the conversation removed), so "anthropic answered 400" reads why.

### Patch Changes

- 5b51750: Anthropic requests cache the tool definitions and system prompt for later conversations too, so a new assistant conversation reads them from the cache instead of paying to write them again.
  Chat `usage` adds `cacheReadTokens` and `cacheWriteTokens` where the provider reports them (OpenAI: cached prompt tokens), and `nymbal eval assistant` prints token usage per run and in total, also in `--json`.

## 0.2.0

### Minor Changes

- 071e340: The admin's assistant sends a customer's email, phone, street lines and postcode to the AI provider as placeholders (`[email-1]`) and shows you the real values; choose the fields in `agents.assistant.mask` (`[]` turns it off). `nymbal doctor` names the AI host and what it receives.

## 0.1.0

### Minor Changes

- d441055: `AiAdapter.chat(messages, { system, maxTokens })` on Anthropic and the new `@nymbalhq/ai-openai` (`config: { model, baseUrl? }`, any OpenAI-compatible server).
  A custom ai adapter must now add `chat()`; `nymbal test:contracts --package` certifies it.
  Each call makes one attempt within `timeoutMs` (60 s by default) and throws an `AdapterError` that never carries the key.
- 061bc68: `chat()` takes `tools` and a `signal` and answers `toolCalls`, and `chatStream()` streams the answer, on Anthropic and OpenAI. A custom ai adapter's `chat()` must now return `toolCalls` (`[]` when none).
  `@nymbalhq/ai-openai` sends `max_completion_tokens` to api.openai.com and `max_tokens` to any other host; `tokenField` in its config overrides it.
  Anthropic requests no longer go through `@anthropic-ai/sdk`, so `DEBUG=true` prints neither the key nor the conversation.

### Patch Changes

- 853d563: Every package has a README on npm. `nymbal mcp` now passes on the name and version of the MCP host that connected, so proposals, carts and orders record that agent rather than a generic client.
  `create-nymbal-app` ends by naming where to report a problem.
