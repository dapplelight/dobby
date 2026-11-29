-- Landing page counts: one row per day, event and value, with a number. No id, no IP, no URL, no time: only what src/landing-schema.ts allows.
-- `which` is the button for cta_click, the kind for referrer, and '' for the other events.
CREATE TABLE IF NOT EXISTS landing (
  day   TEXT NOT NULL,
  name  TEXT NOT NULL,
  which TEXT NOT NULL DEFAULT '',
  n     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, name, which)
);
