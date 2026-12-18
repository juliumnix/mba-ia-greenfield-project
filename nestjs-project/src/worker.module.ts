import { Module } from '@nestjs/common';
import { AppModule } from './app.module';
import { VideoProcessingModule } from './videos/processing/video-processing.module';

@Module({
  imports: [AppModule, VideoProcessingModule],
})
export class WorkerModule {}
