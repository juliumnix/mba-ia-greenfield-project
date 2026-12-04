# Phase 03 — Upload e Processamento de Vídeos — Library References

> Verificado em 2026-12-03 via npm registry e documentação oficial. Versões "latest"
> mudam rápido (o AWS SDK v3 publica várias vezes por semana); os ranges `^` abaixo
> aceitam minors novos, mas `client-s3` e `s3-request-presigner` devem sempre ser
> instalados na **mesma versão** — o implementador confirma o resolvido no
> `package-lock.json` e registra a versão efetiva aqui se divergir.

## npm — fila

| Package | Range no plano | Latest verificado (2026-12-03) | Notas / referência oficial |
|---------|---------------|-------------------------------|----------------------------|
| `@nestjs/bullmq` | `^11.0.5` | 12.0.2 (linha 12.x — **não usar**: exige NestJS 12); linha 11.x latest `11.0.5` | Integração oficial NestJS para BullMQ. **11.0.5 adiciona suporte a BullMQ v6** (`@nestjs/bullmq` 11 → BullMQ 6). API usada: `BullModule.forRootAsync`, `BullModule.registerQueue`, `@Processor()`, `WorkerHost`, `@OnWorkerEvent()`, `@InjectQueue()`, `UnrecoverableError` (este último exportado por `bullmq`). Docs oficiais NestJS — capítulo BullMQ; BullMQ docs: https://docs.bullmq.io/api/index.html e changelog https://docs.bullmq.io/changelog. **Versão efetiva instalada (SI-03.1, 2026-12-03): `11.0.5`.** Instalação exigiu `--legacy-peer-deps`: `typeorm@0.3.28` declara `peerOptional ioredis@^5.0.4`, incompatível com o `ioredis@^6.1.0` exigido pelo plano (BullMQ 6); o peer é opcional e o TypeORM não usa ioredis neste projeto (sem cache Redis configurado), então a resolução legada é segura. |
| `bullmq` | `^6.7.0` | `6.7.12` (publicado 2026-12-03) | Fila sobre Redis. v6 (lançado 2026-07-30): `ioredis` virou peer dependency opcional (instalar explicitamente); `repeat` legado removido (não usado aqui); backend PostgreSQL opcional (não usado — usamos Redis). Requer `maxRetriesPerRequest: null` no cliente ioredis e Redis com `maxmemory-policy noeviction`. Notas da v6: https://bullmq.io/news/260927/bullmq-v6-postgresql/. **Versão efetiva instalada (SI-03.1): `6.7.12`.** |
| `ioredis` | `^6.1.0` | `6.1.1` (publicado 2026-12-02) | Cliente Redis. v6.x exige **Node >= 20** (projeto usa Node 25.6.0 — ok). API usada: apenas via `BullModule.forRootAsync` (`connection: { host, port, maxRetriesPerRequest: null }`); nenhum uso direto de `new Redis()` no plano. **Versão efetiva instalada (SI-03.1): `6.1.1`.** |

## npm — storage (AWS SDK v3)

| Package | Range no plano | Latest verificado (2026-12-03) | Notas / referência oficial |
|---------|---------------|-------------------------------|----------------------------|
| `@aws-sdk/client-s3` | `^3.1166.0` | `3.1166.0` (nov/2026) | Cliente S3. Comandos usados: `S3Client`, `HeadBucketCommand`, `CreateBucketCommand`, `PutBucketLifecycleConfigurationCommand`, `CreateMultipartUploadCommand`, `UploadPartCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`, `ListPartsCommand`, `GetObjectCommand` (com `Range`), `PutObjectCommand`. Config MinIO: `endpoint: 'http://minio:9000'`, `forcePathStyle: true`, credenciais root do MinIO, região `us-east-1`. Docs oficiais: AWS SDK for JavaScript v3 — API Reference (S3 Client). **Versão efetiva instalada (SI-03.1): `3.1184.0` (range `^3.1166.0` resolveu minor mais recente).** |
| `@aws-sdk/s3-request-presigner` | `^3.1166.0` | `3.1166.0` (nov/2026) | `getSignedUrl(client, command, { expiresIn })` para assinar `UploadPartCommand`. **Manter a mesma versão do `client-s3`** — presigner e cliente de minors diferentes geram erro de assinatura em runtime, não erro de tipo. **Versão efetiva instalada (SI-03.1): `3.1184.0` — mesma versão do `client-s3`, conforme exigido.** |
| `@aws-sdk/lib-storage` | — | — | **Não usado.** O `Upload` gerenciado é para uploads via backend; aqui os bytes vão direto do cliente ao storage via multipart presigned, então só `client-s3` + presigner são necessários |

