import * as z from "zod/v4";
import { LlmUnavailableError, extractJson, modelFor } from "./llm.js";
/**
 * Any OpenAI-compatible /chat/completions endpoint, called over plain HTTP so
 * no vendor SDK is needed: OpenAI (https://api.openai.com/v1), Gemini
 * (https://generativelanguage.googleapis.com/v1beta/openai), Groq, OpenRouter,
 * or a local Ollama (http://127.0.0.1:11434/v1, no key, ₹0).
 *
 * Schema requests ask for json_schema output and validate the reply with zod;
 * servers that ignore response_format still work via extractJson.
 */
export class OpenAICompatibleProvider {
    cfg;
    name = "openai-compatible";
    constructor(cfg) {
        this.cfg = cfg;
        if (!cfg.baseUrl)
            throw new Error("AI_BASE_URL is required for AI_PROVIDER=openai-compatible");
        if (!cfg.model)
            throw new Error("AI_MODEL is required for AI_PROVIDER=openai-compatible");
    }
    async complete(req) {
        const model = modelFor(this.cfg, req.tier);
        // /chat/completions takes images only. Never drop a PDF silently: the caller
        // treats this as "no model" and hands the document to a person.
        const unsupported = (req.images ?? []).find((i) => !i.mediaType.startsWith("image/"));
        if (unsupported)
            throw new LlmUnavailableError(`${unsupported.mediaType} is not supported by the OpenAI-compatible endpoint.`);
        const userContent = (req.images ?? [])
            .filter((i) => i.mediaType.startsWith("image/"))
            .map((i) => ({ type: "image_url", image_url: { url: `data:${i.mediaType};base64,${i.base64}` } }));
        userContent.push({ type: "text", text: req.user });
        const body = {
            model,
            max_tokens: req.maxTokens ?? 4000,
            messages: [
                { role: "system", content: req.system + (req.schema ? "\n\nReply with a single JSON object only." : "") },
                { role: "user", content: userContent },
            ],
        };
        if (req.schema) {
            body.response_format = { type: "json_schema", json_schema: { name: "result", schema: z.toJSONSchema(req.schema), strict: false } };
        }
        const res = await fetch(this.cfg.baseUrl.replace(/\/$/, "") + "/chat/completions", {
            method: "POST",
            headers: { "content-type": "application/json", ...(this.cfg.apiKey ? { authorization: `Bearer ${this.cfg.apiKey}` } : {}) },
            body: JSON.stringify(body),
        });
        if (res.status === 401 || res.status === 403)
            throw new LlmUnavailableError(`LLM endpoint refused credentials (${res.status}).`);
        if (res.status === 429)
            throw new LlmUnavailableError("LLM endpoint rate limit reached.");
        if (!res.ok)
            throw new Error(`LLM endpoint error ${res.status}: ${(await res.text()).slice(0, 300)}`);
        const json = (await res.json());
        const text = json.choices?.[0]?.message?.content ?? "";
        let data = null;
        if (req.schema) {
            const parsed = req.schema.safeParse(extractJson(text));
            data = parsed.success ? parsed.data : null;
        }
        return {
            text,
            data,
            model: json.model ?? model,
            provider: this.name,
            inputTokens: json.usage?.prompt_tokens,
            outputTokens: json.usage?.completion_tokens,
        };
    }
}
//# sourceMappingURL=llmOpenAI.js.map