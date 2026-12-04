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
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/auth.types';
import { Public } from '../auth/decorators/public.decorator';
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
  async signUploadPart(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SignPartDto,
  ): Promise<{ url: string; part_number: number }> {
    return this.videosService.signUploadPart(user.sub, id, dto.part_number);
  }

  @Post(':id/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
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
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<void> {
    return this.videosService.abortUpload(user.sub, id);
  }

  @Get()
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
  async findOwnedVideo(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ): Promise<VideoResponse> {
    const video = await this.videosService.findOwnedVideo(user.sub, id);
    return serializeVideo(video, this.appUrl);
  }

  @Public()
  @Get(':shortId/stream')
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
