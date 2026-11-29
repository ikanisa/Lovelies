-- Standalone Lovelies server extension. Apply once to the existing private core.
-- No legacy profile is enrolled and the independent core schema version is preserved.
BEGIN;
SET LOCAL search_path TO lovelies_private, pg_catalog;

-- The Lovelies query driver binds strings as text. Keep canonical UUID validation
-- at the database boundary while preserving text equality/assignment semantics.
CREATE DOMAIN hosted_face_uuid AS text CHECK (VALUE ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
REVOKE ALL ON TYPE hosted_face_uuid FROM PUBLIC, anon, authenticated;
GRANT USAGE ON TYPE hosted_face_uuid TO lovelies_api;

CREATE TABLE hosted_face_login_attempts (
  tenant text NOT NULL CHECK (tenant = 'lovelies'),
  id hosted_face_uuid PRIMARY KEY,
  purpose text NOT NULL CHECK (purpose IN ('enroll','identify')),
  guest_account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  guest_session_id text NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  public_jwk text NOT NULL CHECK (length(public_jwk) <= 2048 AND json_type(public_jwk) = 'object'),
  nonce text NOT NULL UNIQUE CHECK (length(nonce) BETWEEN 16 AND 256),
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 128),
  consent_id text REFERENCES consents(id) ON DELETE CASCADE,
  expires_at bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','verifying','used','failed')),
  created_at bigint NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((purpose = 'enroll') = (consent_id IS NOT NULL))
);
CREATE INDEX hosted_face_attempts_expiry ON hosted_face_login_attempts(expires_at, id);
CREATE INDEX hosted_face_attempts_guest ON hosted_face_login_attempts(guest_account_id, created_at);
CREATE INDEX hosted_face_attempts_session ON hosted_face_login_attempts(guest_session_id);
CREATE INDEX hosted_face_attempts_consent ON hosted_face_login_attempts(consent_id) WHERE consent_id IS NOT NULL;

CREATE FUNCTION hosted_face_attempt_owner() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog,lovelies_private AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (OLD.tenant,OLD.id,OLD.purpose,OLD.guest_account_id,OLD.guest_session_id,OLD.public_jwk,OLD.nonce,
        OLD.policy_version,OLD.consent_id,OLD.expires_at,OLD.created_at) IS DISTINCT FROM
       (NEW.tenant,NEW.id,NEW.purpose,NEW.guest_account_id,NEW.guest_session_id,NEW.public_jwk,NEW.nonce,
        NEW.policy_version,NEW.consent_id,NEW.expires_at,NEW.created_at)
       OR NOT (NEW.status=OLD.status OR (OLD.status='pending' AND NEW.status IN ('verifying','failed'))
               OR (OLD.status='verifying' AND NEW.status IN ('used','failed')))
    THEN RAISE EXCEPTION 'immutable_hosted_face_attempt'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT FROM sessions s WHERE s.id=NEW.guest_session_id AND s.account_id=NEW.guest_account_id
                 AND s.auth_method='anonymous' AND s.revoked_at IS NULL)
     OR (NEW.consent_id IS NOT NULL AND NOT EXISTS (
       SELECT FROM consents c WHERE c.id=NEW.consent_id AND c.account_id=NEW.guest_account_id
       AND c.purpose='face_authentication' AND c.policy_version=NEW.policy_version
       AND c.status='granted' AND c.revoked_at IS NULL))
  THEN RAISE EXCEPTION 'invalid_hosted_face_attempt_owner'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hosted_face_attempt_owner BEFORE INSERT OR UPDATE ON hosted_face_login_attempts
  FOR EACH ROW EXECUTE FUNCTION hosted_face_attempt_owner();

-- A retired row is an external-engine withdrawal receipt keyed only by opaque operation/subject IDs.
-- Host identity and the encrypted envelope are purged atomically when an enrollment starts retiring.
CREATE TABLE hosted_face_enrollments (
  tenant text NOT NULL CHECK (tenant = 'lovelies'),
  challenge_id hosted_face_uuid NOT NULL,
  exchange_attempt hosted_face_uuid NOT NULL UNIQUE,
  withdraw_attempt hosted_face_uuid NOT NULL UNIQUE,
  account_id text,
  consent_id text,
  subject hosted_face_uuid,
  face_record text CHECK (octet_length(face_record) <= 8192 AND
    face_record ~ '^ofr1\.[A-Za-z0-9_-]{1,64}\.[1-9][0-9]*\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$'),
  profile_id text,
  profile_revision text,
  status text NOT NULL CHECK (status IN ('enrolling','active','retiring','retired')),
  expires_at bigint NOT NULL,
  retry_at bigint NOT NULL,
  retired_at bigint,
  PRIMARY KEY (tenant,challenge_id),
  UNIQUE (tenant,subject),
  CHECK (challenge_id <> exchange_attempt AND exchange_attempt <> withdraw_attempt AND withdraw_attempt <> challenge_id),
  CHECK (status <> 'enrolling' OR (account_id IS NOT NULL AND consent_id IS NOT NULL
    AND profile_id IS NULL AND profile_revision IS NULL AND ((face_record IS NULL) = (subject IS NULL)))),
  CHECK (status <> 'active' OR (account_id IS NOT NULL AND consent_id IS NOT NULL AND subject IS NOT NULL
    AND face_record IS NOT NULL AND profile_id IS NOT NULL AND profile_revision IS NOT NULL)),
  CHECK (status NOT IN ('retiring','retired') OR
    (account_id IS NULL AND consent_id IS NULL AND face_record IS NULL AND profile_id IS NULL AND profile_revision IS NULL)),
  CHECK ((status='retired') = (retired_at IS NOT NULL))
);
CREATE UNIQUE INDEX hosted_face_one_current ON hosted_face_enrollments(tenant,account_id) WHERE status IN ('enrolling','active');
CREATE INDEX hosted_face_enrollment_due ON hosted_face_enrollments(tenant,status,retry_at);
CREATE INDEX hosted_face_retired_expiry ON hosted_face_enrollments(tenant,retired_at) WHERE status='retired';
CREATE INDEX hosted_face_consent_expiry ON consents(expires_at,id)
  WHERE purpose='face_authentication' AND expires_at IS NOT NULL AND status='granted';
