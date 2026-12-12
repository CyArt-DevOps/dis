FROM node:20-slim AS base
# Prisma needs OpenSSL at build & runtime
# ca-certificates: the OCRia-nano model download (runtime stage) needs the system CA bundle
RUN apt-get update -y && apt-get install -y openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npx prisma generate && npm run build

FROM base AS runtime
ENV NODE_ENV=production
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev && npx prisma generate
COPY --from=build /app/dist ./dist
# OCRia-nano-1.5 OCR models (about 86 MB with ONNX Runtime) for leave certificates and timetables
ENV LITEPARSE_MODEL_DIR=/app/models
RUN npx lit models pull ocria-nano
# Ticket RAG embeddings: model2vec potion-base-8M (MIT, ~30 MB), pure TypeScript at run time (src/ai/embed.ts)
ENV TICKET_EMBED_DIR=/app/models/potion-base-8M
RUN mkdir -p $TICKET_EMBED_DIR && node -e "const b='https://huggingface.co/minishlab/potion-base-8M/resolve/main/';const fs=require('fs');Promise.all(['model.safetensors','tokenizer.json'].map(f=>fetch(b+f).then(r=>{if(!r.ok)throw new Error(f+' '+r.status);return r.arrayBuffer()}).then(d=>fs.writeFileSync(process.env.TICKET_EMBED_DIR+'/'+f,Buffer.from(d))))).catch(e=>{console.error(e);process.exit(1)})"
# Runtime-mutable org config lives at /app/config/org.json (seed committed to the
# repo). Mount a volume here so projects created via /project create survive a
# redeploy — otherwise a new image ships the seed and reverts them.
COPY config ./config
# ticket types and policy passages for the ticket RAG / automatic ticket answers (src/ai/ticketRag.ts)
COPY kb ./kb
VOLUME ["/app/config"]
# Apply migrations on start, then launch the bot.
CMD ["sh", "-c", "npx prisma migrate deploy && node dist/index.js"]
