# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

> **Phase:** 03 — Upload e Processamento de Vídeos
> **Status:** Decided
> **Date:** 2026-12-03

> **Nota:** as decisões abaixo foram adotadas pelo coordenador em 2026-12-03 com base nas recomendações da pesquisa documentada neste arquivo. O Julio pode revisar e alterar qualquer uma delas depois; uma alteração aqui exige revisar o plano da fase antes da implementação.

---

## TD-01: Fila de Processamento em Background

**Context:** Phase 03 requires video processing (duration/metadata extraction and thumbnail generation) to run asynchronously after upload, without blocking the API. The worker must survive restarts, retry transient failures, and surface permanently failed jobs (video status `erro`). No queue, Redis, or broker is installed yet (`nestjs-project/package.json` has no queue dependency); PostgreSQL 17 is already in the stack. This decision drives the worker topology in the architecture diagram ("Video Worker" consuming jobs from the queue) and the `rascunho → processando → pronto/erro` status lifecycle: the job payload carries the video id, and the worker updates the video row as it progresses.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- BullMQ stores jobs, state, and retry metadata in Redis. The API enqueues with `@InjectQueue()` / `queue.add()` and returns immediately; a `@Processor()` class extending `WorkerHost` runs the FFmpeg work in a separate process. Retries use per-job `attempts` with fixed/exponential `backoff`; `UnrecoverableError` sends permanent failures straight to failed.
- **Pros:** Official NestJS integration (`@nestjs/bullmq`, `BullModule.forRoot` / `registerQueue`), same module/DI patterns as the rest of the app. Built-in retries, backoff, concurrency, delayed jobs, stalled-job detection, and job events. Bull Board provides a ready-made dashboard (waiting/active/failed, retry from the UI). Long FFmpeg jobs do not load PostgreSQL.
- **Cons:** Adds a new service (Redis) to Docker Compose and a new failure domain. No built-in dead-letter queue — a DLQ must be built from the failed set plus a second queue. BullMQ 6 requires `ioredis` installed separately. Jobs are not enqueued atomically with the video row in PostgreSQL (no shared transaction).

### Option B: RabbitMQ (`@nestjs/microservices`, Transport.RMQ)
- A dedicated AMQP broker. The API publishes an event via `ClientsModule` (`Transport.RMQ`); the worker runs as a NestJS microservice (or hybrid app) with `@EventPattern()` handlers, durable queues, manual ack (`noAck: false`), and a dead-letter exchange for poison messages.
- **Pros:** Mature broker purpose-built for messaging: durable queues, routing/exchanges, DLQ via dead-letter exchange, management UI, and persistence across restarts. Official NestJS transport, documented in the NestJS microservices docs. Decouples producer and consumer cleanly.
- **Cons:** Heaviest option for a solo-dev project: a new broker service plus `amqplib` / `amqp-connection-manager` and the microservices mental model (hybrid app or a second NestJS entrypoint). No built-in per-job retry/backoff — retries and delay must be configured via DLX/TTL or handled in code. No job dashboard comparable to Bull Board without extra tooling. Overkill for a single queue with one job type.

### Option C: pg-boss (PostgreSQL as the queue)
- pg-boss turns the existing PostgreSQL 17 into the queue using `FOR UPDATE SKIP LOCKED`. Jobs live in a dedicated `pgboss` schema; it ships retries with exponential backoff, scheduling, and a built-in dead-letter queue with redrive.
- **Pros:** Zero new infrastructure — no Redis, no broker, zero extra cost, one less service in Compose. Enqueue can share a transaction with the video-row write (atomic draft creation + job). Built-in DLQ and redrive, unlike BullMQ. Fits the project's "PostgreSQL already in the stack" pattern used for refresh tokens.
- **Cons:** No official NestJS integration — pg-boss is wired manually as a provider, outside NestJS module/DI conventions. Workers poll PostgreSQL, so latency is tens to hundreds of milliseconds and the queue shares CPU/IO with application data; long FFmpeg jobs compete with the API's database. Visibility is weaker out of the box (a separate `@pg-boss/dashboard` package, less mature than Bull Board). Throughput ceiling is lower than Redis/RabbitMQ.

