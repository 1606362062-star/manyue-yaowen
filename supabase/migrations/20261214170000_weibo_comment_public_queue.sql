-- 满月陪耀文 · 微博评论提取：允许未登录访客提交请求
-- 在 Supabase SQL Editor 中执行；本文件幂等，可重复执行。
--
-- 设计：
--   - 不开放 site_config 的直接匿名写入（避免匿名用户改到其他配置）；
--   - 只提供一个 security definer 函数，匿名只能调用它；
--   - 函数只写 key = 'weibo_comments_task'，并校验链接/关键词长度、最多 20 条，
--     队列最多保留最近 20 条，同一队列 5 秒内只接受一次提交；
--   - 专用 watcher 仍然读取同一个 site_config.weibo_comments_task，无需改动。

create or replace function public.submit_weibo_comment_request(
  p_id text,
  p_url text,
  p_keywords text default '',
  p_max integer default 20
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_requests jsonb;
  v_last_text text;
  v_last timestamptz;
  v_request jsonb;
  v_count integer;
begin
  if p_id is null or p_id !~ '^[A-Za-z0-9_-]{8,80}$' then
    raise exception '请求 id 不正确' using errcode = '22023';
  end if;
  if p_url is null or char_length(btrim(p_url)) = 0 or char_length(p_url) > 1000 then
    raise exception '微博链接不正确' using errcode = '22023';
  end if;
  if p_keywords is null then
    p_keywords := '';
  end if;
  if char_length(p_keywords) > 300 then
    raise exception '关键词太长' using errcode = '22023';
  end if;
  if p_max is null or p_max < 1 or p_max > 20 then
    raise exception '最多提取条数需在 1-20 之间' using errcode = '22023';
  end if;

  select value into v_requests
    from public.site_config
   where key = 'weibo_comments_task'
   for update;

  if v_requests is null then
    v_requests := '[]'::jsonb;
  elsif jsonb_typeof(v_requests) = 'object' and v_requests ? 'requests' then
    if jsonb_typeof(v_requests->'requests') = 'array' then
      v_requests := v_requests->'requests';
    else
      v_requests := '[]'::jsonb;
    end if;
  elsif jsonb_typeof(v_requests) = 'object' and v_requests ? 'id' then
    v_requests := jsonb_build_array(v_requests);
  else
    v_requests := '[]'::jsonb;
  end if;

  -- 公开接口限速：同一队列 5 秒内只接受一次提交。
  if jsonb_array_length(v_requests) > 0 then
    v_last_text := (v_requests->(jsonb_array_length(v_requests) - 1))->>'at';
    begin
      v_last := v_last_text::timestamptz;
    exception when others then
      v_last := null;
    end;
    if v_last is not null and v_now - v_last < interval '5 seconds' then
      raise exception '提交太快，请 5 秒后再试' using errcode = '42900';
    end if;
  end if;

  v_request := jsonb_build_object(
    'id', p_id,
    'inputs', jsonb_build_object(
      'request_id', p_id,
      'url', btrim(p_url),
      'keywords', p_keywords,
      'max', p_max::text
    ),
    'label', '微博评论提取',
    'source', '',
    'at', to_char(v_now at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
  v_requests := v_requests || jsonb_build_array(v_request);

  v_count := jsonb_array_length(v_requests);
  if v_count > 20 then
    v_requests := (
      select coalesce(jsonb_agg(item order by ord), '[]'::jsonb)
        from jsonb_array_elements(v_requests) with ordinality as t(item, ord)
       where ord > v_count - 20
    );
  end if;

  insert into public.site_config (key, value, updated_at)
  values ('weibo_comments_task', jsonb_build_object('requests', v_requests), v_now)
  on conflict (key) do update
    set value = excluded.value,
        updated_at = excluded.updated_at;

  return jsonb_build_object('ok', true, 'id', p_id);
end;
$$;

revoke all on function public.submit_weibo_comment_request(text, text, text, integer) from public;
revoke all on function public.submit_weibo_comment_request(text, text, text, integer) from anon, authenticated;
grant execute on function public.submit_weibo_comment_request(text, text, text, integer) to anon, authenticated;

-- 执行后自检：
-- 1) 匿名可调用（应返回 {"ok":true,...}）：
--    POST /rest/v1/rpc/submit_weibo_comment_request
--    {"p_id":"test-20261214","p_url":"https://weibo.com/7768186064/RvvlRoLAH","p_keywords":"开播","p_max":10}
-- 2) 队列：
--    select value from public.site_config where key = 'weibo_comments_task';
-- 3) 匿名仍不能直接改 site_config 其他行：
--    PATCH /rest/v1/site_config?key=eq.modules
--    → 期望 401/403。
