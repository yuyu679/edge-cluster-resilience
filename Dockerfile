FROM nvidia/cuda:11.8.0-base-ubuntu22.04

COPY --from=node_runtime /package/bin/node /usr/local/bin/node

WORKDIR /app

COPY package*.json ./
COPY node_modules ./node_modules
COPY src ./src
COPY public ./public

EXPOSE 8080 9001

CMD ["node", "src/manager/server.js"]
