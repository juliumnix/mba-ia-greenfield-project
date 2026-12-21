import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Queue } from 'bullmq';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidUploadPartsException,
  RangeNotSatisfiableException,
  VideoNotFoundException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import appConfig from '../config/app.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VIDEO_PROCESS_JOB_NAME } from './videos.constants';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

const FIXTURE_PATH = join(__dirname, '../../test/fixtures/sample.mp4');
const THUMBNAIL_BYTES = Buffer.from('fake-jpeg-thumbnail-bytes');

function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let s3: S3Client;
  let queue: Queue;
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let bucket: string;
  const createdKeys: string[] = [];

  let userCounter = 0;

  beforeAll(async () => {
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_ACCESS_KEY = 'streamtube';
    process.env.S3_SECRET_KEY = 'streamtube';
    process.env.S3_BUCKET = 'streamtube';
    // Fila própria dos testes: o worker do Compose consome o prefixo padrão
    // ('bull') e levaria o job de "waiting" para "active" antes da asserção.
    process.env.QUEUE_PREFIX = 'streamtube-test';

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
      ],
    }).compile();

    await module.init();

    service = module.get(VideosService);
    storage = module.get(StorageService);
    s3 = module.get(S3Client);
    queue = module.get(getQueueToken('video-processing'));
    dataSource = module.get(DataSource);
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
    bucket = process.env.S3_BUCKET || 'streamtube';
  }, 60000);

  afterAll(async () => {
    await Promise.all(
      createdKeys.map((key) =>
        s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
      ),
    );
    await queue.close();
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.drain();
  });

  async function createChannel(): Promise<{ user: User; channel: Channel }> {
    const n = ++userCounter;
    const user = await userRepository.save(
      userRepository.create({
        email: `videosvc_user_${n}@example.com`,
        password: 'hashed-password',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Video Channel',
        nickname: `videosvc-chan-${n}`,
        user_id: user.id,
      }),
    );
    return { user, channel };
  }

  it('should persist a rascunho draft with upload_id and object_key on initiate', async () => {
    const { user } = await createChannel();

    const video = await service.initiateUpload(user.id, {
      filename: 'my-video.mp4',
      content_type: 'video/mp4',
      file_size: 1024,
    });

    expect(video.status).toBe(VideoStatus.RASCUNHO);
    expect(video.short_id).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(video.title).toBe('my-video');
    expect(video.upload_id).toBeTruthy();
    expect(video.object_key).toBe(`videos/${video.id}/my-video.mp4`);

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted).not.toBeNull();
    expect(persisted?.status).toBe(VideoStatus.RASCUNHO);
    expect(persisted?.upload_id).toBe(video.upload_id);

    // The multipart upload really exists in MinIO.
    const parts = await storage.listParts(
      video.object_key as string,
      video.upload_id as string,
    );
    expect(parts).toHaveLength(0);
  });

  it('should complete a valid upload: processando, upload_id cleared, one waiting job in Redis', async () => {
    const { user } = await createChannel();
    const content = Buffer.from(
      Array.from({ length: 1024 }, (_, i) => i % 256),
    );

    const video = await service.initiateUpload(user.id, {
      filename: 'complete-me.mp4',
      content_type: 'video/mp4',
      file_size: content.length,
    });
    createdKeys.push(video.object_key as string);

    const { url } = await service.signUploadPart(user.id, video.id, 1);
    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const completed = await service.completeUpload(user.id, video.id, [
      { partNumber: 1, etag: etag as string },
    ]);

    expect(completed.status).toBe(VideoStatus.PROCESSANDO);
    expect(completed.upload_id).toBeNull();

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted?.status).toBe(VideoStatus.PROCESSANDO);
    expect(persisted?.upload_id).toBeNull();

    const job = await queue.getJob(`${VIDEO_PROCESS_JOB_NAME}-${video.id}`);
    expect(job).toBeDefined();
    expect(job?.name).toBe(VIDEO_PROCESS_JOB_NAME);
    expect(job?.data).toEqual({
      videoId: video.id,
      objectKey: video.object_key,
    });
    expect(await job?.getState()).toBe('waiting');
  });

  it('should keep the video rascunho when the parts total differs from file_size', async () => {
    const { user } = await createChannel();
    const content = Buffer.from('only-1024-bytes-of-video');

    const video = await service.initiateUpload(user.id, {
      filename: 'mismatch.mp4',
      content_type: 'video/mp4',
      file_size: 4096,
    });
    createdKeys.push(video.object_key as string);

    const { url } = await service.signUploadPart(user.id, video.id, 1);
    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    await expect(
      service.completeUpload(user.id, video.id, [
        { partNumber: 1, etag: etag as string },
      ]),
    ).rejects.toThrow(InvalidUploadPartsException);

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted?.status).toBe(VideoStatus.RASCUNHO);
    expect(persisted?.upload_id).toBe(video.upload_id);

    const job = await queue.getJob(`${VIDEO_PROCESS_JOB_NAME}-${video.id}`);
    expect(job).toBeUndefined();
  });

  it('should delete the draft row and abort the multipart on abort', async () => {
    const { user } = await createChannel();
    const content = Buffer.from('part-bytes');

    const video = await service.initiateUpload(user.id, {
      filename: 'abort-me.mp4',
      content_type: 'video/mp4',
      file_size: content.length,
    });

    const { url } = await service.signUploadPart(user.id, video.id, 1);
    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);

    const partsBefore = await storage.listParts(
      video.object_key as string,
      video.upload_id as string,
    );
    expect(partsBefore).toHaveLength(1);

    await service.abortUpload(user.id, video.id);

    expect(await videoRepository.findOneBy({ id: video.id })).toBeNull();
    const partsAfter = await storage.listParts(
      video.object_key as string,
      video.upload_id as string,
    );
    expect(partsAfter).toHaveLength(0);
  });

  it('should throw VIDEO_NOT_FOUND when accessing another channel video', async () => {
    const { user } = await createChannel();
    const { user: otherUser } = await createChannel();

    const video = await service.initiateUpload(user.id, {
      filename: 'mine.mp4',
      content_type: 'video/mp4',
      file_size: 10,
    });

    await expect(
      service.signUploadPart(otherUser.id, video.id, 1),
    ).rejects.toThrow(VideoNotFoundException);
    await expect(
      service.completeUpload(otherUser.id, video.id, []),
    ).rejects.toThrow(VideoNotFoundException);
    await expect(service.abortUpload(otherUser.id, video.id)).rejects.toThrow(
      VideoNotFoundException,
    );
    await expect(
      service.findOwnedVideo(otherUser.id, video.id),
    ).rejects.toThrow(VideoNotFoundException);
  });

  it('should list only the own channel videos ordered by created_at desc', async () => {
    const { user } = await createChannel();
    const { user: otherUser } = await createChannel();

    const first = await service.initiateUpload(user.id, {
      filename: 'first.mp4',
      content_type: 'video/mp4',
      file_size: 10,
    });
    const second = await service.initiateUpload(user.id, {
      filename: 'second.mp4',
      content_type: 'video/mp4',
      file_size: 10,
    });
    await service.initiateUpload(otherUser.id, {
      filename: 'other.mp4',
      content_type: 'video/mp4',
      file_size: 10,
    });

    const result = await service.listOwnVideos(user.id, 1, 20);

    expect(result.total).toBe(2);
    expect(result.data.map((v) => v.id)).toEqual([second.id, first.id]);
  });

  describe('streamVideo / getThumbnail (SI-03.9)', () => {
    async function uploadProntoVideo(
      userId: string,
      withThumbnail = true,
    ): Promise<{ video: Video; content: Buffer }> {
      const content = readFileSync(FIXTURE_PATH);
      const video = await service.initiateUpload(userId, {
        filename: 'sample.mp4',
        content_type: 'video/mp4',
        file_size: content.length,
      });
      createdKeys.push(video.object_key as string);

      const { url } = await service.signUploadPart(userId, video.id, 1);
      const putResponse = await fetch(url, { method: 'PUT', body: content });
      expect(putResponse.ok).toBe(true);
      const etag = putResponse.headers.get('etag');
      expect(etag).toBeTruthy();

      const completed = await service.completeUpload(userId, video.id, [
        { partNumber: 1, etag: etag as string },
      ]);
      expect(completed.status).toBe(VideoStatus.PROCESSANDO);

      // No worker consumes jobs in this module: mark the video pronto
      // directly, as the processor would after a successful job.
      const thumbnailKey = withThumbnail ? `thumbnails/${video.id}.jpg` : null;
      if (thumbnailKey) {
        await storage.putObject(thumbnailKey, THUMBNAIL_BYTES, 'image/jpeg');
        createdKeys.push(thumbnailKey);
      }
      await videoRepository.update(video.id, {
        status: VideoStatus.PRONTO,
        thumbnail_key: thumbnailKey,
      });
      const pronto = (await videoRepository.findOneBy({
        id: video.id,
      })) as Video;
      return { video: pronto, content };
    }

    it('should stream the full video with status 200 when no Range is given', async () => {
      const { user } = await createChannel();
      const { video, content } = await uploadProntoVideo(user.id);

      const result = await service.streamVideo(video.short_id, undefined);

      expect(result.status).toBe(200);
      expect(result.contentType).toBe('video/mp4');
      expect(result.contentLength).toBe(content.length);
      expect(result.totalSize).toBe(content.length);
      expect(result.contentRange).toBeUndefined();
      expect(await collectStream(result.stream)).toEqual(content);
    });

    it('should stream the exact byte range with status 206', async () => {
      const { user } = await createChannel();
      const { video, content } = await uploadProntoVideo(user.id);

      const result = await service.streamVideo(video.short_id, 'bytes=0-99');

      expect(result.status).toBe(206);
      expect(result.contentLength).toBe(100);
      expect(result.totalSize).toBe(content.length);
      expect(result.contentRange).toBe(`bytes 0-99/${content.length}`);
      expect(await collectStream(result.stream)).toEqual(
        content.subarray(0, 100),
      );
    });

    it('should support open-ended and suffix ranges', async () => {
      const { user } = await createChannel();
      const { video, content } = await uploadProntoVideo(user.id);

      const openEnded = await service.streamVideo(
        video.short_id,
        `bytes=${content.length - 10}-`,
      );
      expect(openEnded.status).toBe(206);
      expect(openEnded.contentLength).toBe(10);
      expect(await collectStream(openEnded.stream)).toEqual(
        content.subarray(content.length - 10),
      );

      const suffix = await service.streamVideo(video.short_id, 'bytes=-100');
      expect(suffix.status).toBe(206);
      expect(suffix.contentLength).toBe(100);
      expect(await collectStream(suffix.stream)).toEqual(
        content.subarray(content.length - 100),
      );
    });

    it('should throw RANGE_NOT_SATISFIABLE for an out-of-range Range header', async () => {
      const { user } = await createChannel();
      const { video, content } = await uploadProntoVideo(user.id);

      await expect(
        service.streamVideo(video.short_id, `bytes=${content.length}-`),
      ).rejects.toThrow(RangeNotSatisfiableException);
      await expect(
        service.streamVideo(video.short_id, 'bytes=abc-def'),
      ).rejects.toThrow(RangeNotSatisfiableException);
    });

    it('should throw VIDEO_NOT_READY for a video that is not pronto', async () => {
      const { user } = await createChannel();
      const video = await service.initiateUpload(user.id, {
        filename: 'draft.mp4',
        content_type: 'video/mp4',
        file_size: 10,
      });

      await expect(
        service.streamVideo(video.short_id, undefined),
      ).rejects.toThrow(VideoNotReadyException);
      await expect(service.getThumbnail(video.short_id)).rejects.toThrow(
        VideoNotReadyException,
      );
    });

    it('should throw VIDEO_NOT_FOUND for an unknown short_id', async () => {
      await expect(
        service.streamVideo('NoSuchSh0rt', undefined),
      ).rejects.toThrow(VideoNotFoundException);
      await expect(service.getThumbnail('NoSuchSh0rt')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('should return the stored thumbnail JPEG', async () => {
      const { user } = await createChannel();
      const { video } = await uploadProntoVideo(user.id);

      const result = await service.getThumbnail(video.short_id);

      expect(result.contentType).toBe('image/jpeg');
      expect(result.contentLength).toBe(THUMBNAIL_BYTES.length);
      expect(await collectStream(result.stream)).toEqual(THUMBNAIL_BYTES);
    });

    it('should throw VIDEO_NOT_FOUND when a pronto video has no thumbnail', async () => {
      const { user } = await createChannel();
      const { video } = await uploadProntoVideo(user.id, false);

      await expect(service.getThumbnail(video.short_id)).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });
});
