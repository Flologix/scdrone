import "@/src/ui/vanta.css";

export const metadata = { title: "scdrone" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;600&family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500&display=swap"
        />
      </head>
      {/* No overflow rule here. The map pins itself to the viewport and suppresses its own
          scrolling; putting that on <body> made every other page unscrollable too. */}
      <body style={{ margin: 0, background: "#0A0A0B", color: "#E8E6E1" }}>
        {children}
      </body>
    </html>
  );
}
