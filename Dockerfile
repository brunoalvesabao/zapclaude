FROM node:22-bookworm AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Transcrição de áudio (whisper.cpp, roda no próprio servidor, sem custo)
FROM debian:bookworm AS whisper
ARG WHISPER_VERSION=v1.9.6
ARG WHISPER_MODEL=base
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 --branch ${WHISPER_VERSION} https://github.com/ggml-org/whisper.cpp.git . \
 && cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build build -j 2 --target whisper-cli \
 && mkdir -p /opt/whisper && cp build/bin/whisper-cli /opt/whisper/ \
 && bash ./models/download-ggml-model.sh ${WHISPER_MODEL} /opt/whisper \
 && if [ "${WHISPER_MODEL}" != "base" ]; then mv /opt/whisper/ggml-${WHISPER_MODEL}.bin /opt/whisper/ggml-base.bin; fi \
 && test -s /opt/whisper/ggml-base.bin

FROM node:22-bookworm-slim
ENV NODE_ENV=production TZ=America/Sao_Paulo DATA_DIR=/data PORT=3000
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates ffmpeg poppler-utils libgomp1 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=whisper /opt/whisper /opt/whisper
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch('http://localhost:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.js"]
