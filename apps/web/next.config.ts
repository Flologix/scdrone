import type { NextConfig } from "next";

const config: NextConfig = {
  // The workspace packages ship TypeScript sources, not built JS.
  transpilePackages: ["@scdrone/commands", "@scdrone/runtime"],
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
