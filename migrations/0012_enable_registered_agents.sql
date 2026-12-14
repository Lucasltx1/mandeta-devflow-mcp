-- These families were registered for routing before the opt-in flag was introduced operationally.
-- Keep their probation tier: they can receive only light tasks until reliability promotion.
UPDATE agent_profiles
SET routing_enabled = 1
WHERE agent_id IN (
  '5ire', 'amp', 'auggie', 'autopilot', 'cline', 'codebuddy', 'continue', 'crush',
  'cursor', 'devin-desktop', 'factory-droid', 'goose', 'junie', 'kilo', 'kiro',
  'mistral-vibe', 'opencode', 'pi', 'qoder', 'qwen-code', 'warp', 'zed'
);
