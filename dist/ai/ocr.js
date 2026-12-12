/**
 * OCR with OCRia-nano-1.5 (LlamaIndex LiteParse), CPU only. Licence: OCRia-nano Model License,
 * free commercial tier (user confirmed CyArt is under the $2M revenue and $2M funding limits, 2026-12-12).
 * Model files: `lit models pull ocria-nano` (Dockerfile pulls them into LITEPARSE_MODEL_DIR).
 */
/** Turns a LiteParse result into the reader's shape. Exported for tests. */
export function ocrTextFrom(r) {
    const lines = [];
    for (const p of r.pages)
        for (const it of p.textItems) {
            if (it.text.trim())
                lines.push({ text: it.text, confidence: it.confidence ?? 1 });
        }
    let weight = 0, sum = 0;
    for (const l of lines) {
        const n = l.text.replace(/\s/g, '').length;
        weight += n;
        sum += n * l.confidence;
    }
    return {
        text: r.pages.map(p => p.text).join('\n\n'),
        lines,
        confidence: weight ? sum / weight : 0,
        chars: weight,
    };
}
export class LiteParseOcr {
    o;
    parser;
    constructor(o = {}) {
        this.o = o;
    }
    load() {
        // loaded on first use: the native module and models are only needed when OCR is switched on
        this.parser ??= import('@llamaindex/liteparse').then(({ LiteParse }) => new LiteParse({
            ocrBackend: 'ocria-nano',
            ocrEnabled: true,
            outputFormat: 'json',
            maxPages: this.o.maxPages ?? 3,
            // one killable worker: a hostile or broken file cannot hang the funnel
            poolSize: 1,
            parseTimeoutMs: this.o.timeoutMs ?? 60_000,
        }));
        return this.parser;
    }
    async read(bytes) {
        return ocrTextFrom(await (await this.load()).parse(bytes));
    }
}
//# sourceMappingURL=ocr.js.map