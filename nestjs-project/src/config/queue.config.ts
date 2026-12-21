import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  redisHost: process.env.REDIS_HOST || 'redis',
  redisPort: parseInt(process.env.REDIS_PORT || '6379', 10),
  // Prefixo das chaves do BullMQ no Redis. API e worker usam o padrão do
  // BullMQ ('bull'); os testes de integração/E2E usam outro prefixo para não
  // disputar a fila com o worker do Compose.
  queuePrefix: process.env.QUEUE_PREFIX || 'bull',
  videoProcessingConcurrency: parseInt(
    process.env.VIDEO_PROCESSING_CONCURRENCY || '1',
    10,
  ),
  videoProcessingAttempts: parseInt(
    process.env.VIDEO_PROCESSING_ATTEMPTS || '3',
    10,
  ),
  videoProcessingBackoffMs: parseInt(
    process.env.VIDEO_PROCESSING_BACKOFF_MS || '5000',
    10,
  ),
}));
