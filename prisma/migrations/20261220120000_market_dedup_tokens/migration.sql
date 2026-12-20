ALTER TABLE "markets" ADD COLUMN "dedupTokens" TEXT[] NOT NULL DEFAULT '{}';
CREATE INDEX "markets_dedupTokens_gin" ON "markets" USING GIN ("dedupTokens") WHERE status IN ('PENDING', 'ACTIVE');
UPDATE "markets" SET "dedupTokens" = ARRAY(
  SELECT DISTINCT token FROM regexp_split_to_table(
    regexp_replace(lower(question), '[^a-z0-9%.[:space:]]', ' ', 'g'), '\\s+'
  ) AS token
  WHERE length(token) > 2 AND token NOT IN ('the','a','an','is','are','will','at','or','by','in','on','of','to','and','be','for','its','this','that','it','as','with','from','whether','if','has','have','been','was','were','not','no')
  ORDER BY token
);
