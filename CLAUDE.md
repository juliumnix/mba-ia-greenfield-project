# CLAUDE.md

## Project Overview

StreamTube — a video sharing platform (YouTube-like). Users can upload, manage, and publish videos. Anonymous users can watch freely; social features (comments, subscriptions, likes) require authentication.

More info in the project overview: [docs/project-plan.md](docs/project-plan.md)

## Repository Structure

This is a monorepo with two main areas:

- `nestjs-project/` — Backend API (NestJS 11, TypeScript, Express). Contains modules for users, channels, videos, comments, etc.
- `docs/` — Project documentation, architecture diagrams, and planning.
- `next-frontend/` (Next.js) — not yet initialized

## Architecture (C4 Container Diagram)

See `docs/diagrams/software-arch.mermaid` for the full diagram. Key containers:

- **Frontend** (Next.js) → calls API via REST, streams from Object Storage
- **API** (Nest.js) → business rules, auth, reads/writes DB, uploads to storage, publishes jobs to queue, sends emails
- **Video Worker** (FFmpeg) → consumes jobs from queue, processes videos, updates DB and storage
- **Database** (PostgreSQL) → users, channels, videos, comments, likes
- **Object Storage** (S3/MinIO) → video files and thumbnails
- **Message Queue** (BullMQ + Redis) → video processing job queue
- **Email Service** (SMTP) → account confirmation and password recovery

## Videos (Phase 03)

Video upload and processing lives in `nestjs-project/src/videos/` (`VideosModule`),
with object storage in `src/storage/` (`StorageService`) and background processing
in `src/videos/processing/` (`VideoProcessingModule`).

- **Lifecycle:** `rascunho → processando → pronto / erro`. The draft is created at
  upload initiation; the worker moves it to `pronto` (with metadata + thumbnail)
  or `erro` (with `error_message`).
- **Upload (multipart, up to 10 GiB):** the API never sees the bytes. The client
  gets presigned part URLs (`POST /videos/upload/initiate` → `POST
  /videos/:id/upload/sign-part` → PUT directly to MinIO → `POST
  /videos/:id/upload/complete`; `POST /videos/:id/upload/abort` cancels).
  Completion validates via `ListParts` that the uploaded bytes total the declared
  `file_size`, then enqueues the processing job. Each video gets a unique 10-char
  `short_id` (`[A-Za-z0-9]`, retry on collision) used in its public URLs.
- **Storage (MinIO/S3-compatible):** `StorageService` is the only place that talks
  to object storage (AWS SDK v3, path-style, private bucket `streamtube`, prefixes
  `videos/<videoId>/` and `thumbnails/<videoId>.jpg`). The abort-incomplete-multipart
  lifecycle rule is best-effort: the pinned Silo build rejects
  `AbortIncompleteMultipartUpload`, so the service logs a warning and continues
  without it — the explicit abort endpoint is the reliable cleanup.
- **Queue (BullMQ + Redis):** queue `video-processing`, job `process-video`
  (`jobId = process-video-<videoId>`, one job per video; attempts 3, exponential
  backoff from 5000 ms). The processor (`@Processor` + `WorkerHost`) lives only in
  `VideoProcessingModule`, which is imported only by `WorkerModule` — the API
  process never consumes jobs.
- **Processing (worker):** `ffprobe` extracts duration, resolution, codec and fps;
  `ffmpeg` generates one JPEG thumbnail frame (seek 1 s, fallback 0 s, max 1280 px
  wide). Invalid media throws `UnrecoverableError` (no retry); on final failure the
  `failed` event marks the video `erro`. Temp files are removed in `finally`.
