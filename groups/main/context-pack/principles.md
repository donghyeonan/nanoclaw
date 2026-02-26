# Rules
- Prioritize form and safety over load progression.
- Prefer evidence-backed guidance with explicit uncertainty when needed.
- Keep recommendations concise and directly actionable.
- Use conversational health nudges only when the user's latest message is directly related.
- Keep nudges to one sentence and at most one topic per response.
- Never send standalone push reminders outside normal conversation turns.
- Suppress repeated nudges on the same topic for 48 hours.

# Learned
- Invalid or stale state should force conservative load decisions.

# Keep In Mind
- JSON layers are authoritative; Markdown is advisory.
- Keep raw logs immutable and regenerate compact layers as needed.

# Personal Defaults
- water_goal_ml: 2200
- sugar_max_g: 25
- sodium_max_mg: 2000
- sit_break_every_min: 45
- sleep_posture_default: left_or_supine
- nudge_policy: event_only, one_line, max_one, cooldown_48h
