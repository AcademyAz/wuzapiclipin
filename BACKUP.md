# Backup da WuzAPI

O serviço `backup` copia o banco uma vez por dia com `pg_dump`, com a WuzAPI em uso, criptografa e envia ao bucket `vps-backup` do Cloudflare R2, na pasta `wuzapi/`.

- A VPS guarda só a chave pública, que fecha as cópias. Sem a chave privada, nenhuma cópia abre.
- O bucket trava cada cópia por 5 dias e a apaga depois de 6. Quem invadir a VPS não consegue apagar as cópias travadas.
- O Vigia (`clipin-vigia`) avisa no Telegram quando passam 26 horas sem cópia nova.
- As cópias têm mensagens e sessões do WhatsApp. Trate-as como dado pessoal.

## Ativar

No Dokploy, acrescente em **Environment** e publique:

| Variável | Valor |
|---|---|
| `BACKUP_R2_ENDPOINT` | `https://<conta>.r2.cloudflarestorage.com` |
| `BACKUP_R2_BUCKET` | `vps-backup` |
| `BACKUP_R2_CHAVE_ID` e `BACKUP_R2_CHAVE_SECRETA` | credencial de leitura e gravação só desse bucket |
| `BACKUP_CHAVE_PUBLICA` | a mesma do backup do ClipinAtende |
| `BACKUP_HORAS` | opcional, de 1 a 24. Padrão: 24 |

Sem essas variáveis, o serviço sobe parado. O log deve mostrar `Cópia <data> enviada`.

Guarde fora da VPS a chave privada e a `WUZAPI_GLOBAL_ENCRYPTION_KEY`. Sem a segunda, os dados sensíveis do banco restaurado não abrem.

## Restaurar

**Nunca ligue duas WuzAPI com as mesmas sessões.** O WhatsApp pode desconectar os números. Para só testar, restaure em um PostgreSQL separado, sem subir a WuzAPI.

Em um computador fora da VPS, com o Node 22 ou mais novo e as variáveis `BACKUP_R2_*` em um arquivo:

```bash
node --env-file=restaurar.env backup/backup.mjs listar
node --env-file=restaurar.env backup/backup.mjs restaurar <chave-privada.pem> wuzapi.dump
```

Para voltar a produção, pare o `wuzapi-server`, copie o arquivo para o container do banco e rode:

```bash
docker cp wuzapi.dump <container-do-db>:/tmp/wuzapi.dump
docker exec <container-do-db> pg_restore -U wuzapi -d wuzapi --clean --if-exists --exit-on-error /tmp/wuzapi.dump
docker exec <container-do-db> rm /tmp/wuzapi.dump
```

Depois ligue o `wuzapi-server`, confira o `/health` e apague o `wuzapi.dump`, que está em texto aberto.
