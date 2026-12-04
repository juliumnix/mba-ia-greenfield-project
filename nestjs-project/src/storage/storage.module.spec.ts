import { S3Client } from '@aws-sdk/client-s3';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

describe('StorageModule', () => {
  it('should compile with S3Client provider and StorageService wiring', async () => {
    process.env.S3_ENDPOINT = 'http://minio:9000';
    process.env.S3_REGION = 'us-east-1';
    process.env.S3_ACCESS_KEY = 'streamtube';
    process.env.S3_SECRET_KEY = 'streamtube';
    process.env.S3_BUCKET = 'streamtube';

    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();

    expect(module.get(StorageService)).toBeDefined();
    expect(module.get(S3Client)).toBeInstanceOf(S3Client);
    await module.close();
  }, 15000);
});
