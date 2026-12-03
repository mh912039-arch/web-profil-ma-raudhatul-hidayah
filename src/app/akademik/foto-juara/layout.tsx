import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Galeri Foto Juara | MAS Raudlatul Hidayah',
  description: 'Dokumentasi penganugerahan juara dan kontingen lomba santri MAS Raudlatul Hidayah.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/akademik/foto-juara',
  },
  openGraph: {
    url: 'https://www.masraudlatulhidayah.sch.id/akademik/foto-juara',
    title: 'Galeri Foto Juara | MAS Raudlatul Hidayah',
  },
};

export default function FotoJuaraLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
