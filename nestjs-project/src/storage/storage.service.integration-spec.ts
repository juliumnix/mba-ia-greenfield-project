import {
  DeleteObjectCommand,
  GetBucketLifecycleConfigurationCommand,
  HeadBucketCommand,
  S3Client,
  type GetBucketLifecycleConfigurationCommandOutput,
} from '@aws-sdk/client-s3';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { randomUUID } from 'crypto';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';
import {
  INCOMPLETE_MULTIPART_ABORT_DAYS,
  INCOMPLETE_MULTIPART_LIFECYCLE_RULE_ID,
  VIDEO_OBJECT_PREFIX,
} from './storage.constants';

describe('StorageService (integration)', () => {
  let module: TestingModule;
  let service: StorageService;
  let s3: S3Client;
  let bucket: string;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();

    await module.init();

    service = module.get(StorageService);
    s3 = module.get(S3Client);
    bucket = process.env.S3_BUCKET || 'streamtube';
  }, 30000);

  afterAll(async () => {
    await Promise.all(
      createdKeys.map((key) =>
        s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key })),
      ),
    );
    await module.close();
  });

  // Best-effort lifecycle rule (fix cc74826): the pinned Silo build
  // (pgsty/silo:RELEASE.2026-11-12T00-00-00Z) rejects any rule containing
  // AbortIncompleteMultipartUpload, so StorageService logs a warning and
  // boots without the rule instead of failing startup. The rule is applied
  // when the server supports it; when it does not, no lifecycle
  // configuration exists at all — and the 7-day abort is NOT guaranteed.
  // Abandoned multipart uploads then rely on the explicit abort endpoint
  // (POST /videos/:id/upload/abort).
  it('should auto-create the bucket and apply the 7-day abort lifecycle rule when supported (best-effort)', async () => {
    await expect(
      s3.send(new HeadBucketCommand({ Bucket: bucket })),
    ).resolves.toBeDefined();

    let lifecycle: GetBucketLifecycleConfigurationCommandOutput;
    try {
      lifecycle = await s3.send(
        new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }),
      );
    } catch (error) {
      // Server rejected the rule: no lifecycle configuration exists.
      expect((error as { name?: string }).name).toBe(
        'NoSuchLifecycleConfiguration',
      );
      return;
    }

    const rule = lifecycle.Rules?.find(
      (r) => r.ID === INCOMPLETE_MULTIPART_LIFECYCLE_RULE_ID,
    );
    expect(rule).toBeDefined();
    expect(rule?.Status).toBe('Enabled');
    expect(rule?.Filter?.Prefix).toBe(VIDEO_OBJECT_PREFIX);
    expect(rule?.AbortIncompleteMultipartUpload?.DaysAfterInitiation).toBe(
      INCOMPLETE_MULTIPART_ABORT_DAYS,
    );
  });

  it('should complete a multipart round-trip and return the exact ranged bytes', async () => {
    const key = `${VIDEO_OBJECT_PREFIX}${randomUUID()}/sample.bin`;
    createdKeys.push(key);
    const content = Buffer.from(
      Array.from({ length: 1024 }, (_, i) => i % 256),
    );

    const { uploadId } = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    expect(uploadId).toBeTruthy();

    const url = await service.presignUploadPart(key, uploadId, 1);
    expect(url).toContain('X-Amz-Signature');

    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);
    const etag = putResponse.headers.get('etag');
    expect(etag).toBeTruthy();

    const parts = await service.listParts(key, uploadId);
    expect(parts).toHaveLength(1);
    expect(parts[0].partNumber).toBe(1);
    expect(parts[0].size).toBe(content.length);

    await service.completeMultipartUpload(key, uploadId, [
      { partNumber: 1, etag: etag as string },
    ]);

    const { stream, contentLength, totalSize } = await service.getObjectRange(
      key,
      100,
      199,
    );
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    const ranged = Buffer.concat(chunks);
    expect(contentLength).toBe(100);
    expect(totalSize).toBe(content.length);
    expect(ranged).toEqual(content.subarray(100, 200));
  });

  it('should remove the upload after abort', async () => {
    const key = `${VIDEO_OBJECT_PREFIX}${randomUUID()}/aborted.bin`;
    const content = Buffer.from('part-bytes');

    const { uploadId } = await service.createMultipartUpload(
      key,
      'application/octet-stream',
    );
    const url = await service.presignUploadPart(key, uploadId, 1);
    const putResponse = await fetch(url, { method: 'PUT', body: content });
    expect(putResponse.ok).toBe(true);

    const partsBefore = await service.listParts(key, uploadId);
    expect(partsBefore).toHaveLength(1);

    await service.abortMultipartUpload(key, uploadId);

    const partsAfter = await service.listParts(key, uploadId);
    expect(partsAfter).toHaveLength(0);
  });

  it('should round-trip a thumbnail via putObject/getObjectRange', async () => {
    const key = StorageService.buildThumbnailObjectKey(randomUUID());
    createdKeys.push(key);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]);

    await service.putObject(key, jpeg, 'image/jpeg');

    const { stream, contentLength, contentType, totalSize } =
      await service.getObjectRange(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks)).toEqual(jpeg);
    expect(contentLength).toBe(jpeg.length);
    expect(totalSize).toBe(jpeg.length);
    expect(contentType).toBe('image/jpeg');
  });
});
