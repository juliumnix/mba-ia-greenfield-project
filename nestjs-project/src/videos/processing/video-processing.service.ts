import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { UnrecoverableError } from 'bullmq';
import { spawn } from 'child_process';
import { promises as fsPromises } from 'fs';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import { Repository } from 'typeorm';
import videosConfig from '../../config/videos.config';
import { StorageService } from '../../storage/storage.service';
import { Video, VideoStatus } from '../entities/video.entity';

export interface VideoMetadata {
  durationSeconds: number;
  width: number;
  height: number;
  codec: string;
  fps: number;
}

interface FfprobeJson {
  format?: {
    duration?: string;
  };
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    avg_frame_rate?: string;
  }>;
}

function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [numerator, denominator] = value.split('/').map(Number);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator)) {
    return null;
  }
  if (denominator === 0) return null;
  // numeric(6,2) in the database rounds to 2 decimals anyway; round here so
  // the value the service returns is the value that gets persisted.
  return Math.round((numerator / denominator) * 100) / 100;
}

@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async probe(filePath: string): Promise<VideoMetadata> {
    let stdout: string;
    try {
      const result = await this.runCommand('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        filePath,
      ]);
      stdout = result.stdout.toString('utf8');
    } catch (err) {
      throw new UnrecoverableError(
        `ffprobe failed for ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let parsed: FfprobeJson;
    try {
      parsed = JSON.parse(stdout) as FfprobeJson;
    } catch {
      throw new UnrecoverableError(
        `ffprobe returned invalid JSON for ${filePath}`,
      );
    }

    const videoStream = parsed.streams?.find(
      (stream) => stream.codec_type === 'video',
    );
    if (!videoStream) {
      throw new UnrecoverableError(`No video stream found in ${filePath}`);
    }

    const durationSeconds = Number.parseFloat(parsed.format?.duration ?? '');
    if (!Number.isFinite(durationSeconds)) {
      throw new UnrecoverableError(
        `ffprobe returned no duration for ${filePath}`,
      );
    }
    if (
      typeof videoStream.width !== 'number' ||
      typeof videoStream.height !== 'number' ||
      typeof videoStream.codec_name !== 'string'
    ) {
      throw new UnrecoverableError(
        `ffprobe returned incomplete video stream metadata for ${filePath}`,
      );
    }
    const fps = parseFrameRate(videoStream.avg_frame_rate);
    if (fps === null) {
      throw new UnrecoverableError(
        `ffprobe returned an invalid frame rate for ${filePath}`,
      );
    }

    return {
      durationSeconds,
      width: videoStream.width,
      height: videoStream.height,
      codec: videoStream.codec_name,
      fps,
    };
  }

  async generateThumbnail(
    filePath: string,
    seekSeconds: number,
  ): Promise<Buffer> {
    const buildArgs = (seek: number): string[] => [
      '-hide_banner',
      '-loglevel',
      'error',
      '-ss',
      String(seek),
      '-i',
      filePath,
      '-frames:v',
      '1',
      '-vf',
      `scale=${this.config.thumbnailWidth}:-2`,
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ];

    try {
      const first = await this.runCommand('ffmpeg', buildArgs(seekSeconds));
      if (first.stdout.length > 0) {
        return first.stdout;
      }
      // ffmpeg can exit 0 without emitting a frame (e.g. seek past the end
      // of a video shorter than the seek position) — treat empty output as
      // a failure and fall back to seek 0, like a failed run.
      this.logger.warn(
        `ffmpeg produced no thumbnail frame for ${filePath} at seek ${seekSeconds}s, retrying at seek 0`,
      );
    } catch (err) {
      this.logger.warn(
        `ffmpeg thumbnail failed for ${filePath} at seek ${seekSeconds}s, retrying at seek 0: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const fallback = await this.runCommand('ffmpeg', buildArgs(0));
    if (fallback.stdout.length === 0) {
      throw new Error(
        `ffmpeg produced no thumbnail frame for ${filePath} at seek 0`,
      );
    }
    return fallback.stdout;
  }

  async process(videoId: string): Promise<void> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video || !video.object_key) {
      // A job for a video row that does not exist (or has no object) can
      // never succeed — fail permanently instead of retrying.
      throw new UnrecoverableError(
        `Video ${videoId} not found or has no object key`,
      );
    }

    const tmpDir = path.join(os.tmpdir(), `streamtube-${videoId}`);
    const tmpFile = path.join(tmpDir, 'video');
    try {
      await fsPromises.mkdir(tmpDir, { recursive: true });

      const { stream } = await this.storage.getObjectRange(video.object_key);
      await pipeline(stream, fs.createWriteStream(tmpFile));

      const metadata = await this.probe(tmpFile);
      const thumbnail = await this.generateThumbnail(
        tmpFile,
        this.config.thumbnailSeekSeconds,
      );
      const thumbnailKey = StorageService.buildThumbnailObjectKey(video.id);
      await this.storage.putObject(thumbnailKey, thumbnail, 'image/jpeg');

      video.status = VideoStatus.PRONTO;
      video.duration_seconds = metadata.durationSeconds;
      video.width = metadata.width;
      video.height = metadata.height;
      video.video_codec = metadata.codec;
      video.fps = metadata.fps;
      video.thumbnail_key = thumbnailKey;
      await this.videoRepository.save(video);
      this.logger.log(`Video ${videoId} processed: pronto`);
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }
  }

  private runCommand(
    command: string,
    args: string[],
  ): Promise<{ stdout: Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args);
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdoutChunks.push(Buffer.from(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(Buffer.from(chunk));
      });
      child.on('error', (err) => {
        reject(err);
      });
      child.on('close', (code) => {
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        if (code === 0) {
          resolve({ stdout: Buffer.concat(stdoutChunks), stderr });
        } else {
          reject(
            new Error(`${command} exited with code ${code}: ${stderr.trim()}`),
          );
        }
      });
    });
  }
}
