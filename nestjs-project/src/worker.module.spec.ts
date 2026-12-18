// Runs inside the nestjs-api container like every other suite: DB_HOST, REDIS_HOST,
// S3_ENDPOINT and MAIL_HOST come from .env (Compose service names). The values
// below must be set before the imports are evaluated, because AppModule
// validates the environment with Joi at module creation.
process.env.DB_PORT = '5432';
process.env.DB_USERNAME = 'streamtube';
process.env.DB_PASSWORD = 'streamtube';
process.env.DB_NAME = 'streamtube';
process.env.JWT_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.S3_ACCESS_KEY = 'streamtube';
process.env.S3_SECRET_KEY = 'streamtube';

import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { VideoProcessor } from './videos/processing/video-processor';
import { VideoProcessingService } from './videos/processing/video-processing.service';
import { VideosService } from './videos/videos.service';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  let module: TestingModule;
  let queue: Queue;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    await module.init();

    queue = module.get(getQueueToken('video-processing'));
  }, 60000);

  afterAll(async () => {
    await queue.close();
    await module.close();
  });

  it('should compile with AppModule + VideoProcessingModule wiring (processor registered exactly once)', async () => {
    const processor = module.get(VideoProcessor);
    expect(processor).toBeDefined();
    expect(processor.worker).toBeDefined();
    expect(processor.worker.isRunning()).toBe(true);
    expect(module.get(VideoProcessingService)).toBeDefined();
    // The producer wiring from AppModule lives in the same context.
    expect(module.get(VideosService)).toBeDefined();

    // Exactly one worker consumes the queue: the processor is registered
    // once, by VideoProcessingModule — never by the API's VideosModule.
    const deadline = Date.now() + 5000;
    let workersCount = await queue.getWorkersCount();
    while (workersCount !== 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      workersCount = await queue.getWorkersCount();
    }
    expect(workersCount).toBe(1);
  }, 30000);
});
