import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { QueryFailedError, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidUploadPartsException,
  InvalidVideoStateException,
  ProcessingEnqueueFailedException,
  RangeNotSatisfiableException,
  UnsupportedVideoTypeException,
  UploadTooLargeException,
  VideoNotFoundException,
  VideoNotReadyException,
} from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import videosConfig from '../config/videos.config';
import { MULTIPART_MAX_PARTS } from '../storage/storage.constants';
import { StorageService, type UploadPart } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { parseRangeHeader } from './range.util';
import { generateShortId } from './short-id.util';
import {
  VIDEO_PROCESS_JOB_NAME,
  VIDEO_PROCESSING_QUEUE,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const SHORT_ID_COLUMN = 'short_id';
const MAX_SHORT_ID_RETRIES = 5;

export interface InitiateUploadInput {
  filename: string;
  content_type: string;
  file_size: number;
}

export interface SignUploadPartResult {
  url: string;
  part_number: number;
}

export interface ListOwnVideosResult {
  data: Video[];
  total: number;
  page: number;
  limit: number;
}

export interface StreamVideoResult {
  stream: NodeJS.ReadableStream;
  contentType: string;
  contentLength: number;
  totalSize: number;
  filename: string;
  contentRange?: string;
  status: 200 | 206;
}

export interface ThumbnailResult {
  stream: NodeJS.ReadableStream;
  contentLength: number;
  contentType: string;
}

function isShortIdCollision(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as unknown as Record<string, unknown>;
  const driverError = e.driverError as Record<string, unknown> | undefined;
  const code = e.code ?? driverError?.code;
  const detail = e.detail ?? driverError?.detail;
  return (
    code === PG_UNIQUE_VIOLATION &&
    typeof detail === 'string' &&
    detail.includes(SHORT_ID_COLUMN)
  );
}

function isNoSuchUploadError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (err as { name?: unknown }).name === 'NoSuchUpload';
}

