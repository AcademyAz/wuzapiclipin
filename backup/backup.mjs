// Envia o banco da WuzAPI, criptografado, para um bucket S3 (Cloudflare R2). Guia em BACKUP.md.
//   node backup.mjs                                  serviço: uma cópia a cada BACKUP_HORAS
//   node backup.mjs agora                            faz uma cópia e sai
//   node backup.mjs listar                           mostra as cópias
//   node backup.mjs restaurar <chave> <arquivo> [cópia]  baixa e abre (fora da VPS)
//
// A VPS guarda só a chave pública, que fecha as cópias. A privada, que abre, nunca vai para lá.
import { spawn } from 'node:child_process';
import {
  constants, createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  privateDecrypt, publicEncrypt, randomBytes,
} from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { request as pedirHttp } from 'node:http';
import { request as pedirHttps } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as esperar } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip, createGzip } from 'node:zlib';

const HORA = 3_600_000;
const marca = Buffer.from('CLIPBK1\n');
const pasta = 'wuzapi/';
const extensao = '.dump.gz.clip';
const formatoCopia = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}$/u;
const oaep = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' };

// ---------- Configuração ----------

export function lerConfig(env, { envio = true } = {}) {
  const nomes = ['BACKUP_R2_ENDPOINT', 'BACKUP_R2_BUCKET', 'BACKUP_R2_CHAVE_ID', 'BACKUP_R2_CHAVE_SECRETA'];
  if (envio) nomes.push('BACKUP_CHAVE_PUBLICA');
  const valores = Object.fromEntries(nomes.map(nome => [nome, env[nome]?.trim()]));
  const faltam = nomes.filter(nome => !valores[nome]);
  if (faltam.length === nomes.length) return null;
  if (faltam.length) throw new Error('Falta configurar: ' + faltam.join(', '));
  if (!/^https:\/\/|^http:\/\/127\.0\.0\.1:/u.test(valores.BACKUP_R2_ENDPOINT)) throw new Error('BACKUP_R2_ENDPOINT precisa usar HTTPS');
  const horas = Number(env.BACKUP_HORAS?.trim() || 24);
  if (!(horas >= 1 && horas <= 24)) throw new Error('BACKUP_HORAS precisa ser um número de 1 a 24');
  if (envio) chavePublica(valores.BACKUP_CHAVE_PUBLICA);
  return {
    // O painel do Cloudflare mostra o endereço com o nome do bucket no fim; aqui só vale a primeira parte.
    endereco: new URL(valores.BACKUP_R2_ENDPOINT).origin, bucket: valores.BACKUP_R2_BUCKET, horas,
    chaveId: valores.BACKUP_R2_CHAVE_ID, segredo: valores.BACKUP_R2_CHAVE_SECRETA, publica: valores.BACKUP_CHAVE_PUBLICA,
  };
}

function chavePublica(texto) {
  try {
    // Só o formato público (SPKI): uma chave privada colada aqui por engano é recusada.
    const chave = createPublicKey({ key: Buffer.from(texto, 'base64'), format: 'der', type: 'spki' });
    if (chave.asymmetricKeyType === 'rsa' && chave.asymmetricKeyDetails.modulusLength >= 3072) return chave;
  } catch { /* cai no erro abaixo */ }
  throw new Error('BACKUP_CHAVE_PUBLICA não é uma chave pública válida');
}

// ---------- Criptografia ----------
// Arquivo: marca | tamanho da chave (2 bytes) | chave AES fechada com RSA-OAEP | iv (12) | AES-256-GCM do gzip | selo (16)

export async function criptografar(entrada, destino, publica) {
  const chave = randomBytes(32);
  const iv = randomBytes(12);
  const fechada = publicEncrypt({ key: chavePublica(publica), ...oaep }, chave);
  const tamanho = Buffer.alloc(2);
  tamanho.writeUInt16BE(fechada.length);
  const inicio = Buffer.concat([marca, tamanho, fechada, iv]);
  const cifra = createCipheriv('aes-256-gcm', chave, iv);
  cifra.setAAD(inicio);
  const resumo = createHash('sha256');
  let bytes = 0;
  const contar = parte => { resumo.update(parte); bytes += parte.length; return parte; };
  await pipeline(entrada, createGzip(), cifra, async function* juntar(partes) {
    yield contar(inicio);
    for await (const parte of partes) yield contar(parte);
    yield contar(cifra.getAuthTag());
  }, createWriteStream(destino, { mode: 0o600 }));
  return { bytes, resumo: resumo.digest('hex') };
}

