import type { Metadata, Viewport } from "next";
import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import "@fontsource/caveat/600.css";
import "@fontsource/caveat/700.css";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "Saboteur: every night, we plant bugs", template: "%s · Saboteur" },
  description: "Saboteur plants small bugs in your code while you sleep. Every one your tests miss gets a new test that catches it.",
  openGraph: {
    title: "Saboteur: every night, we plant bugs",
    description: "Small bugs planted in your code while you sleep. Every one your tests miss gets a new test that catches it.",
    type: "website",
  },
};

export const viewport: Viewport = { themeColor: "#04060D" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`}>
      <body>
        <a href="#content" className="skip-link">
          Skip to content
        </a>
        {children}
      </body>
    </html>
  );
}
