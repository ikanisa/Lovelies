-- The active local v15 schema has no managed Auth credential custody table.
-- Historical installations keep their original recovery material and operator source.
DO $guard$ BEGIN
  RAISE EXCEPTION 'managed_auth_rotation_unavailable_in_local_schema';
END $guard$;