**Recommendation:** **Option A (BullMQ + Redis)** — The official `@nestjs/bullmq` integration, `WorkerHost` processors, and Bull Board give the best fit for a NestJS 11 solo-dev project: retries/backoff and observability with the least custom code, and the queue stays off PostgreSQL so a long FFmpeg job cannot starve the API's database. The cost is one small Redis service in Compose; pg-boss is the honest runner-up and remains viable if operating a second service proves undesirable.

**Decision:** **A (BullMQ + Redis)** — adotada pelo coordenador em 2026-12-03, seguindo a recomendação da pesquisa. Bull Board fica fora do escopo da Fase 03 (observabilidade via logs/eventos do BullMQ); pode ser adicionado depois sem mudar o plano.

**Context:** The project plan requires uploads of up to 10GB "without impacting system performance" and resumable on connection failure, with the video pre-registered as a draft when the upload starts. The API runs on Express behind NestJS 11; the frontend (Next.js) does not exist yet, so the client side of any protocol will be built in a later phase. Depends on TD-03 (storage must expose the upload API the chosen strategy uses).

**Options:**

### Option A: S3 Multipart Upload with presigned URLs per part (AWS SDK v3)
- The API creates the draft video row, calls `CreateMultipartUploadCommand`, and returns presigned `UploadPart` URLs (via `getSignedUrl` from `@aws-sdk/s3-request-presigner`). The browser PUTs each part (minimum 5 MB, except the last; up to 10,000 parts) directly to storage in parallel, then the API calls `CompleteMultipartUploadCommand` with the part numbers and ETags and enqueues the processing job.
- **Pros:** Video bytes never pass through the API — the API only signs and completes, so a 10GB upload cannot block or exhaust API memory. Failed parts are retried individually; resume is possible via `ListParts`. Native to the S3 API, so it works unchanged against MinIO (TD-03) and real S3 later. Parallel parts use available bandwidth.
- **Cons:** Most orchestration on the backend: initiate/sign/complete/abort endpoints, persisting `UploadId` and part ETags, and cleaning up abandoned multipart uploads (lifecycle rule / abort). The frontend must implement the part loop. Presigned URLs need short expiries and per-part signing.

### Option B: tus resumable upload protocol (`@tus/server` + S3 store)
- The client POSTs to create an upload declaring `Upload-Length`, then PATCHes chunks at a server-reported offset; a HEAD request returns `Upload-Offset` so the client resumes exactly where it stopped after a drop or page reload. The server stores chunks via the tus S3 store, backed by the same MinIO bucket.
- **Pros:** Best resume semantics of the three options: offset-based, protocol-level, with automatic client retry (`tus-js-client` `retryDelays`, `findPreviousUploads`). An open, standard protocol (tus 1.0) with mature browser clients. The draft can be created in the tus `onCreate` hook.
- **Cons:** Adds a whole protocol and server (`@tus/server`, S3 store) alongside the S3 API — a second upload path to operate, authenticate, and test, for a benefit (resume) that multipart already covers at part granularity. No tus client exists yet because the frontend is not built. The tus server must still be integrated with NestJS (it is not a NestJS-native module).

### Option C: Chunked/streaming upload through the backend
- The browser POSTs the file (or chunks) to the API, which streams it to storage with the SDK (`@aws-sdk/lib-storage` `Upload` or a raw stream) without buffering the whole file in memory, then enqueues processing on completion.
- **Pros:** Simplest to implement and reason about: one endpoint, standard multipart/form-data, no presigning or client-side part orchestration. The API sees the whole upload, so validation and draft creation are trivially in one place.
- **Cons:** Every byte flows through the API process — a 10GB upload ties up an API connection, memory, and bandwidth for its whole duration and directly contradicts the "without impacting system performance" requirement. No resume: a failure near the end restarts the upload. Scaling the API means scaling upload bandwidth with it.

**Recommendation:** **Option A (S3 Multipart Upload with presigned URLs)** — It is the only option that keeps 10GB of bytes entirely off the API while giving per-part retry and resume, and it is the native upload mechanism of the S3-compatible storage chosen in TD-03, so nothing extra needs to be operated. tus (Option B) is the fallback if real-world resume UX proves insufficient with part-level retries.

**Decision:** **A (S3 Multipart Upload with presigned URLs per part)** — adotada pelo coordenador em 2026-12-03, seguindo a recomendação da pesquisa. Detalhes fixados no plano da fase: a iniciação cria o rascunho e o `UploadId`; a assinatura é de uma parte por chamada; a conclusão valida via `ListParts` que o total enviado é igual ao `file_size` declarado e enfileira o job de processamento.

