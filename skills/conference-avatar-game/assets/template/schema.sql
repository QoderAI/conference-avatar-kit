CREATE TABLE app.event_world (
  id text PRIMARY KEY,
  version bigint NOT NULL,
  state jsonb NOT NULL
);
