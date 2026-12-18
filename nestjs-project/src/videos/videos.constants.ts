import { VideoStatus } from './entities/video.entity';

export const VIDEO_PROCESSING_QUEUE = 'video-processing';
export const VIDEO_PROCESS_JOB_NAME = 'process-video';

export const VIDEO_STATUSES: VideoStatus[] = [
  VideoStatus.RASCUNHO,
  VideoStatus.PROCESSANDO,
  VideoStatus.PRONTO,
  VideoStatus.ERRO,
];
