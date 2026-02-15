/**
 * PostgreSQL storage for migration history and credentials.
 * Uses local PostgreSQL with the pg driver.
 *
 * PR Review fixes applied:
 * - OAuth state stored in database with TTL cleanup
 * - getCredentials throws DecryptionError instead of masking failures
 * - JSON parse returns null and logs corruption instead of empty object
 */

import { Pool, QueryResultRow } from 'pg';
import { encrypt, decrypt, generateEncryptionKey, DecryptionError } from '../crypto';
import { logger } from '../logger';

// Constants
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface Migration {
  id: number;
  started_at: string;
  completed_at: string | null;
  status: string;
  migration_type: string;
  dry_run: boolean;
  playlists_total: number;
  playlists_synced: number;
  tracks_matched: number;
  tracks_not_matched: number;
  isrc_matches: number;
  fuzzy_matches: number;
  report_json: string | null;
}

export interface SyncTask {
  id: string;
  user_id: string;
  migration_id: number;
  status: string;
  progress_json: string | null;
  created_at: string;
  updated_at: string;
  progress?: Record<string, unknown>;
}

export interface UnmatchedTrack {
  id: number;
  spotify_id: string;
  title: string;
  artist: string;
  album: string | null;
  sync_type: string;
  suggestions_json: string | null;
  status: string;
  resolved_qobuz_id: string | null;
  created_at: string;
  updated_at: string;
  suggestions?: Array<Record<string, unknown>>;
}

export interface OAuthState {
  id: string;
  redirect_uri: string;
  created_at: Date;
  expires_at: Date;
}

export interface SyncedPlaylist {
  id: number;
  user_id: string;
  playlist_id: string;
  snapshot_id: string;
  track_count: number;
  synced_at: string;
}

export class Storage {
  private pool: Pool;
  private encryptionKey: string;

