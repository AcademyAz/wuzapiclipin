import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assinar, faltaPara, lerConfig, listarCopias, restaurar, rodar } from './backup.mjs';

const par = generateKeyPairSync('rsa', { modulusLength: 4096 });
const outra = generateKeyPairSync('rsa', { modulusLength: 3072 });
const pem = chave => chave.export({ type: 'pkcs8', format: 'pem' });
const publica = par.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const mudo = { info() {}, error() {} };

function pasta(t) {
  const raiz = mkdtempSync(join(tmpdir(), 'backup-teste-'));
  t.after(() => rmSync(raiz, { recursive: true, force: true }));
  return raiz;
}

// No lugar do pg_dump: escreve o conteúdo e termina com o código pedido.
function falso(raiz, codigo = 0) {
  const caminho = join(raiz, 'pg_dump_' + codigo);
  writeFileSync(caminho, `#!/bin/sh\necho "PGDMP sessao-secreta"\necho "sem conexao" >&2\nexit ${codigo}\n`);
  chmodSync(caminho, 0o755);
  return caminho;
}

// R2 de mentira: recusa assinatura diferente da calculada e guarda os objetos na memória.
async function r2(t) {
  const objetos = new Map();
  const servidor = createServer(async (req, res) => {
    const partes = [];
    for await (const parte of req) partes.push(parte);
    const corpo = Buffer.concat(partes);
    const url = new URL(req.url, 'http://' + req.headers.host);
    const agora = new Date(req.headers['x-amz-date'].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u, '$1-$2-$3T$4:$5:$6Z'));
    const resumo = createHash('sha256').update(corpo).digest('hex');
    const esperado = assinar({ metodo: req.method, url, chaveId: 'id', segredo: 'sec', resumo, agora });
    if (esperado.authorization !== req.headers.authorization) return res.writeHead(403).end();
    const nome = decodeURIComponent(url.pathname.replace('/vps/', ''));
    if (req.method === 'PUT') { objetos.set(nome, corpo); return res.end(); }
    if (url.searchParams.has('list-type')) {
      const todos = [...objetos.keys()].filter(chave => chave.startsWith(url.searchParams.get('prefix'))).sort();
      const inicio = Number(url.searchParams.get('continuation-token') || 0);
      const mais = inicio + 1 < todos.length;
      return res.end(todos.slice(inicio, inicio + 1).map(chave => `<Key>${chave}</Key>`).join('')
        + `<IsTruncated>${mais}</IsTruncated>` + (mais ? `<NextContinuationToken>${inicio + 1}</NextContinuationToken>` : ''));
    }
    if (!objetos.has(nome)) return res.writeHead(404).end();
    res.end(objetos.get(nome));
  });
  await new Promise(pronto => servidor.listen(0, '127.0.0.1', pronto));
  t.after(() => servidor.close());
  const config = lerConfig({
    BACKUP_R2_ENDPOINT: 'http://127.0.0.1:' + servidor.address().port, BACKUP_R2_BUCKET: 'vps',
    BACKUP_R2_CHAVE_ID: 'id', BACKUP_R2_CHAVE_SECRETA: 'sec', BACKUP_CHAVE_PUBLICA: publica,
  });
  return { objetos, config };
}

test('assinatura confere com o exemplo oficial da AWS', () => {
  const { authorization } = assinar({
    metodo: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), regiao: 'us-east-1',
    chaveId: 'AKIAIOSFODNN7EXAMPLE', segredo: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    resumo: createHash('sha256').digest('hex'), agora: new Date('2013-05-24T00:00:00Z'), cabecalhos: { range: 'bytes=0-9' },
  });
  assert.match(authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/u);
});

test('envia criptografado, na pasta da WuzAPI, e abre igual', async t => {
  const raiz = pasta(t);
  const { objetos, config } = await r2(t);
  objetos.set('dokploy/outra-coisa.zip', Buffer.from('x'));
  objetos.set('wuzapi/2020-01-01T00-00-00.dump.gz.clip', Buffer.from('velha'));
  const copia = await rodar(config, { comando: falso(raiz), log: mudo });
  const corpo = objetos.get(`wuzapi/${copia}.dump.gz.clip`);
  assert.ok(corpo && !corpo.includes('sessao-secreta') && !corpo.includes('PGDMP'));
  assert.deepEqual(await listarCopias(config), ['2020-01-01T00-00-00', copia]);

  const destino = join(raiz, 'a.dump');
  assert.equal(await restaurar(config, { privada: pem(par.privateKey), destino }), copia);
  assert.equal(readFileSync(destino, 'utf8'), 'PGDMP sessao-secreta\n');
  await assert.rejects(restaurar(config, { privada: pem(par.privateKey), destino }), /já existe/u);
});

