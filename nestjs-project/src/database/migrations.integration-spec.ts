import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { Video } from '../videos/entities/video.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1796345394875 } from './migrations/1796345394875-CreateVideos';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  // Drop order follows the FK chain (videos and tokens before their parents).
  'videos',
  'refresh_tokens',
  'verification_tokens',
  'channels',
  'users',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, RefreshToken, VerificationToken, Video],
      {
        synchronize: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1796345394875,
        ],
      },
    );

    await dataSource.initialize();

    // Sequential drops: dropping the tables in parallel deadlocks
    // (DROP "videos" CASCADE locks "channels" via the FK while DROP
    // "channels" CASCADE locks "videos"), so each statement awaits the
    // previous one. Order follows the FK chain: videos before channels.
    for (const table of MANAGED_TABLES) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }
    await dataSource.query(`DROP TABLE IF EXISTS "migrations" CASCADE`);
    // DROP TABLE does not remove the enum type, and earlier suites
    // (synchronize: true) create it too — without this, the CreateVideos
    // migration would fail on CREATE TYPE with "already exists".
    await dataSource.query(
      `DROP TYPE IF EXISTS "public"."videos_status_enum" CASCADE`,
    );
    // Same for the enum created by the CreateAuthTokens migration
    // (main's updated version creates it; earlier suites create it via
    // synchronize as well).
    await dataSource.query(
      `DROP TYPE IF EXISTS "public"."verification_tokens_type_enum" CASCADE`,
    );
  });

  afterAll(async () => {
    // The second test undoes the last migration, leaving the videos table
    // missing. Re-apply so the shared DB is fully migrated when subsequent
    // suites run.
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  it('should apply all migrations and create all five tables', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(3);

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    const tableNames = result.map((r) => r.table_name);
    expect(tableNames).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'videos',
    ]);
  });

  it('should revert the last migration and remove the videos table', async () => {
    await dataSource.undoLastMigration();

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['videos']],
    );
    expect(result).toHaveLength(0);

    const remaining = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['users', 'channels', 'refresh_tokens', 'verification_tokens']],
    );
    expect(remaining).toHaveLength(4);
  });
});
