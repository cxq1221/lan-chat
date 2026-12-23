ARG NODE_IMAGE=node:24-alpine
FROM ${NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs ./
COPY lib ./lib
COPY public ./public
RUN mkdir /app/data && chown node:node /app/data
USER node
ENV PORT=8787 DATA_DIR=/app/data
EXPOSE 8787
CMD ["node", "server.mjs"]
