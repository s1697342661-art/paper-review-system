-- =============================================================================
-- 论文分享评分系统（Paper Review System Pro）完整 PostgreSQL + RLS Schema
-- 适用平台：Supabase (PostgreSQL 15+)
-- 执行方式：在 Supabase Dashboard → SQL Editor 中整段粘贴并点击 Run
-- =============================================================================

-- 0. 扩展
create extension if not exists pgcrypto;

-- =============================================================================
-- 1. profiles 用户档案表（与 auth.users 1:1 绑定）
--    注意：必须在创建 is_leader() / current_user_role() 前建表，避免 42P01 报错
-- =============================================================================
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null check (char_length(trim(full_name)) >= 2),
  student_no text default '',
  role text not null default 'member' check (role in ('member', 'leader')),
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

-- =============================================================================
-- 2. 辅助函数（SECURITY DEFINER + search_path = public 彻底避免 RLS 递归）
-- =============================================================================
create or replace function public.is_leader()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.profiles
    where id = auth.uid()
      and role = 'leader'
  );
$$;

create or replace function public.current_user_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role
  from public.profiles
  where id = auth.uid()
  limit 1;
$$;

revoke execute on function public.is_leader() from public, anon;
grant execute on function public.is_leader() to authenticated;

revoke execute on function public.current_user_role() from public, anon;
grant execute on function public.current_user_role() to authenticated;

-- 禁止普通用户通过 UPDATE 提权为 leader（数据库层硬拦截）
create or replace function public.prevent_self_role_escalation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role is distinct from old.role then
    if auth.uid() is not null and not public.is_leader() then
      raise exception '禁止自行修改账户角色权限';
    end if;
    if auth.uid() is not null and auth.uid() = old.id and new.role = 'leader' and old.role <> 'leader' then
      raise exception '禁止自行提权为组长';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_prevent_self_role_escalation on public.profiles;
create trigger trg_prevent_self_role_escalation
  before update on public.profiles
  for each row
  execute function public.prevent_self_role_escalation();

drop policy if exists "profiles_select_self_or_leader" on public.profiles;
create policy "profiles_select_self_or_leader"
  on public.profiles
  for select
  to authenticated
  using (auth.uid() = id or public.is_leader());

drop policy if exists "profiles_update_self_name_only" on public.profiles;
create policy "profiles_update_self_name_only"
  on public.profiles
  for update
  to authenticated
  using (auth.uid() = id)
  with check (
    auth.uid() = id
    and role = public.current_user_role()
  );

drop policy if exists "profiles_update_by_leader" on public.profiles;
create policy "profiles_update_by_leader"
  on public.profiles
  for update
  to authenticated
  using (public.is_leader())
  with check (public.is_leader());

-- =============================================================================
-- 3. invite_codes 邀请码表（封闭邀请制注册）
-- =============================================================================
create table if not exists public.invite_codes (
  code text primary key check (char_length(trim(code)) >= 4),
  role text not null default 'member' check (role in ('member', 'leader')),
  max_uses int not null default 30 check (max_uses >= 1 and max_uses <= 1000),
  used_count int not null default 0 check (used_count >= 0),
  expires_at timestamptz,
  active boolean not null default true,
  note text default '',
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

alter table public.invite_codes enable row level security;

drop policy if exists "invite_codes_leader_all" on public.invite_codes;
create policy "invite_codes_leader_all"
  on public.invite_codes
  for all
  to authenticated
  using (public.is_leader())
  with check (public.is_leader());

-- =============================================================================
-- 4. handle_new_user() 注册触发器：原子校验邀请码并创建 profiles
-- =============================================================================
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_raw_code text;
  v_full_name text;
  v_student_no text;
  v_invite record;
begin
  v_raw_code := upper(trim(coalesce(new.raw_user_meta_data ->> 'invite_code', '')));
  v_full_name := trim(coalesce(new.raw_user_meta_data ->> 'full_name', ''));
  v_student_no := trim(coalesce(new.raw_user_meta_data ->> 'student_no', ''));

  if char_length(v_full_name) < 2 then
    raise exception '注册失败：请填写真实姓名（至少 2 个字符）';
  end if;

  if v_raw_code = '' then
    raise exception '注册失败：邀请码不能为空，请向课题组组长获取';
  end if;

  select *
    into v_invite
    from public.invite_codes
   where upper(code) = v_raw_code
   for update;

  if not found then
    raise exception '注册失败：邀请码无效';
  end if;

  if not v_invite.active then
    raise exception '注册失败：该邀请码已被停用';
  end if;

  if v_invite.expires_at is not null and v_invite.expires_at < now() then
    raise exception '注册失败：该邀请码已过期';
  end if;

  if v_invite.used_count >= v_invite.max_uses then
    raise exception '注册失败：该邀请码已达到最大使用人数';
  end if;

  update public.invite_codes
     set used_count = used_count + 1
   where code = v_invite.code;

  insert into public.profiles (id, full_name, student_no, role)
  values (new.id, v_full_name, v_student_no, v_invite.role);

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row
  execute function public.handle_new_user();

-- =============================================================================
-- 5. sessions 论文分享场次表（强制绑定 speaker_user_id 防自评缺口）
-- =============================================================================
create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(trim(title)) >= 2),
  speaker_name text not null check (char_length(trim(speaker_name)) >= 1),
  speaker_user_id uuid not null references public.profiles(id) on delete restrict,
  scheduled_at timestamptz,
  venue text default '',
  paper_url text default '',
  status text not null default 'collecting' check (status in ('collecting', 'closed')),
  min_reveal_count int not null default 3 check (min_reveal_count >= 1 and min_reveal_count <= 200),
  target_count int not null default 10 check (target_count >= 1 and target_count <= 500),
  weights jsonb not null default '{
    "topic_value": 15,
    "method_depth": 20,
    "logic_clarity": 20,
    "slides_visual": 15,
    "qa_performance": 15,
    "critical_thinking": 15
  }'::jsonb,
  weights_locked boolean not null default false,
  expected_voter_ids uuid[] not null default '{}'::uuid[],
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);

