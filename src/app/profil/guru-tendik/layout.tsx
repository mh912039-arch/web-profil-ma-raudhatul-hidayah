import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Dewan Guru & Tenaga Kependidikan | MAS Raudlatul Hidayah',
  description: 'Daftar dewan guru, wali kelas, dan tenaga kependidikan resmi MAS Raudlatul Hidayah Mauk, Kabupaten Tangerang.',
  alternates: {
    canonical: 'https://www.masraudlatulhidayah.sch.id/profil/guru-tendik',
  },
  openGraph: {
    url: 'https://www.masraudlatulhidayah.sch.id/profil/guru-tendik',
    title: 'Dewan Guru & Tenaga Kependidikan | MAS Raudlatul Hidayah',
  },
};

export default function GuruTendikLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