## Imagens Docker

| Imagem | Tag pinnada no plano | Notas |
|--------|---------------------|-------|
| `pgsty/silo` (fork comunitário do MinIO) | `RELEASE.2026-11-09T00-00-00Z` | **Atenção — upstream arquivado:** o repositório oficial `minio/minio` foi arquivado em abril de 2026 e não publica mais imagens; a última imagem Docker Hub (`minio/minio:RELEASE.2025-09-07T16-13-09Z`) não tem o fix da CVE-2025-62506, e o Quay rejeita pulls anônimos desde setembro de 2026. O fork PGSTY (Silo, ex-`pgsty/minio`) é o caminho mantido para S3-compatível local com console (portas 9000 S3 API / 9001 console, `server /data --console-address ":9001"`). O implementador deve confirmar a tag mais recente do fork na implementação e registrar a efetiva aqui. Fallback documentado: última tag oficial, com a ressalva da CVE. **Tag efetiva usada (SI-03.1, 2026-12-03): `RELEASE.2026-11-12T00-00-00Z`** — tag mais recente do fork na data da implementação, confirmada na API do Docker Hub (`pgsty/silo:RELEASE.2026-11-12T00-00-00Z`, publicada 2026-11-12, digest amd64 `6f48a60830eb…`) e na página oficial de versões do Silo (silo.pgsty.com/compatibility/versions — "SILO 20261112 is the current published Server release"). A tag do plano (`RELEASE.2026-11-09T00-00-00Z`) existe, mas foi sucedida 3 dias depois; o plano (SI-03.1) e o Compose foram atualizados para a 11-12. |
| `redis` (imagem oficial) | `8.12.0-alpine` | Redis 8, tag existente no Docker Hub oficial (`8.12.0-alpine` / `8.12-alpine`). Compose roda com `redis-server --appendonly yes --maxmemory-policy noeviction` (BullMQ exige `noeviction`: eviction apagaria chaves da fila) |
| `postgres` | `17` (já em uso) | Sem mudança nesta fase |

## FFmpeg

| Ferramenta | Origem | Notas |
|-----------|--------|-------|
| `ffmpeg` + `ffprobe` | `apt install ffmpeg` no `Dockerfile.dev` (imagem `node:25.6.0-slim`, Debian trixie) | Esperado FFmpeg 7.x no trixie — confirmar com `ffmpeg -version` dentro do container na SI-03.1 e registrar a versão efetiva aqui. `ffprobe` vem no mesmo pacote. Comandos usados: `ffprobe -v error -print_format json -show_format -show_streams <arquivo>`; `ffmpeg -hide_banner -loglevel error -ss <t> -i <arquivo> -frames:v 1 -vf scale=<largura>:-2 -f image2pipe -vcodec mjpeg pipe:1`. Invocação sempre via `child_process.spawn` com argv (nunca `exec` com interpolação de paths). `fluent-ffmpeg` **não** deve ser usado (repositório arquivado em maio de 2025, incompatível com FFmpeg 7+) — ver TD-04 |

## Compatibilidade com o stack atual

- NestJS `11.0.1`, `@nestjs/config` `4.0.3`, `@nestjs/typeorm` `11.0.1`, TypeORM `0.3.28`,
  Node `25.6.0`, TypeScript `5.7.3`, Jest `30` — nenhum upgrade do stack nesta fase.
- `@nestjs/bullmq@^11.0.5` é a linha compatível com NestJS 11; `bullmq@^6.7.0` e
  `ioredis@^6.1.0` são os peers que ela suporta nessa linha.
- AWS SDK v3 requer Node >= 18 (projeto: Node 25 — ok).
