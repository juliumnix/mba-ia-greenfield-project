// E2E runs against the real services on the host (native fallbacks for the
// Compose services — Docker cannot start containers in this sandbox):
// PostgreSQL 16 on 127.0.0.1:5432, MinIO (Silo) on localhost:9000, Redis 8
// on localhost:6379, Mailpit on localhost:1025. The tables are expected to
// exist (migrations, or created by the synchronize-based integration specs),
// same as the existing auth E2E.
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '5432';
process.env.DB_USERNAME = 'streamtube';
process.env.DB_PASSWORD = 'streamtube';
process.env.DB_NAME = 'streamtube';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.JWT_REFRESH_SECRET = 'test-jwt-refresh-secret';
process.env.S3_ENDPOINT = 'http://localhost:9000';
process.env.S3_ACCESS_KEY = 'streamtube';
process.env.S3_SECRET_KEY = 'streamtube';
process.env.REDIS_HOST = 'localhost';
process.env.MAIL_HOST = 'localhost';

import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import { readFileSync } from 'fs';
import { AddressInfo } from 'net';
import { join } from 'path';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/auth/auth.service';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { VIDEO_PROCESS_JOB_NAME } from '../src/videos/videos.constants';

const FIXTURE_PATH = join(__dirname, 'fixtures', 'sample.mp4');
const THUMBNAIL_BYTES = Buffer.from('fake-jpeg-thumbnail-bytes');

interface InitiateResponseBody {
  id: string;
  short_id: string;
  title: string;
  status: string;
  object_key: string | null;
  part_size_min: number;
  max_parts: number;
}

interface SignPartResponseBody {
  url: string;
  part_number: number;
}

interface CompleteResponseBody {
  id: string;
  short_id: string;
  status: string;
}

interface ErrorResponseBody {
  error: string;
  statusCode: number;
  message: string | string[];
}

interface LoginResponseBody {
  access_token: string;
}

interface VideoResponseBody {
  id: string;
  short_id: string;
  title: string;
  description: string | null;
  status: string;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  fps: number | null;
  thumbnail_url: string | null;
  stream_url: string | null;
  created_at: string;
  updated_at: string;
}

interface ListResponseBody {
  data: VideoResponseBody[];
  total: number;
  page: number;
  limit: number;
}

