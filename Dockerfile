# Container image for free always-on hosting (e.g. Northflank Sandbox).
FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=5000
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY index.js ./
COPY data ./data
COPY public ./public
EXPOSE 5000
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://localhost:5000/healthz || exit 1
CMD ["node", "index.js"]
