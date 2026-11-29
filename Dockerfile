FROM node:22-alpine

WORKDIR /app

COPY server.js ./
COPY config/ ./config/
COPY public/ ./public/

EXPOSE 8080

ENV PORT=8080

HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1

CMD ["node", "server.js"]
