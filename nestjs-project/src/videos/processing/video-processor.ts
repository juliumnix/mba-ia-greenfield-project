import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { Video, VideoStatus } from '../entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from '../videos.constants';
import { VideoProcessingService } from './video-processing.service';

export interface ProcessVideoJobData {
  videoId: string;
  objectKey: string;
}

// Decorator arguments are evaluated at class-definition time, before NestJS
// DI exists, so the concurrency cannot come from the injected queue config.
// Read the same environment variable the queue config namespace uses, with
// the same default (1).
const VIDEO_PROCESSING_CONCURRENCY = parseInt(
  process.env.VIDEO_PROCESSING_CONCURRENCY ?? '1',
  10,
);

@Processor(VIDEO_PROCESSING_QUEUE, {
  concurrency: VIDEO_PROCESSING_CONCURRENCY,
})
@Injectable()
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    private readonly processingService: VideoProcessingService,
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    this.logger.log(
      `Processing video ${job.data.videoId} (job ${job.id}, attempt ${job.attemptsMade + 1})`,
    );
    await this.processingService.process(job.data.videoId);
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) {
      return;
    }
    const attempts = job.opts.attempts ?? 1;
    const unrecoverable =
      error instanceof UnrecoverableError ||
      error?.name === 'UnrecoverableError';
    // BullMQ will retry a transient failure on its own; only mark the video
    // erro when no retry is left. An UnrecoverableError never retries, so
    // the job is already in its final failed state even though
    // attemptsMade (1) < attempts (3) — mark erro immediately in that case.
    if (job.attemptsMade < attempts && !unrecoverable) {
      return;
    }
    const video = await this.videoRepository.findOneBy({
      id: job.data.videoId,
    });
    if (!video) {
      return;
    }
    video.status = VideoStatus.ERRO;
    video.error_message =
      job.failedReason ?? error?.message ?? 'Video processing failed';
    await this.videoRepository.save(video);
    this.logger.error(
      `Video ${job.data.videoId} marked erro after ${job.attemptsMade} attempt(s): ${video.error_message}`,
    );
  }
}