alter table public.sessions enable row level security;

-- 校验权重 JSON 必须为 6 维度 0–100 整数且总和严格等于 100
create or replace function public.validate_session_weights(p_weights jsonb)
returns boolean
language plpgsql
immutable
as $$
declare
  v_keys text[] := array[
    'topic_value',
    'method_depth',
    'logic_clarity',
    'slides_visual',
    'qa_performance',
    'critical_thinking'
  ];
  v_key text;
  v_val text;
  v_num int;
  v_sum int := 0;
begin
  if p_weights is null or jsonb_typeof(p_weights) <> 'object' then
    return false;
  end if;
  foreach v_key in array v_keys loop
    if not (p_weights ? v_key) then
      return false;
    end if;
    v_val := p_weights ->> v_key;
    if v_val !~ '^\d+$' then
      return false;
    end if;
    v_num := v_val::int;
    if v_num < 0 or v_num > 100 then
      return false;
    end if;
    v_sum := v_sum + v_num;
  end loop;
  return v_sum = 100;
end;
$$;

alter table public.sessions
  drop constraint if exists chk_sessions_weights_valid;
alter table public.sessions
  add constraint chk_sessions_weights_valid
  check (public.validate_session_weights(weights));

drop policy if exists "sessions_select_authenticated" on public.sessions;
create policy "sessions_select_authenticated"
  on public.sessions
  for select
  to authenticated
  using (true);

drop policy if exists "sessions_insert_leader" on public.sessions;
create policy "sessions_insert_leader"
  on public.sessions
  for insert
  to authenticated
  with check (public.is_leader() and speaker_user_id is not null);

drop policy if exists "sessions_update_leader" on public.sessions;
create policy "sessions_update_leader"
  on public.sessions
  for update
  to authenticated
  using (public.is_leader())
  with check (public.is_leader() and speaker_user_id is not null);

drop policy if exists "sessions_delete_leader" on public.sessions;
create policy "sessions_delete_leader"
  on public.sessions
  for delete
  to authenticated
  using (public.is_leader());

-- =============================================================================
-- 6. ratings 评分记录表（一人一场唯一，严格 RLS 防自评、防名单外越权、防截止后篡改）
-- =============================================================================
create table if not exists public.ratings (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade default auth.uid(),
  scores jsonb not null,
  tags text[] not null default '{}'::text[],
  strengths text not null default '',
  suggestions text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, user_id)
);

alter table public.ratings enable row level security;

create or replace function public.validate_rating_scores(p_scores jsonb)
returns boolean
language plpgsql
immutable
as $$
declare
  v_keys text[] := array[
    'topic_value',
    'method_depth',
    'logic_clarity',
    'slides_visual',
    'qa_performance',
    'critical_thinking'
  ];
  v_key text;
  v_val text;
  v_num int;
