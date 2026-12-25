import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { Analytics } from "@vercel/analytics/next";
import "./globals.css";

// Plus Jakarta Sans is served from the repo, so the build never calls Google.
// One face per character set, as Google Fonts splits it; globals.css lists
// them in --font-sans and holds the Arial fallback face. Only latin is preloaded.
// next/font needs literal values here: do not move them into shared constants.
const plusJakartaSansCyrillicExt = localFont({
  src: "./fonts/plus-jakarta-sans/plus-jakarta-sans-cyrillic-ext-wght-normal.woff2",
  weight: "400 800",
  style: "normal",
  variable: "--font-plus-jakarta-sans-cyrillic-ext",
  display: "swap",
  adjustFontFallback: false,
  preload: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0460-052F, U+1C80-1C8A, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F",
    },
  ],
});

const plusJakartaSansVietnamese = localFont({
  src: "./fonts/plus-jakarta-sans/plus-jakarta-sans-vietnamese-wght-normal.woff2",
  weight: "400 800",
  style: "normal",
  variable: "--font-plus-jakarta-sans-vietnamese",
  display: "swap",
  adjustFontFallback: false,
  preload: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0102-0103, U+0110-0111, U+0128-0129, U+0168-0169, U+01A0-01A1, U+01AF-01B0, U+0300-0301, U+0303-0304, U+0308-0309, U+0323, U+0329, U+1EA0-1EF9, U+20AB",
    },
  ],
});

const plusJakartaSansLatinExt = localFont({
  src: "./fonts/plus-jakarta-sans/plus-jakarta-sans-latin-ext-wght-normal.woff2",
  weight: "400 800",
  style: "normal",
  variable: "--font-plus-jakarta-sans-latin-ext",
  display: "swap",
  adjustFontFallback: false,
  preload: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C4, U+2113, U+2C60-2C7F, U+A720-A7FF",
    },
  ],
});

const plusJakartaSans = localFont({
  src: "./fonts/plus-jakarta-sans/plus-jakarta-sans-latin-wght-normal.woff2",
  weight: "400 800",
  style: "normal",
  variable: "--font-plus-jakarta-sans",
  display: "swap",
  adjustFontFallback: false,
  declarations: [
    {
      prop: "unicode-range",
      value:
        "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD",
    },
  ],
});

const fontVariables = [
  plusJakartaSansCyrillicExt,
  plusJakartaSansVietnamese,
  plusJakartaSansLatinExt,
  plusJakartaSans,
]
  .map((font) => font.variable)
  .join(" ");

// Sets `data-theme` on <html> before paint, so the light/dark tokens in
// globals.css are correct on first render instead of flashing the wrong
// theme. Only writes the attribute when the user has made an explicit
// choice (ThemeToggle writes "light" | "dark" to localStorage); leaving it
// unset lets the `prefers-color-scheme` media query in globals.css decide,
// which is what "system" means. Runs inline, before hydration, so it can't
// import anything — keep it dependency-free.
const THEME_INIT_SCRIPT = `
(function () {
  try {
    var stored = localStorage.getItem("theme");
    if (stored === "light" || stored === "dark") {
      document.documentElement.setAttribute("data-theme", stored);
    }
  } catch (e) {}
})();
`;

export const metadata: Metadata = {
  title: "OpenReply - Open source Instagram comment-to-DM automation",
  description:
    "A free, self-hosted ManyChat alternative. Send an Instagram DM automatically when someone comments a keyword on your post or reel, using the official Meta API.",
  keywords: [
    "instagram automation",
    "comment to DM",
    "instagram private replies",
    "social commerce",
    "manychat alternative",
  ],
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: "OpenReply",
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#FFFBF7" },
    { media: "(prefers-color-scheme: dark)", color: "#0F0D0B" },
  ],
  width: "device-width",
  initialScale: 1,
  // Installed on iOS the app owns the full screen, notch included; the safe
  // area insets below keep content clear of the system UI.
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`h-full ${fontVariables}`}>
      <head>
        {/* Dependency-free pre-paint theme bootstrap; see THEME_INIT_SCRIPT above. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body
        className="min-h-full bg-background text-foreground font-sans antialiased"
        // Clears the home indicator when installed; 0 everywhere else.
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        {children}
        <Analytics />
      </body>
    </html>
  );
}
