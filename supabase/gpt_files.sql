-- ember-sweep store (Supabase): files for the ChatGPT sweep fallback path (served runs, staged batches,
-- background slice cache). Replaces the Vercel Blob store ember-gpt-sweep (2026-12-11). Applied as migration
-- gpt_files_replace_vercel_blob. Needs sweep_auth() / sweep_secret from the sweep store.
create table if not exists public.gpt_files (
  path text primary key,
  kind text not null check (kind in ('served', 'batches', 'cache')),
  at   timestamptz not null default now(),
  doc  jsonb not null
);
create index if not exists idx_gpt_files_kind_path on public.gpt_files(kind, path);
alter table public.gpt_files enable row level security;
revoke all on public.gpt_files from anon, authenticated;

create or replace function public.gpt_file_put(p_secret text, p_kind text, p_path text, p_doc jsonb)
returns text language plpgsql security definer set search_path to 'public' as $$
begin
  perform sweep_auth(p_secret);
  insert into gpt_files(path, kind, doc) values (p_path, p_kind, p_doc)
  on conflict (path) do update set doc = excluded.doc, at = now();
  -- Background slice cache is only useful for a few hours; keep the table small.
  if p_kind = 'cache' then delete from gpt_files where kind = 'cache' and at < now() - interval '2 days'; end if;
  return 'saved';
end $$;

-- All docs of one kind in path order (path starts with an ISO stamp, so oldest first).
-- p_last > 0 returns only the newest p_last (still oldest first).
create or replace function public.gpt_file_list(p_secret text, p_kind text, p_last integer default 0)
returns table(o_path text, o_doc jsonb) language plpgsql security definer set search_path to 'public' as $$
#variable_conflict use_column
begin
  perform sweep_auth(p_secret);
  if p_last > 0 then
    return query select x.path, x.doc from (select f.path, f.doc from gpt_files f where f.kind = p_kind order by f.path desc limit p_last) x order by x.path;
  else
    return query select f.path, f.doc from gpt_files f where f.kind = p_kind order by f.path;
  end if;
end $$;

revoke all on function public.gpt_file_put(text, text, text, jsonb) from public;
revoke all on function public.gpt_file_list(text, text, integer) from public;
grant execute on function public.gpt_file_put(text, text, text, jsonb) to anon, authenticated;
grant execute on function public.gpt_file_list(text, text, integer) to anon, authenticated;
