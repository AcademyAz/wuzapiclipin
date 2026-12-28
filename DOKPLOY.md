# Deploy no Dokploy

## Serviço

Crie um serviço do tipo **Docker Compose** com esta origem:

- Repositório: `https://github.com/AcademyAz/wuzapiclipin.git`
- Branch: `main`
- Compose path: `docker-compose.yml`

Não use o modo Docker Stack, pois a aplicação é compilada com `build`.

## Variáveis

Cadastre no menu **Environment** as variáveis de `.env.example`. Gere os segredos antes do primeiro deploy:

```bash
openssl rand -hex 32 # WUZAPI_ADMIN_TOKEN
openssl rand -hex 16 # WUZAPI_GLOBAL_ENCRYPTION_KEY (32 caracteres)
openssl rand -hex 32 # WUZAPI_GLOBAL_HMAC_KEY
openssl rand -hex 24 # DB_PASSWORD
```

Preserve `WUZAPI_GLOBAL_ENCRYPTION_KEY` nos backups. Trocar essa chave impede a leitura de dados sensíveis já criptografados.

## Domínio

Na aba **Domains**, associe o domínio ao serviço `wuzapi-server` usando a porta interna `8080` e habilite HTTPS.

O WuzAPI e o PostgreSQL não publicam portas diretamente no host. O acesso externo ao WuzAPI deve passar pelo proxy HTTPS do Dokploy, e o banco permanece restrito à rede interna do Compose.

## Rede própria

O Traefik chega ao `wuzapi-server` pela `wuzapi-proxy-network`. Assim o servidor não alcança os outros sistemas da VPS. Em um servidor novo, crie a rede antes do primeiro deploy. Sem ela, o container não liga e todos os números ficam fora do ar.

```bash
docker network create --driver overlay --attachable wuzapi-proxy-network
docker network connect wuzapi-proxy-network dokploy-traefik
```

A cada deploy, o Dokploy liga de volta à `dokploy-network` o serviço que tem domínio. Para impedir, desligue a `dokploy-network` do serviço `wuzapi-server` nas configurações de rede do Compose no Dokploy, só depois de publicar este arquivo. Se o container do Traefik for recriado, confira se ele continua na `wuzapi-proxy-network`.

## Persistência

O volume `db_data` contém os usuários, configurações e sessões vinculadas ao WhatsApp. O serviço `backup` envia uma cópia criptografada por dia ao Cloudflare R2. Veja `BACKUP.md`.

## Verificação

Após o deploy, valide:

1. `GET https://<dominio>/health`
2. Swagger em `https://<dominio>/api`
3. Dashboard em `https://<dominio>/dashboard`
4. Criação de um usuário com `POST /admin/users`
5. Conexão, reinício do Compose e reconexão da sessão

Restrinja `/api` e `/dashboard` no proxy ou firewall antes de liberar o serviço em produção.

## Atualização para a v1.1.2

Produção roda hoje `1.1.0-clipin.1`, publicada a partir da `main`. A branch `update/wuzapi-v1.1.2` junta a v1.1.2 do projeto original com as funções do fork: pagamento, carrossel com botão de copiar, status com imagem e ignorar grupos por sessão.

Ao iniciar, a versão nova aplica no PostgreSQL as migrações 16 (`add_message_sent_at`), 17 (`message_sent_at_timezone`) e 18 (`unique_user_tokens`). Elas não têm volta automática. A 17 regrava a tabela `message_history` (669 MB em 22/12/2026), então a primeira subida pode demorar mais.

### Antes

1. Escolha um horário de pouco movimento. Todos os números ficam fora durante a troca do container.
2. Anote quantos `logged_in_users` o `GET /health` mostra.
3. Confira que não há token vazio ou repetido. A consulta deve voltar sem linhas; se voltar alguma, a versão nova não sobe:

```sql
SELECT id FROM users
WHERE token IS NULL OR TRIM(token) = ''
   OR token IN (SELECT token FROM users GROUP BY token HAVING COUNT(*) > 1);
```

4. Faça um backup do banco e confira o tamanho do arquivo:

```bash
docker exec <container-do-db> pg_dump -U wuzapi -d wuzapi -Fc -f /tmp/wuzapi-antes-v112.dump
docker cp <container-do-db>:/tmp/wuzapi-antes-v112.dump ./wuzapi-antes-v112.dump
```

5. Confirme que `WUZAPI_GLOBAL_ENCRYPTION_KEY` está guardada fora do servidor.

### Deploy

1. Abra o PR de `update/wuzapi-v1.1.2` para `main`. **O merge já dispara o deploy**, porque o serviço acompanha a `main` com deploy automático. Só faça o merge depois do backup.
2. As variáveis novas têm padrão no `docker-compose.yml`. `WUZAPI_WEBHOOK_VERIFY_TLS` vem ligada: um webhook com certificado inválido deixa de receber eventos.
3. Acompanhe os logs até aparecer `Database migration applied` para as migrações 16 a 18.

### Conferência

1. `GET /health` deve mostrar `"version":"1.1.2-clipin.1"` e o mesmo número de `logged_in_users` de antes.
2. Mande uma mensagem de teste em cada projeto (ClipinAgenda, ClipinShop, ClipinAtende, ClipinFood) e confira o webhook.
3. Teste botões, carrossel, solicitação de pagamento e status com imagem.
4. Confira que os logs não mostram webhook com `status=401`.

### Se der errado

1. No Dokploy, troque a branch do serviço para `atualiza-wuzapi-v1.1.0` (mesmo código de antes) e faça o deploy. Não apague essa branch enquanto a v1.1.2 não estiver estável.
2. Se a versão antiga não funcionar por causa das migrações, pare o `wuzapi-server` e restaure o backup:

```bash
docker cp ./wuzapi-antes-v112.dump <container-do-db>:/tmp/restaurar.dump
docker exec <container-do-db> pg_restore -U wuzapi -d wuzapi --clean --if-exists /tmp/restaurar.dump
```

## Proxies

1. Cadastre cada IP com `POST /admin/proxy-pool` (`label`, `proxy_url` em `socks5://` ou `http://`, `max_devices` de 1 a 3).
2. Uma sessão sem proxy recebe um do pool na próxima conexão (`/session/connect`). Reconecte poucos números por vez e acompanhe se continuam logados.
3. Quando todos tiverem proxy, troque `WUZAPI_PROXY_POOL_FALLBACK` para `block`.
