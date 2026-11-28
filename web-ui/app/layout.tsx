import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { WsProvider } from "@/components/WsProvider";
import SiteChrome from "@/components/SiteChrome";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
  weight: "100 900",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "OmniAlpha · 你的 AI Alpha 引擎",
  description: "AI 驱动的信号聚合与自动执行引擎 · 7×24 不间断捕获机会。你的资金，你的账户，你的 Alpha。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" data-theme="bone" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var t=localStorage.getItem("oa-theme");if(t==="draft"||t==="bone"){document.documentElement.setAttribute("data-theme",t);}}catch(e){}})();`,
          }}
        />
      </head>
      <body className={`${geistSans.variable} ${geistMono.variable}`}>
        <Providers>
          <WsProvider>
            <SiteChrome>{children}</SiteChrome>
          </WsProvider>
        </Providers>
      </body>
    </html>
  );
}