---

## TD-03: Storage de Vídeos e Thumbnails

**Context:** Phase 03 needs object storage for video files (up to 10GB each) and generated thumbnails, accessible from the API, the worker, and (for playback/download) the client. The architecture diagram names "Object Storage (S3/MinIO)". The project runs entirely in Docker Compose and must use service names as hosts, never `localhost`. Depends on TD-02 (the upload strategy assumes an S3 API) and TD-05 (streaming/download assume ranged `GetObject`).

**Options:**

### Option A: MinIO local, S3-compatible (single node in Docker Compose)
- MinIO runs as a Compose service (`minio`, S3 API on port 9000, console on 9001, data in a named volume), accessed via the AWS SDK v3 with a custom endpoint (`http://minio:9000`), `forcePathStyle: true`, and SigV4. Buckets hold `videos/` and `thumbnails/` objects.
- **Pros:** Full S3 API compatibility — multipart upload, presigned URLs, ranged `GetObject`, and the AWS SDK all work unchanged, so a later move to real S3 is an endpoint/credentials change, not a rewrite. Zero cost, works offline, data persists in a Docker volume. Console and `mc` CLI give local visibility. Matches the architecture diagram exactly.
- **Cons:** Single-node MinIO is for development/evaluation only — no durability SLA, no erasure coding across nodes, and the operator (solo dev) owns backups. Credentials are root keys in Compose env (acceptable locally, must not leak to production). The web console was removed from recent MinIO Community Edition releases, so the console may not be available depending on the pinned version — pin a specific release tag.

### Option B: Disco local (filesystem do container / volume)
- Videos and thumbnails are written to a Docker volume (e.g. `/data/videos`) by the API/worker and served from disk with `fs.createReadStream`.
- **Pros:** Zero new service and zero new dependency — the simplest thing that works locally. No credentials or S3 client configuration. Easy to inspect files directly during development.
- **Cons:** No S3 API, so multipart upload, presigned URLs, and ranged reads must all be hand-built, and every line written against disk has to be rewritten for real S3 later. Files live on one host: no portability, no replication, and backups are manual. Breaks the architecture diagram's Object Storage container and couples the API to local paths.

### Option C: Amazon S3 real (nuvem AWS)
- Use AWS S3 directly as the object store from day one, with the same AWS SDK v3 code as Option A.
- **Pros:** Fully managed durability (11 nines), no local service to operate, scales without a migration, and is the production target the S3-compatible design points at. Presigned URLs and multipart are first-class.
- **Cons:** Costs money per GB stored and per request from the first upload; requires an AWS account, IAM credentials, and internet access for every local dev run and test. Local development and CI become dependent on a cloud account, and a misconfigured bucket policy can expose videos publicly. Unjustifiable for a solo-dev learning project whose production deploy is Phase 07.

**Recommendation:** **Option A (MinIO local)** — Confirms the direction already pointed at in the task and the architecture diagram: S3-compatible, zero cost, runs in Compose alongside PostgreSQL and Mailpit, and keeps the door open to real S3 without a rewrite. The single-node durability limit is acceptable for local development; production storage is a Phase 07 concern.

**Decision:** **A (MinIO local, S3-compatível, single node no Compose)** — adotada pelo coordenador em 2026-12-03, seguindo a recomendação da pesquisa. Layout fixado no plano da fase: **um único bucket `streamtube` com prefixos** `videos/` e `thumbnails/` (em vez de dois buckets), com o bucket sempre privado e todo acesso mediado pela API. **Imagem:** o repositório oficial `minio/minio` foi arquivado em abril de 2026 e não publica mais imagens (última imagem Docker Hub: `RELEASE.2025-09-07T16-13-09Z`, sem o fix da CVE-2025-62506; o Quay passou a rejeitar pulls anônimos em setembro de 2026). Por isso o plano pinna o fork comunitário mantido **`pgsty/silo:RELEASE.2026-11-09T00-00-00Z`** (S3-compatível, com console), com a ressalva de que o implementador deve confirmar a tag mais recente do fork na implementação e registrar a escolha.

---

## TD-04: Processamento de Vídeo e Geração de Thumbnail

