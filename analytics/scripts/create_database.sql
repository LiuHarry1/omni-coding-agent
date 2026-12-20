-- Default MySQL database for analytics.
--
-- Usage (MySQL):
--   mysql -uroot -p < scripts/create_database.sql
--
-- Skip this if the database already exists. If you override MYSQL_DATABASE,
-- adjust the name below before running this script.

CREATE DATABASE IF NOT EXISTS brickwing_analytics
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;