export async function abrirArquivo(origem, destino, privada) {
  const total = (await stat(origem)).size;
  const arquivo = await open(origem);
  let inicio;
  let selo;
  try {
    const ler = async (posicao, quantos) => {
      const { buffer, bytesRead } = await arquivo.read(Buffer.alloc(quantos), 0, quantos, posicao);
      if (bytesRead !== quantos) throw new Error('Cópia incompleta');
      return buffer;
    };
    const comeco = await ler(0, marca.length + 2);
    if (!comeco.subarray(0, marca.length).equals(marca)) throw new Error('O arquivo não é uma cópia criptografada');
    inicio = await ler(0, comeco.length + comeco.readUInt16BE(marca.length) + 12);
    if (total < inicio.length + 16) throw new Error('Cópia incompleta');
    selo = await ler(total - 16, 16);
  } finally {
    await arquivo.close();
  }
  let chave;
  try {
    chave = privateDecrypt({ key: createPrivateKey(privada), ...oaep }, inicio.subarray(marca.length + 2, -12));
  } catch {
    throw new Error('A chave privada não abre esta cópia');
  }
  const cifra = createDecipheriv('aes-256-gcm', chave, inicio.subarray(-12), { authTagLength: 16 });
  cifra.setAAD(inicio);
  cifra.setAuthTag(selo);
  const parcial = destino + '.parcial';
  try {
    await pipeline(createReadStream(origem, { start: inicio.length, end: total - 17 }), cifra, createGunzip(),
      createWriteStream(parcial, { mode: 0o600 }));
    await rename(parcial, destino);
  } catch (erro) {
    await rm(parcial, { force: true });
    throw new Error('Cópia alterada ou corrompida', { cause: erro });
  }
}

// ---------- Cloudflare R2 (S3, assinatura AWS V4) ----------

