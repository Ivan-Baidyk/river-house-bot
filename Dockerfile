FROM node:22-bookworm-slim

WORKDIR /app

# Корневые сертификаты РФ (Минцифры) — без них MAX API отдаёт x509.
# Сертификаты кладутся рядом в ./certs на этапе деплоя; если их нет — образ всё равно собирается.
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src
COPY sql ./sql
COPY assets ./assets

ENV NODE_ENV=production
EXPOSE 8080

CMD ["node", "src/index.js"]
