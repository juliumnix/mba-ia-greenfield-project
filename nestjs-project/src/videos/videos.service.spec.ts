import { QueryFailedError } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidUploadPartsException,
  InvalidVideoStateException,
  ProcessingEnqueueFailedException,
  UnsupportedVideoTypeException,
  UploadTooLargeException,
  VideoNotFoundException,
} from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import videosConfig from '../config/videos.config';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const USER_ID = 'user-id';
const OTHER_USER_ID = 'other-user-id';
const VIDEO_ID = 'video-id';

const VIDEOS_CONFIG = {
  maxFileSizeBytes: 10737418240,
  allowedContentTypes: [
    'video/mp4',
    'video/webm',
    'video/quicktime',
    'video/x-matroska',
    'video/x-msvideo',
  ],
  thumbnailWidth: 1280,
  thumbnailSeekSeconds: 1,
} as const;

const QUEUE_CONFIG = {
  redisHost: 'redis',
  redisPort: 6379,
  videoProcessingConcurrency: 1,
  videoProcessingAttempts: 3,
  videoProcessingBackoffMs: 5000,
} as const;

function makeChannel(): Channel {
  const channel = new Channel();
  channel.id = 'channel-id';
  channel.name = 'Test Channel';
  channel.nickname = 'test-channel';
  channel.user_id = USER_ID;
  channel.description = null;
  channel.created_at = new Date();
  channel.updated_at = new Date();
  return channel;
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  const video = new Video();
  video.id = VIDEO_ID;
  video.channel_id = 'channel-id';
  video.short_id = 'Abc123XyZ9';
  video.title = 'my-video';
  video.description = null;
  video.status = VideoStatus.RASCUNHO;
  video.filename = 'my-video.mp4';
  video.content_type = 'video/mp4';
  video.file_size = 1024;
  video.object_key = `videos/${VIDEO_ID}/my-video.mp4`;
  video.upload_id = 'upload-id';
  video.duration_seconds = null;
  video.width = null;
  video.height = null;
  video.video_codec = null;
  video.fps = null;
  video.thumbnail_key = null;
  video.error_message = null;
  video.created_at = new Date();
  video.updated_at = new Date();
  Object.assign(video, overrides);
  return video;
}

function makeShortIdCollisionError(): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error()) as unknown as {
    code: string;
    detail: string;
  };
  err.code = '23505';
  err.detail = 'Key (short_id)=(Abc123XyZ9) already exists.';
  return err as unknown as QueryFailedError;
}

function makeNoSuchUploadError(): Error {
  const err = new Error('The specified upload does not exist');
  err.name = 'NoSuchUpload';
  return err;
}

interface Mocks {
  videoRepository: {
    findOneBy: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    findAndCount: jest.Mock;
    remove: jest.Mock;
  };
  channelRepository: { findOneBy: jest.Mock };
  storage: {
    createMultipartUpload: jest.Mock;
    presignUploadPart: jest.Mock;
    listParts: jest.Mock;
    completeMultipartUpload: jest.Mock;
    abortMultipartUpload: jest.Mock;
  };
  queue: { add: jest.Mock };
}

function buildService(mocks: Mocks): VideosService {
  return new VideosService(
    mocks.videoRepository as never,
    mocks.channelRepository as never,
    mocks.storage as never,
    mocks.queue as never,
    VIDEOS_CONFIG as unknown as import('@nestjs/config').ConfigType<
      typeof videosConfig
    >,
    QUEUE_CONFIG as unknown as import('@nestjs/config').ConfigType<
      typeof queueConfig
    >,
  );
}

function makeMocks(): Mocks {
  return {
    videoRepository: {
      findOneBy: jest.fn(),
      create: jest.fn((entity: Partial<Video>) => entity as Video),
      save: jest.fn((entity: Video) => Promise.resolve(entity)),
      findAndCount: jest.fn(),
      remove: jest.fn().mockResolvedValue(undefined),
    },
    channelRepository: { findOneBy: jest.fn() },
    storage: {
      createMultipartUpload: jest
        .fn()
        .mockResolvedValue({ uploadId: 'upload-id' }),
      presignUploadPart: jest
        .fn()
        .mockResolvedValue('https://minio/presigned-part'),
      listParts: jest.fn(),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
    },
    queue: { add: jest.fn().mockResolvedValue({ id: 'process-video:1' }) },
  };
}

function setupOwnedVideo(
  mocks: Mocks,
  video: Video,
  userId: string = USER_ID,
): void {
  mocks.channelRepository.findOneBy.mockImplementation(
    ({ user_id }: { user_id: string }) =>
      user_id === USER_ID ? makeChannel() : null,
  );
  mocks.videoRepository.findOneBy.mockImplementation(
    ({ id, channel_id }: { id?: string; channel_id?: string }) => {
      if (id !== undefined) {
        return id === video.id && channel_id === video.channel_id
          ? video
          : null;
      }
      return null;
    },
  );
  void userId;
}

