# Phase 03 — Upload e Processamento de Vídeos — Context

> **Phase:** 03 — Upload e Processamento de Vídeos
> **Status:** planning concluído (2026-12-03) — implementation não iniciada
> **Plan:** `docs/phases/phase-03-videos/phase-03-videos.md`
> **Validation:** `docs/phases/phase-03-videos/validation.md` (status CLEAN)

## Contexto

A Fase 03 entrega o núcleo de mídia do StreamTube no backend: upload de vídeos de até
10GB sem que os bytes passem pela API, pré-cadastro do vídeo como rascunho, processamento
assíncrono (metadados + thumbnail), URL única por vídeo e reprodução via streaming com
Range, além de download. O frontend Next.js ainda não existe; o cliente do protocolo de
upload multipart será construído numa fase posterior — os testes E2E desta fase atuam como
cliente (PUT direto nas URLs pré-assinadas).

Tudo acontece em `nestjs-project/` (NestJS 11 + TypeORM + PostgreSQL 17). Não há código
de produção nesta fase de planejamento: os artefatos aqui são apenas os documentos em
`docs/phases/phase-03-videos/`.

## Escopo

### Dentro do escopo

- Módulo `videos` no backend: entidade `Video`, ciclo de vida
  `rascunho → processando → pronto / erro`.
- Upload multipart S3: iniciação (cria rascunho + `UploadId`), assinatura de partes
  (uma parte por chamada), conclusão (completa o multipart + enfileira o job),
  abort (cancela o multipart e remove o rascunho).
- Worker de processamento (BullMQ + Redis): `ffprobe` para duração, resolução, codec
  e fps; thumbnail de 1 frame via `ffmpeg`, enviada ao storage.
- URL única por vídeo: `short_id` curto e único, sem colisão, usado nas URLs públicas
  de streaming/download/thumbnail.
- Streaming `GET /videos/:shortId/stream` com `Range` (206 Partial Content) e
  download `GET /videos/:shortId/download`, ambos mediados pela API com o bucket privado.
- Listagem e consulta dos vídeos do próprio canal (autenticado, dono).
- Infra em `nestjs-project/compose.yaml`: MinIO, Redis e o serviço `worker`
  (segundo entrypoint NestJS, mesmo código e mesma imagem do `nestjs-api`).
- Config namespaces `registerAs` + Joi (`storage`, `queue`, `videos`), migrations
  TypeORM e testes unit/integration/e2e por SI, seguindo o testing guide do projeto.

### Fora do escopo (não inventar requisitos além destes)

- Frontend Next.js (qualquer tela, player ou cliente de upload no browser).
- Edição de título/descrição/categoria, thumbnail customizada, visibilidade
  público/unlisted e fluxo rascunho → publicação — tudo da Fase 04.
- Página de visualização, contagem de visualizações e sugestões — Fase 05.
- Transcodificação / adaptive bitrate (não há transcode nesta fase: o arquivo
  original é o que se armazena e se serve).
- Bull Board (dashboard da fila) — fica para depois; observabilidade via logs e
  eventos do BullMQ.
- Contagem de visualizações e métricas de playback.
- Storage de produção / migração para S3 real — preocupação da Fase 07.

## Dependências das Fases 01/02 (assumidas como entregues e funcionais)

| Dependência | De onde vem | Uso na Fase 03 |
|-------------|-------------|----------------|
| Canal 1:1 com o usuário (`channels`, `user_id` único) | Fase 02 (SI-02.3, SI-02.15 — `ChannelsModule`, `ChannelsService`) | Todo vídeo pertence a um canal; o dono do vídeo é o usuário do canal. `VideosModule` importa `ChannelsModule` e usa o `Repository<Channel>` exportado para resolver o canal do usuário autenticado |
| `JwtAuthGuard` global (`APP_GUARD`) + `@Public()` + `@CurrentUser()` | Fase 02 (SI-02.9) | Upload, listagem e consulta exigem autenticação; streaming, download e thumbnail são `@Public()` (acesso anônimo, como exige o plano geral) |
| `DomainException` + `DomainExceptionFilter` e formato `{ statusCode, error, message }` | Fase 02 (SI-02.2, TD-07) | Herdado sem redefinição; a Fase 03 só adiciona códigos ao catálogo |
| `ValidationPipe` global (`whitelist`, `forbidNonWhitelisted`, `transform`) | Fase 02 (SI-02.2) | Validação dos DTOs de upload |
| `class-validator` + `class-transformer` nos DTOs | Fase 02 (TD-06) | Mesmo padrão nos DTOs da Fase 03 |
| Migrations TypeORM + `migrations.integration-spec.ts` | Fase 01/02 (SI-02.16) | A nova migration de `videos` é verificada pelo mesmo teste (estendido na SI-03.10) |
| Config `registerAs` + Joi (`env.validation.ts`, `.env.example`) | Fase 01/02 (SI-02.1) | Mesmo padrão para os namespaces `storage`, `queue` e `videos` |
| `create-test-data-source.ts`, Mailpit, Compose com `db` | Fase 01/02 | Testes de integração/E2E rodam no container com os serviços do Compose |

## Decisões adotadas

