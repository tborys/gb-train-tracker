'use client';

import { Analytics } from '@vercel/analytics/next';
import { allowPageViews, beforeSend } from '@/lib/analytics';

/** Loads Vercel Web Analytics only on the production site. Previews and local dev send nothing. */
export function WebAnalytics() {
  if (!allowPageViews()) return null;
  return <Analytics beforeSend={beforeSend} />;
}