function responseBody<T>(res: request.Response): T {
  return res.body as T;
}

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let queue: Queue;
  let throttlerStorage: ThrottlerStorageService;

  let userCounter = 0;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();
    // Listen on an ephemeral port so the binary stream/download/thumbnail
    // endpoints can be exercised with fetch (supertest mangles binary
    // bodies through its default text parser).
    await app.listen(0);

    dataSource = moduleFixture.get(DataSource);
    videoRepository = dataSource.getRepository(Video);
    queue = moduleFixture.get(getQueueToken('video-processing'));
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 60000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    await queue.drain();
  });

  async function captureConfirmationToken(
    email: string,
    password = 'password123',
  ): Promise<string> {
    const authService = app.get(AuthService);
    const mailServiceInstance = (
      authService as unknown as { mailService: MailService }
    ).mailService;
    let capturedToken = '';
    jest
      .spyOn(mailServiceInstance, 'sendConfirmationEmail')
      .mockImplementationOnce(
        (_email: string, _name: string, token: string): Promise<void> => {
          capturedToken = token;
          return Promise.resolve();
        },
      );
    await request(app.getHttpServer())
      .post('/auth/register')
      .send({ email, password });
    return capturedToken;
  }

  async function registerConfirmAndLogin(
    email?: string,
    password = 'password123',
  ): Promise<{ access_token: string }> {
    const address = email ?? `videos-e2e-${++userCounter}@example.com`;
    const token = await captureConfirmationToken(address, password);
    await request(app.getHttpServer())
      .get('/auth/confirm-email')
      .query({ token });
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: address, password });
    return { access_token: responseBody<LoginResponseBody>(res).access_token };
  }

  function baseUrl(): string {
    const server = app.getHttpServer() as unknown as {
      address(): AddressInfo | string | null;
    };
    const address = server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  function initiateUpload(
    accessToken: string,
    overrides: Record<string, unknown> = {},
  ): request.Test {
    return request(app.getHttpServer())
      .post('/videos/upload/initiate')
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        filename: 'my-video.mp4',
        content_type: 'video/mp4',
        file_size: 1024,
        ...overrides,
      });
  }

  /**
   * Full upload flow with the real fixture, then marks the video `pronto`
   * with a stored thumbnail — what the worker would do after a successful
   * processing job (no worker runs in this E2E app).
   */
  async function uploadProntoVideo(
    accessToken: string,
    filename = 'sample.mp4',
  ): Promise<{ videoId: string; shortId: string; content: Buffer }> {
    const content = readFileSync(FIXTURE_PATH);

    const initiated = await initiateUpload(accessToken, {
      filename,
      file_size: content.length,
    }).expect(201);
    const initiatedBody = responseBody<InitiateResponseBody>(initiated);

    const signed = await request(app.getHttpServer())
      .post(`/videos/${initiatedBody.id}/upload/sign-part`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({ part_number: 1 })
      .expect(200);
    const signedBody = responseBody<SignPartResponseBody>(signed);

    const putResponse = await fetch(signedBody.url, {
      method: 'PUT',
      body: content,
    });
    expect(putResponse.ok).toBe(true);

    await request(app.getHttpServer())
      .post(`/videos/${initiatedBody.id}/upload/complete`)
      .set('Authorization', `Bearer ${accessToken}`)
      .send({
        parts: [{ part_number: 1, etag: putResponse.headers.get('etag') }],
      })
      .expect(202);

    const storage = app.get(StorageService);
    const thumbnailKey = `thumbnails/${initiatedBody.id}.jpg`;
    await storage.putObject(thumbnailKey, THUMBNAIL_BYTES, 'image/jpeg');
    await videoRepository.update(initiatedBody.id, {
      status: VideoStatus.PRONTO,
      thumbnail_key: thumbnailKey,
    });

    return {
      videoId: initiatedBody.id,
      shortId: initiatedBody.short_id,
      content,
    };
  }

  describe('POST /videos/upload/initiate', () => {
    it('returns 201 with the draft fields and persists a rascunho video', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const res = await initiateUpload(access_token).expect(201);
      const body = responseBody<InitiateResponseBody>(res);

      expect(body.id).toBeDefined();
      expect(body.short_id).toMatch(/^[A-Za-z0-9]{10}$/);
      expect(body.title).toBe('my-video');
      expect(body.status).toBe('rascunho');
      expect(body.object_key).toBe(`videos/${body.id}/my-video.mp4`);
      expect(body.part_size_min).toBe(5242880);
      expect(body.max_parts).toBe(10000);

      const persisted = await videoRepository.findOneBy({ id: body.id });
      expect(persisted).not.toBeNull();
      expect(persisted?.status).toBe(VideoStatus.RASCUNHO);
      expect(persisted?.upload_id).toBeTruthy();
    });

    it('returns 401 without an access token', async () => {
      await request(app.getHttpServer())
        .post('/videos/upload/initiate')
        .send({
          filename: 'a.mp4',
          content_type: 'video/mp4',
          file_size: 10,
        })
        .expect(401);
    });

    it('returns 400 with VALIDATION_ERROR on an invalid body', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const res = await request(app.getHttpServer())
        .post('/videos/upload/initiate')
        .set('Authorization', `Bearer ${access_token}`)
        .send({ content_type: 'video/mp4', file_size: 10 })
        .expect(400);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'VALIDATION_ERROR',
      );
    });

    it('returns 413 with UPLOAD_TOO_LARGE when file_size exceeds 10 GiB', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const res = await initiateUpload(access_token, {
        file_size: 10737418241,
      }).expect(413);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'UPLOAD_TOO_LARGE',
      );
    });

    it('returns 415 with UNSUPPORTED_VIDEO_TYPE for a non-video content type', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const res = await initiateUpload(access_token, {
        filename: 'image.png',
        content_type: 'image/png',
      }).expect(415);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'UNSUPPORTED_VIDEO_TYPE',
      );
    });
  });

  describe('full multipart flow: initiate -> sign -> PUT -> complete', () => {
    it('returns 202 with processando and leaves a waiting job in Redis', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const content = Buffer.from(
        Array.from({ length: 1024 }, (_, i) => i % 256),
      );

      const initiated = await initiateUpload(access_token).expect(201);
      const initiatedBody = responseBody<InitiateResponseBody>(initiated);
      const videoId = initiatedBody.id;

      const signed = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/sign-part`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({ part_number: 1 })
        .expect(200);
      const signedBody = responseBody<SignPartResponseBody>(signed);

      expect(signedBody.url).toContain('X-Amz-Signature');
      expect(signedBody.part_number).toBe(1);

      const putResponse = await fetch(signedBody.url, {
        method: 'PUT',
        body: content,
      });
      expect(putResponse.ok).toBe(true);
      const etag = putResponse.headers.get('etag');
      expect(etag).toBeTruthy();

      const completed = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/complete`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({ parts: [{ part_number: 1, etag }] })
        .expect(202);

      expect(responseBody<CompleteResponseBody>(completed)).toEqual({
        id: videoId,
        short_id: initiatedBody.short_id,
        status: 'processando',
      });

      const persisted = await videoRepository.findOneBy({ id: videoId });
      expect(persisted?.status).toBe(VideoStatus.PROCESSANDO);
      expect(persisted?.upload_id).toBeNull();

      const job = await queue.getJob(`${VIDEO_PROCESS_JOB_NAME}-${videoId}`);
      expect(job).toBeDefined();
      expect(job?.data).toEqual({
        videoId,
        objectKey: persisted?.object_key,
      });
      expect(await job?.getState()).toBe('waiting');
    });

    it('returns 400 with INVALID_UPLOAD_PARTS when the parts total differs from file_size', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const content = Buffer.from('only-a-few-bytes');

      const initiated = await initiateUpload(access_token, {
        file_size: 4096,
      }).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const signed = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/sign-part`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({ part_number: 1 })
        .expect(200);
      const signedBody = responseBody<SignPartResponseBody>(signed);

      const putResponse = await fetch(signedBody.url, {
        method: 'PUT',
        body: content,
      });
      expect(putResponse.ok).toBe(true);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/complete`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({
          parts: [{ part_number: 1, etag: putResponse.headers.get('etag') }],
        })
        .expect(400);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'INVALID_UPLOAD_PARTS',
      );

      const persisted = await videoRepository.findOneBy({ id: videoId });
      expect(persisted?.status).toBe(VideoStatus.RASCUNHO);
    });

    it('returns 409 with INVALID_VIDEO_STATE when signing a part of a completed video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const content = Buffer.from(
        Array.from({ length: 512 }, (_, i) => i % 256),
      );

      const initiated = await initiateUpload(access_token, {
        file_size: content.length,
      }).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const signed = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/sign-part`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({ part_number: 1 })
        .expect(200);
      const signedBody = responseBody<SignPartResponseBody>(signed);

      const putResponse = await fetch(signedBody.url, {
        method: 'PUT',
        body: content,
      });
      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/complete`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({
          parts: [{ part_number: 1, etag: putResponse.headers.get('etag') }],
        })
        .expect(202);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/sign-part`)
        .set('Authorization', `Bearer ${access_token}`)
        .send({ part_number: 2 })
        .expect(409);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'INVALID_VIDEO_STATE',
      );
    });
  });

  describe('POST /videos/:id/upload/abort', () => {
    it('returns 204 with no body and deletes the draft', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/abort`)
        .set('Authorization', `Bearer ${access_token}`)
        .expect(204);

      expect(res.body).toEqual({});
      expect(await videoRepository.findOneBy({ id: videoId })).toBeNull();
    });

    it('returns 401 without an access token', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/abort`)
        .expect(401);
    });
  });

  describe('ownership', () => {
    it('returns 404 with VIDEO_NOT_FOUND for another user video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { access_token: otherToken } = await registerConfirmAndLogin();

      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/sign-part`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ part_number: 1 })
        .expect(404);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'VIDEO_NOT_FOUND',
      );

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/complete`)
        .set('Authorization', `Bearer ${otherToken}`)
        .send({ parts: [{ part_number: 1, etag: '"x"' }] })
        .expect(404);

      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload/abort`)
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(404);
    });
  });

  describe('GET /videos/:shortId/stream (public, SI-03.9)', () => {
    it('returns 200 with the full video bytes and Accept-Ranges without a Range header', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId, content } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/stream`);

      expect(res.status).toBe(200);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-type')).toContain('video/mp4');
      expect(res.headers.get('content-length')).toBe(String(content.length));
      expect(res.headers.get('content-range')).toBeNull();
      expect(Buffer.from(await res.arrayBuffer())).toEqual(content);
    });

    it('returns 206 with Content-Range and exactly the requested bytes', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId, content } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/stream`, {
        headers: { Range: 'bytes=0-99' },
      });

      expect(res.status).toBe(206);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBe(
        `bytes 0-99/${content.length}`,
      );
      expect(res.headers.get('content-length')).toBe('100');
      expect(Buffer.from(await res.arrayBuffer())).toEqual(
        content.subarray(0, 100),
      );
    });

    it('returns 416 with RANGE_NOT_SATISFIABLE for an unsatisfiable range', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId, content } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/stream`, {
        headers: { Range: `bytes=${content.length}-` },
      });

      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe(
        `bytes */${content.length}`,
      );
      const errorBody = (await res.json()) as ErrorResponseBody;
      expect(errorBody).toEqual({
        statusCode: 416,
        error: 'RANGE_NOT_SATISFIABLE',
        message: 'Requested range not satisfiable',
      });
    });

    it('returns 409 with VIDEO_NOT_READY for a rascunho video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const shortId = responseBody<InitiateResponseBody>(initiated).short_id;

      const res = await fetch(`${baseUrl()}/videos/${shortId}/stream`);

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorResponseBody).error).toBe(
        'VIDEO_NOT_READY',
      );
    });

    it('returns 404 with VIDEO_NOT_FOUND for an unknown shortId', async () => {
      const res = await fetch(`${baseUrl()}/videos/NoSuchSh0rt/stream`);

      expect(res.status).toBe(404);
      expect(((await res.json()) as ErrorResponseBody).error).toBe(
        'VIDEO_NOT_FOUND',
      );
    });

    it('works without any token (anonymous access)', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId, content } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/stream`, {
        headers: { Range: 'bytes=0-9' },
      });

      expect(res.status).toBe(206);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(
        content.subarray(0, 10),
      );
    });
  });

  describe('GET /videos/:shortId/download (public, SI-03.9)', () => {
    it('returns the file with Content-Disposition: attachment', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId, content } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/download`);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe(
        'attachment; filename="sample.mp4"',
      );
      expect(Buffer.from(await res.arrayBuffer())).toEqual(content);
    });

    it('returns 409 for a rascunho video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const shortId = responseBody<InitiateResponseBody>(initiated).short_id;

      const res = await fetch(`${baseUrl()}/videos/${shortId}/download`);

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorResponseBody).error).toBe(
        'VIDEO_NOT_READY',
      );
    });
  });

  describe('GET /videos/:shortId/thumbnail (public, SI-03.9)', () => {
    it('returns image/jpeg with the stored thumbnail bytes', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId } = await uploadProntoVideo(access_token);

      const res = await fetch(`${baseUrl()}/videos/${shortId}/thumbnail`);

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
      expect(res.headers.get('content-length')).toBe(
        String(THUMBNAIL_BYTES.length),
      );
      expect(Buffer.from(await res.arrayBuffer())).toEqual(THUMBNAIL_BYTES);
    });

    it('returns 409 for a rascunho video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const shortId = responseBody<InitiateResponseBody>(initiated).short_id;

      const res = await fetch(`${baseUrl()}/videos/${shortId}/thumbnail`);

      expect(res.status).toBe(409);
      expect(((await res.json()) as ErrorResponseBody).error).toBe(
        'VIDEO_NOT_READY',
      );
    });

    it('returns 404 for an unknown shortId', async () => {
      const res = await fetch(`${baseUrl()}/videos/NoSuchSh0rt/thumbnail`);

      expect(res.status).toBe(404);
      expect(((await res.json()) as ErrorResponseBody).error).toBe(
        'VIDEO_NOT_FOUND',
      );
    });
  });

  describe('GET /videos (SI-03.9)', () => {
    it('returns only the own channel videos, paginated, with urls only for pronto videos', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { shortId } = await uploadProntoVideo(access_token);
      await initiateUpload(access_token).expect(201);

      const res = await request(app.getHttpServer())
        .get('/videos')
        .set('Authorization', `Bearer ${access_token}`)
        .expect(200);
      const body = responseBody<ListResponseBody>(res);

      expect(body.total).toBe(2);
      expect(body.page).toBe(1);
      expect(body.limit).toBe(20);
      // The listing is newest-first, but the assertions below look the
      // videos up by short_id/status so they do not depend on order.
      const pronto = body.data.find((v) => v.short_id === shortId);
      const draft = body.data.find((v) => v.status === 'rascunho');
      expect(pronto).toBeDefined();
      expect(pronto?.status).toBe('pronto');
      expect(pronto?.stream_url).toBe(
        `http://localhost:3000/videos/${shortId}/stream`,
      );
      expect(pronto?.thumbnail_url).toBe(
        `http://localhost:3000/videos/${shortId}/thumbnail`,
      );
      expect(draft).toBeDefined();
      expect(draft?.stream_url).toBeNull();
      expect(draft?.thumbnail_url).toBeNull();
    });

    it('returns 401 without an access token', async () => {
      await request(app.getHttpServer()).get('/videos').expect(401);
    });

    it('returns 400 with VALIDATION_ERROR when limit exceeds 100', async () => {
      const { access_token } = await registerConfirmAndLogin();

      const res = await request(app.getHttpServer())
        .get('/videos')
        .query({ limit: 101 })
        .set('Authorization', `Bearer ${access_token}`)
        .expect(400);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'VALIDATION_ERROR',
      );
    });
  });

  describe('GET /videos/:id (SI-03.9)', () => {
    it('returns the own video serialized', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const res = await request(app.getHttpServer())
        .get(`/videos/${videoId}`)
        .set('Authorization', `Bearer ${access_token}`)
        .expect(200);
      const body = responseBody<VideoResponseBody>(res);

      expect(body.id).toBe(videoId);
      expect(body.status).toBe('rascunho');
      expect(body.stream_url).toBeNull();
      expect(body.thumbnail_url).toBeNull();
    });

    it('returns 404 with VIDEO_NOT_FOUND for another user video', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const { access_token: otherToken } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      const res = await request(app.getHttpServer())
        .get(`/videos/${videoId}`)
        .set('Authorization', `Bearer ${otherToken}`)
        .expect(404);

      expect(responseBody<ErrorResponseBody>(res).error).toBe(
        'VIDEO_NOT_FOUND',
      );
    });

    it('returns 401 without an access token', async () => {
      const { access_token } = await registerConfirmAndLogin();
      const initiated = await initiateUpload(access_token).expect(201);
      const videoId = responseBody<InitiateResponseBody>(initiated).id;

      await request(app.getHttpServer()).get(`/videos/${videoId}`).expect(401);
    });
  });
});
