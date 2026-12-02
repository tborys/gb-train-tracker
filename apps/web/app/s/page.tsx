import type { Metadata } from 'next';
import ShareView from '@/components/ShareView';
import { shareConfig } from '@/lib/share-config';

// Rendered per request so one build serves demo and Supabase modes. The server
// never sees the token (it is in the fragment), so the HTML a link-preview bot
// gets has no train data at all.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Shared train journey',
  description: 'A shared train journey.',
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function SharePage() {
  return <ShareView config={shareConfig()} />;
}