**Context:** After upload, the worker must extract the video's duration and metadata and generate a thumbnail from one frame, then mark the video `pronto` (or `erro` on failure). This is CPU-heavy work that must run in the background worker (TD-01), not in the API request. FFmpeg is the industry-standard tool; the question is how the Node.js worker invokes it. The worker needs the FFmpeg binary available in its container image.

**Options:**

### Option A: FFmpeg/ffprobe CLI directly via `child_process.spawn`
- The worker spawns the system `ffmpeg`/`ffprobe` binaries: `ffprobe -v error -print_format json -show_format -show_streams` for duration, resolution, codec, and fps; `ffmpeg -ss <t> -i <input> -frames:v 1 -vf "scale=…"` (seek before `-i` for fast keyframe seeking) for a single thumbnail frame, which is then uploaded to the thumbnails bucket.
- **Pros:** Zero npm dependencies, full control over flags, timeouts, and error handling; the commands are explicit and debuggable (`-hide_banner -loglevel error`). Works with any FFmpeg version installed in the worker image. Promise-wrapped `spawn` gives clean per-job timeout/cancellation. The standard pattern recommended for simple pipelines now that wrappers are unmaintained.
- **Cons:** Manual argument building and JSON parsing — the worker owns the command strings and must validate/sanitize inputs (never interpolate untrusted paths into a shell; use `spawn` argv, not `exec`). No type-safe API; FFmpeg flag mistakes surface only at runtime.

### Option B: fluent-ffmpeg wrapper (`fluent-ffmpeg`)
- A chainable JavaScript API over the FFmpeg CLI (`.screenshot()`, `.ffprobe()`) that builds the command line from method calls.
- **Pros:** More readable than raw argv arrays for complex filter graphs; historically the go-to Node.js FFmpeg wrapper, with many examples. Hides command-line syntax behind a fluent API.
- **Cons:** Effectively unmaintained: version 2.1.3 (May 2024) is the last release, the repository was archived in May 2025, and the package is marked deprecated on npm, with reported incompatibilities with FFmpeg 7+. No TypeScript types, callback-based API, and no new fixes — adopting it for a greenfield 2026 project means depending on dead code. Adds a layer that only generates the same CLI arguments Option A passes directly.

### Option C: Serviço externo gerenciado (ex.: AWS Elemental MediaConvert, Mux, Cloudinary)
- Upload the video to a managed transcoding/thumbnail service via its API/SDK; the service extracts metadata, generates thumbnails (and optionally transcodes), and calls back on completion.
- **Pros:** No FFmpeg binary to install, maintain, or scale in the worker image; the service handles codec edge cases, parallelism, and thumbnail selection. Best option if transcoding/adaptive bitrate is added later.
- **Cons:** External paid dependency with vendor lock-in, an account, credentials, and internet access required for local development — the same cost/complexity objection as real S3 in TD-03. Overkill for Phase 03, which needs only duration/metadata and one frame, not transcoding. Adds a webhook/callback flow to an otherwise simple job.

**Recommendation:** **Option A (FFmpeg/ffprobe CLI via `child_process.spawn`)** — For duration + one thumbnail frame, direct CLI invocation is the simplest maintained path: no dependency on an archived wrapper, explicit commands that are easy to test and debug, and the worker already isolates the CPU cost. fluent-ffmpeg is explicitly not recommended due to its May 2025 archival.

**Decision:** **A (FFmpeg/ffprobe CLI direto via `child_process.spawn` no worker)** — adotada pelo coordenador em 2026-12-03, seguindo a recomendação da pesquisa. Detalhes fixados no plano da fase: `ffprobe` extrai duração, resolução, codec e fps; thumbnail de 1 frame via `ffmpeg` (seek em 1s, fallback para 0s), redimensionado para no máximo 1280px de largura em JPEG.

---

## TD-05: Streaming e Download

**Context:** Phase 03 requires playback via streaming (no full download before playing) and a user download option, both over the unique URL per video. The `<video>` element requests byte ranges, so the server must answer `206 Partial Content` with `Content-Range` / `Accept-Ranges` / `Content-Length`. Videos are public/anonymous today, but Phase 04 adds unlisted visibility and draft-vs-published state, so the serving path must be able to gate access later (drafts must never stream; unlisted videos must not appear in listings). Depends on TD-03 (storage must support ranged reads) and TD-01 (only videos in `pronto` state are served).