Fonte: `docs/decisions/technical-decisions-phase-03-videos.md` (Status **Decided**,
2026-12-03 — adotadas pelo coordenador com base nas recomendações da pesquisa;
o Julio pode revisar depois).

| ID | Decisão |
|----|---------|
| TD-01 | **Fila: BullMQ + Redis** — `@nestjs/bullmq` (`BullModule.forRootAsync` / `registerQueue`), processor com `@Processor()` estendendo `WorkerHost`, retries com `attempts` + `backoff` exponencial, `UnrecoverableError` para falhas permanentes. Sem Bull Board nesta fase |
| TD-02 | **Upload 10GB: S3 Multipart com presigned URLs por parte** (AWS SDK v3) — bytes nunca passam pela API; pré-cadastro como rascunho na iniciação; assinatura de uma parte por chamada; conclusão valida o total enviado via `ListParts` e enfileira o job |
| TD-03 | **Storage: MinIO local single-node no Compose, S3-compatível** — **bucket único `streamtube` com prefixos** `videos/` e `thumbnails/` (decisão do plano: um bucket só, em vez de dois — uma criação/seed, uma configuração, lifecycle por prefixo; a separação por prefixo basta porque o acesso é sempre mediado pela API e o bucket é sempre privado). Imagem pinnada: `pgsty/silo:RELEASE.2026-11-09T00-00-00Z` (fork comunitário mantido — o repositório oficial `minio/minio` foi arquivado em abril de 2026 e não publica mais imagens) |
| TD-04 | **Processamento: FFmpeg/ffprobe CLI direto via `child_process.spawn` no worker** — `ffprobe` (duração/resolução/codec/fps); thumbnail de 1 frame via `ffmpeg` (seek em 1s, fallback 0s; largura máx. 1280px, JPEG) |
| TD-05 | **Streaming/download: API proxy com Range (206 Partial Content), bucket privado, gate `status = pronto`** — sem `Range` responde 200 com o arquivo inteiro; `Range` insatisfazível responde 416 |

## Decisões de detalhamento fixadas no plano (validação — ver `validation.md`)

Estas não estavam no documento de decisões e foram fixadas durante a validação do
plano, para que nenhum SI precise decidir em tempo de implementação:

- **Worker:** entrypoint separado `src/worker.ts` (`NestFactory.createApplicationContext`)
  com `WorkerModule` importando `AppModule` + `VideoProcessingModule`; o processor vive
  só no `VideoProcessingModule`, para a API nunca processar jobs. Serviço `worker` no
  Compose com o mesmo build/imagem do `nestjs-api`.
- **`short_id`:** 10 caracteres de `crypto.randomInt` sobre `[A-Za-z0-9]`, coluna única,
  retry (máx. 5) em colisão `23505` — mesmo padrão do nickname da Fase 02.
- **Título inicial:** derivado do `filename` sem extensão na iniciação; descrição e
  categoria ficam para a Fase 04.
- **Tipos aceitos:** `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`,
  `video/x-msvideo`; tamanho máximo 10 GiB (`10737418240` bytes), validado na iniciação.
- **Chaves de objeto:** `videos/<videoId>/<filename sanitizado>` e
  `thumbnails/<videoId>.jpg`.
- **Presigned URLs de parte:** expiração 3600s (configurável).
- **Partes:** tamanho mínimo 5 MiB (exceto a última), máx. 10000 partes; o cliente
  escolhe o tamanho; a conclusão exige que a soma de `ListParts` seja igual ao
  `file_size` declarado.
- **Job:** nome `process-video`, `jobId = process-video:<videoId>` (dedupe), `attempts: 3`,
  backoff exponencial a partir de 5000ms, `removeOnComplete: 100`, `removeOnFail: 100`.
  Falha permanente de mídia (ex.: `ffprobe` rejeita o arquivo) usa `UnrecoverableError`
  e marca o vídeo `erro` imediatamente; falha transitória retenta; ao esgotar as
  tentativas, o evento `failed` marca `erro` com `error_message`.
- **Falha de enqueue após `CompleteMultipartUpload`:** o vídeo vai para `erro` com
  `error_message` e a resposta é 503 `PROCESSING_ENQUEUE_FAILED` (o multipart já
  concluído não pode ser re-completado; re-enfileirar é trabalho futuro, fora da fase).
- **Acesso:** vídeo de outro canal (ou inexistente) responde 404 `VIDEO_NOT_FOUND`
  — sem revelar existência. Stream/download/thumbnail exigem `status = pronto`
  (senão 409 `VIDEO_NOT_READY`); são `@Public()` (anônimos).
- **Abandono de upload:** regra de lifecycle no bucket (via `PutBucketLifecycleConfiguration`
  no `StorageService`) abortando multiparts incompletos após 7 dias; abort explícito
  via endpoint também existe.
- **FFmpeg no container:** instalado via `apt` no `Dockerfile.dev` (imagem compartilhada
  por API e worker); `ffprobe` vem no mesmo pacote.
- **Redis:** `redis:8.12.0-alpine`, `--appendonly yes`, `--maxmemory-policy noeviction`
  (eviction apagaria chaves da fila — BullMQ exige `noeviction`).
- **Conexão BullMQ/ioredis:** `maxRetriesPerRequest: null` (exigência do BullMQ).
