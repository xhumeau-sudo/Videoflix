# Vidéoflix : serveur + interface web, à côté de Jellyfin sur le NAS.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production VIDEOFLIX_DATA=/data PORT=8100 NODE_OPTIONS=--max-old-space-size=3072
COPY package.json package-lock.json ./
RUN apk add --no-cache ffmpeg && npm ci --omit=dev && npm cache clean --force
COPY server/src ./server/src
COPY web ./web
RUN mkdir -p /data && chown node:node /data
VOLUME /data
EXPOSE 8100
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/index.ts"]
