# Aircraft scatter data. No npm packages. Runs as the image's non-root "node" user; nothing
# is written at run time, so the container can be read-only (docker-compose.yml).
FROM node:22-alpine

WORKDIR /app
COPY package.json server.mjs planes.mjs terrain.mjs ./

ENV NODE_ENV=production PORT=8788
USER node
EXPOSE 8788
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8788/health || exit 1
CMD ["node", "server.mjs"]
