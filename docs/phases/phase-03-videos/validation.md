# Phase 03 — Upload e Processamento de Vídeos — Validation

> **Status:** CLEAN
> **Date:** 2026-12-03
> **Sources validated:** `docs/project-plan.md` (Fase 03), `docs/decisions/technical-decisions-phase-03-videos.md` (Status Decided), `docs/decisions/technical-decisions-phase-02-auth.md` (Decisions Summary), `docs/phases/phase-02-auth.md`, `nestjs-project/package.json`, `nestjs-project/compose.yaml`, `nestjs-project/src/` (módulos, entidades e guards existentes), `.claude/skills/testing-guide-nestjs-project/SKILL.md`.

Validação executada antes da geração do plano, conforme `.claude/skills/plan-phase/SKILL.md`.
Nenhum item ficou pendente sem explicação: tudo que foi encontrado foi resolvido com
uma decisão tomada e justificada abaixo (registrada também em `context.md` e aplicada
no plano). Não há bloqueios para a implementação.

---

## 1. Inconsistências entre documentos

| # | Achado | Resolução |
|---|--------|-----------|
| 1.1 | Nenhuma. As capacidades do `project-plan.md` (upload até 10GB, rascunho na iniciação, processamento automático, thumbnail, URL única, streaming, download) têm correspondência 1:1 com TD-01–TD-05, sem contradição. | — |
| 1.2 | Nenhum conflito entre as TDs da Fase 03, nem com as decisões da Fase 02 (Argon2id, JWT, `DomainException` `{ statusCode, error, message }`, `class-validator`, throttler). A Fase 03 herda o formato de erro da Fase 02 sem redefini-lo. | — |
| 1.3 | A pesquisa de TD-03 dizia "buckets `videos/` e `thumbnails/`" de forma ambígua (dois buckets vs. um bucket com prefixos). | **RESOLVIDO:** um único bucket `streamtube` com prefixos `videos/` e `thumbnails/`. Justificativa: uma criação/seed, uma configuração, lifecycle por prefixo; a separação por prefixo basta porque o acesso é sempre mediado pela API e o bucket é sempre privado. Decisão registrada no documento de decisões (TD-03) e em `context.md`. |

## 2. Ambiguidades no escopo

| # | Achado | Resolução |
|---|--------|-----------|
| 2.1 | "URL única por vídeo" não definia o mecanismo de geração nem o que acontece em colisão. | **RESOLVIDO:** `short_id` com 10 caracteres de `crypto.randomInt` sobre `[A-Za-z0-9]`, coluna única, retry (máx. 5) em violação `23505` — mesmo padrão do nickname da Fase 02 (SI-02.15). |
| 2.2 | "Pré-cadastro como rascunho" não definia quais campos o rascunho tem na iniciação (título? descrição? categoria?). | **RESOLVIDO:** a iniciação recebe `filename`, `content_type` e `file_size`; o título inicial deriva do `filename` sem extensão; descrição e categoria ficam para a Fase 04 (edição). |
| 2.3 | O plano não definia a topologia do worker (segundo processo NestJS vs. mesmo app). | **RESOLVIDO:** entrypoint separado `src/worker.ts` (`createApplicationContext`) com `WorkerModule` importando `AppModule` + `VideoProcessingModule`; o `@Processor()` vive só no `VideoProcessingModule`, para a API nunca processar jobs. Serviço `worker` no Compose, mesmo build/imagem do `nestjs-api`. |
| 2.4 | "Thumbnail de 1 frame" não definia qual frame, nem dimensões/formato. | **RESOLVIDO:** frame em 1s (fallback 0s se o vídeo for mais curto ou o seek falhar); `scale=1280:-2`, JPEG. |
| 2.5 | O plano não definia como o cliente assina as partes (uma chamada por parte vs. lote). | **RESOLVIDO:** uma parte por chamada (`POST /videos/:id/upload/sign-part` com `part_number`); o cliente paraleliza as chamadas. |
| 2.6 | Não estava definido se stream/download exigem autenticação. O plano geral diz que anônimos assistem livremente, mas a Fase 04 introduzirá visibilidade unlisted. | **RESOLVIDO:** stream/download/thumbnail são `@Public()` (anônimos) nesta fase, com gate único `status = pronto`. O gate de visibilidade (public/unlisted) é da Fase 04 e reutilizará os mesmos endpoints. |
| 2.7 | Não estava definido se o `UploadId` do multipart é exposto ao cliente. | **RESOLVIDO:** não. O `UploadId` e a `object_key` vivem só na linha do vídeo; a resposta da iniciação devolve `id`, `short_id`, `status` e os limites (`part_size_min`, `max_parts`). |

