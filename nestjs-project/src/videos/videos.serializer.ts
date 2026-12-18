import { Video, VideoStatus } from './entities/video.entity';

export interface VideoResponse {
  id: string;
  short_id: string;
  title: string;
  description: string | null;
  status: VideoStatus;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  video_codec: string | null;
  fps: number | null;
  thumbnail_url: string | null;
  stream_url: string | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Maps a Video entity to its public API shape. `thumbnail_url` and
 * `stream_url` are only exposed once the video is `pronto` — a video that
 * is still being processed (or failed) has no playable media yet.
 */
export function serializeVideo(video: Video, appUrl: string): VideoResponse {
  const isReady = video.status === VideoStatus.PRONTO;
  return {
    id: video.id,
    short_id: video.short_id,
    title: video.title,
    description: video.description,
    status: video.status,
    duration_seconds: video.duration_seconds,
    width: video.width,
    height: video.height,
    video_codec: video.video_codec,
    fps: video.fps,
    thumbnail_url: isReady
      ? `${appUrl}/videos/${video.short_id}/thumbnail`
      : null,
    stream_url: isReady ? `${appUrl}/videos/${video.short_id}/stream` : null,
    created_at: video.created_at,
    updated_at: video.updated_at,
  };
}
