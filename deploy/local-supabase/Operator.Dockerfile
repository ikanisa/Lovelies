FROM node:24.22.2-bookworm-slim@sha256:c86ecead9e55a5210ac1727de38a4ca840bf03dcaf34dc9749addbf383b1920c
WORKDIR /app
COPY supabase/migrations supabase/migrations
COPY scripts/local-supabase-schema.mjs scripts/local-supabase-operator-entry.mjs scripts/local-supabase-managed-auth-rotation-worker.mjs scripts/
ENTRYPOINT ["node","scripts/local-supabase-operator-entry.mjs"]
