# Deploying the web app (Vercel)

- Vercel project: `gb-train-tracker` (Hobby, £0).
- Root Directory: `apps/web`; framework Next.js (see `vercel.json`).
- Env for the demo: `DATA_MODE=mock` only. No secrets in Vercel.
- Env for live data (milestone 2 preview): `DATA_MODE=supabase`, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (the publishable key). Nothing else: the worker's keys never go to Vercel.
- Map geometry is committed under `public/geo/` (`rail-lines.geojson` and the `paths/` shards), so every deploy serves it from the CDN. Rebuild it with `npm run geometry` and `npm run track-paths` on the machine that runs the worker, then commit the result. Rail lines are drawn by default; `NEXT_PUBLIC_RAIL_LINES=0` turns them off.
- Production deploys from `main` (enabled 18 Nov 2026 at go-live). Every other branch builds a preview.
- Web Analytics is enabled on the project (Hobby, free within the 50,000 events/month limit). The app sends page views only from production. Custom events are coded but off (`NEXT_PUBLIC_ANALYTICS_EVENTS` unset); they need a paid plan, so do not turn the flag on without one. Stats: the project's Analytics tab in the Vercel dashboard.
- Previews are protected by Vercel Authentication (sign in to Vercel to view).
- Supabase mode (`DATA_MODE=supabase`): set `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY`. The browser gets them from `/api/share/config` and `/s` at request time and calls `create_share`, `resolve_share` and `revoke_share` itself.
- Current Vercel setup (18 Nov 2026): `DATA_MODE=supabase`, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are set for **Preview and Production**, as Config (readable) values: both are public by design. Production went live on live data on 18 Nov 2026 at https://gb-train-tracker.vercel.app (public, no login).
- Changing environment variables needs a new build. A commit that touches nothing under `apps/web` is skipped ("skip deployments when there are no changes to the root directory"), and a dashboard Redeploy asks for the account login.
- Kill switches (docs/security.md, "Free tier limits"): `GBTT_REALTIME=off` keeps live data but turns Realtime off, so every browser polls the CDN cached API; `DATA_MODE=mock` serves the demo timetable with no Supabase calls. Both need a redeploy (`vercel deploy --prod` from the logged in CLI).
