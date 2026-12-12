export class LlmUnavailableError extends Error {
}
/** Pure. Reads the AI_* environment (defaults suit the Anthropic provider). */
export function llmConfigFromEnv(env = process.env) {
    const provider = (env.AI_PROVIDER ?? "none");
    if (!["anthropic", "openai-compatible", "none"].includes(provider))
        throw new Error(`Unknown AI_PROVIDER "${provider}"`);
    const defaults = provider === "anthropic"
        ? { model: "claude-opus-5-5", fast: "claude-haiku-5-5" }
        : { model: env.AI_MODEL ?? "", fast: env.AI_MODEL ?? "" };
    const model = env.AI_MODEL ?? defaults.model;
    return {
        provider,
        model,
        fastModel: env.AI_FAST_MODEL ?? defaults.fast ?? model,
        visionModel: env.AI_VISION_MODEL ?? model,
        baseUrl: env.AI_BASE_URL,
        apiKey: env.AI_API_KEY,
    };
}
export function modelFor(cfg, tier) {
    return tier === "fast" ? cfg.fastModel : tier === "vision" ? cfg.visionModel : cfg.model;
}
/** Pure. Pull the first JSON object out of model text (for providers without native schema output). */
export function extractJson(text) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
    const body = fenced ? fenced[1] : text;
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start < 0 || end <= start)
        return null;
    try {
        return JSON.parse(body.slice(start, end + 1));
    }
    catch {
        return null;
    }
}
export class NoLlm {
    name = "none";
    async complete() {
        throw new LlmUnavailableError("No LLM provider configured (AI_PROVIDER=none).");
    }
}
let cached = null;
/** The configured provider (lazy, so tests and rule-only runs never load an SDK). */
export async function getLlm() {
    if (cached)
        return cached;
    const cfg = llmConfigFromEnv();
    if (cfg.provider === "anthropic") {
        const { AnthropicProvider } = await import("./llmAnthropic.js");
        cached = new AnthropicProvider(cfg);
    }
    else if (cfg.provider === "openai-compatible") {
        const { OpenAICompatibleProvider } = await import("./llmOpenAI.js");
        cached = new OpenAICompatibleProvider(cfg);
    }
    else
        cached = new NoLlm();
    return cached;
}
export function setLlmForTests(p) {
    cached = p;
}
//# sourceMappingURL=llm.js.map