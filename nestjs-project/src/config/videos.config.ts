import { registerAs } from '@nestjs/config';

export default registerAs('videos', () => ({
  maxFileSizeBytes: parseInt(
    process.env.VIDEO_MAX_FILE_SIZE_BYTES || '10737418240',
    10,
  ),
  allowedContentTypes: (
    process.env.VIDEO_ALLOWED_CONTENT_TYPES ||
    'video/mp4,video/webm,video/quicktime,video/x-matroska,video/x-msvideo'
  )
    .split(',')
    .map((contentType) => contentType.trim())
    .filter((contentType) => contentType.length > 0),
  thumbnailWidth: parseInt(process.env.VIDEO_THUMBNAIL_WIDTH || '1280', 10),
  thumbnailSeekSeconds: parseInt(
    process.env.VIDEO_THUMBNAIL_SEEK_SECONDS || '1',
    10,
  ),
}));
