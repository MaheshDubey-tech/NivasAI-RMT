ALTER TABLE "User"
  ADD COLUMN "password_hash" TEXT,
  ADD COLUMN "auth_version" INTEGER NOT NULL DEFAULT 0;
