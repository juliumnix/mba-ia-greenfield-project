import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoStatus } from './video.entity';
import { generateShortId } from '../short-id.util';

const ALL_ENTITIES = [User, Channel, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let userCounter = 0;
  async function createChannel(): Promise<Channel> {
    const user = await userRepository.save(
      userRepository.create({
        email: `video_user_${++userCounter}@example.com`,
        password: 'hashed-password',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: 'Video Channel',
        nickname: `video-chan-${userCounter}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channelId: string, overrides: Partial<Video> = {}) {
    return videoRepository.create({
      channel_id: channelId,
      short_id: generateShortId(),
      title: 'My video',
      filename: 'my-video.mp4',
      content_type: 'video/mp4',
      file_size: 123456,
      ...overrides,
    });
  }

  it('should default status to rascunho', async () => {
    const channel = await createChannel();

    const video = await videoRepository.save(buildVideo(channel.id));

    expect(video.status).toBe(VideoStatus.RASCUNHO);
    expect(video.status).toBe('rascunho');
  });

  it('should enforce the unique short_id constraint', async () => {
    const channel = await createChannel();
    const shortId = generateShortId();

    await videoRepository.save(buildVideo(channel.id, { short_id: shortId }));

    await expect(
      videoRepository.save(buildVideo(channel.id, { short_id: shortId })),
    ).rejects.toThrow();
  });

  it('should reject a status outside the enum', async () => {
    const channel = await createChannel();

    await expect(
      videoRepository.save(
        buildVideo(channel.id, { status: 'invalid' as VideoStatus }),
      ),
    ).rejects.toThrow();
  });

  it('should enforce the channel_id foreign key', async () => {
    await expect(
      videoRepository.save(buildVideo(randomUUID())),
    ).rejects.toThrow();
  });

  it('should allow null metadata columns and read numeric values back as numbers', async () => {
    const channel = await createChannel();

    const minimal = await videoRepository.save(buildVideo(channel.id));
    expect(minimal.duration_seconds).toBeNull();
    expect(minimal.width).toBeNull();
    expect(minimal.height).toBeNull();
    expect(minimal.video_codec).toBeNull();
    expect(minimal.fps).toBeNull();
    expect(minimal.thumbnail_key).toBeNull();
    expect(minimal.object_key).toBeNull();
    expect(minimal.upload_id).toBeNull();
    expect(minimal.error_message).toBeNull();
    expect(minimal.description).toBeNull();

    const full = await videoRepository.save(
      buildVideo(channel.id, {
        duration_seconds: 12.345,
        width: 1920,
        height: 1080,
        video_codec: 'h264',
        fps: 29.97,
        thumbnail_key: 'thumbnails/abc.jpg',
        object_key: 'videos/abc/my-video.mp4',
        upload_id: 'upload-id',
        file_size: 10737418240,
      }),
    );
    const reloaded = await videoRepository.findOneByOrFail({ id: full.id });
    expect(reloaded.duration_seconds).toBe(12.345);
    expect(reloaded.fps).toBe(29.97);
    expect(reloaded.file_size).toBe(10737418240);
    expect(reloaded.width).toBe(1920);
    expect(reloaded.height).toBe(1080);
  });

  it('should auto-populate created_at and updated_at timestamps', async () => {
    const channel = await createChannel();

    const video = await videoRepository.save(buildVideo(channel.id));

    expect(video.created_at).toBeInstanceOf(Date);
    expect(video.updated_at).toBeInstanceOf(Date);
  });
});
