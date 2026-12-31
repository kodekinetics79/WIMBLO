// Migration 108: a platform operator sees who belongs to a workspace (name, email, role, status and nothing else), and
// can ask for their reset link, deactivate or reactivate them, or end their sessions. Every call records a reason, and
// the workspace's owners read those records through a function that only ever answers for their own workspace.
import {driftCheck,repin} from './fundraisingReceiptMigrations.js';

const ACTIVE_OPERATOR=`EXISTS(SELECT 1 FROM wimblo_platform.platform_operators o
     JOIN wimblo_platform.global_identities i ON i.identity_id=o.identity_id AND i.status='active'
    WHERE o.identity_id=actor AND o.revoked_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m WHERE m.identity_id=actor AND m.status='active'))`;
const GOOD_REASON=`reason IS NOT NULL AND length(btrim(reason)) BETWEEN 3 AND 500`;
const RECORD=(action,member,details)=>`INSERT INTO wimblo_platform.control_audit(tenant_id,identity_id,actor_identity_id,action,target_type,target_id,details)
    VALUES(target,${member},actor,${action},${member==='NULL'?`'tenant',target::text`:`'identity',${member}::text`},${details})`;

export const platformMemberMigrations=migration=>[migration(108,'platform-workspace-members',[
 driftCheck('workspace members'),
 `CREATE FUNCTION wimblo_platform.platform_workspace_members(actor uuid,target uuid,reason text)
  RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
  DECLARE people jsonb;
  BEGIN
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN jsonb_build_object('outcome','refused'); END IF;
   IF NOT (${GOOD_REASON}) THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
   PERFORM 1 FROM public.tenants t WHERE t.tenant_id=target;
   IF NOT FOUND THEN RETURN jsonb_build_object('outcome','missing'); END IF;
   ${RECORD(`'platform.members.viewed'`,'NULL',`jsonb_build_object('reason',btrim(reason))`)};
   -- shortcut: the first 500 by name; add paging when a workspace has more members than that.
   SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.name,x."memberId"),'[]'::jsonb) INTO people FROM (
     SELECT m.membership_id AS "memberId",i.display_name AS name,i.normalized_email AS email,m.role,m.status
      FROM wimblo_platform.memberships m JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
     WHERE m.tenant_id=target AND m.status IN ('active','suspended') ORDER BY i.display_name,m.membership_id LIMIT 500) x;
   RETURN jsonb_build_object('outcome','listed','members',people);
  END $fn$`,
 // Changes need an operator session signed in within 15 minutes. A session lasts 60, so that is 45 or more left.
 `CREATE FUNCTION wimblo_platform.platform_member_action(actor uuid,session_hash text,target uuid,member uuid,action text,reason text)
  RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
  DECLARE subject record; address text; done text;
  BEGIN
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN jsonb_build_object('outcome','refused'); END IF;
   IF NOT EXISTS(SELECT 1 FROM wimblo_platform.operator_sessions s WHERE s.token_hash=session_hash AND s.identity_id=actor
       AND s.revoked_at IS NULL AND s.expires_at>now()+interval '45 minutes')
     THEN RETURN jsonb_build_object('outcome','stale'); END IF;
   IF NOT (${GOOD_REASON}) OR action IS NULL OR action NOT IN ('reset_link','deactivate','reactivate','end_sessions')
     THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
   -- The lock the workspace's own owners take, so two changes cannot each leave the other as the last owner.
   PERFORM pg_advisory_xact_lock(hashtextextended('wimblo:membership:' || target::text,0));
   -- Checked again: the operator may have been revoked while this call waited for the lock.
   IF NOT ${ACTIVE_OPERATOR} THEN RETURN jsonb_build_object('outcome','refused'); END IF;
   -- The person is locked with the membership, in the order a password reset takes them, so the two cannot deadlock.
   SELECT m.identity_id,m.role,m.status INTO subject FROM wimblo_platform.memberships m
     JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id
    WHERE m.tenant_id=target AND m.membership_id=member AND m.status IN ('active','suspended') FOR UPDATE OF m FOR SHARE OF i;
   IF NOT FOUND THEN RETURN jsonb_build_object('outcome','missing'); END IF;
   IF action='deactivate' THEN
     IF subject.status<>'active' THEN RETURN jsonb_build_object('outcome','conflict'); END IF;
     IF subject.role='owner' AND NOT EXISTS(SELECT 1 FROM wimblo_platform.memberships m
         JOIN wimblo_platform.global_identities i ON i.identity_id=m.identity_id AND i.status='active'
        WHERE m.tenant_id=target AND m.role='owner' AND m.status='active' AND m.membership_id<>member)
       THEN RETURN jsonb_build_object('outcome','last_owner'); END IF;
     UPDATE wimblo_platform.memberships SET status='suspended',version=version+1,updated_at=now() WHERE membership_id=member;
     done:='deactivated';
   ELSIF action='reactivate' THEN
     IF subject.status<>'suspended' THEN RETURN jsonb_build_object('outcome','conflict'); END IF;
     -- An operator has no standing in a workspace unless its owner gives it; a removal is not the operator's to undo.
     IF EXISTS(SELECT 1 FROM wimblo_platform.platform_operators o WHERE o.identity_id=subject.identity_id AND o.revoked_at IS NULL)
       THEN RETURN jsonb_build_object('outcome','operator_member'); END IF;
     UPDATE wimblo_platform.memberships SET status='active',version=version+1,updated_at=now() WHERE membership_id=member;
     done:='reactivated';
   ELSIF action='reset_link' THEN
     IF subject.status<>'active' THEN RETURN jsonb_build_object('outcome','conflict'); END IF;
     done:='reset_requested';
   ELSE
     done:='sessions_ended';
   END IF;
   IF action<>'reset_link' THEN
     UPDATE wimblo_platform.opaque_sessions s SET revoked_at=now() WHERE s.tenant_id=target AND s.identity_id=subject.identity_id AND s.revoked_at IS NULL;
   END IF;
   ${RECORD(`'platform.member.'||done`,'subject.identity_id',`jsonb_build_object('reason',btrim(reason))`)};
   SELECT i.normalized_email INTO address FROM wimblo_platform.global_identities i WHERE i.identity_id=subject.identity_id;
   RETURN jsonb_build_object('outcome','updated','email',address);
  END $fn$`,
 // No argument: the workspace is the one this database session was opened for, so no other can be named.
 `CREATE FUNCTION wimblo_platform.workspace_operator_actions()
  RETURNS TABLE(audit_id bigint,at timestamptz,action text,member text,reason text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $fn$
   -- Changes and views are limited separately, so looking often cannot push a change out of sight.
   SELECT a.audit_id,a.at,a.action,i.display_name,a.details->>'reason'
     FROM ((SELECT c.* FROM wimblo_platform.control_audit c
             WHERE c.tenant_id=public.wimblo_current_tenant() AND c.action LIKE 'platform.member.%' ORDER BY c.audit_id DESC LIMIT 100)
           UNION ALL
           (SELECT v.* FROM wimblo_platform.control_audit v
             WHERE v.tenant_id=public.wimblo_current_tenant() AND v.action='platform.members.viewed' ORDER BY v.audit_id DESC LIMIT 20)) a
     LEFT JOIN wimblo_platform.global_identities i ON i.identity_id=a.identity_id
    ORDER BY a.audit_id DESC
  $fn$`,
 'REVOKE ALL ON FUNCTION wimblo_platform.platform_workspace_members(uuid,uuid,text) FROM PUBLIC',
 'REVOKE ALL ON FUNCTION wimblo_platform.platform_member_action(uuid,text,uuid,uuid,text,text) FROM PUBLIC',
 'REVOKE ALL ON FUNCTION wimblo_platform.workspace_operator_actions() FROM PUBLIC',
 repin(108)
])];