const codificar = texto => encodeURIComponent(texto).replace(/[!'()*]/gu, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function assinar({ metodo, url, chaveId, segredo, resumo, regiao = 'auto', agora = new Date(), cabecalhos = {} }) {
  const momento = agora.toISOString().replace(/[-:]|\.\d+/gu, '');
  const todos = { ...cabecalhos, host: url.host, 'x-amz-content-sha256': resumo, 'x-amz-date': momento };
  const nomes = Object.keys(todos).sort();
  const consulta = [...url.searchParams].map(([nome, valor]) => codificar(nome) + '=' + codificar(valor)).sort().join('&');
  const pedido = [metodo, url.pathname, consulta, ...nomes.map(nome => nome + ':' + todos[nome]), '', nomes.join(';'), resumo].join('\n');
  const escopo = [momento.slice(0, 8), regiao, 's3', 'aws4_request'].join('/');
  const texto = ['AWS4-HMAC-SHA256', momento, escopo, createHash('sha256').update(pedido).digest('hex')].join('\n');
  const chave = escopo.split('/').reduce((atual, parte) => createHmac('sha256', atual).update(parte).digest(), 'AWS4' + segredo);
  const assinatura = createHmac('sha256', chave).update(texto).digest('hex');
  return { ...todos, authorization: `AWS4-HMAC-SHA256 Credential=${chaveId}/${escopo}, SignedHeaders=${nomes.join(';')}, Signature=${assinatura}` };
}

const enderecoDe = (config, nome = '') => new URL(`${config.endereco}/${codificar(config.bucket)}/${nome.split('/').map(codificar).join('/')}`);

async function enviarArquivo(config, nome, caminho, { bytes, resumo }) {
  const url = enderecoDe(config, nome);
  const { host: _, ...headers } = assinar({ metodo: 'PUT', url, resumo, ...config });
  await new Promise((pronto, falhou) => {
    const pedir = url.protocol === 'https:' ? pedirHttps : pedirHttp;
    const pedido = pedir(url, { method: 'PUT', headers: { ...headers, 'content-length': bytes } }, resposta => {
      resposta.resume();
      resposta.on('error', falhou);
      resposta.on('end', () => resposta.statusCode === 200 ? pronto() : falhou(new Error('O bucket recusou a cópia: ' + resposta.statusCode)));
    });
    pedido.setTimeout(120_000, () => pedido.destroy(new Error('O bucket parou de responder')));
    pipeline(createReadStream(caminho), pedido).catch(falhou);
  });
}

async function ler(config, url) {
  const { host: _, ...headers } = assinar({ metodo: 'GET', url, resumo: createHash('sha256').digest('hex'), ...config });
  const resposta = await fetch(url, { headers, redirect: 'error' });
  if (!resposta.ok) throw new Error('O bucket respondeu ' + resposta.status);
  return resposta;
}

export async function listarCopias(config) {
  const copias = [];
  let continuar;
  do {
    const url = enderecoDe(config);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', pasta);
    if (continuar) url.searchParams.set('continuation-token', continuar);
    const xml = await (await ler(config, url)).text();
    for (const [, nome] of xml.matchAll(/<Key>([^<]+)<\/Key>/gu)) {
      const copia = nome.slice(pasta.length, -extensao.length);
      if (nome === pasta + copia + extensao && formatoCopia.test(copia)) copias.push(copia);
    }
    continuar = /<IsTruncated>true</u.test(xml) && /<NextContinuationToken>([^<]+)</u.exec(xml)?.[1];
  } while (continuar);
  return copias.sort();
}

// ---------- Cópia e envio ----------

// O pg_dump lê uma foto consistente do banco, com a WuzAPI em uso. A saída já vai criptografada para o disco.
export async function rodar(config, { comando = 'pg_dump', log = console } = {}) {
  const temporaria = await mkdtemp(join(tmpdir(), 'backup-'));
  try {
    const copia = new Date().toISOString().slice(0, 19).replaceAll(':', '-');
    const cifrado = join(temporaria, 'copia');
    const dump = spawn(comando, ['--format=custom', '--compress=0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let motivo = '';
    dump.stderr.on('data', parte => { motivo = (motivo + parte).slice(-500); });
    const fim = new Promise((pronto, falhou) => { dump.on('error', falhou); dump.on('close', pronto); });
    const [tamanho, saida] = await Promise.all([criptografar(dump.stdout, cifrado, config.publica), fim]);
    // Só envia depois de o pg_dump terminar bem: nada pela metade chega ao bucket.
    if (saida !== 0) throw new Error('O pg_dump falhou: ' + motivo.trim());
    await enviarArquivo(config, pasta + copia + extensao, cifrado, tamanho);
    log.info(`Cópia ${copia} enviada: ${(tamanho.bytes / 1e6).toFixed(1)} MB criptografados.`);
    return copia;
  } finally {
    await rm(temporaria, { recursive: true, force: true });
  }
}

const dataDe = copia => Date.parse(copia.replace(/T(\d\d)-(\d\d)-(\d\d)$/u, 'T$1:$2:$3Z'));

/** Quanto falta para a próxima cópia. A última vem do bucket, então um deploy não gera cópia repetida. */
export const faltaPara = (ultima, horas, agora) =>
  ultima ? Math.min(horas * HORA, dataDe(ultima) + horas * HORA - agora) : 0;

async function servico(config) {
  console.info(`Backup ligado: uma cópia a cada ${config.horas} h.`);
  for (;;) {
    try {
      const falta = faltaPara((await listarCopias(config)).at(-1), config.horas, Date.now());
      if (falta > 0) await esperar(falta);
      await rodar(config);
    } catch (erro) {
      console.error('O backup falhou; nova tentativa em 15 minutos. ' + erro.message);
      await esperar(HORA / 4);
    }
  }
}

// ---------- Restauração ----------

export async function restaurar(config, { privada, destino, copia }) {
  if (existsSync(destino)) throw new Error('O arquivo de destino já existe: ' + destino);
  const copias = await listarCopias(config);
  copia ||= copias.at(-1);
  if (!copia) throw new Error('Nenhuma cópia no bucket');
  if (!copias.includes(copia)) throw new Error('Cópia não encontrada: ' + copia);
  const temporaria = await mkdtemp(join(tmpdir(), 'restaurar-'));
  try {
    const cifrado = join(temporaria, 'baixado');
    const resposta = await ler(config, enderecoDe(config, pasta + copia + extensao));
    await pipeline(Readable.fromWeb(resposta.body), createWriteStream(cifrado, { mode: 0o600 }));
    await abrirArquivo(cifrado, destino, privada);
    return copia;
  } finally {
    await rm(temporaria, { recursive: true, force: true });
  }
}

// ---------- Comandos ----------

async function principal([comando = 'servico', ...resto]) {
  if (!['servico', 'agora', 'listar', 'restaurar'].includes(comando)) throw new Error('Comando desconhecido: ' + comando);
  const config = lerConfig(process.env, { envio: comando === 'servico' || comando === 'agora' });
  if (!config && comando === 'servico') {
    console.info('Backup desligado: configure as variáveis BACKUP_* (BACKUP.md).');
    for (;;) await esperar(24 * HORA);
  }
  if (!config) throw new Error('Configure as variáveis BACKUP_* (BACKUP.md)');
  if (comando === 'servico') return servico(config);
  if (comando === 'agora') return rodar(config);
  if (comando === 'listar') return console.info((await listarCopias(config)).join('\n') || 'Nenhuma cópia');
  const [chave, destino, copia] = resto;
  if (!chave || !destino) throw new Error('Uso: restaurar <arquivo-da-chave-privada> <arquivo-de-destino> [cópia]');
  const feita = await restaurar(config, { privada: await readFile(chave, 'utf8'), destino, copia });
  console.info(`Cópia ${feita} aberta em ${resolve(destino)}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  principal(process.argv.slice(2)).catch(erro => {
    console.error(erro.message);
    process.exitCode = 1;
  });
}