describe('VideosService (unit)', () => {
  describe('initiateUpload', () => {
    it('creates a rascunho draft with derived title, short_id and upload_id', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy.mockResolvedValue(null);
      const service = buildService(mocks);

      const result = await service.initiateUpload(USER_ID, {
        filename: 'my-video.mp4',
        content_type: 'video/mp4',
        file_size: 1024,
      });

      expect(result.status).toBe(VideoStatus.RASCUNHO);
      expect(result.title).toBe('my-video');
      expect(result.short_id).toMatch(/^[A-Za-z0-9]{10}$/);
      expect(result.upload_id).toBe('upload-id');
      expect(result.object_key).toMatch(
        new RegExp(`^videos/${result.id}/my-video\\.mp4$`),
      );
      expect(mocks.storage.createMultipartUpload).toHaveBeenCalledWith(
        expect.stringContaining('videos/'),
        'video/mp4',
      );
    });

    it('derives the title from the filename without its last extension', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy.mockResolvedValue(null);
      const service = buildService(mocks);

      const result = await service.initiateUpload(USER_ID, {
        filename: 'archive.tar.mp4',
        content_type: 'video/mp4',
        file_size: 10,
      });

      expect(result.title).toBe('archive.tar');
    });

    it('throws VIDEO_NOT_FOUND when the user has no channel', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(null);
      const service = buildService(mocks);

      await expect(
        service.initiateUpload(USER_ID, {
          filename: 'a.mp4',
          content_type: 'video/mp4',
          file_size: 10,
        }),
      ).rejects.toThrow(VideoNotFoundException);
      expect(mocks.storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('throws UNSUPPORTED_VIDEO_TYPE for a content type outside the allowlist', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      const service = buildService(mocks);

      await expect(
        service.initiateUpload(USER_ID, {
          filename: 'a.png',
          content_type: 'image/png',
          file_size: 10,
        }),
      ).rejects.toThrow(UnsupportedVideoTypeException);
      expect(mocks.storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('throws UPLOAD_TOO_LARGE when file_size exceeds 10 GiB', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      const service = buildService(mocks);

      await expect(
        service.initiateUpload(USER_ID, {
          filename: 'big.mp4',
          content_type: 'video/mp4',
          file_size: 10737418241,
        }),
      ).rejects.toThrow(UploadTooLargeException);
      expect(mocks.storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('retries with a new short_id when the pre-check finds a collision', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy
        .mockResolvedValueOnce(makeVideo())
        .mockResolvedValueOnce(null);
      const service = buildService(mocks);

      const result = await service.initiateUpload(USER_ID, {
        filename: 'a.mp4',
        content_type: 'video/mp4',
        file_size: 10,
      });

      expect(mocks.videoRepository.findOneBy).toHaveBeenCalledTimes(2);
      expect(mocks.videoRepository.save).toHaveBeenCalledTimes(1);
      expect(result.short_id).toMatch(/^[A-Za-z0-9]{10}$/);
    });

    it('retries with a new short_id on a 23505 collision at save time', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy.mockResolvedValue(null);
      const saved = makeVideo();
      mocks.videoRepository.save
        .mockRejectedValueOnce(makeShortIdCollisionError())
        .mockResolvedValueOnce(saved);
      const service = buildService(mocks);

      const result = await service.initiateUpload(USER_ID, {
        filename: 'a.mp4',
        content_type: 'video/mp4',
        file_size: 10,
      });

      expect(mocks.videoRepository.save).toHaveBeenCalledTimes(2);
      expect(result).toBe(saved);
    });

    it('throws after exhausting short_id retries', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy.mockResolvedValue(makeVideo());
      const service = buildService(mocks);

      await expect(
        service.initiateUpload(USER_ID, {
          filename: 'a.mp4',
          content_type: 'video/mp4',
          file_size: 10,
        }),
      ).rejects.toThrow(
        'Short ID conflict could not be resolved after max retries',
      );
      expect(mocks.videoRepository.save).not.toHaveBeenCalled();
    });

    it('re-throws non-collision save errors immediately', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findOneBy.mockResolvedValue(null);
      mocks.videoRepository.save.mockRejectedValue(new Error('db down'));
      const service = buildService(mocks);

      await expect(
        service.initiateUpload(USER_ID, {
          filename: 'a.mp4',
          content_type: 'video/mp4',
          file_size: 10,
        }),
      ).rejects.toThrow('db down');
      expect(mocks.videoRepository.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('signUploadPart', () => {
    it('returns the presigned URL for a rascunho video', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      const service = buildService(mocks);

      const result = await service.signUploadPart(USER_ID, VIDEO_ID, 2);

      expect(result).toEqual({
        url: 'https://minio/presigned-part',
        part_number: 2,
      });
      expect(mocks.storage.presignUploadPart).toHaveBeenCalledWith(
        video.object_key,
        video.upload_id,
        2,
      );
    });

    it.each([0, -1, 10001])(
      'throws INVALID_UPLOAD_PARTS for out-of-bounds part number %s',
      async (partNumber) => {
        const mocks = makeMocks();
        setupOwnedVideo(mocks, makeVideo());
        const service = buildService(mocks);

        await expect(
          service.signUploadPart(USER_ID, VIDEO_ID, partNumber),
        ).rejects.toThrow(InvalidUploadPartsException);
        expect(mocks.storage.presignUploadPart).not.toHaveBeenCalled();
      },
    );

    it('throws VIDEO_NOT_FOUND for a video of another channel', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(mocks, makeVideo());
      const service = buildService(mocks);

      await expect(
        service.signUploadPart(OTHER_USER_ID, VIDEO_ID, 1),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws VIDEO_NOT_FOUND for an unknown video', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(mocks, makeVideo());
      const service = buildService(mocks);

      await expect(
        service.signUploadPart(USER_ID, 'unknown-id', 1),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws INVALID_VIDEO_STATE when the video is not rascunho', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(
        mocks,
        makeVideo({ status: VideoStatus.PROCESSANDO, upload_id: null }),
      );
      const service = buildService(mocks);

      await expect(
        service.signUploadPart(USER_ID, VIDEO_ID, 1),
      ).rejects.toThrow(InvalidVideoStateException);
    });
  });

  describe('completeUpload', () => {
    it('completes the multipart, marks processando and enqueues one job', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      mocks.storage.listParts.mockResolvedValue([
        { partNumber: 1, size: 1024, etag: '"etag1"' },
      ]);
      const service = buildService(mocks);

      const result = await service.completeUpload(USER_ID, VIDEO_ID, [
        { partNumber: 1, etag: '"etag1"' },
      ]);

      expect(mocks.storage.completeMultipartUpload).toHaveBeenCalledWith(
        video.object_key,
        'upload-id',
        [{ partNumber: 1, etag: '"etag1"' }],
      );
      expect(result.status).toBe(VideoStatus.PROCESSANDO);
      expect(result.upload_id).toBeNull();
      expect(mocks.queue.add).toHaveBeenCalledWith(
        'process-video',
        { videoId: VIDEO_ID, objectKey: video.object_key },
        {
          jobId: `process-video-${VIDEO_ID}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      );
    });

    it('throws INVALID_UPLOAD_PARTS when the parts total differs from file_size', async () => {
      const mocks = makeMocks();
      const video = makeVideo({ file_size: 2048 });
      setupOwnedVideo(mocks, video);
      mocks.storage.listParts.mockResolvedValue([
        { partNumber: 1, size: 1024, etag: '"etag1"' },
      ]);
      const service = buildService(mocks);

      await expect(
        service.completeUpload(USER_ID, VIDEO_ID, [
          { partNumber: 1, etag: '"etag1"' },
        ]),
      ).rejects.toThrow(InvalidUploadPartsException);
      expect(mocks.storage.completeMultipartUpload).not.toHaveBeenCalled();
      expect(mocks.queue.add).not.toHaveBeenCalled();
    });

    it('throws INVALID_UPLOAD_PARTS when S3 rejects the completion', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      mocks.storage.listParts.mockResolvedValue([
        { partNumber: 1, size: 1024, etag: '"etag1"' },
      ]);
      mocks.storage.completeMultipartUpload.mockRejectedValue(
        new Error('InvalidPart'),
      );
      const service = buildService(mocks);

      await expect(
        service.completeUpload(USER_ID, VIDEO_ID, [
          { partNumber: 1, etag: '"etag1"' },
        ]),
      ).rejects.toThrow(InvalidUploadPartsException);
      expect(mocks.queue.add).not.toHaveBeenCalled();
    });

    it('marks the video erro and throws PROCESSING_ENQUEUE_FAILED when enqueue fails', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      mocks.storage.listParts.mockResolvedValue([
        { partNumber: 1, size: 1024, etag: '"etag1"' },
      ]);
      mocks.queue.add.mockRejectedValue(new Error('Redis down'));
      const savedStates: Video[] = [];
      mocks.videoRepository.save.mockImplementation((entity: Video) => {
        savedStates.push({ ...entity });
        return Promise.resolve(entity);
      });
      const service = buildService(mocks);

      await expect(
        service.completeUpload(USER_ID, VIDEO_ID, [
          { partNumber: 1, etag: '"etag1"' },
        ]),
      ).rejects.toThrow(ProcessingEnqueueFailedException);

      expect(mocks.storage.completeMultipartUpload).toHaveBeenCalledTimes(1);
      const lastSave = savedStates[savedStates.length - 1];
      expect(lastSave.status).toBe(VideoStatus.ERRO);
      expect(lastSave.error_message).toBe('Redis down');
    });

    it('throws VIDEO_NOT_FOUND for a video of another channel', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(mocks, makeVideo());
      const service = buildService(mocks);

      await expect(
        service.completeUpload(OTHER_USER_ID, VIDEO_ID, [
          { partNumber: 1, etag: '"etag1"' },
        ]),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('throws INVALID_VIDEO_STATE when the video is already processando', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(
        mocks,
        makeVideo({ status: VideoStatus.PROCESSANDO, upload_id: null }),
      );
      const service = buildService(mocks);

      await expect(
        service.completeUpload(USER_ID, VIDEO_ID, [
          { partNumber: 1, etag: '"etag1"' },
        ]),
      ).rejects.toThrow(InvalidVideoStateException);
      expect(mocks.storage.listParts).not.toHaveBeenCalled();
    });
  });

  describe('abortUpload', () => {
    it('aborts the multipart in MinIO and deletes the draft row', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      const service = buildService(mocks);

      await service.abortUpload(USER_ID, VIDEO_ID);

      expect(mocks.storage.abortMultipartUpload).toHaveBeenCalledWith(
        video.object_key,
        video.upload_id,
      );
      expect(mocks.videoRepository.remove).toHaveBeenCalledWith(video);
    });

    it('still deletes the draft when the multipart is already gone in MinIO', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      mocks.storage.abortMultipartUpload.mockRejectedValue(
        makeNoSuchUploadError(),
      );
      const service = buildService(mocks);

      await service.abortUpload(USER_ID, VIDEO_ID);

      expect(mocks.videoRepository.remove).toHaveBeenCalledWith(video);
    });

    it('throws VIDEO_NOT_FOUND for a video of another channel', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(mocks, makeVideo());
      const service = buildService(mocks);

      await expect(
        service.abortUpload(OTHER_USER_ID, VIDEO_ID),
      ).rejects.toThrow(VideoNotFoundException);
      expect(mocks.videoRepository.remove).not.toHaveBeenCalled();
    });

    it('throws INVALID_VIDEO_STATE when the video is not rascunho', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(
        mocks,
        makeVideo({ status: VideoStatus.PRONTO, upload_id: null }),
      );
      const service = buildService(mocks);

      await expect(service.abortUpload(USER_ID, VIDEO_ID)).rejects.toThrow(
        InvalidVideoStateException,
      );
    });
  });

  describe('findOwnedVideo / listOwnVideos', () => {
    it('returns the owned video', async () => {
      const mocks = makeMocks();
      const video = makeVideo();
      setupOwnedVideo(mocks, video);
      const service = buildService(mocks);

      await expect(service.findOwnedVideo(USER_ID, VIDEO_ID)).resolves.toBe(
        video,
      );
    });

    it('throws VIDEO_NOT_FOUND when the video belongs to another channel', async () => {
      const mocks = makeMocks();
      setupOwnedVideo(mocks, makeVideo());
      const service = buildService(mocks);

      await expect(
        service.findOwnedVideo(OTHER_USER_ID, VIDEO_ID),
      ).rejects.toThrow(VideoNotFoundException);
    });

    it('lists only the own channel videos ordered by created_at desc', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      const videos = [makeVideo(), makeVideo({ id: 'video-2' })];
      mocks.videoRepository.findAndCount.mockResolvedValue([videos, 2]);
      const service = buildService(mocks);

      const result = await service.listOwnVideos(USER_ID, 2, 20);

      expect(mocks.videoRepository.findAndCount).toHaveBeenCalledWith({
        where: { channel_id: 'channel-id' },
        order: { created_at: 'DESC' },
        take: 20,
        skip: 20,
      });
      expect(result).toEqual({ data: videos, total: 2, page: 2, limit: 20 });
    });

    it('caps the limit at 100', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(makeChannel());
      mocks.videoRepository.findAndCount.mockResolvedValue([[], 0]);
      const service = buildService(mocks);

      const result = await service.listOwnVideos(USER_ID, 1, 500);

      expect(mocks.videoRepository.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({ take: 100 }),
      );
      expect(result.limit).toBe(100);
    });

    it('throws VIDEO_NOT_FOUND when the user has no channel', async () => {
      const mocks = makeMocks();
      mocks.channelRepository.findOneBy.mockResolvedValue(null);
      const service = buildService(mocks);

      await expect(service.listOwnVideos(USER_ID, 1, 20)).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });
});
