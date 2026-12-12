import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { LlmUnavailableError, modelFor } from "./llm.js";
/**
 * Claude via the official SDK. Credentials resolve the SDK's usual way
 * (ANTHROPIC_API_KEY, or AI_API_KEY when set). Schema requests use structured
 * outputs (messages.parse + zodOutputFormat), so the reply is validated JSON.
 */
export class AnthropicProvider {
    cfg;
    name = "anthropic";
    client;
    constructor(cfg) {
        this.cfg = cfg;
        this.client = cfg.apiKey ? new Anthropic({ apiKey: cfg.apiKey }) : new Anthropic();
    }
    async complete(req) {
        const model = modelFor(this.cfg, req.tier);
        const content = [];
        for (const img of req.images ?? []) {
            if (img.mediaType === "application/pdf") {
                content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: img.base64 } });
            }
            else {
                content.push({
                    type: "image",
                    source: { type: "base64", media_type: img.mediaType, data: img.base64 },
                });
            }
        }
        content.push({ type: "text", text: req.user });
        const base = {
            model,
            max_tokens: req.maxTokens ?? 4000,
            // Stable system prompt first, so repeated calls hit the prompt cache.
            system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
            messages: [{ role: "user", content }],
            output_config: { effort: req.tier === "fast" ? "low" : "medium" },
        };
        try {
            if (req.schema) {
                const res = await this.client.messages.parse({
                    ...base,
                    output_config: { ...base.output_config, format: zodOutputFormat(req.schema) },
                });
                if (res.stop_reason === "refusal")
                    return this.result(res, null);
                return this.result(res, res.parsed_output ?? null);
            }
            const res = await this.client.messages.create(base);
            return this.result(res, null);
        }
        catch (err) {
            if (err instanceof Anthropic.AuthenticationError)
                throw new LlmUnavailableError("Anthropic credentials missing or invalid.");
            if (err instanceof Anthropic.RateLimitError)
                throw new LlmUnavailableError("Anthropic rate limit reached.");
            throw err;
        }
    }
    result(res, data) {
        const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
        return { text, data, model: res.model, provider: this.name, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
    }
}
//# sourceMappingURL=llmAnthropic.js.map