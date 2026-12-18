-- Keep message text and attachments out of analytics. Only a local send can claim authorship.
create table private.cf_activity (
 model_id uuid not null references public.models(id) on delete cascade,
 kind text not null check(kind in ('message','post')),
 item_id text not null check(item_id ~ '^[0-9]{1,24}$'),
 fan_id text,
 direction text not null check(direction in ('in','out')),
 occurred_at timestamptz not null,
 author_id uuid references public.profiles(id) on delete set null,
 responsible_id uuid references public.profiles(id) on delete set null,
 shift_id uuid references public.shifts(id) on delete set null,
 category text not null,
 primary key(model_id,kind,item_id)
);
alter table private.cf_activity enable row level security;
revoke all on private.cf_activity from public, anon, authenticated;
create index cf_activity_conversation on private.cf_activity(model_id,fan_id,occurred_at,item_id) where kind='message';
create index cf_activity_time on private.cf_activity(occurred_at);

create function private.cf_activity_io(p_model uuid,p_events jsonb,p_keys jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 caller uuid := auth.uid();
 e record;
 actor uuid;
 owner_id uuid;
 sid uuid;
begin
 if caller is null or not coalesce(private.can_access_model(p_model),false)
    or not exists(select 1 from public.profiles where id=caller and is_active) then
   raise exception 'Cuenta no disponible' using errcode='42501';
 end if;
 if jsonb_array_length(p_events)>100 or jsonb_array_length(p_keys)>100 then
   raise exception 'Lote demasiado grande';
 end if;
 for e in select * from jsonb_to_recordset(p_events) as x(kind text,id text,fan text,source text,at_time timestamptz,category text) order by kind,id
 loop
   if e.at_time is null or e.at_time > now()+interval '1 minute' or e.at_time < now()-interval '24 hours'
     or e.id is null or e.id !~ '^[0-9]{1,24}$' or coalesce(e.kind,'') not in ('message','post')
     or coalesce(e.source,'') not in ('sent','in','observed')
     or (e.kind='post' and e.source<>'sent')
     or (e.kind='message' and coalesce(e.fan,'') !~ '^[0-9]{1,24}$') then continue; end if;
   actor := case when e.source='sent' then caller end;
   owner_id := actor;
   sid := null;
   if e.source='in' then
     -- Store the responsible shift once; subsequent assignment changes must not rewrite history.
     select s.user_id,s.id into owner_id,sid from public.shifts s
       join public.profiles p on p.id=s.user_id and p.role='chatter' and p.is_active
       join public.model_assignments a on a.user_id=s.user_id and a.model_id=p_model
       where s.clock_in<=e.at_time and e.at_time<least(coalesce(s.clock_out,'infinity'),coalesce(s.scheduled_end,'infinity'))
         and (s.status='active' or s.clock_out is not null)
       order by s.clock_in desc limit 1;
   elsif actor is not null then
     select id into sid from public.shifts where user_id=actor and clock_in<=e.at_time
       and e.at_time<least(coalesce(clock_out,'infinity'),coalesce(scheduled_end,'infinity'))
       and (status='active' or clock_out is not null) order by clock_in desc limit 1;
   end if;
   insert into private.cf_activity as old(model_id,kind,item_id,fan_id,direction,occurred_at,author_id,responsible_id,shift_id,category)
   values(p_model,e.kind,e.id,case when e.kind='message' then e.fan end,
     case when e.source='in' then 'in' else 'out' end,e.at_time,actor,owner_id,sid,
     case when e.category in ('ppv','media','script','post') then e.category else 'text' end)
   on conflict(model_id,kind,item_id) do update set author_id=excluded.author_id,
     responsible_id=excluded.responsible_id,shift_id=excluded.shift_id,category=excluded.category,occurred_at=excluded.occurred_at
   where old.direction='out' and old.author_id is null and excluded.author_id is not null
     and old.fan_id is not distinct from excluded.fan_id;
 end loop;
 return (select coalesce(jsonb_agg(jsonb_build_object('kind',k.kind,'id',k.id,'username',p.username,
   'role',p.role,'time',coalesce(a.occurred_at,b.created_at),'shift',s.clock_in)), '[]'::jsonb)
   from jsonb_to_recordset(p_keys) as k(kind text,id text)
   left join private.cf_activity a on a.model_id=p_model and a.kind=k.kind and a.item_id=k.id and a.direction='out'
   left join public.publications b on k.kind='post' and b.model_id=p_model and b.of_post_id=k.id
   join public.profiles p on p.id=coalesce(a.author_id,b.author_user_id)
   left join public.shifts s on s.id=a.shift_id);
end $$;

create function public.cf_activity_io(p_model uuid,p_events jsonb,p_keys jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select private.cf_activity_io(p_model,p_events,p_keys)
$$;

-- Order by server time and numeric ID so duplicate or late deliveries don't restart a wait.
create function private.cf_response_report(p_from timestamptz,p_to timestamptz,p_live boolean)
returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
 if auth.uid() is null or not coalesce(private.is_manager(),false) then
   raise exception 'Solo administradores' using errcode='42501';
 end if;
 return (
 with base as (
   select a.*,s.clock_in,least(coalesce(s.scheduled_end,'infinity'),coalesce(s.clock_out,'infinity')) as ends,
     s.status='active' as active
   from private.cf_activity a join public.shifts s on s.id=a.shift_id
   where a.occurred_at>=coalesce(p_from,'-infinity') and a.occurred_at<p_to
     and (not p_live or (a.direction='in' and s.status='active' and s.clock_out is null and (s.scheduled_end is null or now()<s.scheduled_end)))
 ), waits as (
   select a.*,r.occurred_at as replied,r.author_id as responder,r.shift_id as reply_shift
   from base a
   left join lateral (
     select t.direction from private.cf_activity t where t.kind='message' and t.model_id=a.model_id and t.fan_id=a.fan_id
       and (t.occurred_at,length(t.item_id),t.item_id)<(a.occurred_at,length(a.item_id),a.item_id)
     order by t.occurred_at desc,length(t.item_id) desc,t.item_id desc limit 1
   ) prev on true
   left join lateral (
     select t.occurred_at,t.author_id,t.shift_id from private.cf_activity t
     where t.kind='message' and t.direction='out' and t.model_id=a.model_id and t.fan_id=a.fan_id
       and (t.occurred_at,length(t.item_id),t.item_id)>(a.occurred_at,length(a.item_id),a.item_id)
     order by t.occurred_at,length(t.item_id),t.item_id limit 1
   ) r on true
   where a.direction='in' and prev.direction is distinct from 'in'
 ), rows as (
   select responsible_id as person,model_id,shift_id,clock_in,occurred_at,fan_id,
     case when replied is null and active and now()<ends then 'pending'
          when replied is null then 'unanswered'
          when responder=responsible_id and reply_shift=shift_id and replied<ends then 'answered'
          else 'other' end as state,
     case when responder=responsible_id and reply_shift=shift_id and replied<ends then round(extract(epoch from replied-occurred_at)*1000) end as ms,
     1::bigint as qty from waits
   union all
   select author_id,model_id,shift_id,clock_in,min(occurred_at),null,case when kind='post' then 'post' else category end,null,count(*)
   from base where direction='out' and author_id is not null and not p_live
   group by author_id,model_id,shift_id,clock_in,kind,category
 )
 select coalesce(jsonb_agg(jsonb_build_object('employee',p.username,'model',coalesce(nullif(m.name,''),m.handle),
   'modelId',r.model_id,'shift',r.shift_id,'start',r.clock_in,'at',r.occurred_at,'fan',case when r.state='pending' then r.fan_id end,
   'state',r.state,'ms',r.ms,'qty',r.qty) order by r.occurred_at),'[]'::jsonb)
 from rows r join public.profiles p on p.id=r.person join public.models m on m.id=r.model_id
 where not p_live or r.state='pending');
end $$;
create function public.cf_response_report(p_from timestamptz,p_to timestamptz,p_live boolean)
returns jsonb language sql stable security invoker set search_path='' as $$
 select private.cf_response_report(p_from,p_to,p_live)
$$;
revoke all on function private.cf_activity_io(uuid,jsonb,jsonb),public.cf_activity_io(uuid,jsonb,jsonb),
 private.cf_response_report(timestamptz,timestamptz,boolean),public.cf_response_report(timestamptz,timestamptz,boolean) from public,anon;
grant execute on function private.cf_activity_io(uuid,jsonb,jsonb),public.cf_activity_io(uuid,jsonb,jsonb),
 private.cf_response_report(timestamptz,timestamptz,boolean),public.cf_response_report(timestamptz,timestamptz,boolean) to authenticated;