function deriveTitle(filename: string): string {
  const dotIndex = filename.lastIndexOf('.');
  const title = dotIndex > 0 ? filename.slice(0, dotIndex) : filename;
  return title.length > 0 ? title : filename;
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(Channel)
    private readonly channelRepository: Repository<Channel>,
    private readonly storage: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
    @Inject(queueConfig.KEY)
    private readonly queueCfg: ConfigType<typeof queueConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadInput,
  ): Promise<Video> {
    const channel = await this.resolveChannel(userId);

    if (!this.config.allowedContentTypes.includes(dto.content_type)) {
      throw new UnsupportedVideoTypeException();
    }
    if (dto.file_size > this.config.maxFileSizeBytes) {
      throw new UploadTooLargeException();
    }

    const videoId = randomUUID();
    const objectKey = StorageService.buildVideoObjectKey(videoId, dto.filename);
    const { uploadId } = await this.storage.createMultipartUpload(
      objectKey,
      dto.content_type,
    );

    let shortId = generateShortId();
    for (let attempt = 0; attempt <= MAX_SHORT_ID_RETRIES; attempt++) {
      const existing = await this.videoRepository.findOneBy({
        short_id: shortId,
      });
      if (existing) {
        shortId = generateShortId();
        continue;
      }

      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            id: videoId,
            channel_id: channel.id,
            short_id: shortId,
            title: deriveTitle(dto.filename),
            filename: dto.filename,
            content_type: dto.content_type,
            file_size: dto.file_size,
            object_key: objectKey,
            upload_id: uploadId,
            status: VideoStatus.RASCUNHO,
          }),
        );
      } catch (err) {
        if (isShortIdCollision(err)) {
          // Concurrent insert between pre-check and save — retry with a new id.
          shortId = generateShortId();
          continue;
        }
        throw err;
      }
    }

    // Extremely unlikely: every retry collided. The orphaned multipart
    // upload is reclaimed by the bucket lifecycle rule (7 days).
    throw new Error(
      'Short ID conflict could not be resolved after max retries',
    );
  }

  async signUploadPart(
    userId: string,
    videoId: string,
    partNumber: number,
  ): Promise<SignUploadPartResult> {
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > MULTIPART_MAX_PARTS
    ) {
      throw new InvalidUploadPartsException();
    }
    const video = await this.loadDraftVideo(userId, videoId);
    if (!video.upload_id || !video.object_key) {
      throw new InvalidVideoStateException();
    }
    const url = await this.storage.presignUploadPart(
      video.object_key,
      video.upload_id,
      partNumber,
    );
    return { url, part_number: partNumber };
  }

  async completeUpload(
    userId: string,
    videoId: string,
    parts: UploadPart[],
  ): Promise<Video> {
    const video = await this.loadDraftVideo(userId, videoId);
    if (!video.upload_id || !video.object_key) {
      throw new InvalidVideoStateException();
    }

    const uploadedParts = await this.storage.listParts(
      video.object_key,
      video.upload_id,
    );
    const totalSize = uploadedParts.reduce((sum, part) => sum + part.size, 0);
    if (uploadedParts.length === 0 || totalSize !== video.file_size) {
      throw new InvalidUploadPartsException();
    }

    try {
      await this.storage.completeMultipartUpload(
        video.object_key,
        video.upload_id,
        parts,
      );
    } catch {
      // S3 rejected the parts (wrong ETags, missing parts, ...).
      throw new InvalidUploadPartsException();
    }

    video.status = VideoStatus.PROCESSANDO;
    video.upload_id = null;
    const processing = await this.videoRepository.save(video);

    try {
      await this.queue.add(
        VIDEO_PROCESS_JOB_NAME,
        { videoId: video.id, objectKey: video.object_key },
        {
          // NOTE: the plan names this jobId `process-video:<videoId>`, but
          // BullMQ 6 rejects custom ids containing `:` ("Custom Id cannot
          // contain :") unless they have exactly 3 colon-separated parts
          // (legacy repeatable-job format). A hyphen keeps the same
          // one-job-per-video dedupe semantics with a valid id.
          jobId: `${VIDEO_PROCESS_JOB_NAME}-${video.id}`,
          attempts: this.queueCfg.videoProcessingAttempts,
          backoff: {
            type: 'exponential',
            delay: this.queueCfg.videoProcessingBackoffMs,
          },
          removeOnComplete: 100,
          removeOnFail: 100,
        },
      );
    } catch (err) {
      // The multipart is already completed and cannot be re-completed, so
      // the video goes to erro and the client gets a 503.
      processing.status = VideoStatus.ERRO;
      processing.error_message =
        err instanceof Error
          ? err.message
          : 'Failed to enqueue video processing job';
      await this.videoRepository.save(processing);
      throw new ProcessingEnqueueFailedException();
    }

    return processing;
  }

  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.loadDraftVideo(userId, videoId);
    if (!video.upload_id || !video.object_key) {
      throw new InvalidVideoStateException();
    }
    try {
      await this.storage.abortMultipartUpload(
        video.object_key,
        video.upload_id,
      );
    } catch (err) {
      if (!isNoSuchUploadError(err)) {
        throw err;
      }
      // The multipart is already gone (aborted/expired in MinIO) — the
      // draft is still deleted below, so the abort stays effective.
    }
    await this.videoRepository.remove(video);
  }

  async findOwnedVideo(userId: string, videoId: string): Promise<Video> {
    return this.loadOwnedVideo(userId, videoId);
  }

  async listOwnVideos(
    userId: string,
    page = 1,
    limit = 20,
  ): Promise<ListOwnVideosResult> {
    const channel = await this.resolveChannel(userId);
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safePage = Math.max(page, 1);
    const [data, total] = await this.videoRepository.findAndCount({
      where: { channel_id: channel.id },
      order: { created_at: 'DESC' },
      take: safeLimit,
      skip: (safePage - 1) * safeLimit,
    });
    return { data, total, page: safePage, limit: safeLimit };
  }

  /**
   * Public streaming: looks the video up by `short_id` (no ownership
   * check — anonymous access per TD-05) and gates on `status = pronto`.
   * The video bytes are streamed straight from storage; the API never
   * buffers the whole object in memory.
   */
  async streamVideo(
    shortId: string,
    rangeHeader: string | undefined,
  ): Promise<StreamVideoResult> {
    const video = await this.findReadyVideoByShortId(shortId);
    if (!video.object_key) {
      throw new VideoNotFoundException();
    }

    const parsed = parseRangeHeader(rangeHeader, video.file_size);
    if (parsed === 'unsatisfiable') {
      throw new RangeNotSatisfiableException(video.file_size);
    }
    if (parsed === 'full') {
      const object = await this.storage.getObjectRange(video.object_key);
      return {
        stream: object.stream,
        contentType: video.content_type,
        contentLength: object.contentLength,
        totalSize: object.totalSize,
        filename: video.filename,
        status: 200,
      };
    }

    const object = await this.storage.getObjectRange(
      video.object_key,
      parsed.start,
      parsed.end,
    );
    return {
      stream: object.stream,
      contentType: video.content_type,
      contentLength: object.contentLength,
      totalSize: object.totalSize,
      filename: video.filename,
      contentRange: `bytes ${parsed.start}-${parsed.end}/${object.totalSize}`,
      status: 206,
    };
  }

  async getThumbnail(shortId: string): Promise<ThumbnailResult> {
    const video = await this.findReadyVideoByShortId(shortId);
    if (!video.thumbnail_key) {
      throw new VideoNotFoundException();
    }
    const object = await this.storage.getObjectRange(video.thumbnail_key);
    return {
      stream: object.stream,
      contentLength: object.contentLength,
      contentType: 'image/jpeg',
    };
  }

  private async findReadyVideoByShortId(shortId: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ short_id: shortId });
    if (!video) {
      throw new VideoNotFoundException();
    }
    if (video.status !== VideoStatus.PRONTO) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async resolveChannel(userId: string): Promise<Channel> {
    const channel = await this.channelRepository.findOneBy({
      user_id: userId,
    });
    if (!channel) {
      throw new VideoNotFoundException();
    }
    return channel;
  }

  private async loadOwnedVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const channel = await this.resolveChannel(userId);
    const video = await this.videoRepository.findOneBy({
      id: videoId,
      channel_id: channel.id,
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private async loadDraftVideo(
    userId: string,
    videoId: string,
  ): Promise<Video> {
    const video = await this.loadOwnedVideo(userId, videoId);
    if (video.status !== VideoStatus.RASCUNHO) {
      throw new InvalidVideoStateException();
    }
    return video;
  }
}
