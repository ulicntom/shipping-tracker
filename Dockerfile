FROM node:22-slim

ENV NODE_ENV=production \
    TRACKER_DB_PATH=/data/tracker.sqlite

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public

RUN mkdir /data && chown node:node /data
USER node

EXPOSE 3000
CMD ["node", "--experimental-strip-types", "--dns-result-order=ipv4first", "src/server.ts"]
