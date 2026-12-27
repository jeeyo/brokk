-- Trigram matching, for searching Thai and other text by phrase (Phase 0
-- check C7). pg_trgm is a trusted extension, so the database owner can
-- create it without being a superuser. It makes trigrams from Thai only when
-- the database's LC_CTYPE classifies Thai letters (C.UTF-8 here, not C);
-- packages/db/test/db.test.ts checks that.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
