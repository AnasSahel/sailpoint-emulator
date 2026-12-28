FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY spec ./spec
COPY packs ./packs
COPY incidents ./incidents
COPY src ./src
USER node
ENV HOST=0.0.0.0 PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=10s CMD wget -qO- http://127.0.0.1:8080/_emulator/health || exit 1
ENTRYPOINT ["node", "src/cli.ts"]