**Options:**

### Option A: API proxy with Range (API lê do MinIO e responde 206)
- `GET /videos/:id/stream` (and `/download`) checks the video exists and is `pronto`, then issues a ranged `GetObjectCommand` (`Range: bytes=start-end`) to MinIO and pipes the resulting stream to the response with status 206 and the `Content-Range` / `Accept-Ranges` headers. Download is the same path with `Content-Disposition: attachment`.
- **Pros:** Full control in one place: status gating, future visibility checks (public/unlisted), view counting, and logging all happen in the API before any byte is served. The storage bucket stays private — no credentials or object URLs ever reach the client. One stable public URL namespace per video.
- **Cons:** Every streamed byte flows through the API process — bandwidth and connections scale with viewers, and the API must stream (never buffer) and correctly parse/validate `Range` headers, including malformed ranges (416). Slower than serving straight from storage at scale.

### Option B: Redirect 303 para URL presigned GET do MinIO
- The API authorizes the request, then returns `303 See Other` with a short-lived presigned `GetObject` URL (optionally with `response-content-disposition` for downloads). The client follows the redirect and fetches bytes — including `Range` requests answered with 206 — directly from MinIO.
- **Pros:** Best scalability: bytes and connections leave the API entirely; MinIO/S3 answers ranged reads natively with 206. The API still authorizes each playback/download before issuing the URL, so gating is preserved.
- **Cons:** The presigned URL is bearer-like — anyone holding it can fetch until expiry, and it cannot be revoked mid-download. Each playback needs a fresh API round-trip for a new URL, and per-range signing adds complexity. View counting and per-range logging are lost unless added separately. Exposes the storage host to clients (CORS and host configuration).

### Option C: Bucket público, URL direta do objeto
- The MinIO bucket (or a public prefix) is readable anonymously; the player and download links point directly at the object URL.
- **Pros:** Simplest possible serving — no API involvement, no signing, native Range/206 from storage, trivially cacheable.
- **Cons:** No access control at all: drafts, unlisted videos, and thumbnails are fetchable by anyone who guesses the key, and there is no place to enforce the `pronto` gate, visibility rules, or view counting. Incompatible with Phase 04's unlisted visibility. Only viable if every video is permanently public, which the project plan contradicts.

**Recommendation:** **Option A (API proxy with Range)** — For Phase 03's scale (solo dev, local Docker), control beats raw throughput: the API enforces the `pronto` gate and keeps the bucket private, and the same endpoint later enforces unlisted visibility and view counting without a redesign. Option B is the documented evolution when streaming bandwidth outgrows a single API process.

**Decision:** **A (API proxy com Range — 206 Partial Content)** — adotada pelo coordenador em 2026-12-03, seguindo a recomendação da pesquisa. Detalhes fixados no plano da fase: bucket sempre privado; `GET /videos/:shortId/stream` e `GET /videos/:shortId/download` só servem vídeos com `status = pronto`; sem header `Range` responde 200 com o arquivo inteiro; `Range` inválido/insatisfazível responde 416.

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | Fila de Processamento em Background | BullMQ + Redis (`@nestjs/bullmq`) | **A (BullMQ + Redis)** — Decided 2026-12-03 |
| TD-02 | Estratégia de Upload de Arquivos de até 10GB | S3 Multipart Upload with presigned URLs per part | **A (S3 Multipart + presigned URLs)** — Decided 2026-12-03 |
| TD-03 | Storage de Vídeos e Thumbnails | MinIO local, S3-compatível (single node in Docker Compose) | **A (MinIO local)** — Decided 2026-12-03; bucket único `streamtube` com prefixos `videos/` e `thumbnails/`; imagem `pgsty/silo:RELEASE.2026-11-09T00-00-00Z` (fork mantido — upstream arquivado em 2026-04) |
| TD-04 | Processamento de Vídeo e Geração de Thumbnail | FFmpeg/ffprobe CLI via `child_process.spawn` in the worker | **A (FFmpeg/ffprobe CLI via `spawn`)** — Decided 2026-12-03 |
| TD-05 | Streaming e Download | API proxy with Range (206 Partial Content) | **A (API proxy com Range)** — Decided 2026-12-03 |
