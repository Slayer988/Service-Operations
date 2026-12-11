-- 1.29.1: the themes now use the Telemetry Systems AB colours, so the logo is shown and printed in its own colours (Settings, Company,
-- "Recolour the logo" can still turn recolouring on).
update settings set value = 'false'::jsonb, updated_at = now() where key = 'branding_logo_recolor';