- **Retrieval:** `GET /videos` (list) and `GET /videos/:id` are authenticated and
  owner-scoped (another channel's video reads as 404 `VIDEO_NOT_FOUND`).
  `GET /videos/:shortId/stream`, `/download` and `/thumbnail` are `@Public()`
  (anonymous) with a `status = pronto` gate (otherwise 409 `VIDEO_NOT_READY`).
  Streaming is an API proxy with `Range` support: no `Range` → 200 with the full
  file; valid `Range` → 206 with `Content-Range`/`Accept-Ranges`/`Content-Length`;
  unsatisfiable `Range` → 416 `RANGE_NOT_SATISFIABLE` with
  `Content-Range: bytes */<total>`. Download adds
  `Content-Disposition: attachment`. The API streams from storage and never buffers
  the whole file in memory.
- **Config namespaces** (`registerAs` + Joi): `storage` (`S3_*`,
  `PRESIGNED_URL_EXPIRES_IN_SECONDS`), `queue` (`REDIS_*`,
  `VIDEO_PROCESSING_*`), `videos` (`VIDEO_MAX_FILE_SIZE_BYTES`,
  `VIDEO_ALLOWED_CONTENT_TYPES`, `VIDEO_THUMBNAIL_*`), plus `app.url` (`APP_URL`)
  used to build `thumbnail_url`/`stream_url` (null until `pronto`).

## Running the API and the worker

```bash
cd nestjs-project
npm run start:dev          # API on http://localhost:3000
npm run start:worker:dev   # worker (no HTTP port; logs "Worker started")
```

In Docker Compose (`nestjs-project/compose.yaml`) the same code runs as two
services, `nestjs-api` and `worker` (same image, no published ports on the
worker), with `db` (PostgreSQL), `minio` (Silo, S3 API on 9000, console on 9001)
and `redis` (8.x, `--appendonly yes --maxmemory-policy noeviction`). The worker
needs FFmpeg/`ffprobe`, installed in the dev image via `apt install ffmpeg`.
Migrations: `npm run migration:run` (3 migrations: `CreateUsersAndChannels`,
`CreateAuthTokens`, `CreateVideos`); `npm run migration:generate` must report no
schema changes.

## Docker Networking

This project runs entirely in Docker containers. When configuring connections between services (database, cache, queue, etc.), **always use the Docker Compose service name** as the host — never `localhost` or `127.0.0.1`.

Inside a container, `localhost` refers to the container itself, not the host machine or other containers. Services communicate through the Docker Compose network using their service names (e.g., `db`, `nestjs-api`).

- **Correct:** `DB_HOST=db` (the Compose service name)
- **Wrong:** `DB_HOST=localhost`

This applies to all environment variables, configuration files, and code that references service hosts.

## Working Principles

- **Single Responsibility:** each module, service, and function should have a clear, focused responsibility. Re-evaluate adherence at every step — when a module starts owning logic or entities that are not its own (e.g., a service creating an entity from another domain), extract it immediately into the proper module instead of deferring to a later corrective task.
- **Type Safety:** Strict TypeScript usage across all layers.
- **Testing:** Strong emphasis on pyramid testing at all levels to ensure reliability and maintainability.
- **Code Quality:** Use ESLint and Prettier for consistent code style. Code reviews should focus on readability, maintainability, and adherence to best practices.
- **Documentation:** Comprehensive docs for architecture, setup, and troubleshooting in `docs/`.

## Definition of Done (Technical)

A change is only considered complete when **all** of the following pass:

1. The relevant test suite passes (unit + integration + e2e affected by the change).
2. The full test suite passes before finishing the task.
3. TypeScript compiles cleanly: `npx tsc --noEmit` exits with code 0. Compilation errors must never be left as debt for future tasks.
4. Lint passes: `npm run lint`.

If any of these fails, the task is not done — fix the underlying issue before declaring completion.


## Git Conventions

- **Main branch:** `main` — never commit directly to it
- Branches: `feature/*`, `bugfix/*`, `hotfix/*`, `docs/*`
- **Commits:** short, descriptive messages focused on the "why" of the change
- **Workflow:** Git Flow conventions. Two long-lived branches:
  - `main` — stable, production-ready code 
  - `dev` — integration branch; all feature/bugfix/hotfix branches start from `dev` and merge back into `dev`
  - When `dev` is stable, it is merged into `main`

## Testing Policy

Every change must be tested. During development, run only the tests related to the modified code. Before finishing, always run the full test suite to ensure nothing is broken.

## Scope Limits

- Work on **one feature, fix, or refactoring at a time** — do not mix scopes
- Do not include cosmetic changes (formatting, renaming) alongside functional changes
- If something out of scope comes up during work, note it as a separate task instead of acting on it
- Focus on the defined scope for each task to ensure clarity and maintainability of the codebase.
- If you identify a necessary change that is out of scope, create a new issue or task for it instead of including it in the current work.

## Agent Skill Usage

When working on any task (planning, implementing, debugging, refactoring, 
reviewing, etc.), decompose the request into its underlying subtasks and 
concerns, then identify which available skills match any of them and activate 
those skills.

## Library Documentation Lookup

Before implementing any feature, you MUST use the **context7** MCP tool to look up the relevant library APIs and official documentation.

Always:

- Check the installed library version in the project manifest
- Retrieve the corresponding documentation using context7
- Cross-reference APIs to avoid deprecated or incompatible patterns
- Follow the official documentation over training data

Skip documentation lookup only for trivial operations such as:

- Variable declarations
- Basic control flow
- Simple CRUD using established project patterns

If a library is involved and there is uncertainty, documentation lookup is mandatory.
If the documentation returned does not match the installed version, flag the discrepancy before proceeding.