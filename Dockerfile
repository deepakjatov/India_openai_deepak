FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && mkdir -p /app/data && chown node:node /app/data
COPY src ./src
COPY public ./public
USER node
ENV NODE_ENV=production DATA_FILE=/app/data/tomato.sqlite
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "src/start.mjs"]