## 3. Decisões faltantes

| # | Achado | Resolução |
|---|--------|-----------|
| 3.1 | Tipos de vídeo aceitos e tamanho máximo não estavam operacionalizados (só "até 10GB"). | **RESOLVIDO:** allowlist `video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`, `video/x-msvideo`; máximo 10 GiB (`10737418240` bytes) validado na iniciação (413 `UPLOAD_TOO_LARGE`, 415 `UNSUPPORTED_VIDEO_TYPE`). |
| 3.2 | Expiração das URLs pré-assinadas não definida. | **RESOLVIDO:** 3600s, configurável via `PRESIGNED_URL_EXPIRES_IN_SECONDS`. |
| 3.3 | Limites de partes do S3 (mín. 5 MiB, máx. 10000) não mencionados. | **RESOLVIDO:** documentados no plano e devolvidos na iniciação; o cliente escolhe o tamanho da parte; a conclusão valida o total via `ListParts`. |
| 3.4 | Política de retries do job não definida. | **RESOLVIDO:** `attempts: 3`, backoff exponencial a partir de 5000ms, `jobId = process-video:<videoId>` (dedupe), `removeOnComplete: 100`, `removeOnFail: 100`. |
| 3.5 | Bull Board citado como "opcional" na tarefa, sem decisão. | **RESOLVIDO:** fora do escopo da Fase 03; observabilidade via logs/eventos do BullMQ. |
| 3.6 | Imagem MinIO: a pesquisa foi escrita antes da checagem de disponibilidade atual. Verificação em 2026-12-03: o repositório oficial `minio/minio` foi arquivado em abril de 2026, não publica mais imagens (última: `RELEASE.2025-09-07T16-13-09Z`, sem o fix da CVE-2025-62506) e o Quay rejeita pulls anônimos desde setembro de 2026. | **RESOLVIDO:** pinnar o fork comunitário mantido `pgsty/silo:RELEASE.2026-11-09T00-00-00Z` (S3-compatível, com console). O implementador deve confirmar a tag mais recente do fork na implementação e registrar a escolha; o plano registra o fallback (última tag oficial, com a ressalva da CVE) em `library-refs.md`. |
| 3.7 | Versões das libs novas não estavam fixadas (e `@nestjs/bullmq` 12.x exige NestJS 12, incompatível com o NestJS 11 do projeto). | **RESOLVIDO:** `@nestjs/bullmq@^11.0.5` (11.0.5 adiciona suporte a BullMQ v6) + `bullmq@^6.7.0` + `ioredis@^6.1.0`; `@aws-sdk/client-s3@^3.1166.0` e `@aws-sdk/s3-request-presigner@^3.1166.0` (mesma versão, como exige o SDK); `redis:8.12.0-alpine`. Ver `library-refs.md`. |
| 3.8 | FFmpeg não existe na imagem atual (`Dockerfile.dev` instala só `procps` e `curl`). | **RESOLVIDO:** instalar `ffmpeg` via `apt` no `Dockerfile.dev` (imagem compartilhada por API e worker; `ffprobe` vem no mesmo pacote). |

## 4. Gaps de dependência

| # | Achado | Resolução |
|---|--------|-----------|
| 4.1 | Nenhum gap bloqueador. Todas as dependências das Fases 01/02 existem: `Channel` 1:1, `JwtAuthGuard` + `@Public()` + `@CurrentUser()`, `DomainException`, `ValidationPipe`, migrations, config `registerAs` + Joi. | — |
| 4.2 | `VideosService` precisa resolver o canal do usuário autenticado, mas `ChannelsService` não expõe busca por usuário (só `createChannel`). | **RESOLVIDO:** `VideosService` injeta `Repository<Channel>` (o `ChannelsModule` já exporta o `TypeOrmModule.forFeature([Channel])`); nenhuma mudança no `ChannelsService` é necessária. |
| 4.3 | `Channel` não tem relação com vídeos; a listagem "vídeos do canal" precisa do lado inverso. | **RESOLVIDO:** adicionar `@OneToMany(() => Video, video => video.channel)` em `Channel` (aditivo, sem nova coluna; coberto pela migration da SI-03.3). |
| 4.4 | BullMQ 6 exige `maxRetriesPerRequest: null` no cliente ioredis e Redis com `maxmemory-policy noeviction`, o que não estava no plano inicial. | **RESOLVIDO:** ambos fixados nas SIs de infra (SI-03.1) e documentados em `context.md`. |

