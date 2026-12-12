import { readFileSync } from "node:fs";
import { join } from "node:path";
export class StaticEmbedder {
    dim;
    table;
    vocab;
    unk;
    prefix;
    maxChars;
    lowercase;
    stripAccents;
    constructor(modelDir) {
        const tok = JSON.parse(readFileSync(join(modelDir, 'tokenizer.json'), 'utf8'));
        if (tok.model.type !== 'WordPiece')
            throw new Error(`unsupported tokenizer ${tok.model.type} (WordPiece only)`);
        this.vocab = new Map(Object.entries(tok.model.vocab));
        this.unk = this.vocab.get(tok.model.unk_token) ?? -1;
        this.prefix = tok.model.continuing_subword_prefix ?? '##';
        this.maxChars = tok.model.max_input_chars_per_word ?? 100;
        this.lowercase = tok.normalizer?.lowercase !== false;
        // BertNormalizer: strip_accents null means "same as lowercase"
        this.stripAccents = tok.normalizer?.strip_accents ?? this.lowercase;
        const buf = readFileSync(join(modelDir, 'model.safetensors'));
        const n = Number(buf.readBigUInt64LE(0));
        const header = JSON.parse(buf.subarray(8, 8 + n).toString('utf8'));
        const t = header.embeddings ?? Object.values(header).find(v => v && typeof v === 'object' && 'shape' in v);
        if (!t || t.dtype !== 'F32' || t.shape.length !== 2)
            throw new Error('expected one F32 [vocab, dim] tensor');
        const [rows, dim] = t.shape;
        const start = 8 + n + t.data_offsets[0];
        // copy into an aligned Float32Array (the data offset is not guaranteed to be 4-byte aligned)
        this.table = new Float32Array(rows * dim);
        new Uint8Array(this.table.buffer).set(buf.subarray(start, start + rows * dim * 4));
        this.dim = dim;
        if (rows < this.vocab.size)
            throw new Error(`table has ${rows} rows for ${this.vocab.size} tokens`);
    }
    /** WordPiece ids for the text (no [CLS]/[SEP]; unknown words dropped, as model2vec does) */
    tokenize(text) {
        const ids = [];
        for (const word of preTokenize(this.normalize(text))) {
            if (word.length > this.maxChars)
                continue;
            let i = 0;
            const pieces = [];
            let ok = true;
            while (i < word.length) {
                let j = word.length, id = -1;
                while (j > i) {
                    const sub = (i > 0 ? this.prefix : '') + word.slice(i, j);
                    const v = this.vocab.get(sub);
                    if (v !== undefined) {
                        id = v;
                        break;
                    }
                    j--;
                }
                if (id < 0) {
                    ok = false;
                    break;
                }
                pieces.push(id);
                i = j;
            }
            if (ok)
                ids.push(...pieces);
        }
        return ids.filter(id => id !== this.unk);
    }
    embed(text) {
        const ids = this.tokenize(text);
        const v = new Float32Array(this.dim);
        if (!ids.length)
            return v;
        for (const id of ids) {
            const off = id * this.dim;
            for (let d = 0; d < this.dim; d++)
                v[d] += this.table[off + d];
        }
        let norm = 0;
        for (let d = 0; d < this.dim; d++)
            norm += v[d] * v[d];
        norm = Math.sqrt(norm) || 1;
        for (let d = 0; d < this.dim; d++)
            v[d] /= norm;
        return v;
    }
    normalize(s) {
        // clean_text: drop control characters, turn whitespace into spaces
        let t = s.replace(/[\u0000�]|[\u0001-\u0008\u000b\u000e-\u001f\u007f-\u009f]/g, '').replace(/\s/g, ' ');
        // handle_chinese_chars: put spaces around CJK ideographs
        t = t.replace(/([一-鿿㐀-䶿豈-﫿])/g, ' $1 ');
        if (this.lowercase)
            t = t.toLowerCase();
        if (this.stripAccents)
            t = t.normalize('NFD').replace(/\p{Mn}/gu, '');
        return t;
    }
}
/** BertPreTokenizer: split on whitespace, and make every punctuation character its own token */
export function preTokenize(s) {
    const out = [];
    for (const chunk of s.split(/\s+/)) {
        if (!chunk)
            continue;
        let cur = '';
        for (const ch of chunk) {
            if (isPunct(ch)) {
                if (cur)
                    out.push(cur);
                out.push(ch);
                cur = '';
            }
            else
                cur += ch;
        }
        if (cur)
            out.push(cur);
    }
    return out;
}
function isPunct(ch) {
    const c = ch.codePointAt(0);
    if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126))
        return true;
    return /\p{P}/u.test(ch);
}
export function cosine(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++)
        s += a[i] * b[i];
    return s; // both are L2-normalised
}
//# sourceMappingURL=embed.js.map