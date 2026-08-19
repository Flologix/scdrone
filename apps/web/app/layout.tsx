export const metadata = { title: "scdrone" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#0A0A0B", color: "#E8E6E1", fontFamily: "system-ui" }}>
        {children}
      </body>
    </html>
  );
}
