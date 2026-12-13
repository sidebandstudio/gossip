FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm test && npm prune --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 GOSSIP_ORIGIN=http://127.0.0.1:4310 GOSSIP_DATA=/data
RUN mkdir /data && chown node:node /data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY server/*.ts ./server/
COPY package.json model.ts ./
RUN chmod -R a+rX server package.json model.ts
USER node
EXPOSE 4310
CMD ["node", "server/index.ts"]