CREATE INDEX hosted_face_consent ON hosted_face_enrollments(consent_id) WHERE consent_id IS NOT NULL;

CREATE FUNCTION retire_hosted_face_binding() RETURNS trigger LANGUAGE plpgsql
SECURITY INVOKER SET search_path=pg_catalog,lovelies_private AS $$
DECLARE owner_id text; consent text; active_only boolean := false;
BEGIN
  IF TG_TABLE_NAME='face_profiles' THEN
    IF TG_OP='UPDATE' AND NEW.account_id=OLD.account_id AND NEW.id=OLD.id AND NEW.revision=OLD.revision
      AND NEW.model_id=OLD.model_id AND NEW.template_digest=OLD.template_digest AND NEW.status='active'
      AND NEW.auth_enabled=1 AND NEW.auth_epoch=OLD.auth_epoch AND NEW.auth_consent_id IS NOT DISTINCT FROM OLD.auth_consent_id
    THEN RETURN NULL; END IF;
    owner_id := OLD.account_id;
    -- Registration may enable an existing photo profile for the first time.
    -- In-flight enrollments are separately guarded by their signed challenge and current consent.
    active_only := TG_OP='UPDATE';
  ELSIF TG_TABLE_NAME='consents' THEN
    IF OLD.purpose<>'face_authentication' THEN RETURN NULL; END IF;
    IF TG_OP='UPDATE' AND NEW.account_id=OLD.account_id AND NEW.purpose='face_authentication'
      AND NEW.status='granted' AND NEW.revoked_at IS NULL AND NEW.policy_version=OLD.policy_version
      AND (OLD.profile_revision IS NULL OR NEW.profile_revision IS NOT DISTINCT FROM OLD.profile_revision)
    THEN RETURN NULL; END IF;
    owner_id := OLD.account_id; consent := OLD.id;
  ELSE
    IF TG_OP='UPDATE' AND NEW.disabled_at IS NULL AND
      (OLD.identity_state='anonymous' OR NEW.identity_state='registered_face') THEN RETURN NULL; END IF;
    owner_id := OLD.id;
  END IF;
  UPDATE hosted_face_enrollments SET status='retiring',account_id=NULL,consent_id=NULL,face_record=NULL,
    profile_id=NULL,profile_revision=NULL,retry_at=floor(extract(epoch FROM clock_timestamp())*1000)::bigint
    WHERE tenant='lovelies' AND account_id=owner_id AND (consent IS NULL OR consent_id=consent)
      AND (status='active' OR (NOT active_only AND status='enrolling'));
  RETURN NULL;
END $$;
CREATE TRIGGER hosted_face_profile_retirement AFTER UPDATE OR DELETE ON face_profiles
  FOR EACH ROW EXECUTE FUNCTION retire_hosted_face_binding();
CREATE TRIGGER hosted_face_consent_retirement AFTER UPDATE OR DELETE ON consents
  FOR EACH ROW EXECUTE FUNCTION retire_hosted_face_binding();
CREATE TRIGGER hosted_face_account_retirement AFTER UPDATE OF disabled_at,identity_state OR DELETE ON accounts
  FOR EACH ROW EXECUTE FUNCTION retire_hosted_face_binding();

-- Hosted auth records never represent a photo-sharing gallery enrollment.
ALTER TABLE face_profiles ADD CONSTRAINT hosted_auth_record_purpose
  CHECK (model_id <> 'openface-hosted-auth-v1' OR consent_id IS NULL) NOT VALID;

DO $roles$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['hosted_face_login_attempts','hosted_face_enrollments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',relation);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',relation);
    EXECUTE format('CREATE POLICY backend_only ON %I TO lovelies_api USING(true) WITH CHECK(true)',relation);
    EXECUTE format('REVOKE ALL ON TABLE %I FROM PUBLIC, anon, authenticated',relation);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO lovelies_api',relation);
  END LOOP;
END $roles$;
REVOKE ALL ON FUNCTION hosted_face_attempt_owner(), retire_hosted_face_binding() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION hosted_face_attempt_owner(), retire_hosted_face_binding() TO lovelies_api;
COMMIT;
