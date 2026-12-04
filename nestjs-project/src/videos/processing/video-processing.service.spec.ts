import { UnrecoverableError } from 'bullmq';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { Video, VideoStatus } from '../entities/video.entity';
import {
  VideoProcessingService,
  type VideoMetadata,
} from './video-processing.service';

jest.mock('child_process');

const mockedSpawn = jest.mocked(spawn);

const VIDEO_ID = 'video-id';

const VIDEOS_CONFIG = {
  thumbnailWidth: 1280,
  thumbnailSeekSeconds: 1,
} as const;

const FFPROBE_JSON = JSON.stringify({
  format: { duration: '12.345' },
  streams: [
    { codec_type: 'audio', codec_name: 'aac' },
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      avg_frame_rate: '30000/1001',
    },
  ],
});

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);

interface FakeChildOptions {
  stdoutChunks?: Buffer[];
  stderrText?: string;
  exitCode?: number;
  spawnError?: Error;
}

function makeFakeChild({
  stdoutChunks = [],
  stderrText = '',
  exitCode = 0,
  spawnError,
}: FakeChildOptions): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  (child as unknown as { stdout: EventEmitter }).stdout = stdout;
  (child as unknown as { stderr: EventEmitter }).stderr = stderr;
  setImmediate(() => {
    if (spawnError) {
      child.emit('error', spawnError);
      return;
    }
    for (const chunk of stdoutChunks) {
      stdout.emit('data', chunk);
    }
    if (stderrText) {
      stderr.emit('data', Buffer.from(stderrText));
    }
    child.emit('close', exitCode);
  });
  return child;
}

