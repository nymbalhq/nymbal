---
'@nymbalhq/types': minor
'@nymbalhq/platform': minor
'@nymbalhq/ai-anthropic': minor
'@nymbalhq/ai-openai': minor
'@nymbalhq/admin': minor
---

The assistant runs no tool call from a reply the AI provider declined or cut short, says which happened, and leaves a declined question out of the conversation. `ChatStopReason` gains `refusal`. "Enhance with AI" asks for the text alone, refuses a cut or declined text (502) and shows its error under the button.
