import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListPartsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'stream';
import storageConfig from '../config/storage.config';
import {
  INCOMPLETE_MULTIPART_ABORT_DAYS,
  INCOMPLETE_MULTIPART_LIFECYCLE_RULE_ID,
  THUMBNAIL_OBJECT_PREFIX,
  VIDEO_OBJECT_PREFIX,
} from './storage.constants';

export interface UploadPart {
  partNumber: number;
  etag: string;
}

export interface ListedPart extends UploadPart {
  size: number;
}

export interface ObjectRange {
  stream: Readable;
  contentLength: number;
  contentType: string;
  totalSize: number;
}

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly bucket: string;

  constructor(
    private readonly s3: S3Client,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    this.bucket = config.bucket;
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucketExists();
  }

  async ensureBucketExists(): Promise<void> {
    try {
      await this.s3.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if (!isBucketNotFoundError(error)) {
        throw error;
      }
      await this.s3.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }

    await this.applyAbortIncompleteMultipartLifecycle();
  }

  /**
   * Best-effort lifecycle rule: abort incomplete multipart uploads under
   * `videos/` after 7 days. The pinned Silo build
   * (pgsty/silo:RELEASE.2026-11-12T00-00-00Z) rejects any rule containing
   * `AbortIncompleteMultipartUpload` (InvalidArgument — verified 2026-12-04:
   * Filter.Prefix, legacy Prefix, empty Filter and no-filter variants all
   * fail; combined with Expiration the element is silently dropped), so the
   * rule cannot be applied there. A cleanup rule must never prevent the
   * application from booting, so an InvalidArgument here only logs a
   * warning and the bucket is used without the rule; abandoned multiparts
   * then have to be aborted explicitly (POST /videos/:id/upload/abort).
   * Any other error still propagates.
   */
  private async applyAbortIncompleteMultipartLifecycle(): Promise<void> {
    try {
      await this.s3.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: this.bucket,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: INCOMPLETE_MULTIPART_LIFECYCLE_RULE_ID,
                Filter: { Prefix: VIDEO_OBJECT_PREFIX },
                Status: 'Enabled',
                AbortIncompleteMultipartUpload: {
                  DaysAfterInitiation: INCOMPLETE_MULTIPART_ABORT_DAYS,
                },
              },
            ],
          },
        }),
      );
    } catch (error) {
      if (!isInvalidArgumentError(error)) {
        throw error;
      }
      this.logger.warn(
        `Bucket ${this.bucket}: the storage server rejected the abort-incomplete-multipart lifecycle rule (InvalidArgument) — continuing without it. Abandoned multipart uploads will not be auto-aborted after ${INCOMPLETE_MULTIPART_ABORT_DAYS} days.`,
      );
    }
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<{ uploadId: string }> {
    const output = await this.s3.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!output.UploadId) {
      throw new Error(
        `S3 did not return an UploadId for key ${key} in bucket ${this.bucket}`,
      );
    }
    return { uploadId: output.UploadId };
  }

  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
  ): Promise<string> {
    return getSignedUrl(
      this.s3,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: this.config.presignedUrlExpiresInSeconds },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: UploadPart[],
  ): Promise<void> {
    const sortedParts = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    await this.s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sortedParts.map((part) => ({
            PartNumber: part.partNumber,
            ETag: part.etag,
          })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.s3.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  async listParts(key: string, uploadId: string): Promise<ListedPart[]> {
    const parts: ListedPart[] = [];
    let partNumberMarker: string | undefined;

    try {
      do {
        const output = await this.s3.send(
          new ListPartsCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumberMarker: partNumberMarker,
          }),
        );
        for (const part of output.Parts ?? []) {
          if (part.PartNumber === undefined) {
            continue;
          }
          parts.push({
            partNumber: part.PartNumber,
            size: part.Size ?? 0,
            etag: part.ETag ?? '',
          });
        }
        partNumberMarker = output.IsTruncated
          ? output.NextPartNumberMarker
          : undefined;
      } while (partNumberMarker !== undefined);
    } catch (error) {
      // A missing (aborted/completed) upload has no parts.
      if (isNoSuchUploadError(error)) {
        return [];
      }
      throw error;
    }

    return parts;
  }

  async getObjectRange(
    key: string,
    start?: number,
    end?: number,
  ): Promise<ObjectRange> {
    const range =
      start !== undefined
        ? `bytes=${start}-${end !== undefined ? end : ''}`
        : undefined;
    const output = await this.s3.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ...(range ? { Range: range } : {}),
      }),
    );
    const contentLength = output.ContentLength ?? 0;
    return {
      stream: output.Body as Readable,
      contentLength,
      contentType: output.ContentType ?? 'application/octet-stream',
      totalSize: parseTotalSize(output.ContentRange, contentLength),
    };
  }

  async putObject(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType: string,
  ): Promise<void> {
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  static sanitizeFilename(filename: string): string {
    return filename.replace(/[^A-Za-z0-9._-]/g, '_');
  }

  static buildVideoObjectKey(videoId: string, filename: string): string {
    return `${VIDEO_OBJECT_PREFIX}${videoId}/${StorageService.sanitizeFilename(filename)}`;
  }

  static buildThumbnailObjectKey(videoId: string): string {
    return `${THUMBNAIL_OBJECT_PREFIX}${videoId}.jpg`;
  }
}

function isBucketNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  const statusCode = (error as { $metadata?: { httpStatusCode?: unknown } })
    .$metadata?.httpStatusCode;
  return name === 'NotFound' || statusCode === 404;
}

function isNoSuchUploadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === 'NoSuchUpload';
}

function isInvalidArgumentError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === 'InvalidArgument';
}

function parseTotalSize(
  contentRange: string | undefined,
  contentLength: number,
): number {
  if (!contentRange) {
    return contentLength;
  }
  const match = /\/(\d+)$/.exec(contentRange);
  if (!match) {
    return contentLength;
  }
  return parseInt(match[1], 10);
}
