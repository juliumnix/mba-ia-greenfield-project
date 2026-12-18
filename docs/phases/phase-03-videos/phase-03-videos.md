# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver backend video upload and processing — S3 multipart upload of files up to 10GB without bytes passing through the API, automatic draft creation, background processing (metadata extraction + thumbnail generation) via BullMQ, unique short URLs per video, and Range-based streaming and download — establishing the media foundation for all subsequent phases.

---

## Step Implementations

### SI-03.1 — Dependencies, Configuration Namespaces, and Docker Compose

**Description:** Install all Phase 03 production dependencies, create `storage`, `queue`, and `videos` config namespaces following the `registerAs` pattern from Phase 02, extend the Joi validation schema, add the MinIO and Redis services to Docker Compose, and install FFmpeg in the dev image.

**Technical actions:**

- Install production dependencies in nestjs-project: `@nestjs/bullmq@^11.0.5`, `bullmq@^6.7.0`, `ioredis@^6.1.0`, `@aws-sdk/client-s3@^3.1166.0`, `@aws-sdk/s3-request-presigner@^3.1166.0` (both AWS packages pinned to the same version; `@nestjs/bullmq` 11.x — not 12.x, which requires NestJS 12 — and 11.0.5 adds BullMQ v6 support)
- Create `src/config/storage.config.ts` — `registerAs('storage', ...)` reading `S3_ENDPOINT` (string, default `'http://minio:9000'`), `S3_REGION` (string, default `'us-east-1'`), `S3_ACCESS_KEY` (string, required), `S3_SECRET_KEY` (string, required), `S3_BUCKET` (string, default `'streamtube'`), `S3_FORCE_PATH_STYLE` (boolean, default `true`), `PRESIGNED_URL_EXPIRES_IN_SECONDS` (number, default `3600`)
- Create `src/config/queue.config.ts` — `registerAs('queue', ...)` reading `REDIS_HOST` (string, default `'redis'`), `REDIS_PORT` (number, default `6379`), `VIDEO_PROCESSING_CONCURRENCY` (number, default `1`), `VIDEO_PROCESSING_ATTEMPTS` (number, default `3`), `VIDEO_PROCESSING_BACKOFF_MS` (number, default `5000`); and `src/config/videos.config.ts` — `registerAs('videos', ...)` reading `VIDEO_MAX_FILE_SIZE_BYTES` (number, default `10737418240` — 10 GiB), `VIDEO_ALLOWED_CONTENT_TYPES` (comma-separated string, default `'video/mp4,video/webm,video/quicktime,video/x-matroska,video/x-msvideo'`), `VIDEO_THUMBNAIL_WIDTH` (number, default `1280`), `VIDEO_THUMBNAIL_SEEK_SECONDS` (number, default `1`)
- Update `src/config/env.validation.ts` — add all new environment variables to the Joi schema (`S3_ACCESS_KEY` and `S3_SECRET_KEY` required, others with defaults). Update `.env.example` with all new variables and Docker Compose-compatible defaults (`S3_ENDPOINT=http://minio:9000`, `REDIS_HOST=redis`). Register the three namespaces in `AppModule` `ConfigModule.forRoot({ load: [...] })`
- Add services to `nestjs-project/compose.yaml` and install FFmpeg: `minio` — image `pgsty/silo:RELEASE.2026-11-12T00-00-00Z` (tag mais recente do fork confirmada na implementação em 2026-12-03 — o plano original pinnava `RELEASE.2026-11-09T00-00-00Z`, sucedida em 2026-11-12; ver `library-refs.md`), command `server /data --console-address ":9001"`, ports 9000 (S3 API) and 9001 (console), env `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` from `S3_ACCESS_KEY`/`S3_SECRET_KEY`, named volume `minio-data`, healthcheck `curl -f http://localhost:9000/minio/health/ready`; `redis` — image `redis:8.12.0-alpine`, command `redis-server --appendonly yes --maxmemory-policy noeviction`, port 6379, named volume `redis-data`, healthcheck `redis-cli ping`; `nestjs-api` gains `depends_on` for `minio` and `redis`; add `ffmpeg` to the `apt install` line of `Dockerfile.dev` (FFmpeg 7.x on Debian trixie — verify with `ffmpeg -version` inside the container)

**Dependencies:** None

**Acceptance criteria:**

- Application starts without errors when all new environment variables are provided — existing E2E test (`GET /` returns 200) still passes
- Starting the application without `S3_ACCESS_KEY` causes a Joi validation error at bootstrap — the app does not start
- MinIO S3 API is reachable at `localhost:9000` and the MinIO console at `localhost:9001`; `redis-cli ping` inside the `redis` service returns `PONG`
- `ffmpeg -version` and `ffprobe -version` succeed inside the `nestjs-api` container

---

### SI-03.2 — StorageService (S3 Client Wrapper) and StorageModule

**Description:** Create a `StorageService` wrapping the AWS SDK v3 `S3Client` (endpoint MinIO, path-style, SigV4) with multipart upload, presigned part URLs, ranged reads, and thumbnail uploads, plus bucket creation and lifecycle configuration on startup. This is the only place in the codebase that talks to object storage.

**Technical actions:**

