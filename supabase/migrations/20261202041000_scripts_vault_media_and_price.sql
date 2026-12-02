-- Add model-scoped vault media attachments and optional PPV price to scripts.
-- Scripts that contain vault media must always be bound to a specific model_id
-- so media from one model can never appear in another model's chats.

ALTER TABLE public.scripts
  ADD COLUMN IF NOT EXISTS model_id uuid REFERENCES public.models(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS price numeric(10, 2),
  ADD COLUMN IF NOT EXISTS media_items jsonb NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scripts_price_non_negative'
  ) THEN
    ALTER TABLE public.scripts
      ADD CONSTRAINT scripts_price_non_negative
      CHECK (price IS NULL OR price >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scripts_media_items_is_array'
  ) THEN
    ALTER TABLE public.scripts
      ADD CONSTRAINT scripts_media_items_is_array
      CHECK (jsonb_typeof(media_items) = 'array');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'scripts_media_requires_model'
  ) THEN
    ALTER TABLE public.scripts
      ADD CONSTRAINT scripts_media_requires_model
      CHECK (jsonb_array_length(media_items) = 0 OR model_id IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_scripts_model_id
  ON public.scripts (model_id)
  WHERE model_id IS NOT NULL;
