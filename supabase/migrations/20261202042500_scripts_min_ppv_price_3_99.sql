-- Enforce minimum PPV price of $3.99 (or NULL for free messages).

ALTER TABLE public.scripts
  DROP CONSTRAINT IF EXISTS scripts_price_non_negative;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scripts_price_min_ppv'
  ) THEN
    ALTER TABLE public.scripts
      ADD CONSTRAINT scripts_price_min_ppv
      CHECK (price IS NULL OR price >= 3.99);
  END IF;
END $$;