- Create `src/storage/storage.module.ts` — `StorageModule` importing `ConfigModule`, providing `StorageService` and exporting it; register an `S3Client` provider built from `storageConfig` (`endpoint`, `region`, `credentials`, `forcePathStyle: true`)
- Create `src/storage/storage.service.ts` — `StorageService` injecting the `S3Client` and `storageConfig`. Implement `ensureBucketExists(): Promise<void>` (called from `onModuleInit`) — `HeadBucketCommand`, create with `CreateBucketCommand` if missing, then apply `PutBucketLifecycleConfigurationCommand` with an `AbortIncompleteMultipartUpload` rule (7 days) on prefix `videos/`; `createMultipartUpload(key, contentType): Promise<{ uploadId }>`; `presignUploadPart(key, uploadId, partNumber): Promise<string>` (`UploadPartCommand` + `getSignedUrl`, `expiresIn` from config); `completeMultipartUpload(key, uploadId, parts: { partNumber, etag }[]): Promise<void>`; `abortMultipartUpload(key, uploadId): Promise<void>`; `listParts(key, uploadId): Promise<{ partNumber, size, etag }[]>`; `getObjectRange(key, start?, end?): Promise<{ stream, contentLength, contentType, totalSize }>` (`GetObjectCommand` with `Range` header when given); `putObject(key, body, contentType): Promise<void>` (thumbnail upload)
- Define the object-key layout in `StorageService` as constants: video objects under `videos/<videoId>/<sanitized-filename>`, thumbnails under `thumbnails/<videoId>.jpg`; sanitize the filename to `[A-Za-z0-9._-]` (anything else becomes `_`)
- Create `src/storage/storage.constants.ts` — queue-independent constants: `STORAGE_BUCKET` key name is read from config; export `VIDEO_OBJECT_PREFIX = 'videos/'`, `THUMBNAIL_OBJECT_PREFIX = 'thumbnails/'`, `MULTIPART_MIN_PART_SIZE_BYTES = 5242880`, `MULTIPART_MAX_PARTS = 10000`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration | Against real MinIO: bucket auto-created with lifecycle rule; multipart round-trip (create → presign → PUT part → listParts → complete → ranged get returns the exact bytes); abort removes the upload; `putObject`/`getObjectRange` thumbnail round-trip |
| `src/storage/storage.module.spec.ts` | Unit | Module compiles with `S3Client` provider and `StorageService` wiring |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- On application start, the `streamtube` bucket exists in MinIO with an abort-incomplete-multipart lifecycle rule of 7 days on prefix `videos/`

> **Nota (2026-12-04 — desvio documentado, fix `cc74826`):** o Silo pinnado (`pgsty/silo:RELEASE.2026-11-12T00-00-00Z`) **rejeita** qualquer regra contendo `AbortIncompleteMultipartUpload` (`InvalidArgument` — variantes com `Filter.Prefix`, `Prefix` legado, `Filter` vazio e sem filtro foram todas testadas; combinada com `Expiration`, o elemento é silenciosamente descartado). Por isso a regra é **best-effort**: o `StorageService` tenta aplicá-la na inicialização e, se o servidor a rejeitar, apenas loga um warning e segue sem ela — o abort de 7 dias **não é garantido** com o Silo pinnado. O abort explícito (`POST /videos/:id/upload/abort`) continua existindo e é o mecanismo confiável de limpeza de multiparts abandonados. O teste de integração da SI-03.2 foi atualizado para refletir esse comportamento (regra aplicada quando suportada, ausência de configuração quando rejeitada).
- A multipart upload executed only through `StorageService` methods stores the object in MinIO and a ranged read returns exactly the requested byte range
- Aborting a multipart upload removes the upload — `listParts` afterwards returns no parts
- No other module imports `@aws-sdk/client-s3` directly — all storage access goes through `StorageService`

---

### SI-03.3 — Video Entity, Migration, and Short-ID Generation

**Description:** Create the `Video` entity with the `rascunho → processando → pronto / erro` status lifecycle, the unique `short_id` used in public URLs, and the upload/processing metadata columns. Generate the migration and add the inverse side of the channel relation.

**Technical actions:**

- Create `src/videos/entities/video.entity.ts` — `@Entity('videos')` with columns: `id` (uuid PK generated), `channel_id` (uuid FK → channels), `short_id` (varchar(10), unique), `title` (varchar(255)), `description` (text, nullable), `status` (enum: `'rascunho'`, `'processando'`, `'pronto'`, `'erro'`, default `'rascunho'`), `filename` (varchar(255)), `content_type` (varchar(100)), `file_size` (bigint), `object_key` (varchar(512), nullable), `upload_id` (varchar(255), nullable), `duration_seconds` (numeric(10,3), nullable), `width` (int, nullable), `height` (int, nullable), `video_codec` (varchar(50), nullable), `fps` (numeric(6,2), nullable), `thumbnail_key` (varchar(512), nullable), `error_message` (text, nullable), `created_at` (CreateDateColumn), `updated_at` (UpdateDateColumn). Define `@ManyToOne(() => Channel, channel => channel.videos)` with `@JoinColumn({ name: 'channel_id' })`. Add indexes on `(channel_id, created_at)` (owner listing) and `(short_id)` (unique, public lookup)
- Create `src/videos/short-id.util.ts` — export `generateShortId(): string` — 10 characters picked with `crypto.randomInt(0, 62)` from the alphabet `[A-Za-z0-9]`; export `SHORT_ID_ALPHABET` and `SHORT_ID_LENGTH = 10`
- Add `@OneToMany(() => Video, video => video.channel)` (`videos: Video[]`) to `src/channels/entities/channel.entity.ts` — additive only, no new column on `channels`
- Generate migration via `npm run migration:generate -- src/database/migrations/CreateVideos` and review the generated SQL for correct columns, constraints, and indexes (including the `videos_status` enum type)
- Update `src/test/create-test-data-source.ts` `cleanAllTables()` to delete `videos` before `channels` (reverse dependency order)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Unique `short_id` constraint, `status` defaults to `rascunho`, enum rejects other values, `channel_id` FK, nullable metadata columns, timestamps auto-populated |
| `src/videos/short-id.util.spec.ts` | Unit | Generated IDs are 10 chars from `[A-Za-z0-9]` only; two large batches contain no duplicates |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `npm run migration:run` creates the `videos` table with all columns, constraints, and indexes
- Inserting a video with a duplicate `short_id` fails with a unique constraint violation
- Inserting a video with `status` outside the enum fails with a constraint violation
- A newly created video has `status = 'rascunho'` by default

