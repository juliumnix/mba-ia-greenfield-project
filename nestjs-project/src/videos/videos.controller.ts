import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { Public } from '../auth/decorators/public.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { RangeNotSatisfiableException } from '../common/exceptions/domain.exception';
import appConfig from '../config/app.config';
import {
  MULTIPART_MAX_PARTS,
  MULTIPART_MIN_PART_SIZE_BYTES,
} from '../storage/storage.constants';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { ListVideosDto } from './dto/list-videos.dto';
import { SignPartDto } from './dto/sign-part.dto';
import { serializeVideo, type VideoResponse } from './videos.serializer';
import { VideosService, type StreamVideoResult } from './videos.service';

const errorSchema = { $ref: getSchemaPath(ApiErrorEnvelope) };

@ApiTags('videos')
@Controller('videos')
export class VideosController {
  private readonly appUrl: string;

  constructor(
    private readonly videosService: VideosService,
    @Inject(appConfig.KEY) app: ConfigType<typeof appConfig>,
  ) {
    this.appUrl = app.url;
  }

  @Post('upload/initiate')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Start a video upload',
    description:
      'Creates the video as a draft (rascunho) and opens a multipart upload in the object storage. The file itself never goes through the API.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created and multipart upload opened',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        short_id: { type: 'string' },
        title: { type: 'string' },
        status: { type: 'string', example: 'rascunho' },
        object_key: { type: 'string', nullable: true },
        part_size_min: { type: 'number' },
        max_parts: { type: 'number' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Authenticated user has no channel',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 413,
    description: 'File exceeds the maximum size (10 GiB)',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 415,
    description: 'Unsupported content type',
    schema: errorSchema,
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<{
    id: string;
    short_id: string;
    title: string;
    status: string;
    object_key: string | null;
    part_size_min: number;
    max_parts: number;
  }> {
    const video = await this.videosService.initiateUpload(user.sub, dto);
    return {
      id: video.id,
      short_id: video.short_id,
      title: video.title,
      status: video.status,
      object_key: video.object_key,
      part_size_min: MULTIPART_MIN_PART_SIZE_BYTES,
      max_parts: MULTIPART_MAX_PARTS,
    };
  }

  @Post(':id/upload/sign-part')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Sign an upload part',
    description:
      'Returns a pre-signed URL to PUT one part of the multipart upload directly to the object storage.',
  })
  @ApiResponse({
    status: 200,
    description: 'Pre-signed URL for the part',
    schema: {
      properties: {
        url: { type: 'string' },
        part_number: { type: 'number' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: errorSchema,
  })
  async signUploadPart(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SignPartDto,
  ): Promise<{ url: string; part_number: number }> {
    return this.videosService.signUploadPart(user.sub, id, dto.part_number);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Complete the upload',
    description:
      'Verifies the uploaded parts, completes the multipart upload, moves the video to processando and enqueues its processing job.',
  })
  @ApiResponse({
    status: 202,
    description: 'Upload completed; processing enqueued',
    schema: {
      properties: {
        id: { type: 'string', format: 'uuid' },
        short_id: { type: 'string' },
        status: { type: 'string', example: 'processando' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'Validation failed or uploaded parts do not match the file size',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: errorSchema,
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CompleteUploadDto,
  ): Promise<{ id: string; short_id: string; status: string }> {
    const video = await this.videosService.completeUpload(
      user.sub,
      id,
      dto.parts.map((part) => ({
        partNumber: part.part_number,
        etag: part.etag,
      })),
    );
    return { id: video.id, short_id: video.short_id, status: video.status };
  }

  @Post(':id/upload/abort')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Abort the upload',
    description: 'Aborts the multipart upload and deletes the draft video.',
  })
  @ApiResponse({ status: 204, description: 'Upload aborted and draft deleted' })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not in draft state',
    schema: errorSchema,
  })
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Get()
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'List own videos',
    description:
      'Returns a page of the videos owned by the authenticated user, newest first.',
  })
  @ApiResponse({
    status: 200,
    description: 'Page of videos',
    schema: {
      properties: {
        data: { type: 'array', items: { type: 'object' } },
        total: { type: 'number' },
        page: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description: 'Validation failed',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  async listOwnVideos(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListVideosDto,
  ): Promise<{
    data: VideoResponse[];
    total: number;
    page: number;
    limit: number;
  }> {
    const result = await this.videosService.listOwnVideos(
      user.sub,
      query.page,
      query.limit,
    );
    return {
      data: result.data.map((video) => serializeVideo(video, this.appUrl)),
      total: result.total,
      page: result.page,
      limit: result.limit,
    };
  }

  @Get(':id')
  @ApiBearerAuth('access-token')
  @ApiOperation({
    summary: 'Get an own video',
    description:
      'Returns one video owned by the authenticated user, with its processing status and metadata.',
  })
  @ApiResponse({
    status: 200,
    description: 'The video',
    schema: { type: 'object' },
  })
  @ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  async findOwnedVideo(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<VideoResponse> {
    const video = await this.videosService.findOwnedVideo(user.sub, id);
    return serializeVideo(video, this.appUrl);
  }

  @Public()
  @Get(':shortId/stream')
  @ApiOperation({
    summary: 'Stream a video',
    description:
      'Public. Streams a ready video; supports HTTP Range (206 Partial Content) so playback does not need the full download.',
  })
  @ApiParam({
    name: 'shortId',
    description: 'Unique public identifier of the video',
  })
  @ApiResponse({ status: 200, description: 'Full video stream' })
  @ApiResponse({
    status: 206,
    description: 'Partial content for the requested range',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 416,
    description: 'Range not satisfiable',
    schema: errorSchema,
  })
  async streamVideo(
    @Param('shortId') shortId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.tryStreamVideo(shortId, rangeHeader, res);
    if (!result) {
      return;
    }
    this.pipeVideo(res, result);
  }

  @Public()
  @Get(':shortId/download')
  @ApiOperation({
    summary: 'Download a video',
    description: 'Public. Same payload as the stream, served as an attachment.',
  })
  @ApiParam({
    name: 'shortId',
    description: 'Unique public identifier of the video',
  })
  @ApiResponse({ status: 200, description: 'Video file as attachment' })
  @ApiResponse({
    status: 206,
    description: 'Partial content for the requested range',
  })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 416,
    description: 'Range not satisfiable',
    schema: errorSchema,
  })
  async downloadVideo(
    @Param('shortId') shortId: string,
    @Headers('range') rangeHeader: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.tryStreamVideo(shortId, rangeHeader, res);
    if (!result) {
      return;
    }
    const filename = result.filename.replace(/["\r\n]/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    this.pipeVideo(res, result);
  }

  @Public()
  @Get(':shortId/thumbnail')
  @ApiOperation({
    summary: 'Get the thumbnail',
    description: 'Public. Returns the JPEG thumbnail of a ready video.',
  })
  @ApiParam({
    name: 'shortId',
    description: 'Unique public identifier of the video',
  })
  @ApiResponse({ status: 200, description: 'JPEG thumbnail' })
  @ApiResponse({
    status: 404,
    description: 'Video not found',
    schema: errorSchema,
  })
  @ApiResponse({
    status: 409,
    description: 'Video is not ready yet',
    schema: errorSchema,
  })
  async getThumbnail(
    @Param('shortId') shortId: string,
    @Res() res: Response,
  ): Promise<void> {
    const result = await this.videosService.getThumbnail(shortId);
    res.status(HttpStatus.OK);
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.contentLength));
    result.stream.on('error', () => {
      if (!res.writableEnded) {
        res.end();
      }
    });
    result.stream.pipe(res);
  }

  /**
   * Runs `streamVideo` and writes the 416 response (with the
   * `Content-Range: bytes *\/<total>` header required by the API contract)
   * when the range is unsatisfiable. Returns `null` when the response was
   * already written; other domain errors propagate to the exception filter.
   */
  private async tryStreamVideo(
    shortId: string,
    rangeHeader: string | undefined,
    res: Response,
  ): Promise<StreamVideoResult | null> {
    try {
      return await this.videosService.streamVideo(shortId, rangeHeader);
    } catch (err) {
      if (
        err instanceof RangeNotSatisfiableException &&
        err.totalSize !== undefined
      ) {
        res
          .status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
          .setHeader('Content-Range', `bytes */${err.totalSize}`)
          .json({
            statusCode: HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
            error: err.errorCode,
            message: err.message,
          });
        return null;
      }
      throw err;
    }
  }

  private pipeVideo(res: Response, result: StreamVideoResult): void {
    res.status(result.status);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.contentLength));
    if (result.contentRange) {
      res.setHeader('Content-Range', result.contentRange);
    }
    result.stream.on('error', () => {
      if (!res.writableEnded) {
        res.end();
      }
    });
    result.stream.pipe(res);
  }
}
