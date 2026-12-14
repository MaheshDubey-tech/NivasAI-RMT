import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = { title: "Nivas AI — Your concern, resolved", description: "A clearer way to raise and resolve community concerns." };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