begin
  if p_scores is null or jsonb_typeof(p_scores) <> 'object' then
    return false;
  end if;
  foreach v_key in array v_keys loop
    if not (p_scores ? v_key) then
      return false;
    end if;
    v_val := p_scores ->> v_key;
    if v_val !~ '^\d+$' then
      return false;
    end if;
    v_num := v_val::int;
    if v_num < 1 or v_num > 10 then
      return false;
    end if;
  end loop;
  return true;
end;
$$;

alter table public.ratings
  drop constraint if exists chk_ratings_scores_valid;
alter table public.ratings
  add constraint chk_ratings_scores_valid
  check (public.validate_rating_scores(scores));

-- 强制要求「建议或疑问」栏 >= 6 个有效字符，且优点与建议合计 >= 8 个有效字符
alter table public.ratings
  drop constraint if exists chk_ratings_feedback_min_len;
alter table public.ratings
  add constraint chk_ratings_feedback_min_len
  check (
    char_length(regexp_replace(coalesce(suggestions, ''), '\s+', '', 'g')) >= 6
    and char_length(regexp_replace(coalesce(strengths, '') || coalesce(suggestions, ''), '\s+', '', 'g')) >= 8
  );

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_ratings_updated_at on public.ratings;
create trigger trg_ratings_updated_at
  before update on public.ratings
  for each row
  execute function public.set_updated_at();

-- 核心治理锁触发器：一旦某场次存在 >= 1 条评分，
-- 同时锁定 weights、speaker_user_id 与 expected_voter_ids，严禁事后回溯篡改
create or replace function public.prevent_governance_change_after_ratings()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if exists (select 1 from public.ratings r where r.session_id = new.id) then
    if new.weights is distinct from old.weights
       or new.speaker_user_id is distinct from old.speaker_user_id
       or new.expected_voter_ids is distinct from old.expected_voter_ids then
      raise exception 'prevent_governance_change_after_ratings: 该场次已有评分记录，权重、主讲人与应评名单均已锁定不可修改';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_prevent_weight_change on public.sessions;
drop trigger if exists trg_prevent_governance_change on public.sessions;
create trigger trg_prevent_governance_change
  before update on public.sessions
  for each row
  execute function public.prevent_governance_change_after_ratings();

create or replace function public.lock_session_weights_on_first_rating()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.sessions
     set weights_locked = true
   where id = new.session_id
     and weights_locked = false;
  return new;
end;
$$;

drop trigger if exists trg_lock_weights_on_rating on public.ratings;
create trigger trg_lock_weights_on_rating
  after insert on public.ratings
  for each row
  execute function public.lock_session_weights_on_first_rating();

-- Ratings 严格 RLS 策略（含 expected_voter_ids 名单校验）
drop policy if exists "ratings_select_self_or_leader" on public.ratings;
create policy "ratings_select_self_or_leader"
  on public.ratings
  for select
  to authenticated
  using (auth.uid() = user_id or public.is_leader());

drop policy if exists "ratings_insert_collecting_not_speaker" on public.ratings;
create policy "ratings_insert_collecting_not_speaker"
  on public.ratings
  for insert
  to authenticated
  with check (
    auth.uid() = user_id
    and exists (
      select 1
      from public.sessions s
      where s.id = ratings.session_id
        and s.status = 'collecting'
        and s.speaker_user_id is distinct from auth.uid()
        and (
          cardinality(s.expected_voter_ids) = 0
          or auth.uid() = any(s.expected_voter_ids)
        )
    )
  );

drop policy if exists "ratings_update_collecting_not_speaker" on public.ratings;
create policy "ratings_update_collecting_not_speaker"
  on public.ratings
  for update
  to authenticated
  using (
    auth.uid() = user_id
    and exists (
      select 1
      from public.sessions s
      where s.id = ratings.session_id
        and s.status = 'collecting'
        and s.speaker_user_id is distinct from auth.uid()
        and (
          cardinality(s.expected_voter_ids) = 0
          or auth.uid() = any(s.expected_voter_ids)
        )
    )
  )
  with check (
    auth.uid() = user_id
    and exists (
      select 1
      from public.sessions s
      where s.id = ratings.session_id
        and s.status = 'collecting'
        and s.speaker_user_id is distinct from auth.uid()
        and (
          cardinality(s.expected_voter_ids) = 0
          or auth.uid() = any(s.expected_voter_ids)
        )
    )
  );

