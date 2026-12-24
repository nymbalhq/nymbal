---
'@nymbalhq/ai-openai': minor
'@nymbalhq/ai-anthropic': minor
'@nymbalhq/platform': minor
---

Breaking: the AI provider's address (`baseUrl`) is set in `nymbal.config.ts` only, so an admin session cannot send the API key to another host. If you saved one in the admin's Settings (Ollama, vLLM, a gateway), set `commerce.ai.config.baseUrl` before you upgrade: the saved one is no longer used, and the store's prompts and customer data, with the key, would go to the provider's own API.
Upgrade the AI package together with the platform: an older one still takes the saved address.
The log and `nymbal doctor` name a saved setting the current provider does not have, and the command that removes it.
