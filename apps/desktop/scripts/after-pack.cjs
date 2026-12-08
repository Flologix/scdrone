// electron-builder afterPack hook: put the standalone web server into resources/web,
// node_modules and all. See electron-builder.yml for why it cannot go through `files`.
const { cpSync } = require("node:fs");
const path = require("node:path");

exports.default = async function afterPack(ctx) {
  const resources = ctx.electronPlatformName === "darwin"
    ? path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`, "Contents", "Resources")
    : path.join(ctx.appOutDir, "resources");
  cpSync(path.join(__dirname, "..", "build", "app", "web"), path.join(resources, "web"), { recursive: true, dereference: true });
};
