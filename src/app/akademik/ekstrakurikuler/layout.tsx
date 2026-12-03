import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Ekstrakurikuler & Pembinaan Bakat | MAS Raudlatul Hidayah',
  description: 'Program ekstrakurikuler Pramuka Penegak, Paskibra, PMR, dan seni keagamaan di MAS Raudlatul Hidayah.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/akademik/ekstrakurikuler',
  },
  openGraph: {
    url: 'https://www.masraudlatulhidayah.sch.id/akademik/ekstrakurikuler',
    title: 'Ekstrakurikuler & Pembinaan Bakat | MAS Raudlatul Hidayah',
  },
};

export default function EkstrakurikulerLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
