# Imagem do site + robôs (Magnata/Baratinho) para rodar no servidor próprio
FROM node:20-slim
# Chromium real para gerar meli.la: o ML recusa fetch simples (403), aceita navegador
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium fonts-liberation ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV PORT=3000 NODE_ENV=production CHROME_PATH=/usr/bin/chromium
EXPOSE 3000
CMD ["node", "selfhost/server.js"]