---

### SI-03.4 — Video Domain Exceptions

**Description:** Add the Phase 03 domain exceptions to the existing `DomainException` hierarchy (inheriting the `{ statusCode, error, message }` format from Phase 02). No new filter is needed — the existing `DomainExceptionFilter` maps them.

**Technical actions:**

- Extend `src/common/exceptions/domain.exception.ts` with: `VideoNotFoundException` (`VIDEO_NOT_FOUND`, 404, `'Video not found'`), `VideoNotReadyException` (`VIDEO_NOT_READY`, 409, `'Video is not ready yet'`), `InvalidVideoStateException` (`INVALID_VIDEO_STATE`, 409, `'Operation not allowed in the current video state'`), `InvalidUploadPartsException` (`INVALID_UPLOAD_PARTS`, 400, `'Upload parts are invalid or incomplete'`), `UploadTooLargeException` (`UPLOAD_TOO_LARGE`, 413, `'File size exceeds the 10GB limit'`), `UnsupportedVideoTypeException` (`UNSUPPORTED_VIDEO_TYPE`, 415, `'Unsupported video content type'`), `RangeNotSatisfiableException` (`RANGE_NOT_SATISFIABLE`, 416, `'Requested range not satisfiable'`), `ProcessingEnqueueFailedException` (`PROCESSING_ENQUEUE_FAILED`, 503, `'Video upload completed but processing could not be scheduled'`)
- Extend `src/common/filters/domain-exception.filter.spec.ts` with one mapping case per new exception (status + code + message)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/common/filters/domain-exception.filter.spec.ts` | Unit | Each new Video exception maps to its correct `{ statusCode, error, message }` shape (existing file, extended) |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- A service throwing `VideoNotFoundException` results in `{ statusCode: 404, error: 'VIDEO_NOT_FOUND', message: 'Video not found' }` in the HTTP response
- A service throwing `RangeNotSatisfiableException` results in `{ statusCode: 416, error: 'RANGE_NOT_SATISFIABLE', message: 'Requested range not satisfiable' }`

---

### SI-03.5 — VideosModule and VideosService (Upload Orchestration)

**Description:** Implement the upload orchestration in `VideosService` — initiate (draft + multipart), sign one part, complete (validate parts, complete multipart, enqueue processing job), abort — plus owner-scoped lookup and listing. The service enforces ownership (video of another channel reads as not found) and the status state machine.

**Technical actions:**

- Create `src/videos/videos.module.ts` — `VideosModule` importing `TypeOrmModule.forFeature([Video])`, `ChannelsModule` (for `Repository<Channel>`), `StorageModule`, and `BullModule.registerQueue({ name: 'video-processing' })` with `BullModule.forRootAsync` (inject `queueConfig.KEY`, connection `{ host, port, maxRetriesPerRequest: null }`); provide and export `VideosService`
- Create `src/videos/videos.service.ts` — `VideosService` injecting `Repository<Video>`, `Repository<Channel>`, `StorageService`, the `video-processing` queue (`@InjectQueue`), and `videosConfig`. Implement `initiateUpload(userId, dto): Promise<Video>` — resolve the channel by `user_id` (404 `VIDEO_NOT_FOUND` if the user has no channel — cannot happen for registered users, but fail closed), validate `content_type` against the allowlist (415) and `file_size <= maxFileSizeBytes` (413), generate a `short_id` (retry up to 5 times on `23505` collision), derive `title` from the filename without extension, build `object_key = videos/<id>/<sanitized-filename>`, create the multipart upload via `StorageService` and persist the draft (`status = 'rascunho'`, `upload_id`, `object_key`); `signUploadPart(userId, videoId, partNumber): Promise<{ url, partNumber }>` — load owned video in `rascunho` state (else 404/409), validate `1 <= partNumber <= 10000`, presign via `StorageService`; `completeUpload(userId, videoId, parts): Promise<Video>` — load owned video in `rascunho` state, verify via `listParts` that the summed part sizes equal `file_size` (else 400 `INVALID_UPLOAD_PARTS`), complete the multipart, set `status = 'processando'` and clear `upload_id` in one save, then enqueue job `process-video` with `jobId = 'process-video:<videoId>'`, payload `{ videoId, objectKey }`, `attempts`/`backoff` from config — if enqueue throws, set `status = 'erro'` with `error_message` and throw `ProcessingEnqueueFailedException`; `abortUpload(userId, videoId): Promise<void>` — load owned video in `rascunho` state, abort the multipart via `StorageService`, delete the draft row; `findOwnedVideo(userId, videoId)` and `listOwnVideos(userId, page, limit)` (ordered by `created_at` desc, `limit` max 100) as shared owner-scoped helpers used by the controller
- Create `src/videos/videos.constants.ts` — `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `VIDEO_PROCESS_JOB_NAME = 'process-video'`, `VIDEO_STATUSES` enum values

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Initiate: allowlist/413/415 branches, `short_id` collision retry; sign: state guard, part-number bounds; complete: parts-total mismatch throws, enqueue failure marks `erro`; abort: deletes draft; non-owner access throws `VIDEO_NOT_FOUND` (mocked repos, storage, queue) |
| `src/videos/videos.service.integration-spec.ts` | Integration | Draft creation persists `rascunho` + `upload_id` + `object_key`; complete persists `processando` and clears `upload_id`; enqueue leaves a waiting job in the real Redis queue with the expected payload and `jobId`; abort deletes the row; listing returns only the own channel's videos ordered by `created_at` desc |
| `src/videos/videos.module.spec.ts` | Unit | Module compiles with `TypeOrmModule.forFeature`, `ChannelsModule`, `StorageModule`, and Bull queue wiring |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- Initiating an upload creates a video row with `status = 'rascunho'`, a unique `short_id`, an `upload_id` from MinIO, and `title` derived from the filename
- Completing an upload whose parts total differs from the declared `file_size` returns 400 with `INVALID_UPLOAD_PARTS` and the video stays in `rascunho`
- Completing a valid upload sets `status = 'processando'`, clears `upload_id`, and leaves exactly one waiting job `process-video:<videoId>` in Redis
- Signing a part for a video that is not in `rascunho` returns 409 with `INVALID_VIDEO_STATE`
- Aborting an upload deletes the draft row and aborts the multipart in MinIO
- Any operation on a video of another channel returns 404 with `VIDEO_NOT_FOUND`

