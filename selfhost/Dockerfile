# Imagem do site + robôs (Magnata/Baratinho) para rodar no servidor próprio
FROM node:20-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
ENV PORT=3000 NODE_ENV=production
EXPOSE 3000
CMD ["node", "selfhost/server.js"]