  constructor(databaseUrl?: string) {
    const url = databaseUrl || process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL environment variable is required');
    }
    this.pool = new Pool({ connectionString: url });
    // Handle pool errors to prevent unhandled 'error' events from crashing the process
    this.pool.on('error', (err) => {
      logger.error('Unexpected database pool error', { error: err.message });
    });
    this.encryptionKey = this.getEncryptionKey();
  }

  /**
   * Tagged template helper that mimics Neon's sql`` syntax.
   * Converts template literals into parameterized queries for pg.
   */
  private async sql<T extends QueryResultRow = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> {
    // Build parameterized query: replace ${value} with $1, $2, etc.
    let query = strings[0];
    for (let i = 0; i < values.length; i++) {
      query += `$${i + 1}` + strings[i + 1];
    }
    const result = await this.pool.query<T>(query, values);
    return result.rows;
  }

  /**
   * Close the database connection pool.
   * Call this when shutting down to release connections.
   */
  async close(): Promise<void> {
    await this.pool.end();
  }

  private getEncryptionKey(): string {
    const key = process.env.ENCRYPTION_KEY;
    if (!key) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('ENCRYPTION_KEY environment variable is required in production');
      }
      logger.warn('ENCRYPTION_KEY not set, generating temporary key (credentials will be lost on restart)');
      return generateEncryptionKey();
    }
    return key;
  }

  // Helper to execute query and return rows as array
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private toRows(result: any): Record<string, unknown>[] {
    if (Array.isArray(result)) {
      return result;
    }
    return [];
  }

  async initDb(): Promise<void> {
    try {
      // Credentials now keyed by (user_id, service) for multi-user support
      await this.sql`
        CREATE TABLE IF NOT EXISTS credentials (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          service TEXT NOT NULL,
          data TEXT NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, service)
        )
      `;

      // Migrations track sync history per user
      await this.sql`
        CREATE TABLE IF NOT EXISTS migrations (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          completed_at TIMESTAMPTZ,
          status TEXT NOT NULL,
          migration_type TEXT NOT NULL,
          dry_run BOOLEAN DEFAULT FALSE,
          playlists_total INTEGER DEFAULT 0,
          playlists_synced INTEGER DEFAULT 0,
          tracks_matched INTEGER DEFAULT 0,
          tracks_not_matched INTEGER DEFAULT 0,
          isrc_matches INTEGER DEFAULT 0,
          fuzzy_matches INTEGER DEFAULT 0,
          report_json TEXT
        )
      `;

      await this.sql`
        CREATE TABLE IF NOT EXISTS sync_tasks (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          migration_id INTEGER REFERENCES migrations(id),
          status TEXT NOT NULL,
          progress_json TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;

      // Synced tracks keyed by (user_id, spotify_id, sync_type) for multi-user support
      await this.sql`
        CREATE TABLE IF NOT EXISTS synced_tracks (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          spotify_id TEXT NOT NULL,
          qobuz_id TEXT,
          sync_type TEXT NOT NULL,
          synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, spotify_id, sync_type)
        )
      `;

      // Sync progress per user
      await this.sql`
        CREATE TABLE IF NOT EXISTS sync_progress (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          sync_type TEXT NOT NULL,
          last_offset INTEGER DEFAULT 0,
          total_tracks INTEGER DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, sync_type)
        )
      `;

      // Unmatched tracks per user
      await this.sql`
        CREATE TABLE IF NOT EXISTS unmatched_tracks (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          spotify_id TEXT NOT NULL,
          title TEXT NOT NULL,
          artist TEXT NOT NULL,
          album TEXT,
          sync_type TEXT NOT NULL,
          suggestions_json TEXT,
          status TEXT DEFAULT 'pending',
          resolved_qobuz_id TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, spotify_id, sync_type)
        )
      `;

      // OAuth state table for secure state management
      await this.sql`
        CREATE TABLE IF NOT EXISTS oauth_state (
          id TEXT PRIMARY KEY,
          redirect_uri TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ NOT NULL
        )
      `;

      // Active tasks table (replaces in-memory Map for multi-instance support)
      await this.sql`
        CREATE TABLE IF NOT EXISTS active_tasks (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          migration_id INTEGER REFERENCES migrations(id),
          sync_type TEXT NOT NULL,
          status TEXT NOT NULL,
          dry_run BOOLEAN DEFAULT FALSE,
          progress_json TEXT,
          error TEXT,
          report_json TEXT,
          chunk_state_json TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `;

      // Synced playlists table - tracks which playlists have been synced and their snapshot
      await this.sql`
        CREATE TABLE IF NOT EXISTS synced_playlists (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          playlist_id TEXT NOT NULL,
          snapshot_id TEXT NOT NULL,
          track_count INTEGER DEFAULT 0,
          synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE(user_id, playlist_id)
        )
      `;

      // Add chunk_state_json column if it doesn't exist (for existing deployments)
      await this.sql`
        ALTER TABLE active_tasks ADD COLUMN IF NOT EXISTS chunk_state_json TEXT
      `;

      // Ensure user_id columns exist on all tables. This handles the edge case where
      // migration v4 was previously marked as complete but failed to add user_id columns,
      // leaving the database in an inconsistent state. Since migrations only run once,
      // we defensively check and add missing columns here during every initDb() call.
      //
      // Note: Missing columns get DEFAULT 'legacy_user', which assigns all pre-existing
      // data to a shared legacy user account. This is permanent unless migrated manually.
      //
      // TODO(2026-Q3): Once all production databases have user_id columns (post-v4 migration
      // deployment), consider removing this defensive block or converting to a validation check.
      await this.sql`
        DO $$
        BEGIN
          -- Add user_id to credentials if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'credentials' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE credentials ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to credentials table';
          END IF;

          -- Add user_id to migrations if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'migrations' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE migrations ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to migrations table';
          END IF;

          -- Add user_id to sync_tasks if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'sync_tasks' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE sync_tasks ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to sync_tasks table';
          END IF;

          -- Add user_id to synced_tracks if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'synced_tracks' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE synced_tracks ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to synced_tracks table';
          END IF;

          -- Add user_id to sync_progress if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'sync_progress' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE sync_progress ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to sync_progress table';
          END IF;

          -- Add user_id to unmatched_tracks if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'unmatched_tracks' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE unmatched_tracks ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to unmatched_tracks table';
          END IF;

          -- Add user_id to active_tasks if missing
          IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_name = 'active_tasks' AND column_name = 'user_id'
          ) THEN
            ALTER TABLE active_tasks ADD COLUMN user_id TEXT NOT NULL DEFAULT 'legacy_user';
            RAISE NOTICE 'Added missing user_id column to active_tasks table';
          END IF;
        END $$;
      `;

      // Ensure UNIQUE constraints exist on all tables (handles legacy databases where
      // user_id column was added but constraints weren't updated)
      logger.info('Starting UNIQUE constraint migration');

      // --- CREDENTIALS TABLE ---

      // Drop old single-user constraint if it exists
      await this.sql`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'credentials_service_key' AND conrelid = 'credentials'::regclass
          ) THEN
            ALTER TABLE credentials DROP CONSTRAINT credentials_service_key;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'Error dropping old credentials constraint: %', SQLERRM;
          RAISE;
        END $$;
      `;

      // Deduplicate credentials (keep most recent row by ctid - works even if id column doesn't exist)
      const credentialsDedup = await this.sql`
        WITH duplicates AS (
          SELECT ctid FROM credentials
          WHERE ctid NOT IN (
            SELECT MAX(ctid) FROM credentials GROUP BY user_id, service
          )
        ),
        deleted AS (
          DELETE FROM credentials WHERE ctid IN (SELECT ctid FROM duplicates)
          RETURNING *
        )
        SELECT COUNT(*) as count FROM deleted
      `;
      const credentialsDedupCount = Number(this.toRows(credentialsDedup)[0]?.count || 0);
      if (credentialsDedupCount > 0) {
        logger.warn(`Deduplicated ${credentialsDedupCount} old credential records`);
      }

      // Create new multi-user constraint
      await this.sql`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'credentials_user_id_service_key' AND conrelid = 'credentials'::regclass
          ) THEN
            ALTER TABLE credentials ADD CONSTRAINT credentials_user_id_service_key UNIQUE (user_id, service);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'Error creating credentials constraint: %', SQLERRM;
          RAISE;
        END $$;
      `;

      // --- SYNCED_TRACKS TABLE ---

      // Deduplicate synced_tracks (keep most recent row by ctid - works even if id column doesn't exist)
      const syncedTracksDedup = await this.sql`
        WITH duplicates AS (
          SELECT ctid FROM synced_tracks
          WHERE ctid NOT IN (
            SELECT MAX(ctid) FROM synced_tracks GROUP BY user_id, spotify_id, sync_type
          )
        ),
        deleted AS (
          DELETE FROM synced_tracks WHERE ctid IN (SELECT ctid FROM duplicates)
          RETURNING *
        )
        SELECT COUNT(*) as count FROM deleted
      `;
      const syncedTracksDedupCount = Number(this.toRows(syncedTracksDedup)[0]?.count || 0);
      if (syncedTracksDedupCount > 0) {
        logger.warn(`Deduplicated ${syncedTracksDedupCount} old synced_tracks records`);
      }

      // Create synced_tracks constraint
      await this.sql`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'synced_tracks_user_id_spotify_id_sync_type_key' AND conrelid = 'synced_tracks'::regclass
          ) THEN
            ALTER TABLE synced_tracks ADD CONSTRAINT synced_tracks_user_id_spotify_id_sync_type_key UNIQUE (user_id, spotify_id, sync_type);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'Error creating synced_tracks constraint: %', SQLERRM;
          RAISE;
        END $$;
      `;

      // --- SYNC_PROGRESS TABLE ---

      // Deduplicate sync_progress (keep most recent row by ctid - works even if id column doesn't exist)
      const syncProgressDedup = await this.sql`
        WITH duplicates AS (
          SELECT ctid FROM sync_progress
          WHERE ctid NOT IN (
            SELECT MAX(ctid) FROM sync_progress GROUP BY user_id, sync_type
          )
        ),
        deleted AS (
          DELETE FROM sync_progress WHERE ctid IN (SELECT ctid FROM duplicates)
          RETURNING *
        )
        SELECT COUNT(*) as count FROM deleted
      `;
      const syncProgressDedupCount = Number(this.toRows(syncProgressDedup)[0]?.count || 0);
      if (syncProgressDedupCount > 0) {
        logger.warn(`Deduplicated ${syncProgressDedupCount} old sync_progress records`);
      }

      // Create sync_progress constraint
      await this.sql`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'sync_progress_user_id_sync_type_key' AND conrelid = 'sync_progress'::regclass
          ) THEN
            ALTER TABLE sync_progress ADD CONSTRAINT sync_progress_user_id_sync_type_key UNIQUE (user_id, sync_type);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'Error creating sync_progress constraint: %', SQLERRM;
          RAISE;
        END $$;
      `;

      // --- UNMATCHED_TRACKS TABLE ---

      // Deduplicate unmatched_tracks (keep most recent row by ctid - works even if id column doesn't exist)
      const unmatchedTracksDedup = await this.sql`
        WITH duplicates AS (
          SELECT ctid FROM unmatched_tracks
          WHERE ctid NOT IN (
            SELECT MAX(ctid) FROM unmatched_tracks GROUP BY user_id, spotify_id, sync_type
          )
        ),
        deleted AS (
          DELETE FROM unmatched_tracks WHERE ctid IN (SELECT ctid FROM duplicates)
          RETURNING *
        )
        SELECT COUNT(*) as count FROM deleted
      `;
      const unmatchedTracksDedupCount = Number(this.toRows(unmatchedTracksDedup)[0]?.count || 0);
      if (unmatchedTracksDedupCount > 0) {
        logger.warn(`Deduplicated ${unmatchedTracksDedupCount} old unmatched_tracks records`);
      }

      // Create unmatched_tracks constraint
      await this.sql`
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conname = 'unmatched_tracks_user_id_spotify_id_sync_type_key' AND conrelid = 'unmatched_tracks'::regclass
          ) THEN
            ALTER TABLE unmatched_tracks ADD CONSTRAINT unmatched_tracks_user_id_spotify_id_sync_type_key UNIQUE (user_id, spotify_id, sync_type);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          RAISE NOTICE 'Error creating unmatched_tracks constraint: %', SQLERRM;
          RAISE;
        END $$;
      `;

      // Verify all constraints were created successfully
      const requiredConstraints = [
        { table: 'credentials', constraint: 'credentials_user_id_service_key' },
        { table: 'synced_tracks', constraint: 'synced_tracks_user_id_spotify_id_sync_type_key' },
        { table: 'sync_progress', constraint: 'sync_progress_user_id_sync_type_key' },
        { table: 'unmatched_tracks', constraint: 'unmatched_tracks_user_id_spotify_id_sync_type_key' },
      ];

      for (const { table, constraint } of requiredConstraints) {
        const result = await this.sql`
          SELECT 1 FROM pg_constraint
          WHERE conname = ${constraint} AND conrelid = ${table}::regclass
        `;
        if (this.toRows(result).length === 0) {
          const errorMsg = `CRITICAL: Required constraint ${constraint} on ${table} was not created`;
          logger.error(errorMsg);
          throw new Error(`Database migration failed: constraint ${constraint} on ${table} does not exist. ON CONFLICT operations will fail.`);
        }
      }

      logger.info('UNIQUE constraint migration completed successfully');

      // Create indexes for performance. The column existence checks and constraints above
      // ensure PostgreSQL won't error when creating these indexes.
      await this.sql`CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_migrations_user ON migrations(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_sync_tasks_user ON sync_tasks(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_synced_tracks_user ON synced_tracks(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_synced_tracks_sync_type ON synced_tracks(sync_type)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_sync_progress_user ON sync_progress(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_unmatched_user ON unmatched_tracks(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_unmatched_status ON unmatched_tracks(status)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_migrations_started ON migrations(started_at DESC)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_oauth_state_expires ON oauth_state(expires_at)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_active_tasks_user ON active_tasks(user_id)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_active_tasks_status ON active_tasks(status)`;
      await this.sql`CREATE INDEX IF NOT EXISTS idx_synced_playlists_user ON synced_playlists(user_id)`;

      logger.info('Database initialized successfully', {
        tables_checked: ['credentials', 'migrations', 'sync_tasks', 'synced_tracks',
                        'sync_progress', 'unmatched_tracks', 'oauth_state', 'active_tasks', 'synced_playlists'],
        indexes_ensured: 13,
        schema_version: 'v5_with_synced_playlists'
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Database initialization failed: ${errorMessage}`, {
        error,
        stack: error instanceof Error ? error.stack : undefined
      });
      throw new Error(`Failed to initialize database schema: ${errorMessage}. Please check database connection and permissions.`);
    }
  }

  // --- OAuth State Management ---

  async saveOAuthState(state: string, redirectUri: string): Promise<void> {
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);
    await this.sql`
      INSERT INTO oauth_state (id, redirect_uri, expires_at)
      VALUES (${state}, ${redirectUri}, ${expiresAt.toISOString()})
    `;
  }

  async getOAuthState(state: string): Promise<OAuthState | null> {
    const result = await this.sql`
      SELECT id, redirect_uri, created_at, expires_at
      FROM oauth_state
      WHERE id = ${state} AND expires_at > NOW()
    `;
    const rows = this.toRows(result);

    if (rows.length === 0) return null;

    const row = rows[0];
    return {
      id: String(row.id),
      redirect_uri: String(row.redirect_uri),
      created_at: new Date(String(row.created_at)),
      expires_at: new Date(String(row.expires_at)),
    };
  }

  async deleteOAuthState(state: string): Promise<void> {
    await this.sql`DELETE FROM oauth_state WHERE id = ${state}`;
  }

  async cleanupExpiredOAuthStates(): Promise<number> {
    const result = await this.sql`
      DELETE FROM oauth_state WHERE expires_at <= NOW() RETURNING id
    `;
    return this.toRows(result).length;
  }

  // --- Credentials ---

  async saveCredentials(userId: string, service: string, credentials: Record<string, unknown>): Promise<void> {
    const encrypted = encrypt(JSON.stringify(credentials), this.encryptionKey);
    await this.sql`
      INSERT INTO credentials (user_id, service, data, updated_at)
      VALUES (${userId}, ${service}, ${encrypted}, NOW())
      ON CONFLICT (user_id, service) DO UPDATE SET data = ${encrypted}, updated_at = NOW()
    `;
  }

  /**
   * Get credentials for a service.
   * @throws DecryptionError if decryption fails (e.g., key changed)
   * @returns null if no credentials exist for the service
   */
  async getCredentials(userId: string, service: string): Promise<Record<string, unknown> | null> {
    const result = await this.sql`SELECT data FROM credentials WHERE user_id = ${userId} AND service = ${service}`;
    const rows = this.toRows(result);
    if (rows.length === 0) {
      return null;
    }

    try {
      const decrypted = decrypt(String(rows[0].data), this.encryptionKey);
      return JSON.parse(decrypted);
    } catch (error) {
      logger.error(`Failed to decrypt credentials for ${service}: ${error}`);
      throw new DecryptionError(`Failed to decrypt credentials for ${service}. The encryption key may have changed.`);
    }
  }

  async hasCredentials(userId: string, service: string): Promise<boolean> {
    const result = await this.sql`SELECT 1 FROM credentials WHERE user_id = ${userId} AND service = ${service}`;
    return this.toRows(result).length > 0;
  }

  async deleteCredentials(userId: string, service: string): Promise<void> {
    await this.sql`DELETE FROM credentials WHERE user_id = ${userId} AND service = ${service}`;
  }

  // --- Migrations ---

  async createMigration(userId: string, migrationType: string, dryRun: boolean = false): Promise<number> {
    const result = await this.sql`
      INSERT INTO migrations (user_id, status, migration_type, dry_run)
      VALUES (${userId}, 'running', ${migrationType}, ${dryRun})
      RETURNING id
    `;
    const rows = this.toRows(result);
    return Number(rows[0].id);
  }

  async updateMigration(migrationId: number, updates: Partial<Migration>): Promise<void> {
    if (updates.status !== undefined) {
      await this.sql`UPDATE migrations SET status = ${updates.status} WHERE id = ${migrationId}`;
    }
    if (updates.completed_at !== undefined) {
      if (updates.completed_at === null) {
        await this.sql`UPDATE migrations SET completed_at = NULL WHERE id = ${migrationId}`;
      } else {
        await this.sql`UPDATE migrations SET completed_at = ${updates.completed_at} WHERE id = ${migrationId}`;
      }
    }
    if (updates.playlists_total !== undefined) {
      await this.sql`UPDATE migrations SET playlists_total = ${updates.playlists_total} WHERE id = ${migrationId}`;
    }
    if (updates.playlists_synced !== undefined) {
      await this.sql`UPDATE migrations SET playlists_synced = ${updates.playlists_synced} WHERE id = ${migrationId}`;
    }
    if (updates.tracks_matched !== undefined) {
      await this.sql`UPDATE migrations SET tracks_matched = ${updates.tracks_matched} WHERE id = ${migrationId}`;
    }
    if (updates.tracks_not_matched !== undefined) {
      await this.sql`UPDATE migrations SET tracks_not_matched = ${updates.tracks_not_matched} WHERE id = ${migrationId}`;
    }
    if (updates.isrc_matches !== undefined) {
      await this.sql`UPDATE migrations SET isrc_matches = ${updates.isrc_matches} WHERE id = ${migrationId}`;
    }
    if (updates.fuzzy_matches !== undefined) {
      await this.sql`UPDATE migrations SET fuzzy_matches = ${updates.fuzzy_matches} WHERE id = ${migrationId}`;
    }
    if (updates.report_json !== undefined) {
      await this.sql`UPDATE migrations SET report_json = ${updates.report_json} WHERE id = ${migrationId}`;
    }
  }

  async getMigration(migrationId: number): Promise<Migration | null> {
    const result = await this.sql`SELECT * FROM migrations WHERE id = ${migrationId}`;
    const rows = this.toRows(result);
    return rows.length > 0 ? rows[0] as unknown as Migration : null;
  }

  async getMigrations(userId: string, limit: number = 20): Promise<Migration[]> {
    const result = await this.sql`
      SELECT * FROM migrations WHERE user_id = ${userId} ORDER BY started_at DESC LIMIT ${limit}
    `;
    return this.toRows(result) as unknown as Migration[];
  }

  // --- Tasks ---

  async createTask(userId: string, taskId: string, migrationId: number): Promise<string> {
    await this.sql`
      INSERT INTO sync_tasks (id, user_id, migration_id, status)
      VALUES (${taskId}, ${userId}, ${migrationId}, 'pending')
    `;
    return taskId;
  }

  async updateTask(taskId: string, status: string, progress?: Record<string, unknown>): Promise<void> {
    const progressJson = progress ? JSON.stringify(progress) : null;
    await this.sql`
      UPDATE sync_tasks SET status = ${status}, progress_json = ${progressJson}, updated_at = NOW()
      WHERE id = ${taskId}
    `;
  }

  async getTask(taskId: string): Promise<SyncTask | null> {
    const result = await this.sql`SELECT * FROM sync_tasks WHERE id = ${taskId}`;
    const rows = this.toRows(result);
    if (rows.length === 0) return null;

    const row = rows[0] as unknown as SyncTask;
    if (row.progress_json) {
      const parsed = this.safeJsonParse(row.progress_json, `task ${taskId} progress`);
      row.progress = parsed ?? {};
    }
    return row;
  }

  // --- Active Tasks (Database-backed for multi-instance support) ---

  async createActiveTask(
    userId: string,
    taskId: string,
    migrationId: number,
    syncType: string,
    dryRun: boolean,
    progress: Record<string, unknown>
  ): Promise<void> {
    await this.sql`
      INSERT INTO active_tasks (id, user_id, migration_id, sync_type, status, dry_run, progress_json)
      VALUES (${taskId}, ${userId}, ${migrationId}, ${syncType}, 'starting', ${dryRun}, ${JSON.stringify(progress)})
    `;
  }

  async updateActiveTask(
    taskId: string,
    status: string,
    progress?: Record<string, unknown>,
    error?: string,
    report?: Record<string, unknown>,
    chunkState?: { offset: number; totalItems: number; processedInChunk: number; hasMore: boolean }
  ): Promise<void> {
    const progressJson = progress ? JSON.stringify(progress) : null;
    const reportJson = report ? JSON.stringify(report) : null;
    const errorVal = error ?? null;
    const chunkStateJson = chunkState ? JSON.stringify(chunkState) : null;

    await this.sql`
      UPDATE active_tasks
      SET status = ${status},
          progress_json = COALESCE(${progressJson}, progress_json),
          error = COALESCE(${errorVal}, error),
          report_json = COALESCE(${reportJson}, report_json),
          chunk_state_json = COALESCE(${chunkStateJson}, chunk_state_json),
          updated_at = NOW()
      WHERE id = ${taskId}
    `;
  }

  async getActiveTask(taskId: string): Promise<{
    id: string;
    user_id: string;
    migration_id: number;
    sync_type: string;
    status: string;
    dry_run: boolean;
    progress: Record<string, unknown> | null;
    error: string | null;
    report: Record<string, unknown> | null;
    chunkState: { offset: number; totalItems: number; processedInChunk: number; hasMore: boolean } | null;
  } | null> {
    const result = await this.sql`SELECT * FROM active_tasks WHERE id = ${taskId}`;
    const rows = this.toRows(result);
    if (rows.length === 0) return null;

    const row = rows[0];
    const chunkStateRaw = row.chunk_state_json ? this.safeJsonParse(String(row.chunk_state_json), `active task ${taskId} chunk_state`) : null;

    return {
      id: String(row.id),
      user_id: String(row.user_id),
      migration_id: Number(row.migration_id),
      sync_type: String(row.sync_type),
      status: String(row.status),
      dry_run: Boolean(row.dry_run),
      progress: row.progress_json ? this.safeJsonParse(String(row.progress_json), `active task ${taskId} progress`) : null,
      error: row.error ? String(row.error) : null,
      report: row.report_json ? this.safeJsonParse(String(row.report_json), `active task ${taskId} report`) : null,
      chunkState: chunkStateRaw as { offset: number; totalItems: number; processedInChunk: number; hasMore: boolean } | null,
    };
  }

  async getRunningTask(userId: string): Promise<{
    id: string;
    user_id: string;
    migration_id: number;
    sync_type: string;
    status: string;
    dry_run: boolean;
    progress: Record<string, unknown> | null;
  } | null> {
    const result = await this.sql`
      SELECT * FROM active_tasks
      WHERE user_id = ${userId} AND status IN ('starting', 'running', 'chunk_complete')
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const rows = this.toRows(result);

    if (rows.length === 0) return null;

    const row = rows[0];
    return {
      id: String(row.id),
      user_id: String(row.user_id),
      migration_id: Number(row.migration_id),
      sync_type: String(row.sync_type),
      status: String(row.status),
      dry_run: Boolean(row.dry_run),
      progress: row.progress_json ? this.safeJsonParse(String(row.progress_json), `running task progress`) : null,
    };
  }

  async deleteActiveTask(taskId: string): Promise<void> {
    await this.sql`DELETE FROM active_tasks WHERE id = ${taskId}`;
  }

  async cleanupStaleActiveTasks(): Promise<number> {
    // Atomically find and update stale tasks (no activity for 10 minutes) in a single query
    // This prevents race conditions where a task could be updated between SELECT and UPDATE
    const updatedTasks = await this.sql`
      UPDATE active_tasks
      SET status = 'interrupted',
          error = 'Task ' || id || ' timed out - no activity for 10 minutes',
          updated_at = NOW()
      WHERE status IN ('starting', 'running', 'chunk_complete')
        AND updated_at < NOW() - INTERVAL '10 minutes'
      RETURNING id, migration_id
    `;
    const rows = this.toRows(updatedTasks);

    if (rows.length === 0) return 0;

    const migrationIds = rows.map((r) => Number(r.migration_id)).filter((id) => id > 0);

    // Update corresponding migrations to interrupted
    if (migrationIds.length > 0) {
      await this.sql`
        UPDATE migrations
        SET status = 'interrupted', completed_at = NOW()
        WHERE id = ANY(${migrationIds}) AND status = 'running'
      `;
    }

    return rows.length;
  }

  // --- Synced Track Tracking ---

  async isTrackSynced(userId: string, spotifyId: string, syncType: string): Promise<boolean> {
    const result = await this.sql`
      SELECT 1 FROM synced_tracks WHERE user_id = ${userId} AND spotify_id = ${spotifyId} AND sync_type = ${syncType}
    `;
    return this.toRows(result).length > 0;
  }

  async markTrackSynced(userId: string, spotifyId: string, qobuzId: string, syncType: string): Promise<void> {
    await this.sql`
      INSERT INTO synced_tracks (user_id, spotify_id, qobuz_id, sync_type)
      VALUES (${userId}, ${spotifyId}, ${qobuzId}, ${syncType})
      ON CONFLICT (user_id, spotify_id, sync_type) DO UPDATE SET qobuz_id = ${qobuzId}, synced_at = NOW()
    `;

    // Clean up from unmatched_tracks if it was previously there
    await this.sql`
      DELETE FROM unmatched_tracks
      WHERE user_id = ${userId} AND spotify_id = ${spotifyId} AND sync_type = ${syncType}
    `;
  }

  async getSyncedTrackIds(userId: string, syncType: string): Promise<Set<string>> {
    const result = await this.sql`SELECT spotify_id FROM synced_tracks WHERE user_id = ${userId} AND sync_type = ${syncType}`;
    const rows = this.toRows(result);
    return new Set(rows.map((r) => String(r.spotify_id)));
  }

  async getSyncedCount(userId: string, syncType: string): Promise<number> {
    const result = await this.sql`SELECT COUNT(*) as count FROM synced_tracks WHERE user_id = ${userId} AND sync_type = ${syncType}`;
    const rows = this.toRows(result);
    return parseInt(String(rows[0].count));
  }

  async clearSyncedTracks(userId: string, syncType: string): Promise<void> {
    await this.sql`DELETE FROM synced_tracks WHERE user_id = ${userId} AND sync_type = ${syncType}`;
  }

  // --- Sync Progress ---

  async saveSyncProgress(userId: string, syncType: string, lastOffset: number, totalTracks: number): Promise<void> {
    await this.sql`
      INSERT INTO sync_progress (user_id, sync_type, last_offset, total_tracks, updated_at)
      VALUES (${userId}, ${syncType}, ${lastOffset}, ${totalTracks}, NOW())
      ON CONFLICT (user_id, sync_type) DO UPDATE SET last_offset = ${lastOffset}, total_tracks = ${totalTracks}, updated_at = NOW()
    `;
  }

  async getSyncProgress(userId: string, syncType: string): Promise<{ last_offset: number; total_tracks: number } | null> {
    const result = await this.sql`SELECT last_offset, total_tracks FROM sync_progress WHERE user_id = ${userId} AND sync_type = ${syncType}`;
    const rows = this.toRows(result);
    if (rows.length === 0) return null;
    return {
      last_offset: Number(rows[0].last_offset),
      total_tracks: Number(rows[0].total_tracks),
    };
  }

  async clearSyncProgress(userId: string, syncType: string): Promise<void> {
    await this.sql`DELETE FROM sync_progress WHERE user_id = ${userId} AND sync_type = ${syncType}`;
  }

  async cleanupStaleTasks(): Promise<void> {
    await this.sql`
      UPDATE sync_tasks SET status = 'interrupted', updated_at = NOW()
      WHERE status IN ('running', 'pending', 'starting')
    `;

    await this.sql`
      UPDATE migrations SET status = 'interrupted', completed_at = NOW()
      WHERE status = 'running'
    `;
  }

  // --- Unmatched Tracks ---

  async saveUnmatchedTrack(
    userId: string,
    spotifyId: string,
    title: string,
    artist: string,
    album: string,
    syncType: string,
    suggestions: Array<Record<string, unknown>>
  ): Promise<void> {
    const suggestionsJson = suggestions.length > 0 ? JSON.stringify(suggestions) : null;

    await this.sql`
      INSERT INTO unmatched_tracks (user_id, spotify_id, title, artist, album, sync_type, suggestions_json, status)
      VALUES (${userId}, ${spotifyId}, ${title}, ${artist}, ${album}, ${syncType}, ${suggestionsJson}, 'pending')
      ON CONFLICT (user_id, spotify_id, sync_type) DO UPDATE SET
        title = ${title}, artist = ${artist}, album = ${album},
        suggestions_json = ${suggestionsJson}, updated_at = NOW()
    `;
  }

  async getUnmatchedTracks(
    userId: string,
    syncType?: string,
    status: string = 'pending',
    limit: number = 100,
    offset: number = 0
  ): Promise<UnmatchedTrack[]> {
    let result;
    if (syncType) {
      result = await this.sql`
        SELECT * FROM unmatched_tracks
        WHERE user_id = ${userId} AND sync_type = ${syncType} AND status = ${status}
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    } else {
      result = await this.sql`
        SELECT * FROM unmatched_tracks
        WHERE user_id = ${userId} AND status = ${status}
        ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}
      `;
    }
    const rows = this.toRows(result);

    return rows.map((row) => {
      const track = row as unknown as UnmatchedTrack;
      if (track.suggestions_json) {
        const parsed = this.safeJsonParse(track.suggestions_json, `track ${track.spotify_id} suggestions`);
        track.suggestions = Array.isArray(parsed) ? parsed : [];
      } else {
        track.suggestions = [];
      }
      return track;
    });
  }

  async getUnmatchedCount(userId: string, syncType?: string, status: string = 'pending'): Promise<number> {
    let result;
    if (syncType) {
      result = await this.sql`
        SELECT COUNT(*) as count FROM unmatched_tracks
        WHERE user_id = ${userId} AND sync_type = ${syncType} AND status = ${status}
      `;
    } else {
      result = await this.sql`
        SELECT COUNT(*) as count FROM unmatched_tracks WHERE user_id = ${userId} AND status = ${status}
      `;
    }
    const rows = this.toRows(result);
    return parseInt(String(rows[0].count));
  }

  async resolveUnmatchedTrack(userId: string, spotifyId: string, syncType: string, qobuzId: string, status: string = 'resolved'): Promise<void> {
    await this.sql`
      UPDATE unmatched_tracks SET status = ${status}, resolved_qobuz_id = ${qobuzId}, updated_at = NOW()
      WHERE user_id = ${userId} AND spotify_id = ${spotifyId} AND sync_type = ${syncType}
    `;
  }

  async dismissUnmatchedTrack(userId: string, spotifyId: string, syncType: string): Promise<void> {
    await this.sql`
      UPDATE unmatched_tracks SET status = 'dismissed', updated_at = NOW()
      WHERE user_id = ${userId} AND spotify_id = ${spotifyId} AND sync_type = ${syncType}
    `;
  }

  async clearUnmatchedTracks(userId: string, syncType?: string): Promise<void> {
    if (syncType) {
      await this.sql`DELETE FROM unmatched_tracks WHERE user_id = ${userId} AND sync_type = ${syncType}`;
    } else {
      await this.sql`DELETE FROM unmatched_tracks WHERE user_id = ${userId}`;
    }
  }

  // --- Synced Playlists ---

  /**
   * Get a synced playlist record by playlist ID.
   * Returns null if the playlist hasn't been synced before.
   */
  async getSyncedPlaylist(userId: string, playlistId: string): Promise<SyncedPlaylist | null> {
    const result = await this.sql`
      SELECT * FROM synced_playlists
      WHERE user_id = ${userId} AND playlist_id = ${playlistId}
    `;
    const rows = this.toRows(result);
    if (rows.length === 0) return null;

    const row = rows[0];
    return {
      id: Number(row.id),
      user_id: String(row.user_id),
      playlist_id: String(row.playlist_id),
      snapshot_id: String(row.snapshot_id),
      track_count: Number(row.track_count),
      synced_at: String(row.synced_at),
    };
  }

  /**
   * Get all synced playlists for a user as a Map of playlist_id -> snapshot_id.
   * Useful for quickly checking which playlists need re-syncing.
   */
  async getSyncedPlaylistsMap(userId: string): Promise<Map<string, { snapshot_id: string; track_count: number }>> {
    const result = await this.sql`
      SELECT playlist_id, snapshot_id, track_count FROM synced_playlists
      WHERE user_id = ${userId}
    `;
    const rows = this.toRows(result);
    const map = new Map<string, { snapshot_id: string; track_count: number }>();

    for (const row of rows) {
      map.set(String(row.playlist_id), {
        snapshot_id: String(row.snapshot_id),
        track_count: Number(row.track_count),
      });
    }

    return map;
  }

  /**
   * Mark a playlist as synced with its current snapshot_id.
   * Updates the record if the playlist was previously synced.
   */
  async markPlaylistSynced(
    userId: string,
    playlistId: string,
    snapshotId: string,
    trackCount: number
  ): Promise<void> {
    await this.sql`
      INSERT INTO synced_playlists (user_id, playlist_id, snapshot_id, track_count, synced_at)
      VALUES (${userId}, ${playlistId}, ${snapshotId}, ${trackCount}, NOW())
      ON CONFLICT (user_id, playlist_id)
      DO UPDATE SET snapshot_id = ${snapshotId}, track_count = ${trackCount}, synced_at = NOW()
    `;
  }

  /**
   * Clear synced playlist records for a user.
   * Useful when user wants to force a full re-sync.
   */
  async clearSyncedPlaylists(userId: string): Promise<void> {
    await this.sql`DELETE FROM synced_playlists WHERE user_id = ${userId}`;
  }

  // --- Helper Methods ---

  /**
   * Safely parse JSON, returning null and logging on failure instead of throwing.
   */
  private safeJsonParse(json: string, context: string): Record<string, unknown> | null {
    try {
      return JSON.parse(json);
    } catch (error) {
      logger.error(`JSON parse error for ${context}: ${error}. Data may be corrupted.`);
      return null;
    }
  }
}