drop policy if exists "ratings_delete_self_or_leader" on public.ratings;
create policy "ratings_delete_self_or_leader"
  on public.ratings
  for delete
  to authenticated
  using (
    public.is_leader()
    or (
      auth.uid() = user_id
      and exists (
        select 1
        from public.sessions s
        where s.id = ratings.session_id
          and s.status = 'collecting'
      )
    )
  );

-- =============================================================================
-- 7. audit_logs 审计日志表（组长只读，记录关键治理操作）
-- =============================================================================
create table if not exists public.audit_logs (
  id bigserial primary key,
  actor_id uuid references auth.users(id) on delete set null default auth.uid(),
  action text not null,
  target_type text not null,
  target_id text default '',
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

alter table public.audit_logs enable row level security;

drop policy if exists "audit_logs_select_leader" on public.audit_logs;
create policy "audit_logs_select_leader"
  on public.audit_logs
  for select
  to authenticated
  using (public.is_leader());

drop policy if exists "audit_logs_insert_leader" on public.audit_logs;
create policy "audit_logs_insert_leader"
  on public.audit_logs
  for insert
  to authenticated
  with check (public.is_leader() and actor_id = auth.uid());

-- =============================================================================
-- 8. 脱敏打乱反馈单 RPC：get_blinded_feedback(p_session_id uuid)
-- =============================================================================
create or replace function public.get_blinded_feedback(p_session_id uuid)
returns table (
  tags text[],
  strengths text,
  suggestions text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_session record;
  v_count int;
begin
  if auth.uid() is null then
    raise exception '请先登录后再查看反馈';
  end if;

  select id, status, min_reveal_count
    into v_session
    from public.sessions
   where id = p_session_id;

  if not found then
    raise exception '未找到对应分享场次';
  end if;

  select count(*)::int
    into v_count
    from public.ratings
   where session_id = p_session_id;

  if not public.is_leader()
     and v_session.status <> 'closed'
     and v_count < v_session.min_reveal_count then
    raise exception '尚未达到公开阈值（需至少 % 份或等待场次截止）', v_session.min_reveal_count;
  end if;

  return query
    select r.tags, r.strengths, r.suggestions
      from public.ratings r
     where r.session_id = p_session_id
     order by md5(r.id::text || ':' || p_session_id::text);
end;
$$;

revoke execute on function public.get_blinded_feedback(uuid) from public, anon;
grant execute on function public.get_blinded_feedback(uuid) to authenticated;

-- =============================================================================
-- 9. 索引优化
-- =============================================================================
create index if not exists idx_ratings_session_id on public.ratings(session_id);
create index if not exists idx_ratings_user_id on public.ratings(user_id);
create index if not exists idx_sessions_status on public.sessions(status);
create index if not exists idx_audit_logs_created_at on public.audit_logs(created_at desc);


-- =============================================================================
-- 9.5 显式权限授权（防止新项目默认权限收紧导致 HTTP 403 / 42501 permission denied）
--     注意：表级 GRANT 仅允许角色访问表对象，实际读写范围仍由上方 RLS 策略严格控制！
-- =============================================================================
grant usage on schema public to anon, authenticated;

grant select, insert, update, delete on table public.profiles to authenticated;
grant select, insert, update, delete on table public.invite_codes to authenticated;
grant select, insert, update, delete on table public.sessions to authenticated;
grant select, insert, update, delete on table public.ratings to authenticated;
grant select, insert on table public.audit_logs to authenticated;

grant usage, select on sequence public.audit_logs_id_seq to authenticated;

revoke execute on function public.is_leader() from public, anon;
grant execute on function public.is_leader() to authenticated;

revoke execute on function public.current_user_role() from public, anon;
grant execute on function public.current_user_role() to authenticated;

revoke execute on function public.get_blinded_feedback(uuid) from public, anon;
grant execute on function public.get_blinded_feedback(uuid) to authenticated;

-- =============================================================================
-- 10. 私有邀请码初始化（安全默认：不预置任何公开默认邀请码！）
--     请在首次上线时，于 SQL Editor 中取消下面注释并替换为你的随机私密邀请码：
--
--     insert into public.invite_codes (code, role, max_uses, note, active)
--     values ('替换为随机私密邀请码', 'member', 1, '首位组长注册一次性邀请码', true);
--
--     注册完成后，再在 SQL Editor 执行提权语句（见 DEPLOY_GUIDE.md）。
-- =============================================================================
