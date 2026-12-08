import type { NextConfig } from "next";

const config: NextConfig = {
  // The dev-mode indicator is a floating button in the bottom-left corner, exactly
  // where the status readout lives. It is dev-only, but it obscures the one panel an
  // operator checks before acting.
  devIndicators: false,
  // The workspace packages ship TypeScript sources, not built JS.
  transpilePackages: ["@scdrone/commands", "@scdrone/runtime"],
  // PGlite loads its WASM and data files from its own package directory at runtime;
  // bundled, it cannot find them.
  serverExternalPackages: ["@electric-sql/pglite"],
  // Those packages import sibling modules with a `.js` extension (required by
  // verbatimModuleSyntax) that actually resolve to `.ts` files. tsc's "bundler"
  // moduleResolution handles that automatically; webpack does not unless told to.
  experimental: {
    extensionAlias: {
      ".js": [".ts", ".tsx", ".js"],
    },
  },
};

export default config;
