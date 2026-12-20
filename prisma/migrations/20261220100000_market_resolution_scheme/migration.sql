CREATE TYPE "ResolutionScheme" AS ENUM ('LEGACY', 'V2', 'SCALED', 'TWAP');

ALTER TABLE "markets"
  ADD COLUMN "resolutionScheme" "ResolutionScheme" NOT NULL DEFAULT 'LEGACY';