function makeVideo(overrides: Partial<Video> = {}): Video {
  const video = new Video();
  video.id = VIDEO_ID;
  video.channel_id = 'channel-id';
  video.short_id = 'Abc123XyZ9';
  video.title = 'my-video';
  video.description = null;
  video.status = VideoStatus.PROCESSANDO;
  video.filename = 'my-video.mp4';
  video.content_type = 'video/mp4';
  video.file_size = 1024;
  video.object_key = `videos/${VIDEO_ID}/my-video.mp4`;
  video.upload_id = null;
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

interface Mocks {
  videoRepository: {
    findOneBy: jest.Mock;
    save: jest.Mock;
  };
  storage: {
    getObjectRange: jest.Mock;
    putObject: jest.Mock;
  };
}

function buildService(mocks: Mocks): VideoProcessingService {
  return new VideoProcessingService(
    mocks.videoRepository as never,
    mocks.storage as never,
    VIDEOS_CONFIG as unknown as import('@nestjs/config').ConfigType<
      typeof import('../../config/videos.config').default
    >,
  );
}

function tmpDirFor(videoId: string): string {
  return path.join(os.tmpdir(), `streamtube-${videoId}`);
}

describe('VideoProcessingService (unit)', () => {
  let mocks: Mocks;
  let service: VideoProcessingService;

  beforeEach(() => {
    // resetAllMocks (not clearAllMocks): implementations set by a previous
    // test must not leak into the next one, and mockReturnValue must not
    // be reused across tests.
    jest.resetAllMocks();
    mocks = {
      videoRepository: { findOneBy: jest.fn(), save: jest.fn() },
      storage: { getObjectRange: jest.fn(), putObject: jest.fn() },
    };
    service = buildService(mocks);
  });

  afterEach(async () => {
    await fs.promises.rm(tmpDirFor(VIDEO_ID), {
      recursive: true,
      force: true,
    });
  });

  describe('probe', () => {
    it('should parse ffprobe JSON (duration/resolution/codec/fps, incl. frame-rate fractions)', async () => {
      // mockImplementation (not mockReturnValue): every spawn call needs a
      // fresh fake child — a reused instance has already emitted 'close'.
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({ stdoutChunks: [Buffer.from(FFPROBE_JSON)] }),
      );

      const metadata: VideoMetadata = await service.probe('/tmp/video.mp4');

      expect(metadata).toEqual({
        durationSeconds: 12.345,
        width: 1920,
        height: 1080,
        codec: 'h264',
        fps: 29.97,
      });
      expect(mockedSpawn).toHaveBeenCalledWith('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '/tmp/video.mp4',
      ]);
    });

    it('should throw UnrecoverableError when ffprobe exits non-zero', async () => {
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({ exitCode: 1, stderrText: 'Invalid data found' }),
      );

      await expect(service.probe('/tmp/corrupt.bin')).rejects.toThrow(
        UnrecoverableError,
      );
      await expect(service.probe('/tmp/corrupt.bin')).rejects.toThrow(
        /ffprobe failed/,
      );
    });

    it('should throw UnrecoverableError when no video stream is found', async () => {
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({
          stdoutChunks: [
            Buffer.from(
              JSON.stringify({
                format: { duration: '5.0' },
                streams: [{ codec_type: 'audio', codec_name: 'aac' }],
              }),
            ),
          ],
        }),
      );

      await expect(service.probe('/tmp/audio.mp3')).rejects.toThrow(
        UnrecoverableError,
      );
    });

    it('should throw UnrecoverableError when ffprobe returns invalid JSON', async () => {
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({ stdoutChunks: [Buffer.from('not-json')] }),
      );

      await expect(service.probe('/tmp/video.mp4')).rejects.toThrow(
        UnrecoverableError,
      );
    });
  });

  describe('generateThumbnail', () => {
    it('should build the expected ffmpeg argv and return the JPEG bytes', async () => {
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({ stdoutChunks: [JPEG_BYTES] }),
      );

      const thumbnail = await service.generateThumbnail('/tmp/video.mp4', 1);

      expect(thumbnail).toEqual(JPEG_BYTES);
      expect(mockedSpawn).toHaveBeenCalledWith('ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        '1',
        '-i',
        '/tmp/video.mp4',
        '-frames:v',
        '1',
        '-vf',
        'scale=1280:-2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ]);
    });

    it('should fall back to seek 0 when the first attempt fails', async () => {
      mockedSpawn
        .mockReturnValueOnce(makeFakeChild({ exitCode: 1 }))
        .mockReturnValueOnce(makeFakeChild({ stdoutChunks: [JPEG_BYTES] }));

      const thumbnail = await service.generateThumbnail('/tmp/short.mp4', 1);

      expect(thumbnail).toEqual(JPEG_BYTES);
      expect(mockedSpawn).toHaveBeenNthCalledWith(1, 'ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        '1',
        '-i',
        '/tmp/short.mp4',
        '-frames:v',
        '1',
        '-vf',
        'scale=1280:-2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ]);
      expect(mockedSpawn).toHaveBeenNthCalledWith(2, 'ffmpeg', [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        '0',
        '-i',
        '/tmp/short.mp4',
        '-frames:v',
        '1',
        '-vf',
        'scale=1280:-2',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
      ]);
    });

    it('should throw when both attempts fail', async () => {
      mockedSpawn.mockImplementation(() => makeFakeChild({ exitCode: 1 }));

      await expect(
        service.generateThumbnail('/tmp/video.mp4', 1),
      ).rejects.toThrow(/ffmpeg exited with code 1/);
      expect(mockedSpawn).toHaveBeenCalledTimes(2);
    });
  });

  describe('process', () => {
    function mockSpawnForSuccess(): void {
      mockedSpawn.mockImplementation(((command: string) => {
        if (command === 'ffprobe') {
          return makeFakeChild({
            stdoutChunks: [Buffer.from(FFPROBE_JSON)],
          });
        }
        return makeFakeChild({ stdoutChunks: [JPEG_BYTES] });
      }) as never);
    }

    it('should mark the video pronto with metadata and thumbnail on success', async () => {
      const video = makeVideo();
      let savedVideo: Video | undefined;
      mocks.videoRepository.findOneBy.mockResolvedValue(video);
      mocks.videoRepository.save.mockImplementation((v: Video) => {
        savedVideo = v;
        return v;
      });
      mocks.storage.getObjectRange.mockResolvedValue({
        stream: Readable.from([Buffer.from('fake-video-bytes')]),
        contentLength: 17,
        contentType: 'video/mp4',
        totalSize: 17,
      });
      mocks.storage.putObject.mockResolvedValue(undefined);
      mockSpawnForSuccess();

      await service.process(VIDEO_ID);

      expect(mocks.storage.putObject).toHaveBeenCalledWith(
        `thumbnails/${VIDEO_ID}.jpg`,
        JPEG_BYTES,
        'image/jpeg',
      );
      expect(mocks.videoRepository.save).toHaveBeenCalledTimes(1);
      expect(savedVideo).toBeDefined();
      expect(savedVideo?.status).toBe(VideoStatus.PRONTO);
      expect(savedVideo?.duration_seconds).toBe(12.345);
      expect(savedVideo?.width).toBe(1920);
      expect(savedVideo?.height).toBe(1080);
      expect(savedVideo?.video_codec).toBe('h264');
      expect(savedVideo?.fps).toBe(29.97);
      expect(savedVideo?.thumbnail_key).toBe(`thumbnails/${VIDEO_ID}.jpg`);
      expect(fs.existsSync(tmpDirFor(VIDEO_ID))).toBe(false);
    });

    it('should throw UnrecoverableError and clean up temp files on invalid media', async () => {
      const video = makeVideo();
      mocks.videoRepository.findOneBy.mockResolvedValue(video);
      mocks.storage.getObjectRange.mockResolvedValue({
        stream: Readable.from([Buffer.from('not-a-video')]),
        contentLength: 11,
        contentType: 'video/mp4',
        totalSize: 11,
      });
      mockedSpawn.mockImplementation(() =>
        makeFakeChild({ exitCode: 1, stderrText: 'Invalid data found' }),
      );

      await expect(service.process(VIDEO_ID)).rejects.toThrow(
        UnrecoverableError,
      );
      expect(mocks.videoRepository.save).not.toHaveBeenCalled();
      expect(fs.existsSync(tmpDirFor(VIDEO_ID))).toBe(false);
    });

    it('should throw UnrecoverableError when the video row does not exist', async () => {
      mocks.videoRepository.findOneBy.mockResolvedValue(null);

      await expect(service.process(VIDEO_ID)).rejects.toThrow(
        UnrecoverableError,
      );
      expect(mocks.storage.getObjectRange).not.toHaveBeenCalled();
    });
  });
});
