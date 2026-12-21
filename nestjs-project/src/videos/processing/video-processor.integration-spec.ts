import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Queue } from 'bullmq';
import * as fs from 'fs';
import * as path from 'path';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import appConfig from '../../config/app.config';
import queueConfig from '../../config/queue.config';
import storageConfig from '../../config/storage.config';
import videosConfig from '../../config/videos.config';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from '../entities/video.entity';
import { VIDEO_PROCESS_JOB_NAME } from '../videos.constants';
import { VideosModule } from '../videos.module';
import { VideosService } from '../videos.service';
import { VideoProcessingModule } from './video-processing.module';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../test/fixtures/sample.mp4',
);

async function waitForStatus(
  videoRepository: Repository<Video>,
  videoId: string,
  statuses: VideoStatus[],
  timeoutMs = 30000,
): Promise<Video> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const video = await videoRepository.findOneBy({ id: videoId });
    if (video && statuses.includes(video.status)) {
      return video;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for video ${videoId} to reach ${statuses.join(' or ')} (last: ${video?.status})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

describe('VideoProcessor (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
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
    // Fila própria dos testes: o worker do Compose não pode disputar os jobs
    // com o VideoProcessor que este teste sobe (ele consome o prefixo 'bull').
    process.env.QUEUE_PREFIX = 'streamtube-test';

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig, queueConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
        VideoProcessingModule,
      ],
    }).compile();

    await module.init();

    service = module.get(VideosService);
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
        email: `vidproc_user_${n}@example.com`,
        password: 'hashed-password',
      }),
    );
    const channel = await channelRepository.save(
      channelRepository.create({
        name: 'Video Channel',
        nickname: `vidproc-chan-${n}`,
        user_id: user.id,
      }),
    );
    return { user, channel };
  }

  async function uploadAndComplete(
    userId: string,
    filename: string,
    content: Buffer<ArrayBuffer>,
  ): Promise<Video> {
    const video = await service.initiateUpload(userId, {
      filename,
      content_type: 'video/mp4',
      file_size: content.length,
    });
    createdKeys.push(video.object_key as string);

    const { url } = await service.signUploadPart(userId, video.id, 1);
    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    return service.completeUpload(userId, video.id, [
      { partNumber: 1, etag: etag as string },
    ]);
  }

  it('should process an enqueued job to pronto with metadata and thumbnail', async () => {
    const { user } = await createChannel();
    const fixture = fs.readFileSync(FIXTURE_PATH);

    const video = await uploadAndComplete(user.id, 'sample.mp4', fixture);
    expect(video.status).toBe(VideoStatus.PROCESSANDO);

    const processed = await waitForStatus(videoRepository, video.id, [
      VideoStatus.PRONTO,
      VideoStatus.ERRO,
    ]);
    expect(processed.status).toBe(VideoStatus.PRONTO);
    expect(processed.duration_seconds).toBeCloseTo(2, 2);
    expect(processed.width).toBe(640);
    expect(processed.height).toBe(360);
    expect(processed.video_codec).toBe('h264');
    expect(processed.fps).toBeCloseTo(30, 2);
    expect(processed.thumbnail_key).toBe(`thumbnails/${video.id}.jpg`);
    createdKeys.push(processed.thumbnail_key as string);

    const job = await queue.getJob(`${VIDEO_PROCESS_JOB_NAME}-${video.id}`);
    expect(job).toBeDefined();
    expect(await job?.getState()).toBe('completed');
  }, 60000);

  it('should mark a corrupt object erro without retrying', async () => {
    const { user } = await createChannel();
    const corrupt = Buffer.from('this is not a video at all');

    const video = await uploadAndComplete(user.id, 'corrupt.mp4', corrupt);
    expect(video.status).toBe(VideoStatus.PROCESSANDO);

    const failed = await waitForStatus(videoRepository, video.id, [
      VideoStatus.ERRO,
    ]);
    expect(failed.status).toBe(VideoStatus.ERRO);
    expect(failed.error_message).toBeTruthy();

    const job = await queue.getJob(`${VIDEO_PROCESS_JOB_NAME}-${video.id}`);
    expect(job).toBeDefined();
    expect(await job?.getState()).toBe('failed');
    // UnrecoverableError: the job failed on its first attempt, no retries.
    expect(job?.attemptsMade).toBe(1);
  }, 60000);
});
