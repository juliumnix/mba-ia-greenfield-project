import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';

export class InitiateUploadDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  filename: string;

  @IsString()
  @IsNotEmpty()
  content_type: string;

  // NOTE: no @Max() here on purpose. The 10 GiB cap is a domain rule
  // enforced by VideosService as 413 UPLOAD_TOO_LARGE (see the API
  // contract and the E2E test); a @Max() would turn the same request into
  // a 400 VALIDATION_ERROR before the service ever sees it.
  @IsInt()
  @Min(1)
  file_size: number;
}