## 5. Consequências não mapeadas

| # | Achado | Resolução |
|---|--------|-----------|
| 5.1 | **Falha de enqueue após `CompleteMultipartUpload`:** o multipart já concluído não pode ser re-completado (o S3 responde `NoSuchUpload`), então um retry ingênuo do `complete` falharia e o vídeo ficaria preso em `rascunho` com o objeto armazenado. | **RESOLVIDO:** se o enqueue falhar, o vídeo vai para `erro` com `error_message` e a resposta é 503 `PROCESSING_ENQUEUE_FAILED`. Re-enfileirar manualmente é trabalho futuro, fora da fase. |
| 5.2 | **Colisão de `short_id` / condição de corrida** em dois uploads simultâneos. | **RESOLVIDO:** coluna única + retry com novo `short_id` (máx. 5 tentativas) em `23505`, mesmo padrão do nickname da Fase 02. |
| 5.3 | **Arquivo corrompido / `ffprobe` rejeita o arquivo:** o job retentaria 3 vezes inutilmente e o vídeo ficaria em `processando`. | **RESOLVIDO:** falha de mídia inválida lança `UnrecoverableError` (sem retry) e marca `erro` imediatamente; falha transitória retenta; ao esgotar as tentativas, o handler do evento `failed` marca `erro` com `error_message`. |
| 5.4 | **Falha ao gerar/enviar a thumbnail** após o `ffprobe` ter sucesso. | **RESOLVIDO:** qualquer falha no `process()` marca `erro` (processamento incompleto não vira `pronto` parcial); a thumbnail só é referenciada após upload confirmado. |
| 5.5 | **`Range` malformado ou insatisfazível** no streaming. | **RESOLVIDO:** sem `Range` → 200 com o arquivo inteiro; `Range` válido → 206; insatisfazível → 416 `RANGE_NOT_SATISFIABLE` com `Content-Range: bytes */<total>`. |
| 5.6 | **Vídeo de outro canal:** responder 403 revelaria a existência de um rascunho alheio. | **RESOLVIDO:** qualquer acesso a vídeo inexistente **ou** de outro canal responde 404 `VIDEO_NOT_FOUND`. |
| 5.7 | **Uploads abandonados** (cliente some após iniciar o multipart): `UploadId` e partes órfãs acumulam no bucket. | **RESOLVIDO:** regra de lifecycle no bucket (`PutBucketLifecycleConfiguration`, configurada pelo `StorageService` na inicialização) abortando multiparts incompletos após 7 dias, além do endpoint de abort explícito. |
| 5.8 | **Arquivos temporários do worker** (download do objeto + frame) acumulando em disco. | **RESOLVIDO:** `process()` baixa para diretório temporário por job e remove os arquivos em `finally`, mesmo em caso de erro. |
| 5.9 | **Duplo processamento do mesmo vídeo** (dois `complete`, ou re-enqueue acidental). | **RESOLVIDO:** `complete` só aceita `status = rascunho` (senão 409 `INVALID_VIDEO_STATE`); `jobId = process-video:<videoId>` faz o BullMQ deduplicar o job. |
| 5.10 | **Conclusão com partes erradas** (ETags errados, partes faltando, total diferente do declarado). | **RESOLVIDO:** a conclusão valida via `ListParts` que a soma dos tamanhos é igual ao `file_size` declarado e repassa os ETags ao S3; divergência responde 400 `INVALID_UPLOAD_PARTS`. |
| 5.11 | **Worker processando jobs na API:** se o `@Processor()` vivesse no `VideosModule`, o processo da API também consumiria a fila. | **RESOLVIDO:** processor só no `VideoProcessingModule`, importado apenas pelo `WorkerModule` (ver 2.3). |
| 5.12 | **Resposta do `complete` antes do processamento:** o cliente precisa saber que o vídeo ainda não está pronto. | **RESOLVIDO:** `complete` responde 202 com o vídeo em `processando` (não 200/201); o cliente consulta `GET /videos/:id` para acompanhar o status. |

## Resultado

**CLEAN** — nenhuma inconsistência, ambiguidade, decisão faltante, gap de dependência
ou consequência não mapeada permanece sem resolução. O plano em
`phase-03-videos.md` foi gerado a partir das resoluções acima.
