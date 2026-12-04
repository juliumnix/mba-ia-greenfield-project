import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../../channels/entities/channel.entity';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import storageConfig from '../../config/storage.config';
import videosConfig from '../../config/videos.config';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from '../entities/video.entity';
import { VideoProcessingService } from './video-processing.service';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../test/fixtures/sample.mp4',
);

describe('VideoProcessingService (integration)', () => {
  let module: TestingModule;
  let service: VideoProcessingService;
  let storage: StorageService;
  let s3: S3Client;
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;
  let bucket: string;
  const createdKeys: string[] = [];

  let userCounter = 0;

  beforeAll(async () => {
    process.env.DB_HOST = '127.0.0.1';
    process.env.S3_ENDPOINT = 'http://localhost:9000';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_ACCESS_KEY = 'streamtube';
    process.env.S3_SECRET_KEY = 'streamtube';
    process.env.S3_BUCKET = 'streamtube';

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [VideoProcessingService],
    }).compile();

    await module.init();

    service = module.get(VideoProcessingService);
    storage = module.get(StorageService);
    s3 = module.get(S3Client);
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
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createProcessingVideo(
    objectKey: string,
    content: Buffer,
  ): Promise<Video> {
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
    const video = await videoRepository.save(
      videoRepository.create({
        channel_id: channel.id,
        short_id: `t${String(n).padStart(9, '0')}`,
        title: 'sample',
        filename: 'sample.mp4',
        content_type: 'video/mp4',
        file_size: content.length,
        object_key: objectKey,
        status: VideoStatus.PROCESSANDO,
      }),
    );
    await storage.putObject(objectKey, content, 'video/mp4');
    createdKeys.push(objectKey);
    return video;
  }

  it('should probe the fixture to its real metadata and upload a valid JPEG thumbnail', async () => {
    const fixture = fs.readFileSync(FIXTURE_PATH);
    const video = await createProcessingVideo(
      `videos/${Date.now()}/sample.mp4`,
      fixture,
    );

    await service.process(video.id);

    const persisted = await videoRepository.findOneBy({ id: video.id });
    expect(persisted?.status).toBe(VideoStatus.PRONTO);
    expect(persisted?.duration_seconds).toBeCloseTo(2, 2);
    expect(persisted?.width).toBe(640);
    expect(persisted?.height).toBe(360);
    expect(persisted?.video_codec).toBe('h264');
    expect(persisted?.fps).toBeCloseTo(30, 2);
    expect(persisted?.thumbnail_key).toBe(`thumbnails/${video.id}.jpg`);
    createdKeys.push(persisted?.thumbnail_key as string);

    const { stream } = await storage.getObjectRange(
      persisted?.thumbnail_key as string,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    const thumbnail = Buffer.concat(chunks);
    // JPEG magic bytes
    expect(thumbnail.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));

    // The thumbnail is a real MJPEG image no wider than 1280px.
    const tmpThumb = path.join(os.tmpdir(), `thumb-${video.id}.jpg`);
    fs.writeFileSync(tmpThumb, thumbnail);
    try {
      const probed = spawnSync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_streams', tmpThumb],
        { encoding: 'utf8' },
      );
      expect(probed.status).toBe(0);
      const parsed = JSON.parse(probed.stdout) as {
        streams?: Array<{ codec_name?: string; width?: number }>;
      };
      expect(parsed.streams?.[0]?.codec_name).toBe('mjpeg');
      expect(parsed.streams?.[0]?.width).toBeLessThanOrEqual(1280);
    } finally {
      fs.rmSync(tmpThumb, { force: true });
    }

    // No temp files remain under os.tmpdir() after the job.
    expect(
      fs.existsSync(path.join(os.tmpdir(), `streamtube-${video.id}`)),
    ).toBe(false);
  });
});