---

### SI-03.6 — Upload Controller Endpoints and DTOs

**Description:** Expose the upload orchestration over HTTP: initiate, sign one part, complete, and abort. All four endpoints require authentication and ownership; the controller is a thin delegation layer (tested via E2E only, per the testing guide).

**Technical actions:**

- Create `src/videos/dto/initiate-upload.dto.ts` — `InitiateUploadDto` with `@IsString() @IsNotEmpty() @MaxLength(255)` filename, `@IsString() @IsNotEmpty()` content_type, `@IsInt() @Min(1) @Max(10737418240)` file_size
- Create `src/videos/dto/sign-part.dto.ts` — `SignPartDto` with `@IsInt() @Min(1) @Max(10000)` part_number; and `src/videos/dto/complete-upload.dto.ts` — `CompleteUploadDto` with `@IsArray() @ValidateNested({ each: true }) @Type(() => UploadPartDto)` parts, where `UploadPartDto` has `@IsInt() @Min(1) @Max(10000)` part_number and `@IsString() @IsNotEmpty()` etag
- Create `src/videos/videos.controller.ts` — `VideosController` with route prefix `'videos'`, injecting `VideosService`. Implement `@Post('upload/initiate')` → 201 with `{ id, short_id, title, status, object_key, part_size_min: 5242880, max_parts: 10000 }`; `@Post(':id/upload/sign-part')` → 200 with `{ url, part_number }`; `@Post(':id/upload/complete')` → 202 with `{ id, short_id, status: 'processando' }`; `@Post(':id/upload/abort')` → 204 with no body. All four extract the user id via `@CurrentUser()` (no `@Public()` — the global `JwtAuthGuard` protects them)
- Register `VideosController` in `VideosModule` and `VideosModule` in `AppModule`

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Full multipart flow against real MinIO + Redis: initiate 201 (draft in DB, `UploadId` exists in MinIO), sign 200 (PUT the part directly to the presigned URL), complete 202 (`processando`, waiting job in Redis), abort 204 (draft deleted); 401 without token; 404 for another user's video; 400 on invalid body; 413 on `file_size` over 10 GiB; 415 on non-video `content_type` |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- `POST /videos/upload/initiate` with valid filename, `video/mp4` content type, and `file_size` within the limit returns 201 with `{ id, short_id, status: 'rascunho', ... }`
- `POST /videos/upload/initiate` with `file_size` over 10 GiB returns 413 with `UPLOAD_TOO_LARGE`
- `POST /videos/upload/initiate` with `content_type: 'image/png'` returns 415 with `UNSUPPORTED_VIDEO_TYPE`
- `POST /videos/:id/upload/sign-part` returns 200 with a presigned URL that accepts a direct PUT of the part bytes to MinIO
- `POST /videos/:id/upload/complete` with the correct part ETags returns 202 with `status: 'processando'`
- `POST /videos/:id/upload/abort` returns 204 with no response body and the draft row no longer exists
- Any upload endpoint without a valid access token returns 401; any upload endpoint for another user's video returns 404 with `VIDEO_NOT_FOUND`

---

### SI-03.7 — Video Processing Module (Processor, ffprobe/ffmpeg, Thumbnail)

**Description:** Implement the BullMQ processor that turns a `processando` video into `pronto` (or `erro`): download the object to a temp file, probe it with `ffprobe`, generate one thumbnail frame with `ffmpeg`, upload the thumbnail, and persist the metadata. Temp files are always cleaned up.

**Technical actions:**

