import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Warta & Berita Madrasah | MAS Raudlatul Hidayah',
  description: 'Berita terbaru, pengumuman resmi, dan liputan kegiatan MAS Raudlatul Hidayah Mauk, Kabupaten Tangerang.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/warta',
  },
  openGraph: {
    url: 'https://www.masraudlatulhidayah.sch.id/warta',
    title: 'Warta & Berita Madrasah | MAS Raudlatul Hidayah',
  },
};

export default function WartaLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
