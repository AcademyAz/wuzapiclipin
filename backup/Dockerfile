# pg_dump da mesma versão do banco, mais o Node que criptografa e envia.
FROM postgres:16-alpine
RUN apk add --no-cache nodejs
WORKDIR /app
COPY backup.mjs ./
USER postgres
ENTRYPOINT ["node", "backup.mjs"]
