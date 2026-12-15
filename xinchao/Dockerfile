# 基础镜像可用 --build-arg NODE_IMAGE=... 换（例如仓库拉不到时用本机已有的 node:22-alpine）
ARG NODE_IMAGE=node:20-alpine
FROM ${NODE_IMAGE}

WORKDIR /app
COPY xinchao/package.json ./
COPY xinchao/src ./src
COPY xinchao/configs ./configs
COPY xianchao_extentsions/wish-shelf/*.mjs xianchao_extentsions/wish-shelf/config.json /xianchao_extentsions/wish-shelf/
COPY xianchao_extentsions/reading-notes/*.mjs /xianchao_extentsions/reading-notes/
RUN mkdir -p /app/state && chown -R node:node /app

USER node
ENV NODE_ENV=production
EXPOSE 18110
CMD ["node", "src/server.js"]
