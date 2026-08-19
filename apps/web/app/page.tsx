export default function Home() {
  return (
    <main style={{ padding: 32, maxWidth: 640 }}>
      <h1 style={{ fontSize: 20, letterSpacing: "-0.01em" }}>scdrone</h1>
      <p style={{ color: "#8A8F94", lineHeight: 1.6 }}>
        No map yet — that lands in Plan 3. Commands go to{" "}
        <code style={{ color: "#E8A33D" }}>POST /api/command</code>.
      </p>
    </main>
  );
}
