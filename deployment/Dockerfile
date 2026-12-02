FROM node:24.22.3-bookworm-slim
WORKDIR /opt/nextgent
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node . .
USER node
CMD ["node", "src/http/server.js"]
