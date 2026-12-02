import type { Metadata, Viewport } from 'next';
import { Playfair_Display, Work_Sans } from 'next/font/google';
import './globals.css';
import { VisitorTracker } from '@/components/analytics/VisitorTracker';

const playfair = Playfair_Display({
  subsets: ['latin'],
  weight: ['600', '700'],
  variable: '--font-playfair',
  display: 'swap',
});

const workSans = Work_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-work-sans',
  display: 'swap',
});

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  themeColor: '#1e3a8a',
};

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || 'https://www.masraudlatulhidayah.sch.id'),
  title: 'Mas Raudlatul Hidayah | Website Resmi Satuan Pendidikan Wilayah Mauk',
  description: 'Portal Resmi MAS Raudlatul Hidayah (Madrasah Aliyah Swasta). NPSN: 69941777, Mauk Tangerang Banten. Berlandaskan adab, Kurikulum Merdeka, dan keunggulan akademik.',
  keywords: 'MAS Raudlatul Hidayah, MAS Raudlatul Hidayah, Madrasah Aliyah Swasta Raudlatul Hidayah, Profil Madrasah Mauk, Tangerang Banten, Kurikulum Merdeka, NPSN 69941777',
  openGraph: {
    title: 'Mas Raudlatul Hidayah | Website Resmi Satuan Pendidikan Wilayah Mauk',
    description: 'Portal Resmi MAS Raudlatul Hidayah (Madrasah Aliyah Swasta). NPSN: 69941777, Mauk Tangerang Banten. Berlandaskan adab, Kurikulum Merdeka, dan keunggulan akademik.',
    url: 'https://www.masraudlatulhidayah.sch.id',
    siteName: 'MAS Raudlatul Hidayah',
    locale: 'id_ID',
    type: 'website',
    images: [
      {
        url: '/school-logo.png',
        width: 512,
        height: 512,
        alt: 'Logo Resmi MAS Raudlatul Hidayah',
      },
    ],
  },
  twitter: {
    card: 'summary',
    title: 'Mas Raudlatul Hidayah | Website Resmi Satuan Pendidikan Wilayah Mauk',
    description: 'Portal Resmi MAS Raudlatul Hidayah (Madrasah Aliyah Swasta). NPSN: 69941777, Mauk Tangerang Banten.',
    images: ['/school-logo.png'],
  },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: '48x48 96x96', type: 'image/x-icon' },
      { url: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { url: '/school-logo.png', sizes: '512x512', type: 'image/png' },
    ],
    shortcut: '/favicon.ico',
    apple: '/apple-icon.png',
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'default',
    title: 'MAS RH Mobile',
  },
  formatDetection: {
    telephone: false,
  },
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      'max-image-preview': 'large',
      'max-snippet': -1,
      'max-video-preview': -1,
    },
  },
  ...(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION
    ? {
        verification: {
          google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION,
        },
      }
    : {}),
};

const schoolJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'School',
  name: 'MA Raudlatul Hidayah',
  alternateName: [
    'MA Raudlatul Hidayah',
    'MA Raudlatul Hidayah',
    'Madrasah Aliyah Raudlatul Hidayah',
    'MA Raudlatul Hidayah',
    'MA Raudlatul Hidayah Mauk',
  ],
  url: 'https://www.masraudlatulhidayah.sch.id',
  logo: 'https://www.masraudlatulhidayah.sch.id/school-logo.png',
  image: 'https://www.masraudlatulhidayah.sch.id/halaman-sekolah.jpeg',
  telephone: '+628176614723',
  email: 'info@masraudlatulhidayah.sch.id',
  address: {
    '@type': 'PostalAddress',
    streetAddress: 'Jl. Raya Tanjung Kait No. 33, RT 02 / RW 01',
    addressLocality: 'Mauk',
    addressRegion: 'Kabupaten Tangerang',
    postalCode: '15330',
    addressCountry: 'ID',
  },
  identifier: {
    '@type': 'PropertyValue',
    name: 'NPSN',
    value: '69941777',
  },
  sameAs: [
    'https://www.instagram.com/ma_raudlatulhidayah/',
    'https://www.tiktok.com/@ma_raudlatulhidayah',
    'https://maps.app.goo.gl/4dKTkXuw5VBhmgACA',
  ],
};

const websiteJsonLd = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  name: 'MAS Raudlatul Hidayah',
  alternateName: ['MA Raudlatul Hidayah', 'Madrasah Aliyah Swasta Raudlatul Hidayah'],
  url: 'https://www.masraudlatulhidayah.sch.id',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="id" className={`${playfair.variable} ${workSans.variable}`}>
      <head>
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(websiteJsonLd) }}
        />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(schoolJsonLd) }}
        />
      </head>
      <body className="font-sans antialiased min-h-screen bg-surface text-on-surface selection:bg-primary selection:text-on-primary">
        <VisitorTracker />
        {children}
      </body>
    </html>
  );
}
