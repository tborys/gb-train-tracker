import type { ReactNode } from 'react';
import type { Metadata, Viewport } from 'next';
import 'maplibre-gl/dist/maplibre-gl.css';
import './globals.css';
import { WebAnalytics } from '@/components/WebAnalytics';

export const metadata: Metadata = {
  title: 'GB trains (prototype)',
  description: 'Unofficial personal project: a live map of GB passenger trains.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#0d1220',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en-GB">
      <body>
        {children}
        <WebAnalytics />
      </body>
    </html>
  );
}
