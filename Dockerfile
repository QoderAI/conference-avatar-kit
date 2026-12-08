FROM node:22-bookworm-slim AS build
WORKDIR /srv
COPY package*.json ./
RUN npm ci --omit=dev
COPY function function
COPY referenceSite referenceSite
COPY siteAdapter siteAdapter
COPY tools/build-site.mjs tools/build-site.mjs
RUN npm run build
FROM node:22-bookworm-slim
WORKDIR /srv
COPY --from=build /srv/node_modules node_modules
COPY --from=build /srv/dist dist
COPY --from=build /srv/function function
COPY ecs ecs
RUN mkdir -p /srv/var/objects && chown node:node /srv/var/objects
USER node
CMD ["node","ecs/server.mjs"]
