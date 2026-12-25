/** SQL condition: alert `a` is covered by an active silence. */
export const SILENCED = `exists (
  select 1 from silences z where now() between z.starts_at and z.ends_at
    and (z.server_id is null or z.server_id = a.server_id)
    and (z.rule_id is null or z.rule_id = a.rule_id)
    and (z.subject is null or z.subject = a.subject))`;

export const ALERT = `
  select a.id, a.rule_id as "ruleId", a.rule_name as "ruleName", a.type, a.server_id as "serverId",
         s.name as "serverName", a.subject, a.severity, a.title, a.summary, a.status, ${SILENCED} as silenced,
         a.opened_at as "openedAt", a.resolved_at as "resolvedAt", a.incident_id as "incidentId"
  from alerts a join servers s on s.id = a.server_id and s.archived_at is null`;

export const INCIDENT = `
  select i.id, i.number, i.server_id as "serverId", s.name as "serverName", i.title, i.severity, i.status, i.category,
         i.opened_at as "openedAt", i.acknowledged_at as "acknowledgedAt", u.name as "acknowledgedBy",
         i.resolved_at as "resolvedAt",
         (select count(*) from alerts where incident_id = i.id) as "alertCount",
         (select count(*) from alerts where incident_id = i.id and status = 'firing') as "firingCount",
         (select jsonb_build_object('id', v.id, 'status', v.status, 'headline', v.report->>'headline')
          from investigations v where v.incident_id = i.id order by v.created_at desc limit 1) as investigation
  from incidents i join servers s on s.id = i.server_id and s.archived_at is null
  left join users u on u.id = i.acknowledged_by`;