- Create `src/videos/processing/video-processing.service.ts` — `VideoProcessingService` injecting `Repository<Video>` and `StorageService`. Implement `probe(filePath: string): Promise<{ durationSeconds, width, height, codec, fps }>` — `spawn('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath])` with stdout collected and JSON-parsed, taking the first video stream (`codec_type === 'video'`) for `width`/`height`/`codec_name`/`avg_frame_rate` (parsed as `num/den`) and `format.duration` for duration; throw `UnrecoverableError` from `bullmq` when ffprobe exits non-zero or no video stream is found (invalid media must not retry); `generateThumbnail(filePath: string, seekSeconds: number): Promise<Buffer>` — `spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-ss', String(seekSeconds), '-i', filePath, '-frames:v', '1', '-vf', 'scale=<thumbnailWidth>:-2', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'])` with stdout collected as the JPEG bytes (seek before `-i` for fast keyframe seeking; on failure, retry once with seek `0`); `process(videoId: string): Promise<void>` — load the video, download the object via `StorageService.getObjectRange` into a per-job temp directory (`os.tmpdir()/streamtube-<videoId>/video`), probe it, generate the thumbnail, upload it via `putObject` to `thumbnails/<videoId>.jpg`, update the row to `pronto` with all metadata + `thumbnail_key`, and remove temp files in `finally` (on any error after the `UnrecoverableError` branch, rethrow so BullMQ retries; the final `erro` marking is done by the processor's failed-event handler)
- Create `src/videos/processing/video-processor.ts` — `VideoProcessor` with `@Processor('video-processing', { concurrency: <queueConfig.videoProcessingConcurrency> })` extending `WorkerHost`, injecting `VideoProcessingService` and `Repository<Video>`; implement `process(job: Job<{ videoId: string; objectKey: string }>)` calling `videoProcessingService.process(job.data.videoId)`; implement `@OnWorkerEvent('failed')` — when `job.attemptsMade >= job.opts.attempts`, set the video to `erro` with `error_message` from `job.failedReason`
- Create `src/videos/processing/video-processing.module.ts` — `VideoProcessingModule` importing `TypeOrmModule.forFeature([Video])`, `StorageModule`, and `BullModule.registerQueue({ name: 'video-processing' })`; providing `VideoProcessor` and `VideoProcessingService` (this module is imported only by `WorkerModule` — never by `AppModule` — so the API process never consumes jobs)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/video-processing.service.spec.ts` | Unit | `probe` parses ffprobe JSON (duration/resolution/codec/fps, incl. `avg_frame_rate` fractions); invalid media throws `UnrecoverableError`; `generateThumbnail` builds the expected ffmpeg argv and falls back to seek 0; `process` marks `pronto` on success (spawn and storage mocked) |
| `src/videos/processing/video-processing.service.integration-spec.ts` | Integration | Against real ffprobe/ffmpeg + MinIO: a small fixture video (`test/fixtures/sample.mp4`, generated once with ffmpeg and committed) probes to its real duration/resolution/codec/fps and produces a valid JPEG thumbnail uploaded to MinIO |
| `src/videos/processing/video-processor.integration-spec.ts` | Integration | Against real Redis + MinIO: enqueueing a `process-video` job for a `processando` video ends with `pronto` + metadata + thumbnail in storage; enqueueing for a corrupt object ends with `erro` and no retries beyond the configured attempts |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- A `process-video` job for a valid uploaded video sets the video to `pronto` with `duration_seconds`, `width`, `height`, `video_codec`, `fps`, and `thumbnail_key` persisted
- The thumbnail stored at `thumbnails/<videoId>.jpg` is a valid JPEG no wider than 1280px
- A job for a corrupt (non-video) object sets the video to `erro` with `error_message` set and does not retry
- No temp files remain under `os.tmpdir()` after a job finishes, successfully or not
- The API process never picks up processing jobs — only the `worker` service consumes the queue

---

### SI-03.8 — Worker Entrypoint, Compose Service, and Scripts

**Description:** Add the standalone worker entrypoint that boots the NestJS application context (no HTTP server) with the processing module, the Compose `worker` service, and the npm scripts to run it.

**Technical actions:**

- Create `src/worker.ts` — `async function bootstrap()` using `NestFactory.createApplicationContext(WorkerModule)`; enable shutdown hooks (`app.enableShutdownHooks()`) so SIGTERM closes the BullMQ worker gracefully; log `Worker started` on boot
- Create `src/worker.module.ts` — `WorkerModule` importing `AppModule` (config, database, `VideosModule` producer wiring) and `VideoProcessingModule`
- Add scripts to `package.json`: `"start:worker": "nest start --entryFile worker"` and `"start:worker:dev": "nest start --watch --entryFile worker"`
- Add the `worker` service to `nestjs-project/compose.yaml` — same `build` as `nestjs-api`, command `npm run start:worker:dev`, no published ports, `depends_on` on `db` (healthy), `redis` (healthy), and `minio` (healthy)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/worker.module.spec.ts` | Unit | Module compiles with `AppModule` + `VideoProcessingModule` wiring (processor registered exactly once) |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- `docker compose up worker` starts the worker process, which logs `Worker started` and stays running without an HTTP port
- A `process-video` job enqueued while the worker runs is processed to completion (video reaches `pronto`)
- Stopping the `worker` service with SIGTERM shuts it down without leaving the job stuck in `active` (BullMQ stalled-job detection does not re-run it spuriously)

---

### SI-03.9 — Streaming, Download, Thumbnail, Listing, and Get

**Description:** Expose video retrieval: owner listing and get (authenticated), and public streaming, download, and thumbnail by `short_id` — all proxied from the private bucket with the `pronto` gate and full `Range` support on the stream endpoint.

**Technical actions:**

- Create `src/videos/range.util.ts` — export `parseRangeHeader(range: string | undefined, totalSize: number): { start: number; end: number } | 'full' | 'unsatisfiable'` — no header → `'full'`; `bytes=start-end`, `bytes=start-`, `bytes=-suffix` supported; out-of-range or malformed → `'unsatisfiable'`
- Implement `streamVideo(shortId: string, range: string | undefined): Promise<{ stream, contentType, contentLength, totalSize, contentRange?: string, status: 200 | 206 }>` in `VideosService` — look up by `short_id` (404 `VIDEO_NOT_FOUND` if missing), require `status = 'pronto'` (else 409 `VIDEO_NOT_READY`), parse the range (416 `RANGE_NOT_SATISFIABLE` if unsatisfiable), fetch the byte range from `StorageService.getObjectRange`; and `getThumbnail(shortId: string)` — same lookup + `pronto` gate, 404 if `thumbnail_key` is null, fetch the thumbnail object
- Add to `VideosController`: `@Get()` list — authenticated, `@Query() page/limit` (defaults 1/20, limit max 100) via `listOwnVideos`, returning `{ data: [...], total, page, limit }`; `@Get(':id')` — authenticated, owner get by uuid via `findOwnedVideo`; `@Public() @Get(':shortId/stream')` — sets `Accept-Ranges: bytes`, `Content-Type` from the stored `content_type`, `Content-Length`, and `Content-Range` on 206, pipes the storage stream to the response with `@Res()`; `@Public() @Get(':shortId/download')` — same as stream plus `Content-Disposition: attachment; filename="<filename>"`; `@Public() @Get(':shortId/thumbnail')` — `Content-Type: image/jpeg`, pipes the thumbnail stream
- Create `src/videos/dto/list-videos.dto.ts` — `ListVideosDto` with `@IsOptional() @IsInt() @Min(1) @Type(() => Number)` page and `@IsOptional() @IsInt() @Min(1) @Max(100) @Type(() => Number)` limit; create `src/videos/videos.serializer.ts` — `serializeVideo(video: Video): VideoResponse` mapping the entity to `{ id, short_id, title, description, status, duration_seconds, width, height, video_codec, fps, thumbnail_url, stream_url, created_at, updated_at }` where `thumbnail_url = <APP_URL>/videos/<short_id>/thumbnail` and `stream_url = <APP_URL>/videos/<short_id>/stream` (null when not `pronto`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/range.util.spec.ts` | Unit | Full/suffix/open-ended ranges, clamping of `end` beyond total, malformed and unsatisfiable ranges |
| `src/videos/videos.service.integration-spec.ts` | Integration | `streamVideo` gates on `pronto` and returns the exact byte range from real MinIO; `getThumbnail` returns the stored JPEG; lookup by `short_id` |
| `test/videos.e2e-spec.ts` | E2E | `GET /videos/:shortId/stream` anonymous: 200 without `Range`, 206 with `Range: bytes=0-99` (correct `Content-Range`/`Content-Length`), 416 on unsatisfiable range, 409 for `rascunho` video, 404 for unknown `shortId`; `GET /videos/:shortId/download` returns `Content-Disposition: attachment`; `GET /videos/:shortId/thumbnail` returns `image/jpeg`; `GET /videos` and `GET /videos/:id` require auth, return only the own channel's videos, and 404 for another user's video |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- `GET /videos/:shortId/stream` without a `Range` header returns 200 with the full video bytes and `Accept-Ranges: bytes`
- `GET /videos/:shortId/stream` with `Range: bytes=0-99` returns 206 with `Content-Range: bytes 0-99/<total>`, `Content-Length: 100`, and exactly bytes 0–99 of the file
- `GET /videos/:shortId/stream` with an unsatisfiable range returns 416 with `RANGE_NOT_SATISFIABLE`
- `GET /videos/:shortId/stream` for a video in `rascunho` or `processando` returns 409 with `VIDEO_NOT_READY`
- `GET /videos/:shortId/download` returns the file with `Content-Disposition: attachment; filename="<original-filename>"`
- `GET /videos/:shortId/thumbnail` returns the generated JPEG with `Content-Type: image/jpeg`
- `GET /videos` with a valid token returns only the authenticated user's channel videos, paginated; without a token returns 401
- Stream, download, and thumbnail work without any token (anonymous access)

---

### SI-03.10 — Migration Runner Integration Test Update

**Description:** Extend the Phase 02 migration runner test to the three migrations of the project, verifying that `CreateVideos` applies and reverts cleanly alongside the existing ones.

**Technical actions:**

- Update `src/database/migrations.integration-spec.ts` — import the `CreateVideos` migration class directly (same pattern as SI-02.16: direct imports, not glob, so ts-jest resolves them); register all five entity classes (User, Channel, RefreshToken, VerificationToken, Video) in the test DataSource
- In `beforeAll`: drop all managed tables and the `migrations` tracking table if they exist, then `runMigrations()`; assert it returns exactly three migration objects (`CreateUsersAndChannels`, `CreateAuthTokens`, `CreateVideos`); query `information_schema.tables` and assert `users`, `channels`, `refresh_tokens`, `verification_tokens`, and `videos` are all present
- Call `undoLastMigration()` and assert `videos` no longer exists in `information_schema.tables` (confirming `CreateVideos` was reversed); in `afterAll`, re-run migrations to restore the DB state (lesson from SI-02.17) and `destroy()` the DataSource

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/database/migrations.integration-spec.ts` | Integration | `runMigrations` applies all three migrations and all five tables exist; `undoLastMigration` removes the `videos` table (existing file, extended) |

**Dependencies:** SI-03.3

**Acceptance criteria:**

- After `dataSource.runMigrations()`, the `users`, `channels`, `refresh_tokens`, `verification_tokens`, and `videos` tables are present in the database
- `runMigrations()` returns an array of exactly three migration records
- After `dataSource.undoLastMigration()`, `videos` no longer exists in `information_schema.tables`, and the other four tables remain

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| channel_id | uuid | FK → channels.id, not null | Owning channel; video belongs to one channel |
| short_id | varchar(10) | unique, not null | Public URL identifier; `[A-Za-z0-9]`, random, retry on collision |
| title | varchar(255) | not null | Initially derived from filename without extension; editable in Phase 04 |
| description | text | nullable | Filled in Phase 04 |
| status | enum | not null, default `'rascunho'`, values: `'rascunho'`, `'processando'`, `'pronto'`, `'erro'` | Lifecycle: `rascunho → processando → pronto / erro` |
| filename | varchar(255) | not null | Original filename as sent by the client |
| content_type | varchar(100) | not null | Validated against the allowlist at initiation |
| file_size | bigint | not null | Declared bytes; validated against the sum of uploaded parts at completion |
| object_key | varchar(512) | nullable | `videos/<videoId>/<sanitized-filename>` |
| upload_id | varchar(255) | nullable | S3 multipart `UploadId`; set at initiation, cleared at completion/abort |
| duration_seconds | numeric(10,3) | nullable | From ffprobe; set when `pronto` |
| width | int | nullable | From ffprobe; set when `pronto` |
| height | int | nullable | From ffprobe; set when `pronto` |
| video_codec | varchar(50) | nullable | From ffprobe (`codec_name`); set when `pronto` |
| fps | numeric(6,2) | nullable | From ffprobe `avg_frame_rate`; set when `pronto` |
| thumbnail_key | varchar(512) | nullable | `thumbnails/<videoId>.jpg`; set when `pronto` |
| error_message | text | nullable | Set when `erro` (probe failure, enqueue failure, exhausted retries) |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one, owning side via `channel_id`); Channel → Video (one-to-many, inverse side only)
**Indexes:** `(short_id)` — unique, `(channel_id, created_at)` — owner listing

#### Channel (modified — additive only)

| Column | Change |
|--------|--------|
| videos | New `@OneToMany(() => Video, video => video.channel)` inverse relation; no new column |

---

### API Contracts

#### POST /videos/upload/initiate (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- filename: string, required — max 255 characters
- content_type: string, required — must be in the allowlist (`video/mp4`, `video/webm`, `video/quicktime`, `video/x-matroska`, `video/x-msvideo`)
- file_size: integer, required — min 1, max 10737418240 (10 GiB)

**Response 201:**
- id: string (uuid)
- short_id: string (10 chars)
- title: string (derived from filename without extension)
- status: string (`'rascunho'`)
- object_key: string
- part_size_min: integer (5242880)
- max_parts: integer (10000)

**Error responses:**
- 401: when the access token is missing or invalid
- 413 UPLOAD_TOO_LARGE: when `file_size` exceeds 10 GiB
- 415 UNSUPPORTED_VIDEO_TYPE: when `content_type` is not in the allowlist
- 400 validation error: when the request body fails schema validation

---

#### POST /videos/:id/upload/sign-part (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- part_number: integer, required — min 1, max 10000

**Response 200:**
- url: string (presigned PUT URL, valid 3600s)
- part_number: integer

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the video does not exist or belongs to another channel
- 409 INVALID_VIDEO_STATE: when the video is not in `rascunho` state
- 400 validation error: when the request body fails schema validation

---

#### POST /videos/:id/upload/complete (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- parts: array, required — one entry per uploaded part, each with `part_number` (integer, 1–10000) and `etag` (string, the ETag returned by the part PUT, without quotes handling left to the client)

**Response 202:**
- id: string (uuid)
- short_id: string
- status: string (`'processando'`)

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the video does not exist or belongs to another channel
- 409 INVALID_VIDEO_STATE: when the video is not in `rascunho` state (e.g., already completed)
- 400 INVALID_UPLOAD_PARTS: when the summed part sizes differ from `file_size` or the S3 completion rejects the parts
- 503 PROCESSING_ENQUEUE_FAILED: when the multipart completed but the processing job could not be enqueued (video left in `erro`)
- 400 validation error: when the request body fails schema validation

---

#### POST /videos/:id/upload/abort (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 204:** No content.

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the video does not exist or belongs to another channel
- 409 INVALID_VIDEO_STATE: when the video is not in `rascunho` state

---

#### GET /videos (SI-03.9)

**Request headers:**
- Authorization: Bearer <access_token>

**Request query parameters:**
- page: integer, optional — min 1, default 1
- limit: integer, optional — min 1, max 100, default 20

**Response 200:**
- data: array of video objects — `{ id, short_id, title, description, status, duration_seconds, width, height, video_codec, fps, thumbnail_url, stream_url, created_at, updated_at }` (`thumbnail_url`/`stream_url` are `<APP_URL>/videos/<short_id>/thumbnail|stream`, null when not `pronto`)
- total: integer
- page: integer
- limit: integer

**Error responses:**
- 401: when the access token is missing or invalid
- 400 validation error: when query parameters fail schema validation

---

#### GET /videos/:id (SI-03.9)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- id, short_id, title, description, status, duration_seconds, width, height, video_codec, fps, thumbnail_url, stream_url, created_at, updated_at (same shape as list items)

**Error responses:**
- 401: when the access token is missing or invalid
- 404 VIDEO_NOT_FOUND: when the video does not exist or belongs to another channel

---

#### GET /videos/:shortId/stream (SI-03.9)

**Request headers:**
- Range: `bytes=<start>-<end>` | `bytes=<start>-` | `bytes=-<suffix>` (optional — no header returns the full file)

**Response 200 (no `Range` header) / 206 (with `Range` header):**
- Body: video bytes (full file or the requested range)

**Response headers:**
- Accept-Ranges: bytes
- Content-Type: the stored `content_type` (e.g., `video/mp4`)
- Content-Length: bytes in this response
- Content-Range: `bytes <start>-<end>/<total>` (206 only)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video has this `short_id`
- 409 VIDEO_NOT_READY: when the video is not in `pronto` state
- 416 RANGE_NOT_SATISFIABLE: when the `Range` header is unsatisfiable (response includes `Content-Range: bytes */<total>`)

---

#### GET /videos/:shortId/download (SI-03.9)

Same lookup, gating, and `Range` behavior as `/stream`, plus:

**Response headers:**
- Content-Disposition: `attachment; filename="<original-filename>"`

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video has this `short_id`
- 409 VIDEO_NOT_READY: when the video is not in `pronto` state
- 416 RANGE_NOT_SATISFIABLE: when the `Range` header is unsatisfiable

---

#### GET /videos/:shortId/thumbnail (SI-03.9)

**Response 200:**
- Body: JPEG bytes of the generated thumbnail

**Response headers:**
- Content-Type: image/jpeg
- Content-Length: bytes in this response

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video has this `short_id` or the video has no thumbnail yet
- 409 VIDEO_NOT_READY: when the video is not in `pronto` state

#### Validation Rules — Upload Initiation

| Field | Rule | Error message |
|-------|------|---------------|
| filename | Required, max 255 characters | filename must be shorter than or equal to 255 characters |
| content_type | Required, non-empty | content_type should not be empty |
| file_size | Required integer, min 1, max 10737418240 | file_size must not be greater than 10737418240 |
| part_number | Required integer, min 1, max 10000 | part_number must not be less than 1 / greater than 10000 |

---

### Authorization Matrix

| Endpoint | Public | Authenticated | Notes |
|----------|--------|---------------|-------|
| POST /videos/upload/initiate | | ✓ | Owner = authenticated user's channel |
| POST /videos/:id/upload/sign-part | | ✓ | Owner only (other channel → 404) |
| POST /videos/:id/upload/complete | | ✓ | Owner only (other channel → 404) |
| POST /videos/:id/upload/abort | | ✓ | Owner only (other channel → 404) |
| GET /videos | | ✓ | Lists only the own channel's videos |
| GET /videos/:id | | ✓ | Owner only (other channel → 404) |
| GET /videos/:shortId/stream | ✓ | | `pronto` gate only; anonymous per project plan |
| GET /videos/:shortId/download | ✓ | | `pronto` gate only; anonymous per project plan |
| GET /videos/:shortId/thumbnail | ✓ | | `pronto` gate only; anonymous per project plan |

---

### Error Catalog

**Error response format:** inherited from Phase 02 (SI-02.2) — `{ statusCode, error, message }`; `error` carries the domain error code. New Phase 03 codes only:

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VIDEO_NOT_FOUND | 404 | Video not found | Any video endpoint when the id/`short_id` does not exist OR the video belongs to another channel (same code — existence is not revealed) |
| VIDEO_NOT_READY | 409 | Video is not ready yet | `GET /videos/:shortId/stream`, `/download`, or `/thumbnail` when `status != 'pronto'` |
| INVALID_VIDEO_STATE | 409 | Operation not allowed in the current video state | Sign/complete/abort when the video is not in `rascunho` state |
| INVALID_UPLOAD_PARTS | 400 | Upload parts are invalid or incomplete | `POST /videos/:id/upload/complete` when the summed part sizes differ from `file_size` or S3 rejects the parts |
| UPLOAD_TOO_LARGE | 413 | File size exceeds the 10GB limit | `POST /videos/upload/initiate` with `file_size > 10737418240` |
| UNSUPPORTED_VIDEO_TYPE | 415 | Unsupported video content type | `POST /videos/upload/initiate` with `content_type` outside the allowlist |
| RANGE_NOT_SATISFIABLE | 416 | Requested range not satisfiable | `GET /videos/:shortId/stream` or `/download` with an unsatisfiable `Range` header |
| PROCESSING_ENQUEUE_FAILED | 503 | Video upload completed but processing could not be scheduled | `POST /videos/:id/upload/complete` when the multipart completed but the BullMQ enqueue threw (video left in `erro`) |

---

### Events/Messages

| Event | Payload | Publisher | Consumer | Delivery |
|-------|---------|-----------|----------|----------|
| `process-video` (BullMQ job, queue `video-processing`) | `{ videoId: string, objectKey: string }` | `VideosService.completeUpload` | `VideoProcessor` (worker process) | Ack-required (BullMQ): `jobId = 'process-video:<videoId>'`, `attempts: 3`, exponential backoff from 5000ms, `removeOnComplete: 100`, `removeOnFail: 100`; invalid media throws `UnrecoverableError` (no retry); on final failure the `failed` event marks the video `erro` |

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
│   └── SI-03.5
├── SI-03.3
│   ├── SI-03.5
│   └── SI-03.10
└── SI-03.4
    └── SI-03.5

SI-03.5
├── SI-03.6
│   └── SI-03.9
└── SI-03.7
    └── SI-03.8
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.3, SI-03.4 (parallel) → SI-03.5 → SI-03.6, SI-03.7 (parallel) → SI-03.8, SI-03.9 (parallel) → SI-03.10

## Deliverables

- [ ] Upload multipart S3 de até 10GB funcional (initiate → sign → PUT direto no MinIO → complete → abort), sem bytes passando pela API
- [ ] Pré-cadastro automático do vídeo como rascunho ao iniciar o upload, com `short_id` único
- [ ] Processamento automático em background: metadados (duração, resolução, codec, fps) e thumbnail de 1 frame, com ciclo `rascunho → processando → pronto / erro`
- [ ] Worker BullMQ + Redis como processo separado (`worker` no Compose) — a API nunca consome jobs
- [ ] Streaming com `Range` (206 Partial Content) e download, com gate `status = pronto` e bucket privado
- [ ] Listagem e consulta dos vídeos do próprio canal (autenticado, dono)
- [ ] MinIO e Redis no Docker Compose; FFmpeg instalado na imagem de dev
- [ ] Config namespaces `storage`, `queue` e `videos` (`registerAs` + Joi)
- [ ] Migration `CreateVideos` aplicada e revertida com sucesso no teste de migrations
- [ ] Erros da Fase 03 no catálogo, no formato `{ statusCode, error, message }` herdado da Fase 02
- [ ] All SI tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation check passes (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Project builds successfully (`docker compose exec nestjs-api npm run build`)