test('pg_dump com erro não envia nada', async t => {
  const { objetos, config } = await r2(t);
  await assert.rejects(rodar(config, { comando: falso(pasta(t), 1), log: mudo }), /pg_dump falhou: sem conexao/u);
  await assert.rejects(rodar(config, { comando: '/nao/existe/pg_dump', log: mudo }), /ENOENT/u);
  assert.equal(objetos.size, 0);
});

test('recusa cópia alterada, cortada ou com outra chave', async t => {
  const raiz = pasta(t);
  const { objetos, config } = await r2(t);
  const nome = `wuzapi/${await rodar(config, { comando: falso(raiz), log: mudo })}.dump.gz.clip`;
  const original = objetos.get(nome);
  const destino = join(raiz, 'b.dump');
  await assert.rejects(restaurar(config, { privada: pem(outra.privateKey), destino }), /não abre/u);
  const alterada = Buffer.from(original);
  alterada[alterada.length - 20] ^= 1;
  for (const corpo of [alterada, original.subarray(0, -3)]) {
    objetos.set(nome, corpo);
    await assert.rejects(restaurar(config, { privada: pem(par.privateKey), destino }), /alterada ou corrompida/u);
    assert.ok(!existsSync(destino) && !existsSync(destino + '.parcial'));
  }
});

test('configuração: desligado sem variáveis, erro se faltar uma ou se a chave for a privada', () => {
  const env = { BACKUP_R2_ENDPOINT: 'https://x.r2.cloudflarestorage.com/vps', BACKUP_R2_BUCKET: 'vps',
    BACKUP_R2_CHAVE_ID: 'id', BACKUP_R2_CHAVE_SECRETA: 'sec', BACKUP_CHAVE_PUBLICA: publica };
  assert.equal(lerConfig({}), null);
  assert.equal(lerConfig(env).endereco, 'https://x.r2.cloudflarestorage.com');
  assert.throws(() => lerConfig({ ...env, BACKUP_R2_BUCKET: '' }), /BACKUP_R2_BUCKET/u);
  assert.throws(() => lerConfig({ ...env, BACKUP_R2_ENDPOINT: 'http://x.com' }), /HTTPS/u);
  assert.throws(() => lerConfig({ ...env, BACKUP_HORAS: '48' }), /1 a 24/u);
  assert.throws(() => lerConfig({ ...env, BACKUP_CHAVE_PUBLICA: par.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') }), /pública/u);
});

test('um deploy não repete a cópia, e relógio errado não adia para sempre', () => {
  const agora = Date.parse('2026-12-28T12:00:00Z');
  assert.equal(faltaPara(undefined, 24, agora), 0);
  assert.equal(faltaPara('2026-12-28T10-00-00', 24, agora), 22 * 3_600_000);
  assert.ok(faltaPara('2026-12-27T10-00-00', 24, agora) < 0);
  assert.equal(faltaPara('2030-01-01T00-00-00', 24, agora), 24 * 3_600_000);
});

// Precisa de um PostgreSQL de teste (PGHOST, PGPORT, PGUSER, PGPASSWORD) e do cliente na mesma versão ou mais nova.
test('PostgreSQL de verdade: copia e restaura as sessões em outro banco', { skip: !process.env.BACKUP_TESTE_POSTGRES }, async t => {
  const raiz = pasta(t);
  const { config } = await r2(t);
  const psql = (banco, sql) => execFileSync('psql', ['-d', banco, '-v', 'ON_ERROR_STOP=1', '-Atc', sql], { encoding: 'utf8' }).trim();
  const [origem, volta] = ['backup_origem', 'backup_volta'];
  const limpar = () => [origem, volta].forEach(banco => psql('postgres', `DROP DATABASE IF EXISTS ${banco}`));
  limpar();
  t.after(limpar);
  psql('postgres', `CREATE DATABASE ${origem}`);
  psql('postgres', `CREATE DATABASE ${volta}`);
  psql(origem, "CREATE TABLE sessoes (id serial PRIMARY KEY, chave bytea UNIQUE); INSERT INTO sessoes (chave) SELECT sha256(i::text::bytea) FROM generate_series(1, 20000) i");

  process.env.PGDATABASE = origem;
  t.after(() => { delete process.env.PGDATABASE; });
  await rodar(config, { log: mudo });
  const destino = join(raiz, 'c.dump');
  await restaurar(config, { privada: pem(par.privateKey), destino });
  execFileSync('pg_restore', ['--exit-on-error', '--no-owner', '-d', volta, destino]);

  const conta = 'SELECT count(*), md5(string_agg(chave::text, \',\' ORDER BY id)) FROM sessoes';
  assert.equal(psql(volta, conta), psql(origem, conta));
  assert.match(psql(volta, conta), /^20000\|/u);
});
