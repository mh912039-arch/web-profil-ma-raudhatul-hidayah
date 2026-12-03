import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Kontak & Lokasi Sekolah | MAS Raudlatul Hidayah',
  description: 'Informasi alamat, layanan sekretariat, dan peta lokasi MAS Raudlatul Hidayah Mauk, Kabupaten Tangerang.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/kontak',
  },
  robots: {
    index: false,
    follow: true,
    googleBot: {
      index: false,
      follow: true,
    },
  },
};

export default function KontakLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
