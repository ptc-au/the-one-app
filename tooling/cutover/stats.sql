-- A team's invites, One Core's `invites` (one team each, by email), are the runtime version's `team_invites`.
insert or replace into team_invites (email, team_id, name, role, source, added_by, added_at)
select email, team_id, name, role, source, added_by, added_at from old.invites;
