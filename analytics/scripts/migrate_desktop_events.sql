-- Additive migration for existing Analytics databases.
-- mysql -uroot -p brickwing_analytics < scripts/migrate_desktop_events.sql
-- Run before deploying the new app. The default covers old rows and legacy
-- writers, with no UPDATE or change to the existing event_id unique indexes.
-- MySQL commits DDL per table. Guard each complete ALTER independently so
-- the script can be rerun after an interruption between tables.

SET @ddl = IF(EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'client_type'
), 'SELECT 1',
'ALTER TABLE events
    ADD COLUMN client_type VARCHAR(16) NOT NULL DEFAULT ''cloud'',
    ADD COLUMN app_version VARCHAR(64) NULL,
    ADD INDEX ix_event_client_ts (client_type, ts)');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;

SET @ddl = IF(EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = DATABASE() AND table_name = 'usage_records' AND column_name = 'client_type'
), 'SELECT 1',
'ALTER TABLE usage_records
    ADD COLUMN client_type VARCHAR(16) NOT NULL DEFAULT ''cloud'',
    ADD COLUMN app_version VARCHAR(64) NULL,
    ADD INDEX ix_usage_client_ts (client_type, ts)');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;
